"""Low-stock alerts: tell the shop when a sale pushes an item down to its warning level.

Only a CHANGE of state counts: crossing from above the warning level to at or below it, or running out. An item
that was already low does not alert again on every sale; restocking above the threshold re-arms it.
The warning level is the SKU's own (low_stock_threshold) or else the product's (default 5; 0 = off).
Never raises: an alert must not undo the order that caused it. The alert goes to the shop's inbox and,
when the shop has an order group, to its Telegram group (once per order, one message for all items).
"""

from __future__ import annotations

import logging

from app.services import inventory, notify

logger = logging.getLogger(__name__)


async def after_sale(db, items: list[dict], *, merchant_id: int, order_ref: str | None = None) -> list[dict]:
    """Check what an order just reserved. Returns the rows that crossed their threshold (for tests)."""
    crossed: list[dict] = []
    try:
        if not await inventory.sku_ready(db):
            return crossed
        for it in items:
            sku_id = it.get("sku_id")
            if not sku_id:
                option_ids = [sv["option_id"] for sv in (it.get("selected_variants") or []) if isinstance(sv, dict) and sv.get("option_id")]
                found = await inventory.find_sku_for_options(db, it["product_id"], option_ids)
                sku_id = found["id"] if found else None
            if not sku_id:
                continue                                              # made to order: nothing is counted
            sku = await db.from_("product_skus").eq("id", sku_id).select_one("id,product_id,stock,low_stock_threshold,option_key")
            product = await db.from_("products").eq("id", it["product_id"]).select_one("id,name,low_stock_threshold")
            if not sku or not product:
                continue
            threshold = sku.get("low_stock_threshold")
            if threshold is None:
                threshold = product.get("low_stock_threshold")
            threshold = 5 if threshold is None else threshold
            after = int(sku["stock"])
            before = after + int(it["quantity"])
            # crossing the warning level, or running out while already low (sold out is its own event)
            if threshold > 0 and (before > threshold >= after or after <= 0 < before):
                crossed.append({"sku_id": sku["id"], "name": product["name"], "left": after, "threshold": threshold,
                                "label": await _label(db, sku)})
        if crossed:
            await _announce(db, merchant_id, crossed, order_ref)
    except Exception:
        logger.exception("Low-stock check failed")
    return crossed


async def _label(db, sku: dict) -> str | None:
    ids = [int(x) for x in (sku.get("option_key") or "").split(",") if x]
    if not ids:
        return None
    rows = await db.from_("product_variant_options").in_("id", ids).select("id,label")
    by_id = {r["id"]: r["label"] for r in rows}
    return " · ".join(by_id.get(i, "?") for i in ids)


async def _announce(db, merchant_id: int, crossed: list[dict], order_ref: str | None) -> None:
    first = crossed[0]
    title = "Low stock" if len(crossed) > 1 else ("Sold out" if first["left"] <= 0 else "Low stock")
    body = "; ".join(
        f"{c['name']}{' (' + c['label'] + ')' if c['label'] else ''}: {'sold out' if c['left'] <= 0 else str(c['left']) + ' left'}"
        for c in crossed
    )
    await notify.notify_merchant(db, merchant_id, "low_stock", title, body, link="/products",
                                 dedupe_key=f"low_stock:{order_ref}" if order_ref else None)
    shop = await db.from_("merchants").eq("id", merchant_id).select_one("name,telegram_group_id")
    if shop and shop.get("telegram_group_id"):
        from bot.notifications import send_low_stock_to_merchant_group   # late import: the bot package pulls in telegram
        await send_low_stock_to_merchant_group(shop["telegram_group_id"], shop_name=shop.get("name") or "Shop", rows=crossed)
