-- 043_rollback.sql
-- Undoes 043_inventory_foundation.sql. Tested on a throw-away local database (see tests/043_run.sh):
-- after the rollback the schema of every touched table is identical to before 043.
--
-- NOT applied anywhere. Run it only if 043 causes trouble. Read this first:
--
--  * It brings back the migration 026 functions, so the old backend works exactly as before.
--  * Stock numbers are carried back: each stocked product keeps its total (products.stock), and every
--    option gets its stock_adjust back as "the stock of all SKUs that use this option" (the old
--    per-option meaning). Made-to-order products keep their old stock number untouched.
--  * The stock history and the SKUs are NOT thrown away: they are copied to
--    stock_movements_043_archive, product_skus_043_archive and product_daily_sales_043_archive
--    before the tables are dropped. Drop the archives yourself later if you do not need them.
--  * Deleted ("retired") options are removed again, as the old code did when an option was deleted.
--  * Kept on purpose (harmless to the old code): products that became made-to-order keep their data,
--    and option groups that became choices keep that data; the cake's "Design colour" group keeps its new name.
--  * Orders placed while 043 was live keep their lines; their new columns (sku_id, choices, ...) are dropped.

BEGIN;

-- 1. Triggers first (so the next steps do not fire them)
DROP TRIGGER IF EXISTS product_skus_total_trg          ON product_skus;
DROP TRIGGER IF EXISTS product_skus_code_guard_trg     ON product_skus;
DROP TRIGGER IF EXISTS stock_movements_guard_trg       ON stock_movements;
DROP TRIGGER IF EXISTS option_deleted_retire_skus_trg  ON product_variant_options;
DROP TRIGGER IF EXISTS option_status_sync_trg          ON product_variant_options;
DROP TRIGGER IF EXISTS variant_group_limit_trg         ON product_variants;

-- 2. Carry the stock back into the old places
UPDATE product_variant_options o
   SET stock_adjust = COALESCE((
         SELECT sum(s.stock) FROM product_skus s
          WHERE s.product_id = v.product_id AND s.status = 'active'
            AND o.id::text = ANY (string_to_array(NULLIF(s.option_key, ''), ','))), 0)
  FROM product_variants v
  JOIN products p ON p.id = v.product_id
 WHERE v.id = o.variant_id AND v.kind = 'variant' AND p.stock_mode = 'stocked'
   AND o.status <> 'retired'
   AND EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = v.product_id);

UPDATE products p
   SET stock = COALESCE((SELECT sum(s.stock) FROM product_skus s WHERE s.product_id = p.id AND s.status = 'active'), 0)
 WHERE p.stock_mode = 'stocked' AND EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = p.id);

-- retired options go (the old code deleted them)
DELETE FROM product_variant_options WHERE status = 'retired';

-- 3. Keep the history and the SKUs as archives
CREATE TABLE IF NOT EXISTS stock_movements_043_archive    AS SELECT * FROM stock_movements;
CREATE TABLE IF NOT EXISTS product_skus_043_archive       AS SELECT * FROM product_skus;
CREATE TABLE IF NOT EXISTS product_daily_sales_043_archive AS SELECT * FROM product_daily_sales;

-- 4. New columns and constraints on the old tables
ALTER TABLE cart_items  DROP CONSTRAINT IF EXISTS cart_items_sku_fk;
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_sku_fk;
ALTER TABLE cart_items  DROP COLUMN IF EXISTS sku_id, DROP COLUMN IF EXISTS choices;
ALTER TABLE order_items DROP COLUMN IF EXISTS sku_id, DROP COLUMN IF EXISTS choices, DROP COLUMN IF EXISTS lead_time_minutes;
ALTER TABLE orders      DROP COLUMN IF EXISTS earliest_ready_at, DROP COLUMN IF EXISTS scheduled_for;
ALTER TABLE merchants   DROP COLUMN IF EXISTS default_lead_time_minutes;

ALTER TABLE products
  DROP CONSTRAINT IF EXISTS products_stock_mode_chk, DROP CONSTRAINT IF EXISTS products_daily_limit_chk,
  DROP CONSTRAINT IF EXISTS products_lead_chk,       DROP CONSTRAINT IF EXISTS products_low_stock_chk;
ALTER TABLE products
  DROP COLUMN IF EXISTS stock_mode, DROP COLUMN IF EXISTS daily_limit, DROP COLUMN IF EXISTS sold_out_until,
  DROP COLUMN IF EXISTS low_stock_threshold, DROP COLUMN IF EXISTS lead_time_minutes, DROP COLUMN IF EXISTS unit;

ALTER TABLE product_variant_options
  DROP CONSTRAINT IF EXISTS product_variant_options_status_chk, DROP CONSTRAINT IF EXISTS product_variant_options_lead_chk;
ALTER TABLE product_variant_options DROP COLUMN IF EXISTS status, DROP COLUMN IF EXISTS lead_time_minutes;

ALTER TABLE product_variants
  DROP CONSTRAINT IF EXISTS product_variants_kind_chk, DROP CONSTRAINT IF EXISTS product_variants_selection_chk,
  DROP CONSTRAINT IF EXISTS product_variants_variant_rules_chk, DROP CONSTRAINT IF EXISTS product_variants_select_range_chk;
ALTER TABLE product_variants
  DROP COLUMN IF EXISTS kind, DROP COLUMN IF EXISTS selection, DROP COLUMN IF EXISTS required,
  DROP COLUMN IF EXISTS min_select, DROP COLUMN IF EXISTS max_select, DROP COLUMN IF EXISTS max_length,
  DROP COLUMN IF EXISTS linked_attribute_key;

-- 5. New tables
DROP TABLE IF EXISTS order_stock_fulfilments;
DROP TABLE IF EXISTS order_stock_releases;
DROP TABLE IF EXISTS stock_movements;
DROP TABLE IF EXISTS product_daily_sales;
DROP TABLE IF EXISTS product_skus;

-- 6. New functions
DROP FUNCTION IF EXISTS reserve_stock(jsonb, text);
DROP FUNCTION IF EXISTS release_stock(jsonb, bigint);
DROP FUNCTION IF EXISTS fulfill_stock(jsonb, bigint);
DROP FUNCTION IF EXISTS adjust_stock(uuid, integer, integer, text, text, bigint, text);
DROP FUNCTION IF EXISTS attach_stock_order(text, bigint);
DROP FUNCTION IF EXISTS retire_option(integer, boolean, text, bigint);
DROP FUNCTION IF EXISTS sync_product_skus(bigint);
DROP FUNCTION IF EXISTS recount_product_stock(bigint);
DROP FUNCTION IF EXISTS resolve_stock_lines(jsonb, boolean);
DROP FUNCTION IF EXISTS sku_label(uuid);
DROP FUNCTION IF EXISTS regenerate_sku_codes(bigint);
DROP FUNCTION IF EXISTS sku_free_code(bigint, text, uuid);
DROP FUNCTION IF EXISTS sku_base_code(bigint, text);
DROP FUNCTION IF EXISTS sku_abbr(text);
DROP FUNCTION IF EXISTS product_combination_count(bigint);
DROP FUNCTION IF EXISTS cambodia_today();
DROP FUNCTION IF EXISTS stock_movements_guard();
DROP FUNCTION IF EXISTS product_skus_code_guard();
DROP FUNCTION IF EXISTS product_skus_total();
DROP FUNCTION IF EXISTS option_deleted_retire_skus();
DROP FUNCTION IF EXISTS option_status_sync();
DROP FUNCTION IF EXISTS variant_group_limit();

-- 7. The migration 026 functions, exactly as they were
CREATE OR REPLACE FUNCTION reserve_stock(p_items jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_line  jsonb;
  v_pid   bigint;
  v_qty   integer;
  v_opt   bigint;
  v_rows  integer;
  v_name  text;
  v_label text;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'Invalid stock request' USING ERRCODE = 'P0001';
  END IF;

  -- Fixed lock order (product id, then option id): two overlapping orders can never deadlock.
  FOR v_line IN
    SELECT value FROM jsonb_array_elements(p_items) ORDER BY (value->>'product_id')::bigint
  LOOP
    v_pid := (v_line->>'product_id')::bigint;
    v_qty := (v_line->>'quantity')::integer;
    IF v_pid IS NULL OR v_qty IS NULL OR v_qty < 1 THEN
      RAISE EXCEPTION 'Invalid stock request' USING ERRCODE = 'P0001';
    END IF;

    IF jsonb_array_length(COALESCE(v_line->'option_ids', '[]'::jsonb)) = 0 THEN
      -- Plain product: its own stock is the limit. The check and the subtraction are one
      -- statement, so two buyers of the last unit cannot both pass.
      UPDATE products SET stock = stock - v_qty WHERE id = v_pid AND stock >= v_qty;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows = 0 THEN
        SELECT name INTO v_name FROM products WHERE id = v_pid;
        RAISE EXCEPTION '"%" just sold out or has fewer left than you asked for', COALESCE(v_name, 'An item')
          USING ERRCODE = 'P0001';
      END IF;
    ELSE
      UPDATE products SET stock = GREATEST(stock - v_qty, 0) WHERE id = v_pid;
      FOR v_opt IN
        SELECT o::bigint FROM jsonb_array_elements_text(v_line->'option_ids') AS t(o) ORDER BY 1
      LOOP
        UPDATE product_variant_options SET stock_adjust = COALESCE(stock_adjust, 0) - v_qty
         WHERE id = v_opt AND COALESCE(stock_adjust, 0) >= v_qty;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows = 0 THEN
          SELECT o.label, p.name INTO v_label, v_name
            FROM product_variant_options o
            JOIN product_variants v ON v.id = o.variant_id
            JOIN products p ON p.id = v.product_id
           WHERE o.id = v_opt;
          RAISE EXCEPTION '"%" (%) just sold out or has fewer left than you asked for',
            COALESCE(v_name, 'An item'), COALESCE(v_label, 'that option')
            USING ERRCODE = 'P0001';
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION release_stock(p_items jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_line jsonb;
  v_pid  bigint;
  v_qty  integer;
  v_opt  bigint;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'Invalid stock request' USING ERRCODE = 'P0001';
  END IF;

  FOR v_line IN
    SELECT value FROM jsonb_array_elements(p_items) ORDER BY (value->>'product_id')::bigint
  LOOP
    v_pid := (v_line->>'product_id')::bigint;
    v_qty := (v_line->>'quantity')::integer;
    IF v_pid IS NULL OR v_qty IS NULL OR v_qty < 1 THEN
      RAISE EXCEPTION 'Invalid stock request' USING ERRCODE = 'P0001';
    END IF;

    UPDATE products SET stock = stock + v_qty WHERE id = v_pid;
    FOR v_opt IN
      SELECT o::bigint FROM jsonb_array_elements_text(COALESCE(v_line->'option_ids', '[]'::jsonb)) AS t(o) ORDER BY 1
    LOOP
      UPDATE product_variant_options SET stock_adjust = COALESCE(stock_adjust, 0) + v_qty WHERE id = v_opt;
    END LOOP;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION reserve_stock(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION release_stock(jsonb) FROM PUBLIC, anon, authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION reserve_stock(jsonb), release_stock(jsonb) TO service_role;
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
