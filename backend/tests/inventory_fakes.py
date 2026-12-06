"""An in-memory database that behaves like Postgres + PostgREST + migration 043's stock functions.

The SQL itself is tested against a real Postgres (supabase/tests/043_inventory_test.sql and
043_concurrency_test.sh). This fake exists so the BACKEND (cart, order, cancel, option saving,
dashboard endpoints) can be tested against the same rules without a database: it mirrors what the
functions do (SKU lookup by variant options, all-or-nothing reserve, idempotent release, daily limits,
append-only history) in a few lines each.
"""

from __future__ import annotations

import asyncio
import copy
import itertools
import uuid

import httpx

TODAY = "2026-12-06"


def pg_error(message, code="P0001", status=400):
    req = httpx.Request("POST", "http://db/rpc/x")
    return httpx.HTTPStatusError(
        "error", request=req, response=httpx.Response(status, json={"code": code, "message": message}, request=req)
    )


class Query:
    def __init__(self, db, table):
        self.db, self.table = db, table
        self.filters: list = []
        self._limit = None
        self._offset = 0
        self._order = None

    def eq(self, c, v): self.filters.append((c, "eq", v)); return self
    def neq(self, c, v): self.filters.append((c, "neq", v)); return self
    def in_(self, c, v): self.filters.append((c, "in", list(v))); return self
    def limit(self, n): self._limit = n; return self
    def offset(self, n): self._offset = n; return self
    def order(self, c, desc=False, **_): self._order = (c, desc); return self

    def _match(self, r):
        for c, op, v in self.filters:
            x = r.get(c)
            if op == "eq" and x != v: return False
            if op == "neq" and x == v: return False
            if op == "in" and x not in v: return False
        return True

    def _rows(self):
        rows = [r for r in self.db.tables.setdefault(self.table, []) if self._match(r)]
        if self._order:
            rows = sorted(rows, key=lambda r: (r.get(self._order[0]) is None, r.get(self._order[0])), reverse=self._order[1])
        rows = rows[self._offset:]
        return rows[: self._limit] if self._limit else rows

    async def select(self, cols="*"):
        await asyncio.sleep(0)
        out = [dict(r) for r in self._rows()]
        if cols and cols != "*":
            keep = [c.strip() for c in cols.split(",")]
            out = [{k: r.get(k) for k in keep} for r in out]
        return out

    async def select_one(self, cols="*"):
        rows = await self.select(cols)
        return rows[0] if rows else None

    async def insert(self, data):
        await asyncio.sleep(0)
        rows = self.db.tables.setdefault(self.table, [])
        row = {"id": next(self.db.ids), **data}
        if self.table == "orders" and self.db.fail_order_insert:
            raise RuntimeError("database down")
        rows.append(row)
        self.db.events.append(f"insert:{self.table}")
        return [dict(row)]

    async def update(self, data):
        await asyncio.sleep(0)
        rows = self._rows()
        for r in rows:
            r.update(data)
        return [dict(r) for r in rows]

    async def delete(self):
        await asyncio.sleep(0)
        doomed = self._rows()
        self.db.tables[self.table] = [r for r in self.db.tables[self.table] if r not in doomed]


class V2Db:
    """version: "043" (SKUs), "026" (old per-option functions only) or "none"."""

    def __init__(self, *, version="043"):
        self.version = version
        self.ids = itertools.count(1000)
        self.events: list[str] = []
        self.rpc_calls: list[tuple[str, dict]] = []
        self.fail_order_insert = False
        self._lock = asyncio.Lock()
        self.tables = {t: [] for t in (
            "products", "product_skus", "product_variants", "product_variant_options", "stock_movements",
            "product_daily_sales", "orders", "order_items", "cart", "cart_items", "merchants",
            "order_stock_releases", "order_stock_fulfilments", "users", "activity_events",
        )}

    # ── set-up helpers ──
    def add_product(self, pid, name="Tee", *, stock=0, mode="stocked", merchant=3, daily_limit=None, **extra):
        self.tables["products"].append({"id": pid, "name": name, "merchant_id": merchant, "base_price": 10.0, "stock": stock,
                                        "stock_mode": mode, "daily_limit": daily_limit, "sold_out_until": None,
                                        "lead_time_minutes": None, "is_active": True, **extra})

    def add_group(self, gid, pid, name, options, *, kind="variant", sort=0, **extra):
        self.tables["product_variants"].append({"id": gid, "product_id": pid, "group_name": name, "kind": kind,
                                                "selection": "single", "required": True, "sort_order": sort, **extra})
        for oid, label in options:
            self.tables["product_variant_options"].append({"id": oid, "variant_id": gid, "label": label, "price_adjust": 0,
                                                           "status": "active", "stock_adjust": 0, "sort_order": 0,
                                                           "lead_time_minutes": None})

    def add_sku(self, pid, option_ids, stock, *, code=None, status="active", merchant=3):
        key = ",".join(str(i) for i in sorted(option_ids))
        sku = {"id": str(uuid.uuid4()), "merchant_id": merchant, "product_id": pid, "option_key": key,
               "sku_code": code or f"{pid}-{key or 'X'}", "status": status, "stock": stock,
               "reserved_quantity": 0, "low_stock_threshold": None}
        self.tables["product_skus"].append(sku)
        return sku

    def sku(self, pid, option_ids=()):
        key = ",".join(str(i) for i in sorted(option_ids))
        return next(s for s in self.tables["product_skus"] if s["product_id"] == pid and s["option_key"] == key and s["status"] != "retired")

    def row(self, table, rid):
        return next((r for r in self.tables[table] if r["id"] == rid), None)

    def from_(self, table):
        return Query(self, table)

    # ── rpc: the functions of 026 / 043 ──
    async def rpc(self, name, params):
        self.rpc_calls.append((name, dict(params)))
        self.events.append(f"rpc:{name}")
        await asyncio.sleep(0)
        if self.version == "none" or (self.version == "026" and name not in ("reserve_stock", "release_stock")):
            raise pg_error(f"Could not find the function public.{name}", "PGRST202", 404)
        if self.version == "026" and (set(params) - {"p_items"}):
            raise pg_error(f"Could not find the function public.{name}(p_items, ...)", "PGRST202", 404)
        async with self._lock:
            await asyncio.sleep(0)
            snapshot = copy.deepcopy(self.tables)
            try:
                return getattr(self, f"_fn_{name}")(**params)
            except httpx.HTTPStatusError:
                self.tables = snapshot
                raise

    def _fn_cambodia_today(self): return TODAY

    def _variant_ids(self, pid, option_ids):
        groups = {g["id"]: g for g in self.tables["product_variants"] if g["product_id"] == pid}
        return [o["id"] for o in self.tables["product_variant_options"]
                if o["id"] in option_ids and groups.get(o["variant_id"], {}).get("kind", "variant") == "variant"]

    def _resolve(self, items, *, release=False):
        merged: dict = {}
        for line in sorted(items, key=lambda l: l["product_id"]):
            p = self.row("products", line["product_id"])
            if p is None:
                if release: continue
                raise pg_error("A product in your order no longer exists")
            sku_id = None
            if p["stock_mode"] == "stocked":
                if line.get("sku_id"):
                    sku_id = line["sku_id"]
                else:
                    key = ",".join(str(i) for i in sorted(self._variant_ids(p["id"], line.get("option_ids") or [])))
                    found = next((s for s in self.tables["product_skus"] if s["product_id"] == p["id"] and s["option_key"] == key
                                  and (s["status"] != "retired" or release)), None)
                    if not found:
                        if release: continue
                        raise pg_error("That combination is not available")
                    sku_id = found["id"]
            k = (p["id"], sku_id)
            merged[k] = merged.get(k, 0) + line["quantity"]
        return [(pid, sku, qty) for (pid, sku), qty in merged.items()]

    def _fn_reserve_stock(self, p_items, p_order_ref=None):
        for pid, sku_id, qty in self._resolve(p_items):
            p = self.row("products", pid)
            if p["stock_mode"] == "made_to_order":
                if p.get("sold_out_until") and p["sold_out_until"] >= TODAY:
                    raise pg_error(f'"{p["name"]}" is sold out today')
                day = next((d for d in self.tables["product_daily_sales"] if d["product_id"] == pid and d["day"] == TODAY), None)
                used = day["quantity"] if day else 0
                if p.get("daily_limit") and used + qty > p["daily_limit"]:
                    raise pg_error(f'"{p["name"]}" is fully booked today')
                if day: day["quantity"] += qty
                else: self.tables["product_daily_sales"].append({"product_id": pid, "day": TODAY, "quantity": qty})
                continue
            s = self.row("product_skus", sku_id)
            if s["status"] != "active" or s["stock"] < qty:
                raise pg_error(f'"{p["name"]}" just sold out or has fewer left than you asked for')
            s["stock"] -= qty
            s["reserved_quantity"] += qty
            p["stock"] -= qty
            self.tables["stock_movements"].append({"id": next(self.ids), "sku_id": sku_id, "product_id": pid, "change": -qty,
                                                   "reserved_change": qty, "stock_after": s["stock"], "reason": "sale",
                                                   "order_ref": p_order_ref, "order_id": None})

    def _fn_attach_stock_order(self, p_order_ref, p_order_id):
        n = 0
        for m in self.tables["stock_movements"]:
            if m["order_ref"] == p_order_ref and m["order_id"] is None and m["reason"] == "sale":
                m["order_id"] = p_order_id; n += 1
        return n

    def _fn_release_stock(self, p_items, p_order_id=None):
        for pid, sku_id, qty in self._resolve(p_items, release=True):
            if p_order_id is not None:
                if any(r["order_id"] == p_order_id and r["product_id"] == pid and r["sku_id"] == sku_id for r in self.tables["order_stock_releases"]):
                    continue
                self.tables["order_stock_releases"].append({"order_id": p_order_id, "product_id": pid, "sku_id": sku_id})
            p = self.row("products", pid)
            if p["stock_mode"] == "made_to_order":
                for d in self.tables["product_daily_sales"]:
                    if d["product_id"] == pid and d["day"] == TODAY:
                        d["quantity"] = max(d["quantity"] - qty, 0)
                continue
            s = self.row("product_skus", sku_id)
            fulfilled = p_order_id is not None and any(
                f["order_id"] == p_order_id and f["product_id"] == pid and f["sku_id"] == sku_id for f in self.tables["order_stock_fulfilments"])
            res = 0 if fulfilled else min(qty, s["reserved_quantity"])
            s["stock"] += qty
            s["reserved_quantity"] -= res
            p["stock"] += qty if s["status"] == "active" else 0
            self.tables["stock_movements"].append({"id": next(self.ids), "sku_id": sku_id, "product_id": pid, "change": qty,
                                                   "reserved_change": -res, "stock_after": s["stock"], "reason": "order_cancelled",
                                                   "order_id": p_order_id, "order_ref": None})

    def _fn_fulfill_stock(self, p_items, p_order_id):
        for pid, sku_id, qty in self._resolve(p_items, release=True):
            if sku_id is None:
                continue
            if any(f["order_id"] == p_order_id and f["product_id"] == pid and f["sku_id"] == sku_id for f in self.tables["order_stock_fulfilments"]):
                continue
            self.tables["order_stock_fulfilments"].append({"order_id": p_order_id, "product_id": pid, "sku_id": sku_id})
            s = self.row("product_skus", sku_id)
            res = min(qty, s["reserved_quantity"])
            if res:
                s["reserved_quantity"] -= res
                self.tables["stock_movements"].append({"id": next(self.ids), "sku_id": sku_id, "product_id": pid, "change": 0,
                                                       "reserved_change": -res, "stock_after": s["stock"], "reason": "order_fulfilled",
                                                       "order_id": p_order_id, "order_ref": None})

    def _fn_sync_product_skus(self, p_product_id):
        p = self.row("products", p_product_id)
        if p["stock_mode"] != "stocked":
            return 0
        groups = [g for g in self.tables["product_variants"] if g["product_id"] == p_product_id and g["kind"] == "variant"]
        options = [[o["id"] for o in self.tables["product_variant_options"] if o["variant_id"] == g["id"] and o["status"] != "retired"] for g in groups]
        combos = [[]]
        for opts in options:
            combos = [c + [o] for c in combos for o in opts]
        if len(combos) > 100:
            raise pg_error(f"This would make {len(combos)} combinations (limit 100).")
        made = 0
        for c in combos:
            key = ",".join(str(i) for i in sorted(c))
            if not any(s["product_id"] == p_product_id and s["option_key"] == key and s["status"] != "retired" for s in self.tables["product_skus"]):
                self.add_sku(p_product_id, c, 0); made += 1
        return made

    def _fn_regenerate_sku_codes(self, p_product_id):
        return 0

    def _fn_retire_option(self, p_option_id, p_force=False, p_actor_type="system", p_actor_id=None):
        n = 0
        for s in self.tables["product_skus"]:
            if s["status"] != "retired" and str(p_option_id) in s["option_key"].split(","):
                if s["stock"] > 0 and not p_force:
                    raise pg_error(f"This option still has {s['stock']} in stock. Move it or write it off first.")
                if s["stock"] > 0:
                    self.tables["stock_movements"].append({"id": next(self.ids), "sku_id": s["id"], "product_id": s["product_id"],
                                                           "change": -s["stock"], "stock_after": 0, "reason": "closing_balance"})
                s["status"], s["stock"] = "retired", 0; n += 1
        self.row("product_variant_options", p_option_id).update(status="retired")
        return n

    def _fn_adjust_stock(self, p_sku_id, p_change=None, p_new_count=None, p_reason="correction", p_actor_type="system",
                         p_actor_id=None, p_note=None):
        if p_reason not in ("restock", "correction", "damaged", "lost", "returned", "import", "opening_balance", "closing_balance"):
            raise pg_error("Choose a reason for the stock change")
        s = self.row("product_skus", p_sku_id)
        new = p_new_count if p_new_count is not None else s["stock"] + p_change
        if new < 0:
            raise pg_error(f"Stock cannot go below 0 ({s['stock']} in stock)")
        delta = new - s["stock"]
        if delta:
            s["stock"] = new
            self.tables["stock_movements"].append({"id": next(self.ids), "sku_id": p_sku_id, "product_id": s["product_id"], "change": delta,
                                                   "stock_after": new, "reason": p_reason, "actor_type": p_actor_type, "actor_id": p_actor_id, "note": p_note})
        return new
