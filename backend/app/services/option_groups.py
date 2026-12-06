"""Saving a product's option groups without destroying what stock hangs on.

The old save wiped every group and option and inserted them again, so every option got a new id
and nothing stable could carry stock. This one compares what the shop sends with what exists
(migration 043):

- an option that comes back WITH its id is the same option: renaming it, changing its price or
  pausing it keeps its SKUs and their stock;
- an option that is missing from the list is DELETED: its SKUs are retired for good, and the stock
  left on them is written off in the history first (the shop must say so: `write_off_stock`);
- a new option is new: it gets new SKUs at stock 0, even when it has the name of one deleted before;
- limits: 3 variant groups, 30 options per group, 100 combinations (the database checks them too).

Variants (size, colour, volume ...) make SKUs and carry stock. Choices (flavour, sugar, a cake
message) never do. A made-to-order product has choices only.
"""

from __future__ import annotations

import logging

import httpx

from app.core.exceptions import BadRequestError, NotFoundError

logger = logging.getLogger(__name__)

MAX_VARIANT_GROUPS = 3
MAX_OPTIONS_PER_GROUP = 30
MAX_COMBINATIONS = 100


def pg_message(exc: httpx.HTTPStatusError) -> str | None:
    """The plain-language message of a database rule that refused something (P0001), else None."""
    try:
        body = exc.response.json()
    except ValueError:
        return None
    if isinstance(body, dict) and body.get("code") == "P0001":
        return body.get("message")
    return None


async def rpc_or_bad_request(db, name: str, params: dict):
    """Call a database function; a refusal (P0001) becomes a BadRequestError with its message."""
    try:
        return await db.rpc(name, params)
    except httpx.HTTPStatusError as exc:
        message = pg_message(exc)
        if message:
            raise BadRequestError(message) from exc
        raise


def combinations(groups) -> int:
    """How many SKUs the variant groups make: options of group 1 x group 2 x group 3 (paused count, deleted do not)."""
    total = 1
    for g in groups:
        if g.kind == "variant" and g.options:
            total *= len(g.options)
    return total


def validate(groups, stock_mode: str) -> None:
    """Friendly errors, before anything is changed. The database enforces the same limits."""
    variants = [g for g in groups if g.kind == "variant"]
    if len(variants) > MAX_VARIANT_GROUPS:
        raise BadRequestError(
            f"A product can have at most {MAX_VARIANT_GROUPS} variant groups. "
            "Make one a choice if it does not need its own stock."
        )
    names = [g.group_name.strip().lower() for g in groups]
    if len(set(names)) != len(names):
        raise BadRequestError("Two option groups have the same name")
    if stock_mode == "made_to_order" and variants:
        raise BadRequestError(
            "A made-to-order product has choices, not variants (nothing is counted). "
            "Make these groups choices, or turn on stock counting."
        )
    for g in groups:
        if g.kind == "variant" and (g.selection != "single" or not g.required):
            raise BadRequestError(f"\"{g.group_name}\" is a variant: the customer must pick exactly one")
        if g.selection == "text":
            if g.options:
                raise BadRequestError(f"\"{g.group_name}\" is a text answer and takes no options")
        elif not g.options:
            raise BadRequestError(f"Add at least one option to \"{g.group_name}\"")
        if len(g.options) > MAX_OPTIONS_PER_GROUP:
            raise BadRequestError(f"\"{g.group_name}\" has {len(g.options)} options (limit {MAX_OPTIONS_PER_GROUP})")
        labels = [o.label.strip().lower() for o in g.options]
        if len(set(labels)) != len(labels):
            raise BadRequestError(f"\"{g.group_name}\" has the same option twice")
        if g.selection == "multi" and g.min_select and g.max_select and g.min_select > g.max_select:
            raise BadRequestError(f"\"{g.group_name}\": the minimum is above the maximum")
    count = combinations(groups)
    if count > MAX_COMBINATIONS:
        raise BadRequestError(
            f"This would make {count} combinations (limit {MAX_COMBINATIONS}). "
            "Split this product, or make one group a choice if it does not need its own stock."
        )


async def stock_on_option(db, product_id: int, option_id: int) -> int:
    rows = await (
        db.from_("product_skus").eq("product_id", product_id).neq("status", "retired").select("stock,option_key")
    )
    return sum(r["stock"] for r in rows if str(option_id) in (r.get("option_key") or "").split(","))


async def save(db, product_id: int, groups, *, write_off_stock: bool = False, actor: dict | None = None) -> dict:
    """Make the product's option groups equal to `groups`. Returns what changed (for the activity log)."""
    product = await db.from_("products").eq("id", product_id).select_one("id,stock_mode")
    if not product:
        raise NotFoundError("Product", product_id)
    stock_mode = product.get("stock_mode") or "stocked"
    validate(groups, stock_mode)
    actor = actor or {}

    existing_groups = await db.from_("product_variants").eq("product_id", product_id).select()
    existing_by_id = {g["id"]: g for g in existing_groups}
    existing_options: dict[int, list[dict]] = {}
    for g in existing_groups:
        existing_options[g["id"]] = await (
            db.from_("product_variant_options").eq("variant_id", g["id"]).neq("status", "retired").select()
        )

    for g in groups:
        if g.id is not None and g.id not in existing_by_id:
            raise BadRequestError(f"Option group {g.id} does not belong to this product")

    # A group that changes between variant and choice is a different thing: the old one goes, a new one comes.
    replaced: set[int] = set()
    kept: dict[int, object] = {}
    for g in groups:
        if g.id is None:
            continue
        if (existing_by_id[g.id].get("kind") or "variant") != g.kind:
            replaced.add(g.id)
        else:
            kept[g.id] = g
    removed_ids = [gid for gid in existing_by_id if gid not in kept]

    # Options leaving: whole removed groups, and options missing inside kept groups
    leaving: list[dict] = []
    for gid in removed_ids:
        leaving.extend(existing_options.get(gid, []))
    for gid, g in kept.items():
        sent = {o.id for o in g.options if o.id is not None}
        for o in existing_options.get(gid, []):
            if o["id"] not in sent:
                leaving.append(o)
    for o in leaving:
        stock = await stock_on_option(db, product_id, o["id"])
        if stock > 0 and not write_off_stock:
            raise BadRequestError(
                f"\"{o['label']}\" still has {stock} in stock. Write it off first, "
                "or confirm that the stock should be written off when it is deleted."
            )

    summary = {"groups_added": 0, "groups_removed": len(removed_ids), "options_deleted": len(leaving)}

    # 1. delete: options retire their SKUs for good (stock written off in the history), then the group goes
    for o in leaving:
        await rpc_or_bad_request(db, "retire_option", {
            "p_option_id": o["id"], "p_force": True,
            "p_actor_type": actor.get("type", "system"), "p_actor_id": actor.get("id"),
        })
    for gid in removed_ids:
        await db.from_("product_variants").eq("id", gid).delete()

    # 2. update the groups that stay and their options; add what is new
    for g in groups:
        fields = {
            "group_name": g.group_name.strip(), "type": g.type, "sort_order": g.sort_order, "kind": g.kind,
            "selection": g.selection, "required": g.required if g.kind == "choice" else True,
            "min_select": g.min_select, "max_select": g.max_select, "max_length": g.max_length,
        }
        if g.id in kept:
            await db.from_("product_variants").eq("id", g.id).update(fields)
            group_id = g.id
        else:
            rows = await db.from_("product_variants").insert({"product_id": product_id, **fields})
            group_id = rows[0]["id"]
            summary["groups_added"] += 1
        kept_option_ids = {o["id"] for o in existing_options.get(group_id, [])} if g.id in kept else set()
        for o in g.options:
            data = {
                "label": o.label.strip(), "hex_color": o.hex_color, "price_adjust": o.price_adjust,
                "is_popular": o.is_popular, "sort_order": o.sort_order, "status": o.status,
                "lead_time_minutes": o.lead_time_minutes,
            }
            if o.id is not None and o.id in kept_option_ids:
                await db.from_("product_variant_options").eq("id", o.id).update(data)
            else:
                await db.from_("product_variant_options").insert({"variant_id": group_id, **data})

    # 3. every combination of variant options has its SKU (new ones start at 0)
    created = 0
    if stock_mode == "stocked":
        created = await rpc_or_bad_request(db, "sync_product_skus", {"p_product_id": product_id})
    summary["skus_created"] = created or 0
    # SKU codes are made by the system: renamed or added options refresh the codes that are not locked yet
    summary["codes_changed"] = await rpc_or_bad_request(db, "regenerate_sku_codes", {"p_product_id": product_id}) or 0
    return summary
