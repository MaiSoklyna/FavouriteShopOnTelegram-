"""Stock management for the shop dashboard (migration 043).

A stocked product has one SKU per combination of its variant options: its stock, its code, its
history. A made-to-order product has no stock, only an optional daily limit and a "sold out today"
switch. Owner, manager and staff may all restock and correct stock; every change needs a reason and
is written to the stock history and to the shop's activity log.
"""

from __future__ import annotations

import logging
from datetime import date

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field, model_validator

from app.core.dependencies import require_any_admin
from app.core.exceptions import BadRequestError, NotFoundError
from app.core.security import TokenClaims
from app.db.client import SupabaseClient
from app.routes.products import _check_merchant_ownership, audit_actor
from app.services import audit, inventory, option_groups

logger = logging.getLogger(__name__)
router = APIRouter(tags=["Inventory"])

REASONS = ("restock", "correction", "damaged", "lost", "returned", "import")


class StockSettings(BaseModel):
    stock_mode: str | None = Field(None, pattern=r"^(stocked|made_to_order)$")
    daily_limit: int | None = Field(None, ge=1)
    clear_daily_limit: bool = False
    sold_out_today: bool | None = None          # True: sold out until tonight (Cambodia time); False: back on sale
    low_stock_threshold: int | None = Field(None, ge=0)
    lead_time_minutes: int | None = Field(None, ge=0)
    clear_lead_time: bool = False
    unit: str | None = Field(None, min_length=1, max_length=20)
    # stocked -> made to order retires the SKUs and writes their stock off: the shop must confirm
    confirm_write_off: bool = False


class SkuUpdate(BaseModel):
    sku_code: str | None = Field(None, min_length=1, max_length=60)
    status: str | None = Field(None, pattern=r"^(active|paused)$")
    # This item's own low-stock warning level; clear_low_stock_threshold goes back to the product's level
    low_stock_threshold: int | None = Field(None, ge=0)
    clear_low_stock_threshold: bool = False


class StockAdjust(BaseModel):
    change: int | None = None
    new_count: int | None = Field(None, ge=0)
    reason: str = Field(..., pattern=r"^(restock|correction|damaged|lost|returned|import)$")
    note: str | None = Field(None, max_length=200)

    @model_validator(mode="after")
    def _one_of(self):
        if (self.change is None) == (self.new_count is None):
            raise ValueError("Give either the change or the new count")
        return self


async def _product(db, product_id: int, user: TokenClaims) -> dict:
    if not await inventory.sku_ready(db):
        raise BadRequestError("Stock management is not switched on yet (migration 043 has not been applied)")
    product = await db.from_("products").eq("id", product_id).select_one()
    if not product:
        raise NotFoundError("Product", product_id)
    _check_merchant_ownership(user, product["merchant_id"])
    return product


async def _labels(db, product_id: int) -> dict[int, str]:
    groups = await db.from_("product_variants").eq("product_id", product_id).select("id")
    ids = [g["id"] for g in groups]
    if not ids:
        return {}
    rows = await db.from_("product_variant_options").in_("variant_id", ids).select("id,label")
    return {r["id"]: r["label"] for r in rows}


def _sku_view(row: dict, labels: dict[int, str], product_threshold: int | None = None) -> dict:
    ids = [int(x) for x in (row.get("option_key") or "").split(",") if x]
    threshold = inventory.effective_threshold(row.get("low_stock_threshold"), product_threshold)
    return {
        "id": row["id"], "sku_code": row["sku_code"], "status": row["status"],
        "stock": row["stock"],                                         # = available_quantity (old name kept)
        "available_quantity": row["stock"], "reserved_quantity": row.get("reserved_quantity") or 0,
        "low_stock_threshold": row.get("low_stock_threshold"), "effective_low_stock_threshold": threshold,
        "state": inventory.stock_state(row["stock"], threshold),
        "option_ids": ids, "label": " · ".join(labels.get(i, "?") for i in ids) or None,
        "updated_at": row.get("updated_at"),
    }


@router.get("/products/{product_id}/stock")
async def get_stock(product_id: int, user: TokenClaims = require_any_admin()):
    """Stock settings, SKUs with their stock, and today's count for a made-to-order product."""
    async with SupabaseClient.service_role() as db:
        product = await _product(db, product_id, user)
        out = {k: product.get(k) for k in (
            "id", "name", "stock_mode", "daily_limit", "sold_out_until", "low_stock_threshold",
            "lead_time_minutes", "unit", "stock",
        )}
        out["sold_out_today"] = bool(product.get("sold_out_until") and str(product["sold_out_until"])[:10] >= inventory.cambodia_today())
        shop = await db.from_("merchants").eq("id", product["merchant_id"]).select_one("default_lead_time_minutes")
        out["shop_default_lead_time_minutes"] = (shop or {}).get("default_lead_time_minutes")
        if product.get("stock_mode") == "made_to_order":
            row = await db.from_("product_daily_sales").eq("product_id", product_id).eq("day", inventory.cambodia_today()).select_one("quantity")
            out["sold_today"] = (row or {}).get("quantity", 0)
            out["skus"] = []
        else:
            labels = await _labels(db, product_id)
            rows = await (
                db.from_("product_skus").eq("product_id", product_id).neq("status", "retired")
                .order("sku_code").select()
            )
            out["skus"] = [_sku_view(r, labels, product.get("low_stock_threshold")) for r in rows]
            out["combinations"] = len(rows)
            active = [s for s in out["skus"] if s["status"] == "active"]
            out["available_quantity"] = sum(s["available_quantity"] for s in active)
            out["reserved_quantity"] = sum(s["reserved_quantity"] for s in active)
            out["low_stock_items"] = sum(1 for s in active if s["state"] == "low")
            out["out_of_stock_items"] = sum(1 for s in active if s["state"] == "out")
    return out


@router.patch("/products/{product_id}/stock-settings")
async def update_stock_settings(product_id: int, body: StockSettings, user: TokenClaims = require_any_admin()):
    async with SupabaseClient.service_role() as db:
        product = await _product(db, product_id, user)
        actor = audit_actor(user)
        data: dict = {}
        old_mode = product.get("stock_mode") or "stocked"

        if body.stock_mode and body.stock_mode != old_mode:
            if body.stock_mode == "made_to_order":
                await _to_made_to_order(db, product, actor, body.confirm_write_off)
            data["stock_mode"] = body.stock_mode
        mode = body.stock_mode or old_mode

        if body.daily_limit is not None:
            if mode != "made_to_order":
                raise BadRequestError("A daily limit is for made-to-order products")
            data["daily_limit"] = body.daily_limit
        if body.clear_daily_limit:
            data["daily_limit"] = None
        if body.sold_out_today is not None:
            data["sold_out_until"] = inventory.cambodia_today() if body.sold_out_today else None
        if body.low_stock_threshold is not None:
            data["low_stock_threshold"] = body.low_stock_threshold
        if body.lead_time_minutes is not None:
            data["lead_time_minutes"] = body.lead_time_minutes
        if body.clear_lead_time:
            data["lead_time_minutes"] = None
        if body.unit:
            data["unit"] = body.unit

        if data:
            await db.from_("products").eq("id", product_id).update(data)
            if data.get("stock_mode") == "stocked":
                # back to counting stock: every combination gets its SKU (a plain product starts at its old number)
                await option_groups.rpc_or_bad_request(db, "sync_product_skus", {"p_product_id": product_id})
            await audit.record(
                db, user, merchant_id=product["merchant_id"], action="product.stock_settings_changed",
                target_type="product", target_id=product_id, target_label=product.get("name"),
                old={k: product.get(k) for k in data}, new=data,
            )
    return {"success": True}


async def _to_made_to_order(db, product: dict, actor: dict, confirmed: bool) -> None:
    """Stop counting a product: retire its SKUs (writing the stock off) and turn its variants into choices."""
    skus = await db.from_("product_skus").eq("product_id", product["id"]).neq("status", "retired").select("id,stock")
    left = sum(s["stock"] for s in skus)
    if left > 0 and not confirmed:
        raise BadRequestError(
            f"{left} in stock would be written off. Confirm to stop counting this product's stock."
        )
    for s in skus:
        if s["stock"] > 0:
            await option_groups.rpc_or_bad_request(db, "adjust_stock", {
                "p_sku_id": s["id"], "p_new_count": 0, "p_reason": "closing_balance",
                "p_actor_type": actor["type"], "p_actor_id": actor["id"], "p_note": "Now made to order",
            })
        await db.from_("product_skus").eq("id", s["id"]).update({"status": "retired"})
    await db.from_("product_variants").eq("product_id", product["id"]).eq("kind", "variant").update(
        {"kind": "choice", "selection": "single", "required": True}
    )
    await db.from_("products").eq("id", product["id"]).update({"stock_mode": "made_to_order"})


@router.patch("/products/{product_id}/skus/{sku_id}")
async def update_sku(product_id: int, sku_id: str, body: SkuUpdate, user: TokenClaims = require_any_admin()):
    """Edit a SKU's code (until its first stock movement or order) or pause / resume one combination."""
    async with SupabaseClient.service_role() as db:
        product = await _product(db, product_id, user)
        sku = await db.from_("product_skus").eq("id", sku_id).eq("product_id", product_id).select_one()
        if not sku or sku["status"] == "retired":
            raise NotFoundError("SKU", sku_id)
        data: dict = {}
        if body.sku_code is not None and body.sku_code.strip() != sku["sku_code"]:
            code = body.sku_code.strip().upper().replace(" ", "-")
            taken = await db.from_("product_skus").eq("merchant_id", sku["merchant_id"]).eq("sku_code", code).select("id")
            if taken:
                raise BadRequestError(f"The code {code} is already used in this shop (codes are never reused)")
            data["sku_code"] = code
        if body.status and body.status != sku["status"]:
            data["status"] = body.status
        if body.low_stock_threshold is not None and body.low_stock_threshold != sku.get("low_stock_threshold"):
            data["low_stock_threshold"] = body.low_stock_threshold
        if body.clear_low_stock_threshold and sku.get("low_stock_threshold") is not None:
            data["low_stock_threshold"] = None
        if data:
            try:
                await db.from_("product_skus").eq("id", sku_id).update(data)
            except Exception as exc:
                message = option_groups.pg_message(exc) if hasattr(exc, "response") else None
                if message:
                    raise BadRequestError(message) from exc
                raise
            await audit.record(
                db, user, merchant_id=product["merchant_id"], action="product.sku_changed", target_type="product",
                target_id=product_id, target_label=f"{product.get('name')} ({sku['sku_code']})",
                old={k: sku.get(k) for k in data}, new=data,
            )
    return {"success": True}


@router.post("/products/{product_id}/skus/{sku_id}/adjust")
async def adjust_sku_stock(product_id: int, sku_id: str, body: StockAdjust, user: TokenClaims = require_any_admin()):
    """Restock, correct, or write off. A reason is always required and ends up in the stock history."""
    async with SupabaseClient.service_role() as db:
        product = await _product(db, product_id, user)
        sku = await db.from_("product_skus").eq("id", sku_id).eq("product_id", product_id).select_one()
        if not sku:
            raise NotFoundError("SKU", sku_id)
        actor = audit_actor(user)
        params = {
            "p_sku_id": sku_id, "p_reason": body.reason, "p_actor_type": actor["type"],
            "p_actor_id": actor["id"], "p_note": body.note,
        }
        if body.change is not None:
            params["p_change"] = body.change
        else:
            params["p_new_count"] = body.new_count
        stock_after = await option_groups.rpc_or_bad_request(db, "adjust_stock", params)
        if stock_after != sku["stock"]:
            await audit.record(
                db, user, merchant_id=product["merchant_id"], action="product.stock_changed", target_type="product",
                target_id=product_id, target_label=f"{product.get('name')} ({sku['sku_code']})",
                old={"stock": sku["stock"]}, new={"stock": stock_after, "reason": body.reason},
            )
    return {"success": True, "stock": stock_after}


@router.get("/products/{product_id}/stock-history")
async def stock_history(
    product_id: int,
    sku_id: str | None = None,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    user: TokenClaims = require_any_admin(),
):
    """Newest first: when, which SKU, the change, the stock after, why, and which order."""
    async with SupabaseClient.service_role() as db:
        await _product(db, product_id, user)
        q = db.from_("stock_movements").eq("product_id", product_id)
        if sku_id:
            q = q.eq("sku_id", sku_id)
        rows = await q.order("created_at", desc=True).order("id", desc=True).limit(limit).offset(offset).select()
        order_ids = list({r["order_id"] for r in rows if r.get("order_id")})
        codes: dict[int, str] = {}
        if order_ids:
            for o in await db.from_("orders").in_("id", order_ids).select("id,order_code"):
                codes[o["id"]] = o["order_code"]
        for r in rows:
            r["order_code"] = codes.get(r.get("order_id"))
    return {"items": rows, "limit": limit, "offset": offset}
