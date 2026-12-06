"""Best-effort Telegram notifications callable from the API process.

The API runs on Vercel (serverless) and the bot polling loop runs elsewhere
(Railway). When the API needs to push a Telegram message — e.g. confirming
a freshly placed order — it constructs an ad-hoc Bot client using the same
token and sends directly via the Telegram HTTP API.

All helpers swallow exceptions: a failed notification must never roll back
the order it's confirming.
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Iterable

from telegram import Bot, InlineKeyboardButton, InlineKeyboardMarkup, WebAppInfo
from telegram.constants import ParseMode

from app.config import settings

logger = logging.getLogger(__name__)


def _format_items(items: Iterable[dict]) -> str:
    lines = []
    for item in items:
        qty = item.get("quantity", 0)
        unit = float(item.get("unit_price", 0))
        sub = float(item.get("subtotal", qty * unit))
        name = item.get("product_name") or "Item"
        lines.append(f"  • {name} × {qty} — ${sub:.2f}")
    return "\n".join(lines) if lines else "  (no items)"


_PAYMENT_LABELS = {"khqr": "ABA KHQR", "stripe": "Card (Stripe test)", "cod": "Cash on delivery"}


def _payment_label(payment_method: str) -> str:
    return _PAYMENT_LABELS.get(payment_method, payment_method.upper())


def _awaiting_online_payment(payment_method: str, payment_status: str | None) -> bool:
    """QR orders are not real orders until PayWay confirms the money."""
    return payment_method in ("khqr", "stripe") and payment_status != "paid"


async def send_order_placed_to_customer(
    telegram_id: int,
    *,
    order_id: int,
    order_code: str,
    merchant_name: str,
    items: list[dict],
    subtotal: float,
    discount: float,
    delivery_fee: float,
    total: float,
    payment_method: str,
    delivery_address: str,
    user_id: int | None = None,
    payment_status: str | None = None,
) -> bool:
    """DM the customer after their order is created.

    For an unpaid QR order the message says it is awaiting payment; the
    confirmation follows from send_payment_received_to_customer().
    Returns True if the message was sent, False otherwise. Never raises.
    """
    if not telegram_id:
        return False

    awaiting = _awaiting_online_payment(payment_method, payment_status)
    title = "⏳ Awaiting payment" if awaiting else "Order placed"
    text = (
        f"<b>{title}</b> — {order_code}\n"
        f"<b>Shop:</b> {merchant_name}\n\n"
        f"<b>Items</b>\n{_format_items(items)}\n\n"
        f"Subtotal: ${subtotal:.2f}\n"
    )
    if discount > 0:
        text += f"Discount: −${discount:.2f}\n"
    text += f"Delivery: {'FREE' if delivery_fee == 0 else f'${delivery_fee:.2f}'}\n"
    text += f"<b>Total: ${total:.2f}</b>\n\n"
    if awaiting:
        text += f"Payment: {_payment_label(payment_method)} — <b>not paid yet</b>\n"
        text += f"Delivery to: {delivery_address}\n\n"
        text += "Your order goes to the shop once your payment is received. Open the order to pay.\n"
    else:
        text += f"Payment: {_payment_label(payment_method)}\n"
        text += f"Delivery to: {delivery_address}\n"

    keyboard = _order_keyboard(telegram_id, order_id, user_id, "Pay now" if awaiting else "View Order")

    try:
        async with Bot(token=settings.TELEGRAM_BOT_TOKEN) as bot:
            await bot.send_message(
                chat_id=telegram_id,
                text=text,
                parse_mode=ParseMode.HTML,
                reply_markup=keyboard,
                disable_web_page_preview=True,
            )
        logger.info("Order DM sent to telegram_id=%s for order=%s", telegram_id, order_code)
        return True
    except Exception as e:
        logger.warning("Order DM failed for telegram_id=%s order=%s: %s", telegram_id, order_code, e)
        return False


async def send_payment_received_to_customer(
    telegram_id: int,
    *,
    order_id: int,
    order_code: str,
    merchant_name: str,
    total: float,
    payment_method: str,
    user_id: int | None = None,
) -> bool:
    """DM the customer once PayWay confirms their payment. Never raises."""
    if not telegram_id:
        return False

    text = (
        f"<b>✅ Payment received</b> — {order_code}\n"
        f"<b>Shop:</b> {merchant_name}\n\n"
        f"Paid: <b>${total:.2f}</b> by {_payment_label(payment_method)}\n"
        f"Your order is confirmed and has been sent to the shop."
    )
    keyboard = _order_keyboard(telegram_id, order_id, user_id, "View Order")
    try:
        async with Bot(token=settings.TELEGRAM_BOT_TOKEN) as bot:
            await bot.send_message(
                chat_id=telegram_id,
                text=text,
                parse_mode=ParseMode.HTML,
                reply_markup=keyboard,
                disable_web_page_preview=True,
            )
        logger.info("Payment DM sent to telegram_id=%s for order=%s", telegram_id, order_code)
        return True
    except Exception as e:
        logger.warning("Payment DM failed for telegram_id=%s order=%s: %s", telegram_id, order_code, e)
        return False


def _order_keyboard(telegram_id: int, order_id: int, user_id: int | None, order_label: str) -> InlineKeyboardMarkup:
    base = settings.web_app_base

    # Carry a one-tap SSO token so the Mini App opens already authenticated,
    # mirroring the bot's "Open Shop" button. Without this, the link opens a
    # tokenless browser session, the order fetch 401s, and the page is blank.
    auth_q = ""
    if user_id is not None:
        from app.core.constants import USER_TOKEN_EXPIRY, Role
        from app.core.security import mint_jwt
        token = mint_jwt(
            sub=str(user_id),
            role=Role.USER,
            telegram_id=telegram_id,
            expires_in=USER_TOKEN_EXPIRY,
        )
        auth_q = f"?auth={token}"

    order_url = f"{base}/shop/order/{order_id}{auth_q}"
    shop_url = f"{base}/shop{auth_q}"

    # Telegram only accepts Web App buttons over HTTPS; fall back to plain URL
    # buttons in local/dev (http) so the message still sends.
    if base.startswith("https://"):
        return InlineKeyboardMarkup([
            [InlineKeyboardButton(order_label, web_app=WebAppInfo(url=order_url))],
            [InlineKeyboardButton("Shop Again", web_app=WebAppInfo(url=shop_url))],
        ])
    return InlineKeyboardMarkup([
        [InlineKeyboardButton(order_label, url=order_url)],
        [InlineKeyboardButton("Shop Again", url=shop_url)],
    ])


async def send_seller_application_update(
    telegram_id: int,
    *,
    approved: bool,
    store_name: str,
    note: str | None = None,
) -> bool:
    """DM a seller applicant when their store application is approved/rejected.

    Returns True if the message was sent, False otherwise. Never raises.
    """
    if not telegram_id:
        return False

    if approved:
        text = (
            f"🎉 <b>Your shop is approved!</b>\n\n"
            f"<b>{store_name}</b> is now live on Byme24.\n\n"
            f"Tap /start to open your <b>shop owner menu</b> — manage products, "
            f"view orders, and see your analytics. You can also sign in to the "
            f"dashboard with the email and password from your application."
        )
    else:
        text = (
            f"<b>Update on your shop application</b>\n\n"
            f"Unfortunately <b>{store_name}</b> was not approved at this time."
        )
        if note:
            text += f"\n\n<b>Reason:</b> {note}"
        text += "\n\nYou're welcome to review the details and apply again."

    try:
        async with Bot(token=settings.TELEGRAM_BOT_TOKEN) as bot:
            await bot.send_message(
                chat_id=telegram_id,
                text=text,
                parse_mode=ParseMode.HTML,
                disable_web_page_preview=True,
            )
        logger.info("Seller application DM sent telegram_id=%s approved=%s", telegram_id, approved)
        return True
    except Exception as e:
        logger.warning("Seller application DM failed telegram_id=%s: %s", telegram_id, e)
        return False


async def send_order_placed_to_merchant_group(
    chat_id: int,
    *,
    order_id: int,
    order_code: str,
    merchant_name: str,
    items: list[dict],
    total: float,
    payment_method: str,
    delivery_address: str,
    customer_name: str | None,
    customer_phone: str | None,
    paid: bool = False,
) -> bool:
    """Post a new-order summary to the merchant's configured Telegram group.

    Returns True if the message was sent, False otherwise. Never raises.
    """
    if not chat_id:
        return False

    text = (
        f"<b>🛒 New order</b> — {order_code}\n"
        f"<b>Shop:</b> {merchant_name}\n\n"
        f"<b>Items</b>\n{_format_items(items)}\n\n"
        f"<b>Total: ${total:.2f}</b>\n"
        f"Payment: {_payment_label(payment_method)}{' — PAID ✅' if paid else ''}\n\n"
        f"<b>Deliver to</b>\n"
    )
    if customer_name:
        text += f"  {customer_name}\n"
    if customer_phone:
        text += f"  {customer_phone}\n"
    text += f"  {delivery_address}\n\n"
    text += f"<a href=\"{settings.ADMIN_PANEL_URL}/orders\">Open in dashboard</a>"

    try:
        async with Bot(token=settings.TELEGRAM_BOT_TOKEN) as bot:
            await bot.send_message(
                chat_id=chat_id,
                text=text,
                parse_mode=ParseMode.HTML,
                disable_web_page_preview=True,
            )
        logger.info("Order group notification sent chat_id=%s order=%s", chat_id, order_code)
        return True
    except Exception as e:
        logger.warning("Order group notification failed chat_id=%s order=%s: %s", chat_id, order_code, e)
        return False


async def send_low_stock_to_merchant_group(chat_id: int, *, shop_name: str, rows: list[dict]) -> bool:
    """Tell the shop's Telegram group that sales pushed items to their low-stock level. Never raises.

    rows: [{"name": "T-shirt", "label": "M · Pink" or None, "left": 3, "threshold": 5}]
    """
    if not chat_id or not rows:
        return False
    lines = []
    for r in rows:
        what = f"{r['name']} ({r['label']})" if r.get("label") else r["name"]
        left = "SOLD OUT" if r["left"] <= 0 else f"{r['left']} left"
        lines.append(f"• {what}: <b>{left}</b>")
    text = (
        f"<b>⚠️ Low stock</b> — {shop_name}\n\n" + "\n".join(lines) +
        f"\n\n<a href=\"{settings.ADMIN_PANEL_URL}/products\">Restock in dashboard</a>"
    )
    try:
        async with Bot(token=settings.TELEGRAM_BOT_TOKEN) as bot:
            await bot.send_message(chat_id=chat_id, text=text, parse_mode=ParseMode.HTML, disable_web_page_preview=True)
        return True
    except Exception as e:
        logger.warning("Low-stock notification failed chat_id=%s: %s", chat_id, e)
        return False
