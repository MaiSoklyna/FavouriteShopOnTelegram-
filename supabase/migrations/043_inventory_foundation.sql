-- 043_inventory_foundation.sql
-- Inventory Foundation, Stage A (design v2.1, approved 2026-11-26; docs/INVENTORY_FOUNDATION_PLAN.md).
--
-- STATUS: written and tested on a throw-away local Postgres only. NOT applied to production.
-- Rollback: 043_rollback.sql (tested). Additive: nothing is dropped, no column is removed.
--
-- What it does
--   1. Option groups get a KIND: "variant" (creates SKUs and stock) or "choice" (no stock).
--   2. Every combination of variant options is a SKU (product_skus): permanent id, human code,
--      its own stock. Stock moves from the option (stock_adjust) to the SKU.
--   3. Products are "stocked" or "made_to_order" (daily limit, "sold out today").
--   4. Every stock change writes one row to the append-only stock_movements.
--   5. reserve_stock / release_stock v2 (SKU aware, idempotent release) and adjust_stock.
--   6. Preparation lead time columns (shop, product, choice, order line, order).
--   7. Existing data moves to the new model (section 6 of the design) and is verified.
--
-- Compatibility: the v2 functions accept the v1 payload ([{product_id, quantity, option_ids}]),
-- so the old backend keeps placing orders against the new schema (stock is taken from the SKU).
-- Old backend + new schema is only a short window: see the deployment sequence in the Stage A report.

BEGIN;

-- Run once only. A second run would write duplicate closing rows and could re-seed SKUs that sold out
-- since (found in the staging rehearsal). A failed run leaves nothing behind (one transaction), so this
-- only stops a run on a database where 043 already succeeded. To start over: 043_rollback.sql first.
DO $$ BEGIN
  IF to_regclass('public.product_skus') IS NOT NULL THEN
    RAISE EXCEPTION '043 stopped: it was already applied (product_skus exists). Nothing was changed. Run 043_rollback.sql first only if you really want to start over.';
  END IF;
END $$;

-- ═══════════════════════════════════════════════════════════════
--  0. Before-state, for the verification at the end
-- ═══════════════════════════════════════════════════════════════

CREATE TEMP TABLE _old_totals ON COMMIT DROP AS
SELECT p.id AS product_id, p.stock AS old_stock,
       EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id) AS had_options
  FROM products p;

CREATE OR REPLACE FUNCTION cambodia_today() RETURNS date
LANGUAGE sql STABLE AS $$ SELECT (now() AT TIME ZONE 'Asia/Phnom_Penh')::date $$;

-- ═══════════════════════════════════════════════════════════════
--  1. Option groups and options
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE product_variants
  ADD COLUMN IF NOT EXISTS kind                 text    NOT NULL DEFAULT 'variant',
  ADD COLUMN IF NOT EXISTS selection            text    NOT NULL DEFAULT 'single',
  ADD COLUMN IF NOT EXISTS required             boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS min_select           integer,
  ADD COLUMN IF NOT EXISTS max_select           integer,
  ADD COLUMN IF NOT EXISTS max_length           integer,
  ADD COLUMN IF NOT EXISTS linked_attribute_key text;     -- Stage E

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_kind_chk') THEN
    ALTER TABLE product_variants
      ADD CONSTRAINT product_variants_kind_chk CHECK (kind IN ('variant', 'choice')),
      ADD CONSTRAINT product_variants_selection_chk CHECK (selection IN ('single', 'multi', 'text')),
      -- variants are always single-select and required; multi / text selection is for choices only
      ADD CONSTRAINT product_variants_variant_rules_chk
        CHECK (kind = 'choice' OR (selection = 'single' AND required)),
      ADD CONSTRAINT product_variants_select_range_chk
        CHECK (min_select IS NULL OR max_select IS NULL OR min_select <= max_select);
  END IF;
END $$;

ALTER TABLE product_variant_options
  ADD COLUMN IF NOT EXISTS status            text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS lead_time_minutes integer;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_variant_options_status_chk') THEN
    ALTER TABLE product_variant_options
      ADD CONSTRAINT product_variant_options_status_chk CHECK (status IN ('active', 'paused', 'retired')),
      ADD CONSTRAINT product_variant_options_lead_chk CHECK (lead_time_minutes IS NULL OR lead_time_minutes >= 0);
  END IF;
END $$;

-- is_active (old) -> status (new). Older code keeps reading and writing is_active; a trigger keeps both in step.
UPDATE product_variant_options SET status = CASE WHEN COALESCE(is_active, true) THEN 'active' ELSE 'paused' END;

-- ═══════════════════════════════════════════════════════════════
--  2. Products, shop, cart, order lines, orders
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS stock_mode          text    NOT NULL DEFAULT 'stocked',
  ADD COLUMN IF NOT EXISTS daily_limit         integer,
  ADD COLUMN IF NOT EXISTS sold_out_until      date,
  ADD COLUMN IF NOT EXISTS low_stock_threshold integer NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS lead_time_minutes   integer,
  ADD COLUMN IF NOT EXISTS unit                text    NOT NULL DEFAULT 'piece';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_stock_mode_chk') THEN
    ALTER TABLE products
      ADD CONSTRAINT products_stock_mode_chk CHECK (stock_mode IN ('stocked', 'made_to_order')),
      ADD CONSTRAINT products_daily_limit_chk CHECK (daily_limit IS NULL OR daily_limit >= 1),
      ADD CONSTRAINT products_lead_chk CHECK (lead_time_minutes IS NULL OR lead_time_minutes >= 0),
      ADD CONSTRAINT products_low_stock_chk CHECK (low_stock_threshold >= 0);
  END IF;
END $$;

ALTER TABLE merchants ADD COLUMN IF NOT EXISTS default_lead_time_minutes integer;

ALTER TABLE cart_items  ADD COLUMN IF NOT EXISTS sku_id uuid, ADD COLUMN IF NOT EXISTS choices jsonb;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS sku_id uuid, ADD COLUMN IF NOT EXISTS choices jsonb,
                        ADD COLUMN IF NOT EXISTS lead_time_minutes integer;
ALTER TABLE orders      ADD COLUMN IF NOT EXISTS earliest_ready_at timestamptz,
                        ADD COLUMN IF NOT EXISTS scheduled_for     timestamptz;   -- stays empty until scheduling exists

-- ═══════════════════════════════════════════════════════════════
--  3. New tables
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS product_skus (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id bigint      NOT NULL REFERENCES merchants(id),
  product_id  bigint      NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku_code    text        NOT NULL,
  option_key  text        NOT NULL DEFAULT '',          -- sorted variant option ids, "18,21"; empty = no variants
  status      text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'retired')),
  stock       integer     NOT NULL DEFAULT 0 CHECK (stock >= 0),            -- AVAILABLE quantity: what can still be sold
  reserved_quantity   integer NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0),   -- held by orders not shipped yet
  low_stock_threshold integer CHECK (low_stock_threshold IS NULL OR low_stock_threshold >= 0),  -- empty = the product's setting
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  retired_at  timestamptz,
  CONSTRAINT product_skus_code_chk CHECK (length(btrim(sku_code)) BETWEEN 1 AND 60)
);
-- A code is unique per shop and is never reused, retired SKUs keep theirs (they stay in this table).
CREATE UNIQUE INDEX IF NOT EXISTS product_skus_merchant_code_uq ON product_skus (merchant_id, sku_code);
CREATE UNIQUE INDEX IF NOT EXISTS product_skus_live_combo_uq ON product_skus (product_id, option_key) WHERE status <> 'retired';
CREATE INDEX IF NOT EXISTS product_skus_product_idx ON product_skus (product_id);

CREATE TABLE IF NOT EXISTS stock_movements (
  id          bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  sku_id      uuid        REFERENCES product_skus(id),   -- empty only for made-to-order closing rows
  sku_code    text,                                      -- snapshot
  product_id  bigint      NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  merchant_id bigint      NOT NULL REFERENCES merchants(id),
  change      integer     NOT NULL,                      -- change of the AVAILABLE quantity
  reserved_change integer NOT NULL DEFAULT 0,            -- change of the RESERVED quantity (sale +, shipped -, cancelled -)
  stock_after integer     NOT NULL CHECK (stock_after >= 0),
  reason      text        NOT NULL CHECK (reason IN ('sale', 'order_fulfilled', 'order_cancelled', 'restock', 'correction', 'damaged',
                                                     'lost', 'returned', 'import', 'opening_balance', 'closing_balance')),
  order_id    bigint      REFERENCES orders(id),
  order_ref   text,                                      -- the order code, until the order row exists
  actor_type  text        NOT NULL DEFAULT 'system',
  actor_id    bigint,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stock_movements_sku_idx     ON stock_movements (sku_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stock_movements_product_idx ON stock_movements (product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stock_movements_order_idx   ON stock_movements (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_movements_ref_idx     ON stock_movements (order_ref) WHERE order_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS product_daily_sales (
  product_id bigint  NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  day        date    NOT NULL,                           -- the Cambodia date the quantity counts for
  quantity   integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  PRIMARY KEY (product_id, day)
);

-- One row per order line group that was already given back: a second release is a no-op.
CREATE TABLE IF NOT EXISTS order_stock_releases (
  order_id    bigint NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id  bigint NOT NULL,
  sku_id      uuid,
  released_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS order_stock_releases_uq
  ON order_stock_releases (order_id, product_id, COALESCE(sku_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- One row per order line group already shipped: fulfilling twice is a no-op, and a cancel after shipping
-- restocks the available quantity only (the reserved quantity was already released).
CREATE TABLE IF NOT EXISTS order_stock_fulfilments (
  order_id     bigint NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id   bigint NOT NULL,
  sku_id       uuid,
  fulfilled_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS order_stock_fulfilments_uq
  ON order_stock_fulfilments (order_id, product_id, COALESCE(sku_id, '00000000-0000-0000-0000-000000000000'::uuid));

ALTER TABLE product_skus          ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_stock_fulfilments ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements       ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_daily_sales   ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_stock_releases  ENABLE ROW LEVEL SECURITY;
-- No policies: only the backend (service role) reads or writes them.

ALTER TABLE cart_items  DROP CONSTRAINT IF EXISTS cart_items_sku_fk;
ALTER TABLE cart_items  ADD CONSTRAINT cart_items_sku_fk  FOREIGN KEY (sku_id) REFERENCES product_skus(id);
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_sku_fk;
ALTER TABLE order_items ADD CONSTRAINT order_items_sku_fk FOREIGN KEY (sku_id) REFERENCES product_skus(id);

-- ═══════════════════════════════════════════════════════════════
--  4. Functions
-- ═══════════════════════════════════════════════════════════════

-- Total of a product's active SKUs. Takes the product row lock first, so two orders for different
-- SKUs of one product can never leave a stale total behind (READ COMMITTED sees the other's commit).
CREATE OR REPLACE FUNCTION recount_product_stock(p_product_id bigint) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM products WHERE id = p_product_id FOR UPDATE;
  UPDATE products p
     SET stock = COALESCE((SELECT sum(s.stock) FROM product_skus s
                            WHERE s.product_id = p.id AND s.status = 'active'), 0)
   WHERE p.id = p_product_id AND p.stock_mode = 'stocked'
     AND EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = p.id);
END $$;

CREATE OR REPLACE FUNCTION product_combination_count(p_product_id bigint) RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(exp(sum(ln(c)))::numeric::integer, 1)
    FROM (SELECT count(o.id) AS c
            FROM product_variants v
            LEFT JOIN product_variant_options o ON o.variant_id = v.id AND o.status <> 'retired'
           WHERE v.product_id = p_product_id AND v.kind = 'variant'
           GROUP BY v.id HAVING count(o.id) > 0) g
$$;

-- SKU codes are made by the system, never typed: <PRODUCT>-<OPTION>-<OPTION>, e.g. TSH-RED-S.
-- A part is the text itself when it has up to 3 letters/digits ("S", "XL", "RED"); longer text keeps its
-- first letter and the next consonants, 3 characters in all ("Black" -> BLC, "Midnight" -> MDN, "Rose" -> ROS).
CREATE OR REPLACE FUNCTION sku_abbr(p_text text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(NULLIF(
    CASE WHEN length(clean) <= 3 THEN clean
         WHEN length(skeleton) >= 3 THEN left(skeleton, 3)
         ELSE left(clean, 3) END, ''), 'X')
  FROM (SELECT clean, left(clean, 1) || regexp_replace(substr(clean, 2), '[AEIOU]', '', 'g') AS skeleton
          FROM (SELECT upper(regexp_replace(COALESCE(p_text, ''), '[^A-Za-z0-9]', '', 'g')) AS clean) c) k
$$;

-- The code a SKU should have right now (before any "-2" for a clash)
CREATE OR REPLACE FUNCTION sku_base_code(p_product_id bigint, p_option_key text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT array_to_string(
           ARRAY[sku_abbr((SELECT name FROM products WHERE id = p_product_id))]
           || COALESCE((SELECT array_agg(sku_abbr(o.label) ORDER BY g.sort_order, g.id)
                          FROM unnest(string_to_array(NULLIF(p_option_key, ''), ',')) AS k(oid)
                          JOIN product_variant_options o ON o.id = k.oid::integer
                          JOIN product_variants g ON g.id = o.variant_id), ARRAY[]::text[]), '-')
$$;

-- first free code for a shop: the base, else base-2, base-3 ... (retired SKUs keep theirs, so a code is never reused)
CREATE OR REPLACE FUNCTION sku_free_code(p_merchant bigint, p_base text, p_except uuid DEFAULT NULL) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE v_code text := p_base; v_n integer := 1;
BEGIN
  WHILE EXISTS (SELECT 1 FROM product_skus WHERE merchant_id = p_merchant AND sku_code = v_code
                   AND (p_except IS NULL OR id <> p_except)) LOOP
    v_n := v_n + 1; v_code := p_base || '-' || v_n;
  END LOOP;
  RETURN v_code;
END $$;

-- After options are added, renamed or removed (or the product is renamed): refresh the codes of the SKUs
-- that are still unlocked. A SKU is locked once it has a stock movement (other than the opening / closing row)
-- or an order: its code is printed on orders and labels, so it stays. Returns how many codes changed.
CREATE OR REPLACE FUNCTION regenerate_sku_codes(p_product_id bigint) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE s record; v_new text; n integer := 0;
BEGIN
  FOR s IN SELECT * FROM product_skus WHERE product_id = p_product_id AND status <> 'retired' ORDER BY created_at, sku_code LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM stock_movements m WHERE m.sku_id = s.id AND m.reason NOT IN ('opening_balance', 'closing_balance'))
               OR EXISTS (SELECT 1 FROM order_items i WHERE i.sku_id = s.id);
    v_new := sku_free_code(s.merchant_id, sku_base_code(p_product_id, s.option_key), s.id);
    IF v_new <> s.sku_code THEN
      UPDATE product_skus SET sku_code = v_new, updated_at = now() WHERE id = s.id;
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$;

-- Creates the SKUs that are missing for a stocked product. Existing SKUs are never touched.
-- Returns how many were created. Refuses more than 100 combinations.
CREATE OR REPLACE FUNCTION sync_product_skus(p_product_id bigint) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  v_merchant bigint; v_mode text; v_stock integer; v_pid text := p_product_id::text;
  v_groups integer; v_empty integer; v_combos integer; v_made integer := 0;
  v_first boolean;
  r record; v_key text; v_code text; v_new uuid; v_seed integer;
BEGIN
  SELECT merchant_id, stock_mode, stock INTO v_merchant, v_mode, v_stock FROM products WHERE id = p_product_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product % not found', p_product_id USING ERRCODE = 'P0001'; END IF;
  IF v_mode <> 'stocked' THEN RETURN 0; END IF;

  SELECT count(*) INTO v_groups FROM product_variants WHERE product_id = p_product_id AND kind = 'variant';
  SELECT count(*) INTO v_empty FROM product_variants v
   WHERE v.product_id = p_product_id AND v.kind = 'variant'
     AND NOT EXISTS (SELECT 1 FROM product_variant_options o WHERE o.variant_id = v.id AND o.status <> 'retired');
  IF v_empty > 0 THEN RETURN 0; END IF;                -- a group with no options yet: set-up unfinished

  v_combos := product_combination_count(p_product_id);
  IF v_combos > 100 THEN
    RAISE EXCEPTION 'This would make % combinations (limit 100). Split this product, or make one group a choice if it does not need its own stock.', v_combos
      USING ERRCODE = 'P0001';
  END IF;

  v_first := NOT EXISTS (SELECT 1 FROM product_skus WHERE product_id = p_product_id);

  FOR r IN
    WITH RECURSIVE g AS (
      SELECT id, row_number() OVER (ORDER BY sort_order, id) AS rn
        FROM product_variants WHERE product_id = p_product_id AND kind = 'variant'
    ), combo(rn, ids, abbr) AS (
      SELECT 0::bigint, ARRAY[]::integer[], ARRAY[]::text[]
      UNION ALL
      SELECT g.rn, c.ids || o.id,
             c.abbr || COALESCE(NULLIF(upper(left(regexp_replace(o.label, '[^A-Za-z0-9]', '', 'g'), 3)), ''), 'X')
        FROM combo c
        JOIN g ON g.rn = c.rn + 1
        JOIN product_variant_options o ON o.variant_id = g.id AND o.status <> 'retired'
    )
    SELECT ids, abbr FROM combo WHERE rn = (SELECT COALESCE(max(rn), 0) FROM g)
  LOOP
    SELECT COALESCE(string_agg(x::text, ',' ORDER BY x), '') INTO v_key FROM unnest(r.ids) AS x;
    IF EXISTS (SELECT 1 FROM product_skus WHERE product_id = p_product_id AND option_key = v_key AND status <> 'retired') THEN
      CONTINUE;
    END IF;

    v_code := sku_free_code(v_merchant, sku_base_code(p_product_id, v_key));

    -- the first SKU of a product without options starts with the product's current stock
    v_seed := CASE WHEN v_first AND v_groups = 0 THEN GREATEST(v_stock, 0) ELSE 0 END;
    INSERT INTO product_skus (merchant_id, product_id, sku_code, option_key, stock)
    VALUES (v_merchant, p_product_id, v_code, v_key, v_seed) RETURNING id INTO v_new;
    IF v_seed > 0 THEN
      INSERT INTO stock_movements (sku_id, sku_code, product_id, merchant_id, change, stock_after, reason, note)
      VALUES (v_new, v_code, p_product_id, v_merchant, v_seed, v_seed, 'opening_balance', 'Starting stock');
    END IF;
    v_made := v_made + 1;
  END LOOP;
  RETURN v_made;
END $$;

-- order lines -> (product, sku, quantity), sorted and merged. Creates missing SKUs on the way.
CREATE OR REPLACE FUNCTION resolve_stock_lines(p_items jsonb, p_release boolean DEFAULT false)
RETURNS TABLE (product_id bigint, sku_id uuid, qty integer, mode text)
LANGUAGE plpgsql AS $$
DECLARE
  v_line jsonb; v_pid bigint; v_qty integer; v_sku uuid; v_mode text; v_key text; v_try integer;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'Invalid stock request' USING ERRCODE = 'P0001';
  END IF;
  CREATE TEMP TABLE IF NOT EXISTS _stock_lines (product_id bigint, sku_id uuid, qty integer, mode text) ON COMMIT DROP;
  TRUNCATE _stock_lines;

  FOR v_line IN SELECT value FROM jsonb_array_elements(p_items) ORDER BY (value->>'product_id')::bigint LOOP
    v_pid := (v_line->>'product_id')::bigint;
    v_qty := (v_line->>'quantity')::integer;
    IF v_pid IS NULL OR v_qty IS NULL OR v_qty < 1 THEN
      RAISE EXCEPTION 'Invalid stock request' USING ERRCODE = 'P0001';
    END IF;
    SELECT p.stock_mode INTO v_mode FROM products p WHERE p.id = v_pid;
    IF NOT FOUND THEN
      IF p_release THEN CONTINUE; END IF;              -- giving back stock never fails on a deleted product
      RAISE EXCEPTION 'A product in your order no longer exists' USING ERRCODE = 'P0001';
    END IF;

    v_sku := NULL;
    IF v_mode = 'stocked' THEN
      IF NULLIF(v_line->>'sku_id', '') IS NOT NULL THEN
        v_sku := (v_line->>'sku_id')::uuid;
        IF NOT EXISTS (SELECT 1 FROM product_skus s WHERE s.id = v_sku AND s.product_id = v_pid) THEN
          IF p_release THEN CONTINUE; END IF;
          RAISE EXCEPTION 'That option is no longer available' USING ERRCODE = 'P0001';
        END IF;
      ELSE
        -- only VARIANT options identify a SKU; choices (flavour, sugar, message) never do
        SELECT COALESCE(string_agg(o.id::text, ',' ORDER BY o.id), '') INTO v_key
          FROM jsonb_array_elements_text(COALESCE(v_line->'option_ids', '[]'::jsonb)) AS t(oid)
          JOIN product_variant_options o ON o.id = t.oid::integer
          JOIN product_variants g ON g.id = o.variant_id AND g.product_id = v_pid AND g.kind = 'variant';
        FOR v_try IN 1..2 LOOP
          -- selling: a live SKU only. giving back: the live one, else the retired one it was sold from
          SELECT s.id INTO v_sku FROM product_skus s
           WHERE s.product_id = v_pid AND s.option_key = v_key AND (s.status <> 'retired' OR p_release)
           ORDER BY (s.status = 'retired') LIMIT 1;
          EXIT WHEN v_sku IS NOT NULL OR p_release;
          IF v_try = 1 THEN PERFORM sync_product_skus(v_pid); END IF;
        END LOOP;
        IF v_sku IS NULL THEN
          IF p_release THEN CONTINUE; END IF;
          RAISE EXCEPTION 'That combination is not available' USING ERRCODE = 'P0001';
        END IF;
      END IF;
    END IF;
    INSERT INTO _stock_lines VALUES (v_pid, v_sku, v_qty, v_mode);
  END LOOP;

  RETURN QUERY SELECT l.product_id, l.sku_id, sum(l.qty)::integer, l.mode
                 FROM _stock_lines l GROUP BY l.product_id, l.sku_id, l.mode
                ORDER BY l.product_id, l.sku_id NULLS FIRST;
END $$;

-- "M · Pink" for messages, built from the CURRENT option names
CREATE OR REPLACE FUNCTION sku_label(p_sku_id uuid) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(string_agg(o.label, ' · ' ORDER BY g.sort_order, g.id), '')
    FROM product_skus s
    JOIN LATERAL unnest(string_to_array(NULLIF(s.option_key, ''), ',')) AS k(oid) ON true
    JOIN product_variant_options o ON o.id = k.oid::integer
    JOIN product_variants g ON g.id = o.variant_id
   WHERE s.id = p_sku_id
$$;

-- v2: takes stock for every line or none. Old call shape still works (p_order_ref optional).
DROP FUNCTION IF EXISTS reserve_stock(jsonb);
CREATE OR REPLACE FUNCTION reserve_stock(p_items jsonb, p_order_ref text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  l record; p record; v_after integer; v_code text; v_rows integer; v_label text; v_today date := cambodia_today();
BEGIN
  FOR l IN SELECT * FROM resolve_stock_lines(p_items) LOOP
    -- Product row first, always: one lock order (product, then SKU) means no deadlocks
    SELECT id, name, merchant_id, stock_mode, daily_limit, sold_out_until INTO p
      FROM products WHERE id = l.product_id FOR UPDATE;

    IF p.stock_mode = 'made_to_order' THEN
      IF p.sold_out_until IS NOT NULL AND p.sold_out_until >= v_today THEN
        RAISE EXCEPTION '"%" is sold out today', p.name USING ERRCODE = 'P0001';
      END IF;
      IF p.daily_limit IS NOT NULL THEN
        IF l.qty > p.daily_limit THEN
          RAISE EXCEPTION '"%" takes at most % per day', p.name, p.daily_limit USING ERRCODE = 'P0001';
        END IF;
        INSERT INTO product_daily_sales (product_id, day, quantity) VALUES (l.product_id, v_today, l.qty)
          ON CONFLICT (product_id, day) DO UPDATE SET quantity = product_daily_sales.quantity + EXCLUDED.quantity
          WHERE product_daily_sales.quantity + EXCLUDED.quantity <= p.daily_limit;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows = 0 THEN
          RAISE EXCEPTION '"%" is fully booked today', p.name USING ERRCODE = 'P0001';
        END IF;
      ELSE
        INSERT INTO product_daily_sales (product_id, day, quantity) VALUES (l.product_id, v_today, l.qty)
          ON CONFLICT (product_id, day) DO UPDATE SET quantity = product_daily_sales.quantity + EXCLUDED.quantity;
      END IF;
    ELSE
      -- every VARIANT option of the SKU must still be on sale (a paused option blocks it)
      IF (SELECT s.status FROM product_skus s WHERE s.id = l.sku_id) <> 'active'
         OR EXISTS (SELECT 1 FROM product_skus s
                      JOIN LATERAL unnest(string_to_array(NULLIF(s.option_key, ''), ',')) AS k(oid) ON true
                      JOIN product_variant_options o ON o.id = k.oid::integer
                     WHERE s.id = l.sku_id AND o.status <> 'active') THEN
        RAISE EXCEPTION '"%" (%) is not available right now', p.name, COALESCE(sku_label(l.sku_id), 'that option')
          USING ERRCODE = 'P0001';
      END IF;

      -- one conditional UPDATE: the check and the move from available to reserved cannot be split by another buyer
      UPDATE product_skus SET stock = stock - l.qty, reserved_quantity = reserved_quantity + l.qty, updated_at = now()
       WHERE id = l.sku_id AND status = 'active' AND stock >= l.qty
       RETURNING stock, sku_code INTO v_after, v_code;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows = 0 THEN
        v_label := sku_label(l.sku_id);
        IF v_label IS NULL THEN
          RAISE EXCEPTION '"%" just sold out or has fewer left than you asked for', p.name USING ERRCODE = 'P0001';
        END IF;
        RAISE EXCEPTION '"%" (%) just sold out or has fewer left than you asked for', p.name, v_label USING ERRCODE = 'P0001';
      END IF;

      INSERT INTO stock_movements (sku_id, sku_code, product_id, merchant_id, change, reserved_change, stock_after, reason, order_ref, actor_type)
      VALUES (l.sku_id, v_code, l.product_id, p.merchant_id, -l.qty, l.qty, v_after, 'sale', p_order_ref, 'customer');
    END IF;
  END LOOP;
END $$;

-- The order exists now: link the sale rows that were written under its code (the only update the history allows).
CREATE OR REPLACE FUNCTION attach_stock_order(p_order_ref text, p_order_id bigint) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  IF p_order_ref IS NULL OR p_order_id IS NULL THEN RETURN 0; END IF;
  UPDATE stock_movements SET order_id = p_order_id
   WHERE order_ref = p_order_ref AND order_id IS NULL AND reason = 'sale';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- v2: gives stock back. With an order id it is idempotent: a line group is released once.
DROP FUNCTION IF EXISTS release_stock(jsonb);
CREATE OR REPLACE FUNCTION release_stock(p_items jsonb, p_order_id bigint DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  l record; p record; v_after integer; v_code text; v_rows integer; v_day date; v_fulfilled boolean; v_res integer;
BEGIN
  IF p_order_id IS NOT NULL THEN
    SELECT (created_at AT TIME ZONE 'Asia/Phnom_Penh')::date INTO v_day FROM orders WHERE id = p_order_id;
  END IF;
  v_day := COALESCE(v_day, cambodia_today());

  FOR l IN SELECT * FROM resolve_stock_lines(p_items, true) LOOP
    SELECT id, merchant_id, stock_mode INTO p FROM products WHERE id = l.product_id FOR UPDATE;

    IF p_order_id IS NOT NULL THEN
      INSERT INTO order_stock_releases (order_id, product_id, sku_id) VALUES (p_order_id, l.product_id, l.sku_id)
        ON CONFLICT DO NOTHING;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows = 0 THEN CONTINUE; END IF;              -- already given back
    END IF;

    IF p.stock_mode = 'made_to_order' THEN
      UPDATE product_daily_sales SET quantity = GREATEST(quantity - l.qty, 0)
       WHERE product_id = l.product_id AND day = v_day;
    ELSE
      -- cancelled before shipping: the reserved quantity goes back to available.
      -- cancelled after shipping: the goods already left, only the available quantity is restored.
      v_fulfilled := p_order_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM order_stock_fulfilments f
         WHERE f.order_id = p_order_id AND f.product_id = l.product_id AND f.sku_id IS NOT DISTINCT FROM l.sku_id);
      SELECT CASE WHEN v_fulfilled THEN 0 ELSE LEAST(l.qty, reserved_quantity) END INTO v_res
        FROM product_skus WHERE id = l.sku_id;            -- LEAST: orders placed before 043 never reserved anything
      UPDATE product_skus SET stock = stock + l.qty, reserved_quantity = reserved_quantity - COALESCE(v_res, 0), updated_at = now()
       WHERE id = l.sku_id RETURNING stock, sku_code INTO v_after, v_code;
      INSERT INTO stock_movements (sku_id, sku_code, product_id, merchant_id, change, reserved_change, stock_after, reason, order_id, actor_type)
      VALUES (l.sku_id, v_code, l.product_id, p.merchant_id, l.qty, -COALESCE(v_res, 0), v_after, 'order_cancelled', p_order_id, 'system');
    END IF;
  END LOOP;
END $$;

-- The order was shipped: what it reserved is gone for good (reserved quantity down, available untouched).
-- Once per order line group (the marker row), so shipped -> delivered, or two taps, count once.
CREATE OR REPLACE FUNCTION fulfill_stock(p_items jsonb, p_order_id bigint)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE l record; p record; v_rows integer; v_res integer; v_stock integer; v_code text;
BEGIN
  IF p_order_id IS NULL THEN RAISE EXCEPTION 'Invalid stock request' USING ERRCODE = 'P0001'; END IF;
  FOR l IN SELECT * FROM resolve_stock_lines(p_items, true) LOOP
    CONTINUE WHEN l.sku_id IS NULL;                          -- made to order: nothing is reserved
    SELECT id, merchant_id INTO p FROM products WHERE id = l.product_id FOR UPDATE;
    INSERT INTO order_stock_fulfilments (order_id, product_id, sku_id) VALUES (p_order_id, l.product_id, l.sku_id)
      ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    CONTINUE WHEN v_rows = 0;                                -- already fulfilled

    SELECT LEAST(l.qty, reserved_quantity) INTO v_res FROM product_skus WHERE id = l.sku_id;
    IF COALESCE(v_res, 0) > 0 THEN
      UPDATE product_skus SET reserved_quantity = reserved_quantity - v_res, updated_at = now()
       WHERE id = l.sku_id RETURNING stock, sku_code INTO v_stock, v_code;
      INSERT INTO stock_movements (sku_id, sku_code, product_id, merchant_id, change, reserved_change, stock_after, reason, order_id, actor_type)
      VALUES (l.sku_id, v_code, l.product_id, p.merchant_id, 0, -v_res, v_stock, 'order_fulfilled', p_order_id, 'system');
    END IF;
  END LOOP;
END $$;

-- Restock / correction / damaged / lost / returned / import. Exactly one of p_change, p_new_count.
CREATE OR REPLACE FUNCTION adjust_stock(
  p_sku_id uuid, p_change integer DEFAULT NULL, p_new_count integer DEFAULT NULL,
  p_reason text DEFAULT 'correction', p_actor_type text DEFAULT 'system', p_actor_id bigint DEFAULT NULL,
  p_note text DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE s record; v_delta integer; v_new integer;
BEGIN
  IF p_reason NOT IN ('restock', 'correction', 'damaged', 'lost', 'returned', 'import', 'opening_balance', 'closing_balance') THEN
    RAISE EXCEPTION 'Choose a reason for the stock change' USING ERRCODE = 'P0001';
  END IF;
  IF (p_change IS NULL) = (p_new_count IS NULL) THEN
    RAISE EXCEPTION 'Give either the change or the new count' USING ERRCODE = 'P0001';
  END IF;

  SELECT product_id INTO s FROM product_skus WHERE id = p_sku_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'SKU not found' USING ERRCODE = 'P0001'; END IF;
  PERFORM 1 FROM products WHERE id = s.product_id FOR UPDATE;     -- product first, then SKU (same order as reserve)
  SELECT * INTO s FROM product_skus WHERE id = p_sku_id FOR UPDATE;

  v_new := COALESCE(p_new_count, s.stock + p_change);
  v_delta := v_new - s.stock;
  IF v_new < 0 THEN RAISE EXCEPTION 'Stock cannot go below 0 (% in stock)', s.stock USING ERRCODE = 'P0001'; END IF;
  IF p_reason IN ('damaged', 'lost') AND v_delta > 0 THEN
    RAISE EXCEPTION '"%" must reduce the stock', p_reason USING ERRCODE = 'P0001';
  END IF;
  IF p_reason IN ('restock', 'returned') AND v_delta < 0 THEN
    RAISE EXCEPTION '"%" must increase the stock', p_reason USING ERRCODE = 'P0001';
  END IF;
  IF v_delta = 0 THEN RETURN s.stock; END IF;

  UPDATE product_skus SET stock = v_new, updated_at = now() WHERE id = p_sku_id;
  INSERT INTO stock_movements (sku_id, sku_code, product_id, merchant_id, change, stock_after, reason, actor_type, actor_id, note)
  VALUES (p_sku_id, s.sku_code, s.product_id, s.merchant_id, v_delta, v_new, p_reason, p_actor_type, p_actor_id, p_note);
  RETURN v_new;
END $$;

-- Delete an option for good: its SKUs are retired forever. Stock left on them is written off first
-- (closing_balance), or the call refuses unless p_force.
CREATE OR REPLACE FUNCTION retire_option(p_option_id integer, p_force boolean DEFAULT false,
                                         p_actor_type text DEFAULT 'system', p_actor_id bigint DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE v_pid bigint; s record; n integer := 0; v_left integer;
BEGIN
  SELECT g.product_id INTO v_pid FROM product_variant_options o JOIN product_variants g ON g.id = o.variant_id
   WHERE o.id = p_option_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Option not found' USING ERRCODE = 'P0001'; END IF;
  PERFORM 1 FROM products WHERE id = v_pid FOR UPDATE;

  SELECT COALESCE(sum(stock), 0) INTO v_left FROM product_skus
   WHERE product_id = v_pid AND status <> 'retired' AND p_option_id::text = ANY (string_to_array(NULLIF(option_key, ''), ','));
  IF v_left > 0 AND NOT p_force THEN
    RAISE EXCEPTION 'This option still has % in stock. Move it or write it off first.', v_left USING ERRCODE = 'P0001';
  END IF;

  FOR s IN SELECT * FROM product_skus
            WHERE product_id = v_pid AND status <> 'retired'
              AND p_option_id::text = ANY (string_to_array(NULLIF(option_key, ''), ',')) FOR UPDATE LOOP
    IF s.stock > 0 THEN
      INSERT INTO stock_movements (sku_id, sku_code, product_id, merchant_id, change, stock_after, reason, actor_type, actor_id, note)
      VALUES (s.id, s.sku_code, s.product_id, s.merchant_id, -s.stock, 0, 'closing_balance', p_actor_type, p_actor_id, 'Option deleted');
    END IF;
    UPDATE product_skus SET status = 'retired', stock = 0, retired_at = now(), updated_at = now() WHERE id = s.id;
    n := n + 1;
  END LOOP;
  UPDATE product_variant_options SET status = 'retired', is_active = false WHERE id = p_option_id;
  RETURN n;
END $$;

-- ═══════════════════════════════════════════════════════════════
--  5. Move the existing data (design section 6)
-- ═══════════════════════════════════════════════════════════════

-- 5a. Food & Beverage shops sell made-to-order. Their invented stock counts are kept as a closing row.
UPDATE products p SET stock_mode = 'made_to_order'
  FROM merchants m JOIN shop_categories c ON c.id = m.shop_category_id
 WHERE p.merchant_id = m.id AND c.name = 'Food & Beverage';

INSERT INTO stock_movements (sku_id, sku_code, product_id, merchant_id, change, stock_after, reason, actor_type, note)
SELECT NULL, NULL, p.id, p.merchant_id, 0, p.stock, 'closing_balance', 'system',
       'Made to order from now on: the stock count of ' || p.stock || ' is no longer used'
  FROM products p WHERE p.stock_mode = 'made_to_order' AND p.stock > 0;

-- 5b. Option groups of made-to-order products have no stock: they become choices.
--     A colour group is the cake's design colour.
UPDATE product_variants v
   SET kind = 'choice', required = true, selection = 'single',
       group_name = CASE WHEN v.type = 'color' AND v.group_name IN ('Color', 'Colour') THEN 'Design colour' ELSE v.group_name END
  FROM products p
 WHERE v.product_id = p.id AND p.stock_mode = 'made_to_order';

-- 5c. SKUs for every stocked product.
--     * no options: one SKU with today's stock (sync_product_skus seeds it)
--     * exactly one real group (groups with a single option, like "Free size", do not count):
--       each SKU takes its option's stock, BUT ONLY IF the sum of those SKUs is at most the product's old
--       stock number ("never create stock out of nothing", decision 2026-12-06). The old checkout subtracted
--       an order line placed without options from the product number only, so the option counts can be
--       higher than what is really left. If they are higher, every SKU starts at 0 and the product needs a stock take.
--     * two or more real groups (T-shirt, Apple Watch): SKUs start at 0, a stock take is needed
--     Overselling is a bigger risk than showing a product as sold out for a while.
DO $$
DECLARE r record; sk record; v_real integer; v_sum integer; v_old integer;
BEGIN
  FOR r IN SELECT id, stock FROM products WHERE stock_mode = 'stocked' ORDER BY id LOOP
    PERFORM sync_product_skus(r.id);

    SELECT count(*) INTO v_real FROM product_variants v
     WHERE v.product_id = r.id AND v.kind = 'variant'
       AND (SELECT count(*) FROM product_variant_options o WHERE o.variant_id = v.id AND o.status <> 'retired') > 1;
    CONTINUE WHEN v_real > 1;                                   -- stock take needed (SKUs stay at 0)

    -- what each SKU would get from its options
    CREATE TEMP TABLE IF NOT EXISTS _seed (sku_id uuid, seed integer) ON COMMIT DROP;
    TRUNCATE _seed;
    INSERT INTO _seed
    SELECT s.id, GREATEST(COALESCE((
             SELECT min(o.stock_adjust)
               FROM unnest(string_to_array(s.option_key, ',')) AS k(oid)
               JOIN product_variant_options o ON o.id = k.oid::integer
               JOIN product_variants g ON g.id = o.variant_id
              WHERE v_real = 0
                 OR (SELECT count(*) FROM product_variant_options x WHERE x.variant_id = g.id AND x.status <> 'retired') > 1), 0), 0)
      FROM product_skus s
     WHERE s.product_id = r.id AND s.option_key <> '' AND s.stock = 0;

    SELECT COALESCE(sum(seed), 0) INTO v_sum FROM _seed;
    v_old := GREATEST(r.stock, 0);
    CONTINUE WHEN v_sum > v_old;                                -- would create stock out of nothing: stock take needed

    FOR sk IN SELECT k.sku_id, k.seed, p.sku_code, p.product_id, p.merchant_id
               FROM _seed k JOIN product_skus p ON p.id = k.sku_id WHERE k.seed > 0 LOOP
      UPDATE product_skus SET stock = sk.seed WHERE id = sk.sku_id;
      INSERT INTO stock_movements (sku_id, sku_code, product_id, merchant_id, change, stock_after, reason, note)
      VALUES (sk.sku_id, sk.sku_code, sk.product_id, sk.merchant_id, sk.seed, sk.seed, 'opening_balance', 'Starting stock from the options');
    END LOOP;
  END LOOP;
END $$;

-- products.stock = total of active SKUs (see recount_product_stock)
UPDATE products p
   SET stock = COALESCE((SELECT sum(s.stock) FROM product_skus s WHERE s.product_id = p.id AND s.status = 'active'), 0)
 WHERE p.stock_mode = 'stocked' AND EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = p.id);

-- order lines from the past keep their labels; the SKU code goes on new lines only.

-- ═══════════════════════════════════════════════════════════════
--  6. Triggers (created after the data move, so it needs no special handling)
-- ═══════════════════════════════════════════════════════════════

-- 6a. The stock history is append-only. The one allowed update links a sale to its order once the order exists.
CREATE OR REPLACE FUNCTION stock_movements_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.order_id IS NULL AND NEW.order_id IS NOT NULL
     AND (to_jsonb(NEW) - 'order_id') = (to_jsonb(OLD) - 'order_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'The stock history cannot be changed or deleted' USING ERRCODE = 'P0001';
END $$;
DROP TRIGGER IF EXISTS stock_movements_guard_trg ON stock_movements;
CREATE TRIGGER stock_movements_guard_trg BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION stock_movements_guard();

-- 6b. A SKU code locks after the first real stock movement or order (the opening / closing rows do not count)
CREATE OR REPLACE FUNCTION product_skus_code_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sku_code IS DISTINCT FROM OLD.sku_code THEN
    IF EXISTS (SELECT 1 FROM stock_movements m WHERE m.sku_id = OLD.id AND m.reason NOT IN ('opening_balance', 'closing_balance'))
       OR EXISTS (SELECT 1 FROM order_items i WHERE i.sku_id = OLD.id) THEN
      RAISE EXCEPTION 'This SKU code is locked: it already has stock movements or orders' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF NEW.product_id <> OLD.product_id OR NEW.merchant_id <> OLD.merchant_id THEN
    RAISE EXCEPTION 'A SKU cannot move to another product' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'retired' AND OLD.status <> 'retired' THEN NEW.retired_at := now(); END IF;
  IF OLD.status = 'retired' AND NEW.status <> 'retired' THEN
    RAISE EXCEPTION 'A retired SKU stays retired' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS product_skus_code_guard_trg ON product_skus;
CREATE TRIGGER product_skus_code_guard_trg BEFORE UPDATE ON product_skus
  FOR EACH ROW EXECUTE FUNCTION product_skus_code_guard();

-- 6c. products.stock follows the SKUs
CREATE OR REPLACE FUNCTION product_skus_total() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM recount_product_stock(COALESCE(NEW.product_id, OLD.product_id));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS product_skus_total_trg ON product_skus;
CREATE TRIGGER product_skus_total_trg AFTER INSERT OR DELETE OR UPDATE OF stock, status ON product_skus
  FOR EACH ROW EXECUTE FUNCTION product_skus_total();

-- 6d. Deleting an option row (older code does this) retires its SKUs and writes the stock off, never loses it silently
CREATE OR REPLACE FUNCTION option_deleted_retire_skus() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE v_pid bigint; s record;
BEGIN
  SELECT g.product_id INTO v_pid FROM product_variants g WHERE g.id = OLD.variant_id;
  IF v_pid IS NULL THEN RETURN OLD; END IF;            -- the whole product or group is being deleted
  FOR s IN SELECT * FROM product_skus
            WHERE product_id = v_pid AND status <> 'retired'
              AND OLD.id::text = ANY (string_to_array(NULLIF(option_key, ''), ',')) LOOP
    IF s.stock > 0 THEN
      INSERT INTO stock_movements (sku_id, sku_code, product_id, merchant_id, change, stock_after, reason, note)
      VALUES (s.id, s.sku_code, s.product_id, s.merchant_id, -s.stock, 0, 'closing_balance', 'Option deleted');
    END IF;
    UPDATE product_skus SET status = 'retired', stock = 0, updated_at = now() WHERE id = s.id;
  END LOOP;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS option_deleted_retire_skus_trg ON product_variant_options;
CREATE TRIGGER option_deleted_retire_skus_trg BEFORE DELETE ON product_variant_options
  FOR EACH ROW EXECUTE FUNCTION option_deleted_retire_skus();

-- 6e. is_active (old) and status (new) stay in step; limits: 3 variant groups, 30 options per group
CREATE OR REPLACE FUNCTION option_status_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE v_n integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_active IS FALSE AND NEW.status = 'active' THEN NEW.status := 'paused'; END IF;
    SELECT count(*) INTO v_n FROM product_variant_options WHERE variant_id = NEW.variant_id AND status <> 'retired';
    IF v_n >= 30 AND NEW.status <> 'retired' THEN
      RAISE EXCEPTION 'A group can have at most 30 options' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.is_active := (NEW.status = 'active');
  ELSIF NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    NEW.status := CASE WHEN NEW.is_active THEN 'active' ELSE 'paused' END;
  END IF;
  IF OLD.status = 'retired' AND TG_OP = 'UPDATE' AND NEW.status <> 'retired' THEN
    RAISE EXCEPTION 'A deleted option stays deleted: add a new one' USING ERRCODE = 'P0001';
  END IF;
  NEW.is_active := (NEW.status = 'active');
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS option_status_sync_trg ON product_variant_options;
CREATE TRIGGER option_status_sync_trg BEFORE INSERT OR UPDATE ON product_variant_options
  FOR EACH ROW EXECUTE FUNCTION option_status_sync();

CREATE OR REPLACE FUNCTION variant_group_limit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'variant' AND (TG_OP = 'INSERT' OR OLD.kind <> 'variant') THEN
    IF (SELECT count(*) FROM product_variants WHERE product_id = NEW.product_id AND kind = 'variant' AND id <> NEW.id) >= 3 THEN
      RAISE EXCEPTION 'A product can have at most 3 variant groups. Make one a choice if it does not need its own stock.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS variant_group_limit_trg ON product_variants;
CREATE TRIGGER variant_group_limit_trg BEFORE INSERT OR UPDATE OF kind ON product_variants
  FOR EACH ROW EXECUTE FUNCTION variant_group_limit();

-- ═══════════════════════════════════════════════════════════════
--  7. Permissions (same approach as 026: only the backend calls these)
-- ═══════════════════════════════════════════════════════════════

REVOKE ALL ON FUNCTION reserve_stock(jsonb, text)               FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION release_stock(jsonb, bigint)             FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION fulfill_stock(jsonb, bigint)             FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION adjust_stock(uuid, integer, integer, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION attach_stock_order(text, bigint)         FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION retire_option(integer, boolean, text, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION sync_product_skus(bigint)                FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION recount_product_stock(bigint)            FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION regenerate_sku_codes(bigint)             FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION resolve_stock_lines(jsonb, boolean)     FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE product_skus, stock_movements, product_daily_sales, order_stock_releases, order_stock_fulfilments FROM anon, authenticated;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION reserve_stock(jsonb, text), release_stock(jsonb, bigint), fulfill_stock(jsonb, bigint),
      adjust_stock(uuid, integer, integer, text, text, bigint, text), attach_stock_order(text, bigint),
      retire_option(integer, boolean, text, bigint), sync_product_skus(bigint), recount_product_stock(bigint), regenerate_sku_codes(bigint),
      resolve_stock_lines(jsonb, boolean) TO service_role;
    GRANT ALL ON TABLE product_skus, stock_movements, product_daily_sales, order_stock_releases, order_stock_fulfilments TO service_role;
  END IF;
END $$;

-- ═══════════════════════════════════════════════════════════════
--  8. Check: the totals must match, or nothing is kept
-- ═══════════════════════════════════════════════════════════════

DO $$
DECLARE bad text;
BEGIN
  -- a stocked product without options must keep exactly its old stock
  SELECT string_agg(p.id || ' (' || p.name || ': was ' || o.old_stock || ', now ' || p.stock || ')', '; ') INTO bad
    FROM products p JOIN _old_totals o ON o.product_id = p.id
   WHERE p.stock_mode = 'stocked' AND NOT o.had_options AND p.stock <> o.old_stock;
  IF bad IS NOT NULL THEN RAISE EXCEPTION '043 stopped: stock totals changed for %', bad; END IF;

  -- every stocked product has at least one SKU, and products.stock equals the SKU total
  SELECT string_agg(p.id::text, ', ') INTO bad FROM products p
   WHERE p.stock_mode = 'stocked' AND NOT EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = p.id);
  IF bad IS NOT NULL THEN RAISE EXCEPTION '043 stopped: stocked products without a SKU: %', bad; END IF;

  SELECT string_agg(p.id::text, ', ') INTO bad FROM products p
   WHERE p.stock_mode = 'stocked'
     AND p.stock <> COALESCE((SELECT sum(s.stock) FROM product_skus s WHERE s.product_id = p.id AND s.status = 'active'), 0);
  IF bad IS NOT NULL THEN RAISE EXCEPTION '043 stopped: products.stock differs from the SKU total for %', bad; END IF;
END $$;

-- The report you read after running it (also the check list for the shops)
SELECT p.id AS product_id, p.name, m.name AS shop, p.stock_mode,
       o.old_stock AS stock_before, p.stock AS stock_after,
       (SELECT count(*) FROM product_skus s WHERE s.product_id = p.id) AS skus,
       COALESCE((SELECT max(t.total) FROM (SELECT sum(x.stock_adjust) AS total FROM product_variant_options x
                   JOIN product_variants g ON g.id = x.variant_id
                  WHERE g.product_id = p.id AND g.kind = 'variant' GROUP BY g.id) t), 0) AS options_total,
       CASE WHEN p.stock_mode = 'made_to_order' THEN 'made to order: the old count is no longer used'
            WHEN o.had_options AND p.stock = 0 AND o.old_stock > 0 THEN 'SKUs at 0: option counts are missing, inconsistent or higher than the old product stock'
            WHEN p.stock <> o.old_stock THEN 'total differs: options added up to less than the old product number'
            ELSE 'same' END AS reason,
       CASE WHEN p.stock_mode = 'made_to_order' THEN 'none'
            WHEN o.had_options AND p.stock = 0 AND o.old_stock > 0 THEN 'STOCK TAKE REQUIRED'
            ELSE 'none' END AS action
  FROM products p JOIN merchants m ON m.id = p.merchant_id JOIN _old_totals o ON o.product_id = p.id
 ORDER BY (CASE WHEN o.had_options AND p.stock = 0 AND o.old_stock > 0 AND p.stock_mode = 'stocked' THEN 0 ELSE 1 END), p.merchant_id, p.id;

COMMIT;

NOTIFY pgrst, 'reload schema';
