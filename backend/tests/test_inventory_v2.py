"""Inventory Foundation, Stage A (migration 043): the backend side.

SKU stock instead of per-option stock, choices that never take stock, made-to-order products with a
daily limit, an idempotent release, the stock history link, option groups saved by comparison, the
dashboard's stock endpoints, and the retired in-chat checkout of the bot.

The database is faked by tests/inventory_fakes.py (same rules as migration 043); the SQL itself is
tested on a real Postgres by supabase/tests/043_inventory_test.sql and 043_concurrency_test.sh.
"""

import asyncio
import logging
from contextlib import asynccontextmanager
from decimal import Decimal
from types import SimpleNamespace

import pytest

from app.core.constants import Role
from app.core.exceptions import BadRequestError
from app.core.security import TokenClaims
from app.db.client import SupabaseClient
from app.models.cart import CartItemAdd, SelectedVariant
from app.models.product import VariantGroupCreate, VariantOptionCreate
from app.routes import cart as cart_route
from app.routes import inventory as inventory_route
from app.routes import orders as order_route
from app.services import inventory, option_groups

from tests.inventory_fakes import TODAY, V2Db, pg_error

USER = TokenClaims(sub="1", role=Role.USER, telegram_id=111)
OWNER = TokenClaims(sub="9", role=Role.MERCHANT_ADMIN, merchant_id=3)
DB_USER = {"id": 1, "telegram_id": 111, "first_name": "Mai"}


def run(coro):
    return asyncio.run(coro)


@pytest.fixture(autouse=True)
def _fresh_readiness():
    inventory.reset_ready_cache()
    yield
    inventory.reset_ready_cache()


def tee_shop(version="043") -> V2Db:
    """A T-shirt: Size M/L x Colour Pink/Blue (variants) + Gift wrap (a choice, +$1)."""
    db = V2Db(version=version)
    db.add_product(1, "Tee")
    db.add_group(100, 1, "Size", [(10, "M"), (11, "L")], sort=0)
    db.add_group(101, 1, "Colour", [(12, "Pink"), (13, "Blue")], sort=1)
    db.add_group(102, 1, "Gift wrap", [(14, "Yes")], kind="choice", sort=2)
    db.row("product_variant_options", 14)["price_adjust"] = 1
    for size in (10, 11):
        for colour in (12, 13):
            db.add_sku(1, [size, colour], 0)
    db.sku(1, [10, 12])["stock"] = 2      # M Pink: 2
    db.sku(1, [11, 13])["stock"] = 5      # L Blue: 5
    db.row("products", 1)["stock"] = 7
    return db


def sv(option_id, group_id, group, label):
    return SelectedVariant(variant_id=group_id, option_id=option_id, group_name=group, label=label)


M, L = sv(10, 100, "Size", "M"), sv(11, 100, "Size", "L")
PINK, BLUE = sv(12, 101, "Colour", "Pink"), sv(13, 101, "Colour", "Blue")
WRAP = sv(14, 102, "Gift wrap", "Yes")


# ═══════════════════════════════════════════════════════════════
#  The stock service
# ═══════════════════════════════════════════════════════════════

def line(pid=1, qty=1, options=(), sku=None):
    out = {"product_id": pid, "quantity": qty, "unit_price": 10.0,
           "selected_variants": [{"option_id": o, "label": f"o{o}", "group_name": "g", "variant_id": 1} for o in options]}
    if sku:
        out["sku_id"] = sku
    return out


def test_reserve_sends_the_order_code_and_the_sku():
    db = tee_shop()
    sku = db.sku(1, [10, 12])
    run(inventory.reserve_stock(db, [line(qty=1, options=(10, 12), sku=sku["id"])], order_ref="ORD-1"))
    name, params = db.rpc_calls[0]
    assert name == "reserve_stock" and params["p_order_ref"] == "ORD-1"
    assert params["p_items"][0]["sku_id"] == sku["id"]
    assert sku["stock"] == 1 and db.row("products", 1)["stock"] == 6


def test_a_choice_never_decides_the_sku_or_takes_stock():
    db = tee_shop()
    run(inventory.reserve_stock(db, [line(qty=1, options=(10, 12, 14))]))   # M + Pink + gift wrap
    assert db.sku(1, [10, 12])["stock"] == 1
    assert len(db.tables["product_skus"]) == 4                              # the choice made no SKU


def test_sold_out_sku_is_refused_by_name_and_nothing_is_taken():
    db = tee_shop()
    with pytest.raises(BadRequestError):
        run(inventory.reserve_stock(db, [line(qty=1, options=(11, 13)), line(qty=3, options=(10, 12))]))
    assert db.sku(1, [11, 13])["stock"] == 5 and db.sku(1, [10, 12])["stock"] == 2   # all or nothing


def test_made_to_order_counts_the_day_and_enforces_the_limit():
    db = V2Db()
    db.add_product(5, "Cake", mode="made_to_order", daily_limit=3, stock=20)
    run(inventory.reserve_stock(db, [line(pid=5, qty=2)]))
    with pytest.raises(BadRequestError) as err:
        run(inventory.reserve_stock(db, [line(pid=5, qty=2)]))
    assert "fully booked" in str(getattr(err.value, "detail", err.value))
    assert db.tables["product_daily_sales"][0]["quantity"] == 2
    assert db.tables["stock_movements"] == []          # nothing is counted, so no stock history


def test_release_for_order_gives_stock_back_once():
    db = tee_shop()
    sku = db.sku(1, [10, 12])
    db.tables["orders"].append({"id": 50, "order_code": "ORD-1", "merchant_id": 3})
    db.tables["order_items"].append({"id": 1, "order_id": 50, "product_id": 1, "quantity": 2, "sku_id": sku["id"],
                                     "selected_variants": line(options=(10, 12))["selected_variants"]})
    run(inventory.reserve_stock(db, [line(qty=2, options=(10, 12), sku=sku["id"])], order_ref="ORD-1"))
    assert sku["stock"] == 0
    run(inventory.release_for_order(db, 50))
    run(inventory.release_for_order(db, 50))            # a double cancel
    assert sku["stock"] == 2
    assert [c for c in db.rpc_calls if c[0] == "release_stock"][0][1]["p_order_id"] == 50


def test_attach_order_links_the_history():
    db = tee_shop()
    run(inventory.reserve_stock(db, [line(qty=1, options=(10, 12))], order_ref="ORD-9"))
    run(inventory.attach_order(db, "ORD-9", 77))
    assert db.tables["stock_movements"][0]["order_id"] == 77


def test_attach_order_never_raises_and_is_quiet_before_043():
    run(inventory.attach_order(V2Db(version="none"), "ORD-9", 77))
    run(inventory.attach_order(V2Db(), None, 77))


def test_falls_back_to_the_026_functions_when_043_is_missing():
    db = V2Db(version="026")
    db.add_product(1, "Mug", stock=5)
    db.add_sku(1, [], 5)
    run(inventory.reserve_stock(db, [line(qty=2)], order_ref="ORD-1"))
    names = [(n, sorted(p)) for n, p in db.rpc_calls]
    assert names == [("reserve_stock", ["p_items", "p_order_ref"]), ("reserve_stock", ["p_items"])]


def test_without_any_stock_function_the_old_read_and_write_still_works(caplog):
    db = V2Db(version="none")
    db.add_product(1, "Mug", stock=5)
    with caplog.at_level(logging.ERROR):
        run(inventory.reserve_stock(db, [line(qty=2)]))
        run(inventory.release_stock(db, [line(qty=1)]))
    assert db.row("products", 1)["stock"] == 4 and "Migration 026" in caplog.text


def test_release_never_raises():
    class Broken(V2Db):
        async def rpc(self, name, params):
            raise pg_error("boom", "XX000", 500)
    run(inventory.release_stock(Broken(), [line()]))


def test_readiness_is_remembered_once_found_and_rechecked_when_missing(monkeypatch):
    missing, there = V2Db(version="none"), V2Db()
    assert run(inventory.sku_ready(missing)) is False
    assert run(inventory.sku_ready(there)) is False            # still inside the one-minute window: not asked again
    inventory.reset_ready_cache()
    assert run(inventory.sku_ready(there)) is True
    assert run(inventory.sku_ready(missing)) is True           # found once = remembered


# ═══════════════════════════════════════════════════════════════
#  Cart
# ═══════════════════════════════════════════════════════════════

@pytest.fixture
def cart_env(monkeypatch):
    state = {"db": None}

    @asynccontextmanager
    async def service_role():
        yield state["db"]

    async def db_user(db, user):
        return dict(DB_USER)

    async def visible(db):
        return [3]

    async def noop(*a, **k):
        return None

    monkeypatch.setattr(SupabaseClient, "service_role", staticmethod(service_role))
    monkeypatch.setattr(cart_route, "_get_db_user", db_user)
    monkeypatch.setattr(cart_route.shop_setup, "visible_shop_ids", visible)
    monkeypatch.setattr(cart_route.activity, "record", noop)
    return state


def add(env, db, product_id, qty, *picks):
    env["db"] = db
    return run(cart_route.add_to_cart(CartItemAdd(product_id=product_id, quantity=qty, selected_variants=list(picks)), user=USER))


def message(err):
    return str(getattr(err.value, "detail", err.value))


def test_cart_checks_the_stock_of_the_combination(cart_env):
    db = tee_shop()
    add(cart_env, db, 1, 2, M, PINK)
    line_ = db.tables["cart_items"][0]
    assert line_["sku_id"] == db.sku(1, [10, 12])["id"] and line_["quantity"] == 2


def test_cart_says_how_many_are_left_for_that_combination(cart_env):
    db = tee_shop()
    with pytest.raises(BadRequestError) as err:
        add(cart_env, db, 1, 3, M, PINK)
    assert message(err) == 'Only 2 left of "Tee" (M · Pink)'


def test_a_sold_out_combination_says_so_even_if_the_product_has_stock(cart_env):
    db = tee_shop()                                    # the product total is 7, but L Pink is 0
    with pytest.raises(BadRequestError) as err:
        add(cart_env, db, 1, 1, L, PINK)
    assert message(err) == '"Tee" (L · Pink) is sold out'


def test_every_variant_group_needs_a_pick(cart_env):
    db = tee_shop()
    with pytest.raises(BadRequestError) as err:
        add(cart_env, db, 1, 1, M)
    assert message(err) == "Choose Colour"


def test_a_paused_option_cannot_be_added(cart_env):
    db = tee_shop()
    db.row("product_variant_options", 12)["status"] = "paused"
    with pytest.raises(BadRequestError) as err:
        add(cart_env, db, 1, 1, M, PINK)
    assert "isn't available" in message(err)


def test_an_option_of_another_product_is_refused(cart_env):
    db = tee_shop()
    db.add_product(2, "Mug")
    db.add_group(200, 2, "Size", [(20, "Big")])
    with pytest.raises(BadRequestError):
        add(cart_env, db, 1, 1, M, PINK, sv(20, 200, "Size", "Big"))


def test_a_choice_changes_the_price_but_not_the_stock_check(cart_env):
    db = tee_shop()
    add(cart_env, db, 1, 1, M, PINK, WRAP)
    row = db.tables["cart_items"][0]
    assert row["unit_price"] == 11.0 and row["sku_id"] == db.sku(1, [10, 12])["id"]


def test_the_same_selection_is_one_line_and_the_total_is_rechecked(cart_env):
    db = tee_shop()
    add(cart_env, db, 1, 1, M, PINK)
    add(cart_env, db, 1, 1, M, PINK)
    assert len(db.tables["cart_items"]) == 1 and db.tables["cart_items"][0]["quantity"] == 2
    with pytest.raises(BadRequestError):
        add(cart_env, db, 1, 1, M, PINK)               # 3 > 2 left
    add(cart_env, db, 1, 1, M, PINK, WRAP)             # same SKU but a different choice = another line
    assert len(db.tables["cart_items"]) == 2


def test_made_to_order_has_no_sku_and_respects_the_daily_limit_and_the_switch(cart_env):
    db = V2Db()
    db.add_product(5, "Cake", mode="made_to_order", daily_limit=2)
    add(cart_env, db, 5, 2)
    assert "sku_id" not in db.tables["cart_items"][0]
    with pytest.raises(BadRequestError) as err:
        add(cart_env, db, 5, 3)
    assert "at most 2" in message(err)
    db.row("products", 5)["sold_out_until"] = TODAY
    with pytest.raises(BadRequestError) as err:
        add(cart_env, db, 5, 1)
    assert "sold out today" in message(err)


def test_the_old_cart_check_is_used_before_043(cart_env):
    db = V2Db(version="none")
    db.add_product(1, "Tee", stock=0)
    db.add_group(100, 1, "Size", [(10, "M")])
    db.row("product_variant_options", 10)["stock_adjust"] = 1
    add(cart_env, db, 1, 1, M)
    with pytest.raises(BadRequestError) as err:
        add(cart_env, db, 1, 1, M)
    assert message(err) == "Only 1 of M in stock"


# ═══════════════════════════════════════════════════════════════
#  Placing and cancelling an order
# ═══════════════════════════════════════════════════════════════

@pytest.fixture
def shop(monkeypatch):
    import app.services.loyalty as loyalty
    import bot.notifications as notifications
    state = {"db": None, "items": []}

    @asynccontextmanager
    async def service_role():
        yield state["db"]

    async def noop(*a, **k):
        return None

    async def priced(db, user_id, merchant_id, promo_code, delivery_type="delivery", dest=None):
        total = Decimal("22.00")
        return {"cart": {"id": 7}, "items": state["items"], "promo": None, "promo_error": None, "promo_auto": False,
                "subtotal": total, "discount": Decimal("0"), "delivery_fee": Decimal("0"), "total": total,
                "distance_km": None, "discount_funded_by": None, "shop_open": True, "min_order": None}

    async def db_user(db, user):
        return dict(DB_USER)

    monkeypatch.setattr(SupabaseClient, "service_role", staticmethod(service_role))
    monkeypatch.setattr(order_route, "_get_db_user", db_user)
    monkeypatch.setattr(order_route, "_price_cart", priced)
    for mod, name in [(order_route.settlement, "on_order_status_changed"), (order_route.settlement, "record_order_earning"),
                      (notifications, "send_order_placed_to_customer"), (notifications, "send_order_placed_to_merchant_group"),
                      (order_route.notify, "order_placed"), (order_route.notify, "order_status_changed"),
                      (order_route.order_group, "post_new"), (order_route.order_group, "sync"),
                      (order_route.refunds, "request"), (order_route.activity, "record")]:
        monkeypatch.setattr(mod, name, noop)
    return state


BODY = {"merchant_id": 3, "delivery_address": "Pickup at shop", "delivery_type": "pickup", "payment_method": "cod"}


def place(shop_state):
    return order_route.place_order(dict(BODY), user=USER)


def v2_order_db():
    db = tee_shop()
    db.tables["merchants"].append({"id": 3, "name": "Shop", "telegram_group_id": None, "default_lead_time_minutes": None})
    db.tables["cart"].append({"id": 7})
    db.tables["cart_items"].append({"id": 1, "cart_id": 7})
    return db


def test_an_order_takes_the_skus_stock_and_records_the_sku_on_the_line(shop):
    shop["db"] = db = v2_order_db()
    sku = db.sku(1, [10, 12])
    shop["items"] = [{**line(qty=2, options=(10, 12, 14)), "sku_id": sku["id"], "unit_price": 11.0, "id": 1}]
    result = run(place(shop))["data"]
    assert sku["stock"] == 0
    item = db.tables["order_items"][0]
    assert item["sku_id"] == sku["id"] and item["product_sku"] == sku["sku_code"]
    assert item["lead_time_minutes"] == 0
    sale = db.tables["stock_movements"][0]
    assert sale["reason"] == "sale" and sale["order_id"] == result["order_id"]       # linked to the order
    assert db.events.index("rpc:reserve_stock") < db.events.index("insert:orders")


def test_an_old_cart_line_without_a_sku_still_checks_out_and_finds_its_sku(shop):
    shop["db"] = db = v2_order_db()
    shop["items"] = [{**line(qty=1, options=(11, 13)), "id": 1}]                      # no sku_id: added before 043
    run(place(shop))
    assert db.tables["order_items"][0]["sku_id"] == db.sku(1, [11, 13])["id"]
    assert db.sku(1, [11, 13])["stock"] == 4


def test_the_order_is_ready_after_its_longest_line(shop):
    shop["db"] = db = v2_order_db()
    db.row("products", 1)["lead_time_minutes"] = 60
    db.row("product_variant_options", 14)["lead_time_minutes"] = 1440                 # "custom design": +24 h
    shop["items"] = [{**line(qty=1, options=(10, 12, 14)), "id": 1}]
    run(place(shop))
    order = db.tables["orders"][0]
    assert order["earliest_ready_at"]
    assert db.tables["order_items"][0]["lead_time_minutes"] == 60 + 1440


def test_the_shops_default_lead_time_applies_when_the_product_has_none(shop):
    shop["db"] = db = v2_order_db()
    db.tables["merchants"][0]["default_lead_time_minutes"] = 120
    shop["items"] = [{**line(qty=1, options=(10, 12)), "id": 1}]
    run(place(shop))
    assert db.tables["order_items"][0]["lead_time_minutes"] == 120 and db.tables["orders"][0]["earliest_ready_at"]


def test_no_lead_time_leaves_the_ready_time_empty(shop):
    shop["db"] = db = v2_order_db()
    shop["items"] = [{**line(qty=1, options=(10, 12)), "id": 1}]
    run(place(shop))
    assert "earliest_ready_at" not in db.tables["orders"][0]


def test_a_sold_out_combination_stops_the_order(shop):
    shop["db"] = db = v2_order_db()
    shop["items"] = [{**line(qty=3, options=(10, 12)), "id": 1}]
    with pytest.raises(BadRequestError):
        run(place(shop))
    assert db.tables["orders"] == [] and db.sku(1, [10, 12])["stock"] == 2


def test_two_customers_race_for_the_last_unit_of_one_sku(shop):
    shop["db"] = db = v2_order_db()
    db.sku(1, [10, 12])["stock"] = 1
    shop["items"] = [{**line(qty=1, options=(10, 12)), "id": 1}]

    async def go():
        return await asyncio.gather(place(shop), place(shop), return_exceptions=True)

    results = run(go())
    assert sum(isinstance(r, dict) for r in results) == 1 and sum(isinstance(r, BadRequestError) for r in results) == 1
    assert db.sku(1, [10, 12])["stock"] == 0 and len(db.tables["orders"]) == 1


def test_a_made_to_order_order_counts_toward_the_day_and_has_no_sku(shop):
    shop["db"] = db = v2_order_db()
    db.add_product(5, "Cake", mode="made_to_order", daily_limit=2)
    shop["items"] = [{**line(pid=5, qty=2), "id": 1}]
    run(place(shop))
    assert "sku_id" not in db.tables["order_items"][0]
    assert db.tables["product_daily_sales"][0]["quantity"] == 2
    with pytest.raises(BadRequestError):
        run(place(shop))                                                              # fully booked


def test_cancelling_gives_the_stock_back_once_and_frees_the_made_to_order_slot(shop):
    shop["db"] = db = v2_order_db()
    db.add_product(5, "Cake", mode="made_to_order", daily_limit=2)
    sku = db.sku(1, [10, 12])
    shop["items"] = [{**line(qty=2, options=(10, 12)), "sku_id": sku["id"], "id": 1}, {**line(pid=5, qty=1), "id": 2}]
    order_id = run(place(shop))["data"]["order_id"]
    assert sku["stock"] == 0 and db.tables["product_daily_sales"][0]["quantity"] == 1

    async def twice():
        return await asyncio.gather(order_route.cancel_order(order_id, user=USER), order_route.cancel_order(order_id, user=USER),
                                    return_exceptions=True)
    results = run(twice())
    assert sum(isinstance(r, dict) for r in results) == 1
    assert sku["stock"] == 2 and db.tables["product_daily_sales"][0]["quantity"] == 0
    assert len([m for m in db.tables["stock_movements"] if m["reason"] == "order_cancelled"]) == 1


# ═══════════════════════════════════════════════════════════════
#  Option groups
# ═══════════════════════════════════════════════════════════════

def opt(label, id=None, **kw):
    return VariantOptionCreate(label=label, id=id, **kw)


def grp(name, options, *, id=None, kind="variant", sort=0, **kw):
    return VariantGroupCreate(group_name=name, id=id, kind=kind, sort_order=sort, options=options, **kw)


def test_the_limits_are_explained_in_plain_words():
    four = [grp(f"G{i}", [opt("a")]) for i in range(4)]
    with pytest.raises(BadRequestError) as err:
        option_groups.validate(four, "stocked")
    assert "at most 3 variant groups" in message(err)
    with pytest.raises(BadRequestError) as err:
        option_groups.validate([grp("A", [opt(f"a{i}") for i in range(31)])], "stocked")
    assert "limit 30" in message(err)
    with pytest.raises(BadRequestError) as err:        # 10 x 10 x 2 = 200
        option_groups.validate([grp("A", [opt(f"a{i}") for i in range(10)]), grp("B", [opt(f"b{i}") for i in range(10)]),
                                grp("C", [opt("c1"), opt("c2")])], "stocked")
    assert "200 combinations (limit 100)" in message(err)


def test_exactly_100_combinations_is_allowed_and_choices_do_not_count():
    groups = [grp("A", [opt(f"a{i}") for i in range(10)]), grp("B", [opt(f"b{i}") for i in range(10)]),
              grp("C", [opt("c1")]), grp("Toppings", [opt(f"t{i}") for i in range(30)], kind="choice", selection="multi", required=False)]
    option_groups.validate(groups, "stocked")
    assert option_groups.combinations(groups) == 100


def test_other_rules():
    for groups, mode, text in [
        ([grp("A", [opt("x")]), grp("a", [opt("y")])], "stocked", "same name"),
        ([grp("A", [opt("x"), opt("X")])], "stocked", "same option twice"),
        ([grp("A", [])], "stocked", "at least one option"),
        ([grp("A", [opt("x")])], "made_to_order", "made-to-order product has choices"),
        ([grp("A", [opt("x")], selection="multi")], "stocked", "pick exactly one"),
    ]:
        with pytest.raises(BadRequestError) as err:
            option_groups.validate(groups, mode)
        assert text in message(err)
    option_groups.validate([grp("Message", [], kind="choice", selection="text", max_length=40, required=False)], "made_to_order")


def test_saving_again_with_ids_keeps_the_options_and_their_skus():
    db = tee_shop()
    sku = db.sku(1, [10, 12])
    groups = [grp("Size", [opt("Medium", 10), opt("L", 11)], id=100, sort=0),            # M renamed
              grp("Colour", [opt("Pink", 12, price_adjust=2), opt("Blue", 13)], id=101, sort=1),
              grp("Gift wrap", [opt("Yes", 14)], id=102, kind="choice", sort=2)]
    result = run(option_groups.save(db, 1, groups))
    assert db.row("product_variant_options", 10)["label"] == "Medium"
    assert db.sku(1, [10, 12]) is sku and sku["stock"] == 2                              # same SKU, same stock
    assert result["options_deleted"] == 0 and result["skus_created"] == 0
    assert not [c for c in db.rpc_calls if c[0] == "retire_option"]


def test_deleting_an_option_with_stock_needs_a_write_off():
    db = tee_shop()
    groups = [grp("Size", [opt("M", 10), opt("L", 11)], id=100), grp("Colour", [opt("Blue", 13)], id=101, sort=1),
              grp("Gift wrap", [opt("Yes", 14)], id=102, kind="choice", sort=2)]            # Pink removed (M Pink has 2)
    with pytest.raises(BadRequestError) as err:
        run(option_groups.save(db, 1, groups))
    assert 'still has 2 in stock' in message(err)
    assert db.sku(1, [10, 12])["stock"] == 2                                              # nothing changed
    result = run(option_groups.save(db, 1, groups, write_off_stock=True))
    assert result["options_deleted"] == 1
    assert db.tables["product_skus"][0]["status"] == "retired"
    assert any(m["reason"] == "closing_balance" and m["change"] == -2 for m in db.tables["stock_movements"])


def test_adding_an_option_creates_skus_at_zero_and_a_readded_name_is_a_new_option():
    db = tee_shop()
    groups = [grp("Size", [opt("M", 10), opt("L", 11), opt("XL")], id=100), grp("Colour", [opt("Pink", 12), opt("Blue", 13)], id=101, sort=1),
              grp("Gift wrap", [opt("Yes", 14)], id=102, kind="choice", sort=2)]
    result = run(option_groups.save(db, 1, groups))
    assert result["skus_created"] == 2
    new = [o for o in db.tables["product_variant_options"] if o["label"] == "XL"][0]
    assert new["id"] not in (10, 11, 12, 13, 14) and db.sku(1, [new["id"], 12])["stock"] == 0


def test_an_option_group_of_another_product_is_refused():
    db = tee_shop()
    db.add_product(2, "Mug")
    db.add_group(200, 2, "Size", [(20, "Big")])
    with pytest.raises(BadRequestError):
        run(option_groups.save(db, 1, [grp("Size", [opt("Big", 20)], id=200)]))


def test_changing_a_group_from_variant_to_choice_replaces_it():
    db = tee_shop()
    for s in db.tables["product_skus"]:
        s["stock"] = 0
    groups = [grp("Size", [opt("M", 10), opt("L", 11)], id=100), grp("Colour", [opt("Pink", 12), opt("Blue", 13)], id=101, kind="choice", sort=1),
              grp("Gift wrap", [opt("Yes", 14)], id=102, kind="choice", sort=2)]
    result = run(option_groups.save(db, 1, groups))
    assert result["groups_removed"] == 1 and result["groups_added"] == 1
    live = [s for s in db.tables["product_skus"] if s["status"] != "retired"]
    assert {s["option_key"] for s in live} == {"10", "11"}                                 # SKUs follow the size only


# ═══════════════════════════════════════════════════════════════
#  Dashboard stock endpoints
# ═══════════════════════════════════════════════════════════════

@pytest.fixture
def dash(monkeypatch):
    state = {"db": None}

    @asynccontextmanager
    async def service_role():
        yield state["db"]

    async def noop(*a, **k):
        return None

    monkeypatch.setattr(SupabaseClient, "service_role", staticmethod(service_role))
    monkeypatch.setattr(inventory_route.audit, "record", noop)
    db = tee_shop()
    db.tables["merchants"].append({"id": 3, "default_lead_time_minutes": 30})
    state["db"] = db
    return state


def test_the_stock_view_lists_every_combination_with_its_name(dash):
    out = run(inventory_route.get_stock(1, user=OWNER))
    assert out["stock_mode"] == "stocked" and out["combinations"] == 4
    labels = {s["label"]: s["stock"] for s in out["skus"]}
    assert labels["M · Pink"] == 2 and labels["L · Blue"] == 5 and out["shop_default_lead_time_minutes"] == 30


def test_another_shop_cannot_touch_the_stock(dash):
    from app.core.exceptions import ForbiddenError
    stranger = TokenClaims(sub="8", role=Role.MERCHANT_ADMIN, merchant_id=99)
    with pytest.raises(ForbiddenError):
        run(inventory_route.get_stock(1, user=stranger))


def test_restocking_needs_a_reason_and_is_written_to_the_history(dash):
    db = dash["db"]
    sku = db.sku(1, [10, 12])
    out = run(inventory_route.adjust_sku_stock(1, sku["id"], inventory_route.StockAdjust(change=10, reason="restock", note="delivery"), user=OWNER))
    assert out["stock"] == 12 and sku["stock"] == 12
    last = db.tables["stock_movements"][-1]
    assert last["reason"] == "restock" and last["change"] == 10 and last["note"] == "delivery"
    with pytest.raises(Exception):
        inventory_route.StockAdjust(change=1, new_count=5, reason="restock")             # one of the two, not both
    with pytest.raises(Exception):
        inventory_route.StockAdjust(change=1, reason="because")                           # a listed reason only


def test_stock_cannot_go_below_zero(dash):
    sku = dash["db"].sku(1, [10, 12])
    with pytest.raises(BadRequestError) as err:
        run(inventory_route.adjust_sku_stock(1, sku["id"], inventory_route.StockAdjust(change=-5, reason="lost"), user=OWNER))
    assert "below 0" in message(err) and sku["stock"] == 2


def test_stopping_the_count_needs_confirmation_when_stock_would_be_written_off(dash):
    db = dash["db"]
    with pytest.raises(BadRequestError) as err:
        run(inventory_route.update_stock_settings(1, inventory_route.StockSettings(stock_mode="made_to_order"), user=OWNER))
    assert "7 in stock would be written off" in message(err)
    run(inventory_route.update_stock_settings(1, inventory_route.StockSettings(stock_mode="made_to_order", confirm_write_off=True), user=OWNER))
    assert db.row("products", 1)["stock_mode"] == "made_to_order"
    assert all(s["status"] == "retired" for s in db.tables["product_skus"])
    assert {g["kind"] for g in db.tables["product_variants"]} == {"choice"}              # variants became choices
    assert sum(-m["change"] for m in db.tables["stock_movements"] if m["reason"] == "closing_balance") == 7


def test_sold_out_today_and_a_daily_limit_for_made_to_order(dash):
    db = dash["db"]
    db.add_product(5, "Cake", mode="made_to_order")
    run(inventory_route.update_stock_settings(5, inventory_route.StockSettings(daily_limit=20, sold_out_today=True), user=OWNER))
    cake = db.row("products", 5)
    assert cake["daily_limit"] == 20 and cake["sold_out_until"] == inventory.cambodia_today()
    run(inventory_route.update_stock_settings(5, inventory_route.StockSettings(sold_out_today=False, clear_daily_limit=True), user=OWNER))
    assert cake["sold_out_until"] is None and cake["daily_limit"] is None
    with pytest.raises(BadRequestError):                                                  # a limit makes no sense when stock is counted
        run(inventory_route.update_stock_settings(1, inventory_route.StockSettings(daily_limit=5), user=OWNER))


def test_the_sku_code_cannot_repeat_a_code_of_the_shop(dash):
    db = dash["db"]
    a, b = db.sku(1, [10, 12]), db.sku(1, [11, 13])
    with pytest.raises(BadRequestError) as err:
        run(inventory_route.update_sku(1, a["id"], inventory_route.SkuUpdate(sku_code=b["sku_code"]), user=OWNER))
    assert "never reused" in message(err)
    run(inventory_route.update_sku(1, a["id"], inventory_route.SkuUpdate(sku_code="tee m pink", status="paused"), user=OWNER))
    assert a["sku_code"] == "TEE-M-PINK" and a["status"] == "paused"


def test_stock_history_is_newest_first_with_the_order_code(dash):
    db = dash["db"]
    db.tables["orders"].append({"id": 50, "order_code": "ORD-50", "merchant_id": 3})
    sku = db.sku(1, [10, 12])
    db.tables["stock_movements"] += [
        {"id": 1, "sku_id": sku["id"], "product_id": 1, "change": 2, "stock_after": 2, "reason": "opening_balance", "order_id": None, "created_at": "2026-12-01"},
        {"id": 2, "sku_id": sku["id"], "product_id": 1, "change": -1, "stock_after": 1, "reason": "sale", "order_id": 50, "created_at": "2026-12-02"},
    ]
    out = run(inventory_route.stock_history(1, sku_id=None, limit=50, offset=0, user=OWNER))
    assert [r["id"] for r in out["items"]] == [2, 1] and out["items"][0]["order_code"] == "ORD-50"


def test_the_dashboard_says_so_before_043_is_applied(dash):
    from app.core.exceptions import BadRequestError as Bad
    dash["db"] = V2Db(version="none")
    with pytest.raises(Bad) as err:
        run(inventory_route.get_stock(1, user=OWNER))
    assert "migration 043" in message(err)


# ═══════════════════════════════════════════════════════════════
#  The bot no longer places orders in the chat
# ═══════════════════════════════════════════════════════════════

def test_the_bots_in_chat_checkout_is_retired(monkeypatch):
    from bot.handlers import cart as bot_cart

    sent, writes = [], []

    async def sb_get_one(*a, **k):
        return {"id": 1}

    async def forbidden(*a, **k):
        writes.append(a)
        raise AssertionError("the bot must not write orders or stock")

    class Query:
        data = "confirm_cod"
        async def answer(self, *a, **k): pass
        async def edit_message_text(self, text, **k): sent.append((text, k))

    update = SimpleNamespace(callback_query=Query(), effective_user=SimpleNamespace(id=111), effective_message=None)
    monkeypatch.setattr(bot_cart, "sb_get_one", sb_get_one)
    for name in ("sb_post", "sb_patch", "sb_delete"):
        monkeypatch.setattr(bot_cart, name, forbidden)
    import bot.handlers.start as start
    monkeypatch.setattr(start, "_make_user_token", lambda uid, tid: "TOKEN")

    for handler in (bot_cart.confirm_order_cod, bot_cart.checkout_start, bot_cart.add_to_cart, bot_cart.confirm_address, bot_cart.new_address):
        run(handler(update, SimpleNamespace(user_data={})))
    assert writes == [] and len(sent) == 5
    button = sent[0][1]["reply_markup"].inline_keyboard[0][0]
    assert button.text == "Open the shop" and "/shop/cart" in (button.url or button.web_app.url)
    assert run(bot_cart.handle_checkout_text(update, SimpleNamespace(user_data={"checkout_state": "waiting_address"}))) is None


def test_codes_are_refreshed_by_the_system_after_options_are_saved():
    db = tee_shop()
    groups = [grp("Size", [opt("Medium", 10), opt("L", 11)], id=100), grp("Colour", [opt("Pink", 12), opt("Blue", 13)], id=101, sort=1),
              grp("Gift wrap", [opt("Yes", 14)], id=102, kind="choice", sort=2)]
    run(option_groups.save(db, 1, groups))
    assert ("regenerate_sku_codes", {"p_product_id": 1}) in db.rpc_calls



# ═══════════════════════════════════════════════════════════════
#  Reserved quantity, shipping, low-stock alerts (available / reserved split)
# ═══════════════════════════════════════════════════════════════

def reserved(db, options=(10, 12)):
    return db.sku(1, list(options))["reserved_quantity"]


def test_checkout_moves_stock_from_available_to_reserved():
    db = tee_shop()
    sku = db.sku(1, [10, 12])
    run(inventory.reserve_stock(db, [line(qty=2, options=(10, 12))], order_ref="ORD-1"))
    assert (sku["stock"], sku["reserved_quantity"]) == (0, 2)


def test_only_the_available_quantity_can_be_sold_while_others_are_reserved():
    db = tee_shop()
    run(inventory.reserve_stock(db, [line(qty=2, options=(10, 12))]))           # all of M Pink is now reserved
    with pytest.raises(BadRequestError):
        run(inventory.reserve_stock(db, [line(qty=1, options=(10, 12))]))
    assert reserved(db) == 2


def test_concurrent_checkouts_never_reserve_more_than_exists():
    db = tee_shop()
    db.sku(1, [10, 12])["stock"] = 3

    async def go():
        return await asyncio.gather(*(inventory.reserve_stock(db, [line(qty=1, options=(10, 12))]) for _ in range(10)),
                                    return_exceptions=True)

    results = run(go())
    sku = db.sku(1, [10, 12])
    assert sum(r is None for r in results) == 3 and sum(isinstance(r, BadRequestError) for r in results) == 7
    assert (sku["stock"], sku["reserved_quantity"]) == (0, 3)                    # nothing oversold, nothing lost


def order_with_items(db, order_id, qty, options=(10, 12), status="pending"):
    sku = db.sku(1, list(options))
    db.tables["orders"].append({"id": order_id, "order_code": f"ORD-{order_id}", "merchant_id": 3, "user_id": 1, "status": status,
                                "payment_method": "cod", "payment_status": "pending"})
    db.tables["order_items"].append({"id": order_id, "order_id": order_id, "product_id": 1, "quantity": qty, "sku_id": sku["id"],
                                     "selected_variants": line(options=options)["selected_variants"]})


@pytest.fixture
def lifecycle(monkeypatch):
    """change_status wired to a V2Db with every outside effect stubbed."""
    from app.services import coupons, loyalty, notify, order_status, refunds, settlement

    async def noop(*a, **k):
        return None

    for mod, name in [(settlement, "on_order_status_changed"), (coupons, "release_for_order"), (loyalty, "on_order_cancelled"),
                      (loyalty, "on_order_delivered"), (notify, "order_status_changed"), (refunds, "request")]:
        monkeypatch.setattr(mod, name, noop)
    from app.services import deliveries
    monkeypatch.setattr(deliveries, "order_cancelled", noop)
    monkeypatch.setattr(deliveries, "order_delivered", noop)
    return order_status


def move(order_status, db, order_id, status, new_status):
    run(order_status.change_status(db, {"id": order_id, "status": status}, new_status, actor_type="owner", actor_id="9"))


def test_shipping_releases_the_reserved_quantity_and_keeps_available(lifecycle):
    db = tee_shop()
    run(inventory.reserve_stock(db, [line(qty=2, options=(10, 12))], order_ref="ORD-7"))
    order_with_items(db, 7, 2, status="processing")
    run(inventory.attach_order(db, "ORD-7", 7))
    sku = db.sku(1, [10, 12])
    assert (sku["stock"], sku["reserved_quantity"]) == (0, 2)
    move(lifecycle, db, 7, "processing", "shipped")
    assert (sku["stock"], sku["reserved_quantity"]) == (0, 0)
    fulfilled = [m for m in db.tables["stock_movements"] if m["reason"] == "order_fulfilled"]
    assert len(fulfilled) == 1 and fulfilled[0]["change"] == 0 and fulfilled[0]["reserved_change"] == -2
    move(lifecycle, db, 7, "shipped", "delivered")                       # delivered after shipped: not counted twice
    assert len([m for m in db.tables["stock_movements"] if m["reason"] == "order_fulfilled"]) == 1


def test_cancelling_before_shipping_restores_available(lifecycle):
    db = tee_shop()
    run(inventory.reserve_stock(db, [line(qty=2, options=(10, 12))], order_ref="ORD-8"))
    order_with_items(db, 8, 2, status="processing")
    sku = db.sku(1, [10, 12])
    move(lifecycle, db, 8, "processing", "cancelled")
    assert (sku["stock"], sku["reserved_quantity"]) == (2, 0)
    cancelled = [m for m in db.tables["stock_movements"] if m["reason"] == "order_cancelled"]
    assert len(cancelled) == 1 and cancelled[0]["change"] == 2 and cancelled[0]["reserved_change"] == -2


def test_cancelling_after_shipping_restocks_available_only(lifecycle):
    db = tee_shop()
    run(inventory.reserve_stock(db, [line(qty=2, options=(10, 12))], order_ref="ORD-9"))
    order_with_items(db, 9, 2, status="processing")
    sku = db.sku(1, [10, 12])
    move(lifecycle, db, 9, "processing", "shipped")
    run(inventory.release_for_order(db, 9))                              # a return / late cancel
    assert (sku["stock"], sku["reserved_quantity"]) == (2, 0)            # reserved is not released a second time
    run(inventory.release_for_order(db, 9))
    assert sku["stock"] == 2


def test_orders_from_before_043_can_ship_and_cancel_without_going_negative(lifecycle):
    db = tee_shop()                                                      # nothing was ever reserved for this order
    order_with_items(db, 10, 1, status="processing")
    sku = db.sku(1, [10, 12])
    move(lifecycle, db, 10, "processing", "shipped")
    assert sku["reserved_quantity"] == 0
    run(inventory.release_for_order(db, 10))
    assert sku["reserved_quantity"] == 0 and sku["stock"] == 3


def test_fulfilling_never_breaks_a_status_change(lifecycle):
    class Broken(V2Db):
        async def rpc(self, name, params):
            if name == "fulfill_stock":
                raise pg_error("boom", "XX000", 500)
            return await super().rpc(name, params)
    db = Broken()
    db.add_product(1, "Tee")
    db.tables["orders"].append({"id": 11, "order_code": "ORD-11", "merchant_id": 3, "user_id": 1, "status": "processing",
                                "payment_method": "cod", "payment_status": "pending"})
    db.tables["order_items"].append({"id": 1, "order_id": 11, "product_id": 1, "quantity": 1, "selected_variants": None})
    move(lifecycle, db, 11, "processing", "shipped")                     # no exception
    assert db.tables["orders"][0]["status"] == "shipped"


def test_before_043_shipping_does_nothing_to_stock(lifecycle):
    db = V2Db(version="none")
    db.tables["orders"].append({"id": 12, "order_code": "ORD-12", "merchant_id": 3, "user_id": 1, "status": "processing",
                                "payment_method": "cod", "payment_status": "pending"})
    move(lifecycle, db, 12, "processing", "shipped")
    assert db.tables["orders"][0]["status"] == "shipped"


# ── low-stock alerts ──────────────────────────────────────────────

@pytest.fixture
def alerts(monkeypatch):
    from app.services import low_stock, notify
    sent = {"inbox": [], "telegram": []}

    async def inbox(db, merchant_id, kind, title, body, **kw):
        sent["inbox"].append((merchant_id, kind, title, body, kw.get("dedupe_key")))
        return True

    async def telegram(chat_id, *, shop_name, rows):
        sent["telegram"].append((chat_id, shop_name, rows))
        return True

    import bot.notifications as bot_notifications
    monkeypatch.setattr(notify, "notify_merchant", inbox)
    monkeypatch.setattr(bot_notifications, "send_low_stock_to_merchant_group", telegram)
    sent["module"] = low_stock
    return sent


def low_db(stock, **sku_extra):
    db = tee_shop()
    db.tables["merchants"].append({"id": 3, "name": "Bloom", "telegram_group_id": -100123})
    db.row("products", 1)["low_stock_threshold"] = 5
    sku = db.sku(1, [10, 12])
    sku["stock"] = stock
    sku.update(sku_extra)
    return db


def sell(db, qty, alerts_):
    items = [{**line(qty=qty, options=(10, 12)), "id": 1}]
    run(inventory.reserve_stock(db, items, order_ref="ORD-L"))
    return run(alerts_["module"].after_sale(db, items, merchant_id=3, order_ref="ORD-L"))


def test_a_sale_that_crosses_the_warning_level_alerts_the_shop_inbox_and_telegram(alerts):
    db = low_db(7)                                                      # level 5
    crossed = sell(db, 3, alerts)                                       # 7 -> 4
    assert [(c["name"], c["label"], c["left"]) for c in crossed] == [("Tee", "M · Pink", 4)]
    assert alerts["inbox"] == [(3, "low_stock", "Low stock", "Tee (M · Pink): 4 left", "low_stock:ORD-L")]
    assert alerts["telegram"][0][0] == -100123 and alerts["telegram"][0][2][0]["left"] == 4


def test_an_item_that_was_already_low_does_not_alert_again(alerts):
    db = low_db(4)
    assert sell(db, 1, alerts) == [] and alerts["inbox"] == [] and alerts["telegram"] == []


def test_selling_out_says_sold_out(alerts):
    db = low_db(2)
    crossed = sell(db, 2, alerts)
    assert crossed[0]["left"] == 0 and alerts["inbox"][0][2] == "Sold out" and "sold out" in alerts["inbox"][0][3]


def test_a_sale_that_stays_above_the_level_is_silent(alerts):
    db = low_db(20)
    assert sell(db, 2, alerts) == [] and alerts["inbox"] == []


def test_the_items_own_threshold_overrides_the_products(alerts):
    db = low_db(12, low_stock_threshold=10)                             # this item warns at 10
    crossed = sell(db, 3, alerts)                                       # 12 -> 9
    assert crossed and crossed[0]["threshold"] == 10


def test_a_threshold_of_zero_switches_the_warning_off(alerts):
    db = low_db(3, low_stock_threshold=0)
    assert sell(db, 3, alerts) == [] and alerts["inbox"] == []


def test_made_to_order_products_are_never_low(alerts):
    db = V2Db()
    db.add_product(5, "Cake", mode="made_to_order")
    items = [{**line(pid=5, qty=1), "id": 1}]
    run(inventory.reserve_stock(db, items))
    assert run(alerts["module"].after_sale(db, items, merchant_id=3)) == [] and alerts["inbox"] == []


def test_a_failing_alert_never_breaks_the_order(alerts, monkeypatch):
    from app.services import notify

    async def boom(*a, **k):
        raise RuntimeError("telegram down")

    monkeypatch.setattr(notify, "notify_merchant", boom)
    db = low_db(7)
    sell(db, 3, alerts)                                                 # no exception


def test_placing_an_order_that_pushes_stock_low_alerts_the_shop(shop, alerts):
    shop["db"] = db = v2_order_db()
    db.tables["merchants"][0]["telegram_group_id"] = -100123
    db.row("products", 1)["low_stock_threshold"] = 5
    db.sku(1, [10, 12])["stock"] = 6
    shop["items"] = [{**line(qty=2, options=(10, 12)), "id": 1}]        # 6 -> 4: crosses 5
    run(place(shop))
    assert len(alerts["inbox"]) == 1 and alerts["telegram"][0][2][0]["left"] == 4


# ── dashboard numbers ─────────────────────────────────────────────

def test_the_product_list_badges_in_stock_low_and_out():
    from app.routes import products as products_route
    db = V2Db()
    for pid, stocks in ((1, [30, 30]), (2, [30, 4]), (3, [0, 0]), (4, [2])):
        db.add_product(pid, f"P{pid}", stock=sum(stocks), low_stock_threshold=5)
        for i, st in enumerate(stocks):
            db.add_sku(pid, [i], st)
    db.add_product(9, "Cake", mode="made_to_order")
    db.sku(1, [0])["reserved_quantity"] = 3
    rows = [db.row("products", i) for i in (1, 2, 3, 4, 9)]
    run(products_route._add_stock_badges(db, rows))
    states = {r["id"]: r["stock_state"] for r in rows}
    assert states == {1: "in", 2: "low", 3: "out", 4: "low", 9: "made_to_order"}
    assert rows[0]["available_quantity"] == 60 and rows[0]["reserved_quantity"] == 3
    assert rows[1]["low_stock_items"] == 1 and rows[2]["out_of_stock_items"] == 2


def test_the_stock_view_shows_available_reserved_and_state(dash):
    db = dash["db"]
    sku = db.sku(1, [10, 12])
    sku["reserved_quantity"] = 3
    sku["stock"] = 4
    out = run(inventory_route.get_stock(1, user=OWNER))
    row = next(s for s in out["skus"] if s["label"] == "M · Pink")
    assert (row["available_quantity"], row["reserved_quantity"], row["state"]) == (4, 3, "low")
    assert out["reserved_quantity"] == 3 and out["low_stock_items"] >= 1 and out["out_of_stock_items"] == 2


def test_an_item_can_have_its_own_warning_level(dash):
    db = dash["db"]
    sku = db.sku(1, [10, 12])
    run(inventory_route.update_sku(1, sku["id"], inventory_route.SkuUpdate(low_stock_threshold=1), user=OWNER))
    assert sku["low_stock_threshold"] == 1
    run(inventory_route.update_sku(1, sku["id"], inventory_route.SkuUpdate(clear_low_stock_threshold=True), user=OWNER))
    assert sku["low_stock_threshold"] is None


def test_a_plain_product_in_the_list_exposes_its_one_item_for_quick_adjusting():
    from app.routes import products as products_route
    db = V2Db()
    db.add_product(1, "Mug", stock=9)
    sku = db.add_sku(1, [], 9)
    db.add_product(2, "Tee", stock=4)
    db.add_sku(2, [5], 2)
    db.add_sku(2, [6], 2)
    rows = [db.row("products", 1), db.row("products", 2)]
    run(products_route._add_stock_badges(db, rows))
    assert rows[0]["sole_sku_id"] == sku["id"] and rows[1]["sole_sku_id"] is None


def test_a_combination_is_named_in_group_order_not_option_id_order():
    """Found in the staging rehearsal: the dashboard said "Pink · M" while the database messages said "M · Pink"."""
    db = V2Db()
    db.add_product(7, "Cap")
    db.add_group(301, 7, "Colour", [(30, "Pink")], sort=1)       # the colour option has the LOWER id ...
    db.add_group(300, 7, "Size", [(31, "M")], sort=0)            # ... but the size group comes first
    names = run(inventory.option_names(db, 7))
    assert inventory.combination_label([30, 31], names) == "M · Pink"
    assert inventory.combination_label([], names) is None
