"""Stock for orders: take it atomically, give it back atomically.

The database does the work. Since migration 043 stock lives on SKUs (one per combination of
variant options): `reserve_stock` takes it for every line of an order or takes none and raises,
`release_stock` gives it back (once per order, so a double cancel cannot restock twice), and every
change writes a row to the stock history. Nothing here reads stock and writes it back, because that
races: two buyers of the last unit both read "1".

The code works before and after migrations 026 and 043 are applied:
- 043 applied: SKU stock, made-to-order daily limits, stock history (this module's main path).
- only 026 applied: the old per-option atomic functions (called with the old parameters).
- neither: the old read-modify-write (logged loudly).

Rules the SQL enforces:
- a stocked product is limited by the stock of the chosen SKU (the combination of its VARIANT options;
  choices such as flavour, sugar or a cake message never take stock);
- a made-to-order product has no stock, only an optional daily limit and a "sold out today" switch.
"""

from __future__ import annotations

import logging
import time
from datetime import datetime, timedelta, timezone

import httpx

from app.core.exceptions import BadRequestError

logger = logging.getLogger(__name__)

# 043 found: remembered for good. Not found: asked again after a minute (the migration may just have run).
_READY: dict = {"ok": False, "checked": 0.0}
_RECHECK_SECONDS = 60

CAMBODIA = timezone(timedelta(hours=7))


async def sku_ready(db) -> bool:
    """True once migration 043 (SKUs, stock history, made-to-order) is applied."""
    if _READY["ok"]:
        return True
    now = time.monotonic()
    if _READY["checked"] and now - _READY["checked"] < _RECHECK_SECONDS:
        return False
    _READY["checked"] = now
    try:
        await db.rpc("cambodia_today", {})   # a function only migration 043 creates
        _READY["ok"] = True
    except Exception:
        return False
    return True


def reset_ready_cache() -> None:
    """For tests."""
    _READY.update(ok=False, checked=0.0)


def stock_lines(items: list[dict]) -> list[dict]:
    """Order/cart items -> the JSON the SQL functions take."""
    lines = []
    for it in items:
        options = [
            sv["option_id"] for sv in (it.get("selected_variants") or [])
            if isinstance(sv, dict) and sv.get("option_id")
        ]
        line = {"product_id": it["product_id"], "quantity": it["quantity"], "option_ids": options}
        if it.get("sku_id"):
            line["sku_id"] = it["sku_id"]
        lines.append(line)
    return lines


def _error_body(exc: httpx.HTTPStatusError) -> dict:
    try:
        body = exc.response.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def _function_missing(exc: httpx.HTTPStatusError) -> bool:
    """PostgREST's answer when the database function (or this version of its parameters) does not exist."""
    body = _error_body(exc)
    return body.get("code") == "PGRST202" or (
        exc.response.status_code == 404 and "function" in str(body.get("message", "")).lower()
    )


async def reserve_stock(db, items: list[dict], order_ref: str | None = None) -> None:
    """Take stock for every line, or none. Raises BadRequestError naming what sold out.

    `order_ref` (the order code) is written on the sale rows of the stock history; `attach_order`
    links them to the order once it exists.
    """
    lines = stock_lines(items)
    if not lines:
        return
    for params in ({"p_items": lines, "p_order_ref": order_ref}, {"p_items": lines}):  # 043, then 026
        try:
            await db.rpc("reserve_stock", params)
            return
        except httpx.HTTPStatusError as exc:
            body = _error_body(exc)
            if body.get("code") == "P0001":
                raise BadRequestError(body.get("message") or "An item in your order just sold out") from exc
            if _function_missing(exc):
                continue
            raise
    logger.error("Migration 026 (atomic stock) is not applied: stock is NOT protected from overselling")
    await _legacy_adjust(db, lines, sign=-1)


async def attach_order(db, order_ref: str | None, order_id: int | None) -> None:
    """The order exists now: link the stock history rows written under its code. Never raises."""
    if not order_ref or not order_id:
        return
    try:
        await db.rpc("attach_stock_order", {"p_order_ref": order_ref, "p_order_id": order_id})
    except Exception as exc:
        if not (isinstance(exc, httpx.HTTPStatusError) and _function_missing(exc)):
            logger.exception("Could not link stock history to order %s", order_id)


async def release_stock(db, items: list[dict], order_id: int | None = None) -> None:
    """Give stock back (order cancelled or failed). Never raises: a cancel must not fail on this.

    With an `order_id` the database remembers what it already gave back for that order, so calling
    this twice for the same order restocks once.
    """
    lines = stock_lines(items)
    if not lines:
        return
    for params in ({"p_items": lines, "p_order_id": order_id}, {"p_items": lines}):  # 043, then 026
        try:
            await db.rpc("release_stock", params)
            return
        except httpx.HTTPStatusError as exc:
            if _function_missing(exc):
                continue
            logger.exception("Could not release stock for %s", lines)
            return
        except Exception:
            logger.exception("Could not release stock for %s", lines)
            return
    logger.error("Migration 026 (atomic stock) is not applied: restoring stock the old, racy way")
    await _legacy_adjust(db, lines, sign=+1)


async def release_for_order(db, order_id: int) -> None:
    """Give back everything an order took (cancelled, rejected, expired). Safe to call twice."""
    items = await db.from_("order_items").eq("order_id", order_id).select()
    await release_stock(db, items, order_id=order_id)


async def fulfill_for_order(db, order_id: int) -> None:
    """The order was shipped: what it reserved is gone for good. Safe to call twice (shipped, then delivered).

    Never raises: a status change must not fail on stock bookkeeping. Before migration 043 there is no
    reserved quantity and this does nothing.
    """
    try:
        items = await db.from_("order_items").eq("order_id", order_id).select()
        lines = stock_lines(items)
        if not lines:
            return
        await db.rpc("fulfill_stock", {"p_items": lines, "p_order_id": order_id})
    except httpx.HTTPStatusError as exc:
        if not _function_missing(exc):
            logger.exception("Could not mark the stock of order %s as shipped", order_id)
    except Exception:
        logger.exception("Could not mark the stock of order %s as shipped", order_id)


async def _legacy_adjust(db, lines: list[dict], *, sign: int) -> None:
    """Pre-026 behaviour (read, change, write; clamped at zero). Only used until migration 026 is run."""
    for line in lines:
        qty = line["quantity"] * sign
        product = await db.from_("products").eq("id", line["product_id"]).select_one("stock")
        if product:
            await db.from_("products").eq("id", line["product_id"]).update(
                {"stock": max((product.get("stock") or 0) + qty, 0)}
            )
        for opt_id in line["option_ids"]:
            opt = await db.from_("product_variant_options").eq("id", opt_id).select_one("stock_adjust")
            if opt:
                await db.from_("product_variant_options").eq("id", opt_id).update(
                    {"stock_adjust": max((opt.get("stock_adjust") or 0) + qty, 0)}
                )


# ── Reading availability (cart, product page) ───────────────────────────────


def cambodia_today() -> str:
    return datetime.now(CAMBODIA).date().isoformat()


async def option_names(db, product_id: int) -> dict[int, tuple[tuple[int, int], str]]:
    """option id -> ((group sort_order, group id), label), for naming combinations like the database does."""
    groups = await db.from_("product_variants").eq("product_id", product_id).select("id,sort_order")
    if not groups:
        return {}
    order = {g["id"]: (g.get("sort_order") or 0, g["id"]) for g in groups}
    rows = await db.from_("product_variant_options").in_("variant_id", list(order)).select("id,label,variant_id")
    return {r["id"]: (order[r["variant_id"]], r["label"]) for r in rows}


def combination_label(option_ids: list[int], names: dict[int, tuple[tuple[int, int], str]]) -> str | None:
    """"M · Pink": the option labels in group order (the same order the database messages use)."""
    ordered = sorted(option_ids, key=lambda i: names.get(i, ((10**9, i), "?"))[0])
    return " · ".join(names.get(i, (None, "?"))[1] for i in ordered) or None


def effective_threshold(sku_threshold, product_threshold) -> int:
    """The low-stock warning level of an item: its own, else the product's, else 5. 0 = no warning."""
    level = sku_threshold if sku_threshold is not None else product_threshold
    return 5 if level is None else int(level)


def stock_state(available: int, threshold: int) -> str:
    """'out' (nothing left to sell), 'low' (at or under the warning level) or 'in'."""
    if available <= 0:
        return "out"
    return "low" if threshold > 0 and available <= threshold else "in"


def option_key(option_ids: list[int]) -> str:
    """The SKU identity of a combination of variant options: sorted ids, "18,21"."""
    return ",".join(str(i) for i in sorted(option_ids))


async def find_sku(db, product_id: int, variant_option_ids: list[int]) -> dict | None:
    """The live SKU for a combination of VARIANT options (created on the spot if it is missing)."""
    key = option_key(variant_option_ids)
    for attempt in (1, 2):
        rows = await (
            db.from_("product_skus").eq("product_id", product_id).eq("option_key", key)
            .neq("status", "retired").select("id,sku_code,stock,status,option_key")
        )
        if rows:
            return rows[0]
        if attempt == 1:
            try:
                await db.rpc("sync_product_skus", {"p_product_id": product_id})
            except Exception:
                logger.exception("Could not create the missing SKUs of product %s", product_id)
                return None
    return None


async def variant_option_ids(db, product_id: int, option_ids: list[int]) -> list[int]:
    """Of the chosen options, the ones in VARIANT groups (they decide the SKU; choices never do)."""
    if not option_ids:
        return []
    opts = await db.from_("product_variant_options").in_("id", option_ids).select("id,variant_id")
    group_ids = list({o["variant_id"] for o in opts})
    groups = await db.from_("product_variants").in_("id", group_ids).eq("product_id", product_id).select("id,kind") if group_ids else []
    variant_groups = {g["id"] for g in groups if (g.get("kind") or "variant") == "variant"}
    return [o["id"] for o in opts if o["variant_id"] in variant_groups]


async def find_sku_for_options(db, product_id: int, option_ids: list[int]) -> dict | None:
    """The SKU for everything the customer picked (choices are ignored)."""
    return await find_sku(db, product_id, await variant_option_ids(db, product_id, option_ids))


async def made_to_order_problem(db, product: dict, quantity: int) -> str | None:
    """Why a made-to-order product cannot be ordered today (None = fine). The database re-checks at checkout."""
    today = cambodia_today()
    until = product.get("sold_out_until")
    if until and str(until)[:10] >= today:
        return f"\"{product.get('name')}\" is sold out today"
    limit = product.get("daily_limit")
    if limit:
        if quantity > limit:
            return f"\"{product.get('name')}\" takes at most {limit} per day"
        row = await db.from_("product_daily_sales").eq("product_id", product["id"]).eq("day", today).select_one("quantity")
        if (row or {}).get("quantity", 0) + quantity > limit:
            return f"\"{product.get('name')}\" is fully booked today"
    return None


async def line_lead_minutes(db, product: dict, shop: dict | None, option_ids: list[int]) -> int:
    """Preparation time of an order line: the product's (else the shop's) plus extras from chosen options."""
    base = product.get("lead_time_minutes")
    if base is None:
        base = (shop or {}).get("default_lead_time_minutes") or 0
    extra = 0
    if option_ids:
        rows = await db.from_("product_variant_options").in_("id", option_ids).select("id,lead_time_minutes")
        extra = sum(int(r.get("lead_time_minutes") or 0) for r in rows)
    return int(base) + extra
