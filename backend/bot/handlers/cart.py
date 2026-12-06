from telegram import Update, InlineKeyboardButton, InlineKeyboardMarkup, WebAppInfo
from telegram.ext import ContextTypes
from bot.supabase_helpers import sb_get, sb_get_one, sb_post, sb_patch, sb_delete
from bot.keyboards.inline import cart_keyboard, back_to_menu_keyboard, checkout_confirm_keyboard
from bot.handlers._shared import ack_if_callback, send_or_edit
import logging

from app.config import settings

logger = logging.getLogger(__name__)

# Conversation states for checkout
CHECKOUT_ADDRESS, CHECKOUT_CITY, CHECKOUT_CONFIRM = range(3)


async def _open_shop_app(update: Update, text: str) -> None:
    """Orders are placed in the Mini App, never in the chat (stock, options, delivery and payment all live there)."""
    telegram_id = update.effective_user.id
    url = f"{settings.web_app_base}/shop/cart"
    user = await sb_get_one("users", f"select=id&telegram_id=eq.{telegram_id}")
    if user:
        from bot.handlers.start import _make_user_token  # late import: start.py imports the other handlers
        url += f"?auth={_make_user_token(user['id'], telegram_id)}"
    if url.startswith("https://"):
        button = InlineKeyboardButton("Open the shop", web_app=WebAppInfo(url=url))
    else:
        button = InlineKeyboardButton("Open the shop", url=url)
    markup = InlineKeyboardMarkup([[button], [InlineKeyboardButton("Main Menu", callback_data="main_menu")]])
    await send_or_edit(update, text, reply_markup=markup)


_OPEN_SHOP_TEXT = (
    "Orders are placed in the shop app, where you can pick sizes and colours, "
    "see what is in stock, choose delivery and pay.\n\nTap below to continue."
)


async def add_to_cart(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Retired: the chat cannot pick options or check the stock of a size or colour. Opens the Mini App."""
    await ack_if_callback(update)
    await _open_shop_app(update, _OPEN_SHOP_TEXT)


async def view_cart(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Show cart contents."""
    await ack_if_callback(update)

    empty_cart_markup = InlineKeyboardMarkup([
        [InlineKeyboardButton("Browse Shops", callback_data="browse_shops")],
        [InlineKeyboardButton("Main Menu", callback_data="main_menu")],
    ])

    telegram_id = update.effective_user.id
    user = await sb_get_one("users", f"select=id&telegram_id=eq.{telegram_id}")
    if not user:
        await send_or_edit(update, "Please /start first.", reply_markup=back_to_menu_keyboard())
        return

    # Get all carts for user
    carts = await sb_get("cart", f"select=id,merchant_id&user_id=eq.{user['id']}")
    if not carts:
        await send_or_edit(
            update,
            "Your cart is empty!\n\nBrowse shops to add products.",
            reply_markup=empty_cart_markup,
        )
        return

    cart_ids = [c["id"] for c in carts]
    cart_ids_str = ",".join(str(c) for c in cart_ids)
    cart_items = await sb_get("cart_items", f"select=id,cart_id,product_id,quantity,unit_price&cart_id=in.({cart_ids_str})&order=created_at.desc")

    if not cart_items:
        await send_or_edit(
            update,
            "Your cart is empty!\n\nBrowse shops to add products.",
            reply_markup=empty_cart_markup,
        )
        return

    # Enrich with product names and merchant names
    cart_map = {c["id"]: c["merchant_id"] for c in carts}
    product_ids = list(set(ci["product_id"] for ci in cart_items))
    products_str = ",".join(str(p) for p in product_ids)
    products = await sb_get("products", f"select=id,name&id=in.({products_str})")
    product_map = {p["id"]: p["name"] for p in products}

    merchant_ids = list(set(c["merchant_id"] for c in carts))
    merchants_str = ",".join(str(m) for m in merchant_ids)
    merchants = await sb_get("merchants", f"select=id,name&id=in.({merchants_str})")
    merchant_map = {m["id"]: m["name"] for m in merchants}

    items = []
    total = 0
    for ci in cart_items:
        line_total = float(ci["unit_price"]) * ci["quantity"]
        total += line_total
        items.append({
            "id": ci["id"],
            "name": product_map.get(ci["product_id"], "Unknown"),
            "quantity": ci["quantity"],
            "line_total": line_total,
            "merchant_name": merchant_map.get(cart_map.get(ci["cart_id"]), "Unknown"),
        })

    text = "**Your Shopping Cart**\n\n"
    for item in items:
        text += f"- {item['name']} x{item['quantity']} -- ${item['line_total']:.2f}\n"
        text += f"  _from {item['merchant_name']}_\n"
    text += f"\n**Total: ${total:.2f}**"

    await send_or_edit(update, text, parse_mode="Markdown", reply_markup=cart_keyboard(items))


async def remove_from_cart(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Remove item from cart."""
    query = update.callback_query
    item_id = int(query.data.split("_")[1])

    await sb_delete("cart_items", f"id=eq.{item_id}")
    await query.answer("Removed from cart!")
    await view_cart(update, context)


async def clear_cart(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Clear entire cart."""
    query = update.callback_query
    await query.answer()

    telegram_id = update.effective_user.id
    user = await sb_get_one("users", f"select=id&telegram_id=eq.{telegram_id}")
    if user:
        carts = await sb_get("cart", f"select=id&user_id=eq.{user['id']}")
        for c in carts:
            await sb_delete("cart_items", f"cart_id=eq.{c['id']}")

    await query.edit_message_text(
        "Cart cleared!",
        reply_markup=back_to_menu_keyboard()
    )


async def checkout_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Retired: the chat used to place cash-on-delivery orders and subtract stock itself (read, subtract,
    write back), which could oversell and ignored options. Checkout is in the Mini App only."""
    await ack_if_callback(update)
    await _open_shop_app(update, _OPEN_SHOP_TEXT)


async def handle_checkout_text(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Retired with the in-chat checkout: nothing waits for an address in the chat any more."""
    return None


async def confirm_address(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Retired (see checkout_start). Old buttons still in chats open the shop app."""
    await ack_if_callback(update)
    await _open_shop_app(update, _OPEN_SHOP_TEXT)


async def new_address(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Retired (see checkout_start). Old buttons still in chats open the shop app."""
    await ack_if_callback(update)
    await _open_shop_app(update, _OPEN_SHOP_TEXT)


async def confirm_order_cod(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Retired (see checkout_start). Old "confirm" buttons still in chats open the shop app: no order is placed here."""
    await ack_if_callback(update)
    await _open_shop_app(update, _OPEN_SHOP_TEXT)
