-- 043_inventory_test.sql
-- Tests for migration 043 (Inventory Foundation, Stage A).
-- Run AFTER 043. Everything happens in a transaction that is ROLLED BACK at the end:
-- no data is kept. Success = the last result row says "ALL CHECKS PASSED"; a failed check
-- raises an error that names it. Safe to read; do NOT run on production before you decide to.
-- (Two sessions competing for the last unit is tested separately: 043_concurrency_test.sh.)

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.expect_error(p_sql text, p_contains text, p_label text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE msg text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    msg := SQLERRM;
  END;
  IF msg IS NULL THEN RAISE EXCEPTION 'CHECK FAILED (%): expected an error, got none', p_label; END IF;
  IF position(lower(p_contains) IN lower(msg)) = 0 THEN
    RAISE EXCEPTION 'CHECK FAILED (%): error was "%", expected it to contain "%"', p_label, msg, p_contains;
  END IF;
END $$;

-- ── A. Migrated data ────────────────────────────────────────────────────────
DO $$
DECLARE n integer; s integer; g record;
BEGIN
  -- A1 cake shop products are made to order, no SKUs, closing rows keep the old counts
  SELECT count(*) INTO n FROM products WHERE merchant_id = 1 AND stock_mode = 'made_to_order';
  IF n <> 3 THEN RAISE EXCEPTION 'A1 FAILED: % cakes made to order (expected 3)', n; END IF;
  SELECT count(*) INTO n FROM product_skus WHERE product_id IN (1, 2, 3);
  IF n <> 0 THEN RAISE EXCEPTION 'A1 FAILED: made-to-order products must have no SKUs (% found)', n; END IF;
  SELECT count(*) INTO n FROM stock_movements WHERE reason = 'closing_balance' AND product_id IN (1, 2, 3) AND sku_id IS NULL;
  IF n <> 3 THEN RAISE EXCEPTION 'A1 FAILED: % closing rows for cakes (expected 3)', n; END IF;

  -- A2 the cake's colour group became the choice "Design colour"
  SELECT kind, group_name, required, selection INTO g FROM product_variants WHERE id = 1;
  IF g.kind <> 'choice' OR g.group_name <> 'Design colour' OR NOT g.required OR g.selection <> 'single' THEN
    RAISE EXCEPTION 'A2 FAILED: cake colour group is %', g;
  END IF;

  -- A3 plain products: one SKU each with today's stock and an opening row
  SELECT count(*), COALESCE(sum(stock), 0) INTO n, s FROM product_skus WHERE product_id IN (10, 11, 12, 41);
  IF n <> 4 OR s <> 7 + 12 + 0 + 12 THEN RAISE EXCEPTION 'A3 FAILED: plain SKUs % with stock % (expected 4 / 31)', n, s; END IF;
  IF (SELECT count(*) FROM product_skus WHERE product_id IN (10, 11, 12, 41) AND option_key <> '') > 0 THEN
    RAISE EXCEPTION 'A3 FAILED: a plain product SKU has an option key';
  END IF;

  -- A4 Lip Oil: one SKU per colour, exact counts
  IF (SELECT array_agg(stock ORDER BY option_key) FROM product_skus WHERE product_id = 20) <> ARRAY[4, 4, 4] THEN
    RAISE EXCEPTION 'A4 FAILED: Lip Oil SKU stock is not 4/4/4';
  END IF;

  -- A5 shirt: options add up to 6 but the old product number was 2 (4 were sold on lines without options):
  --    never create stock out of nothing -> all 4 SKUs at 0, stock take required
  SELECT count(*), sum(stock) INTO n, s FROM product_skus WHERE product_id = 30;
  IF n <> 4 OR s <> 0 THEN RAISE EXCEPTION 'A5 FAILED: shirt has % SKUs / % stock (expected 4 / 0)', n, s; END IF;
  IF (SELECT stock FROM products WHERE id = 30) <> 0 THEN RAISE EXCEPTION 'A5 FAILED: shirt product total'; END IF;
  -- A5b Lip Oil: options 12 <= old product number 25 -> seeded 4/4/4, total 12
  IF (SELECT stock FROM products WHERE id = 20) <> 12 THEN RAISE EXCEPTION 'A5b FAILED: Lip Oil total is not 12'; END IF;

  -- A6 T-shirt 6 x 4 = 24 SKUs at 0, Apple Watch 2 x 2 = 4 SKUs at 0, products total 0
  SELECT count(*), sum(stock) INTO n, s FROM product_skus WHERE product_id = 31;
  IF n <> 24 OR s <> 0 THEN RAISE EXCEPTION 'A6 FAILED: T-shirt % SKUs / % stock', n, s; END IF;
  SELECT count(*), sum(stock) INTO n, s FROM product_skus WHERE product_id = 40;
  IF n <> 4 OR s <> 0 THEN RAISE EXCEPTION 'A6 FAILED: Apple Watch % SKUs / % stock', n, s; END IF;
  IF (SELECT stock FROM products WHERE id = 31) <> 0 THEN RAISE EXCEPTION 'A6 FAILED: T-shirt product total'; END IF;

  -- A7 SKU codes are unique per shop, look like <product>-<abbr>
  IF EXISTS (SELECT 1 FROM product_skus GROUP BY merchant_id, sku_code HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'A7 FAILED: duplicate SKU codes';
  END IF;
  IF (SELECT sku_code FROM product_skus WHERE product_id = 20 AND option_key = '4') <> 'PHK-RED' THEN
    RAISE EXCEPTION 'A7 FAILED: Lip Oil Red code is %', (SELECT sku_code FROM product_skus WHERE product_id = 20 AND option_key = '4');
  END IF;

  -- A8 the history explains every SKU's stock (the invariant)
  IF EXISTS (SELECT 1 FROM product_skus s WHERE s.stock <> COALESCE((SELECT sum(change) FROM stock_movements m WHERE m.sku_id = s.id), 0)) THEN
    RAISE EXCEPTION 'A8 FAILED: a SKU stock differs from the sum of its movements';
  END IF;
  -- A9 products.stock equals the SKU total for every stocked product
  IF EXISTS (SELECT 1 FROM products p WHERE p.stock_mode = 'stocked'
               AND p.stock <> COALESCE((SELECT sum(stock) FROM product_skus s WHERE s.product_id = p.id AND s.status = 'active'), 0)) THEN
    RAISE EXCEPTION 'A9 FAILED: product total differs from SKU total';
  END IF;
END $$;

-- ── B. Reserving and releasing stock ────────────────────────────────────────
DO $$
DECLARE
  v_sku uuid; v_sku2 uuid; v_after integer; n integer; v_order bigint; v_prod bigint; v_prod2 bigint;
  v_group integer; v_opt integer; v_choice_group integer; v_choice_opt integer; o_m integer; o_l integer;
BEGIN
  -- a product with Size M(2) / L(5) variants + a choice group
  INSERT INTO products (name, merchant_id, base_price, stock) VALUES ('TEST tee', 4, 10, 0) RETURNING id INTO v_prod;
  INSERT INTO product_variants (product_id, group_name, type) VALUES (v_prod, 'Size', 'size') RETURNING id INTO v_group;
  INSERT INTO product_variant_options (variant_id, label) VALUES (v_group, 'M') RETURNING id INTO o_m;
  INSERT INTO product_variant_options (variant_id, label) VALUES (v_group, 'L') RETURNING id INTO o_l;
  PERFORM sync_product_skus(v_prod);
  SELECT id INTO v_sku FROM product_skus WHERE product_id = v_prod AND option_key = o_m::text;
  SELECT id INTO v_sku2 FROM product_skus WHERE product_id = v_prod AND option_key = o_l::text;
  PERFORM adjust_stock(v_sku, p_new_count => 2, p_reason => 'restock');
  PERFORM adjust_stock(v_sku2, p_change => 5, p_reason => 'restock');
  IF (SELECT stock FROM products WHERE id = v_prod) <> 7 THEN RAISE EXCEPTION 'B0 FAILED: product total is not 7'; END IF;

  -- B1 sell 1 M (old payload shape: option_ids only)
  PERFORM reserve_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1, 'option_ids', jsonb_build_array(o_m))), 'TESTREF-1');
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> 1 THEN RAISE EXCEPTION 'B1 FAILED: M should have 1 left'; END IF;
  IF (SELECT stock FROM products WHERE id = v_prod) <> 6 THEN RAISE EXCEPTION 'B1 FAILED: product total should be 6'; END IF;

  -- B2 M and L are separate: L is untouched
  IF (SELECT stock FROM product_skus WHERE id = v_sku2) <> 5 THEN RAISE EXCEPTION 'B2 FAILED: L changed'; END IF;

  -- B3 asking for more than is left fails and says which one
  PERFORM pg_temp.expect_error(format('SELECT reserve_stock(%L::jsonb)',
      jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 2, 'option_ids', jsonb_build_array(o_m)))::text),
      'TEST tee" (M)', 'B3 sold-out message names the item');

  -- B4 all or nothing: a two-line order whose second line fails takes nothing
  PERFORM pg_temp.expect_error(format('SELECT reserve_stock(%L::jsonb)',
      jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1, 'option_ids', jsonb_build_array(o_l)),
                        jsonb_build_object('product_id', v_prod, 'quantity', 9, 'option_ids', jsonb_build_array(o_m)))::text),
      'sold out', 'B4 failing line');
  IF (SELECT stock FROM product_skus WHERE id = v_sku2) <> 5 THEN RAISE EXCEPTION 'B4 FAILED: L was taken although the order failed'; END IF;

  -- B5 choices never take stock and never identify a SKU
  INSERT INTO product_variants (product_id, group_name, type, kind, selection, required)
    VALUES (v_prod, 'Gift wrap', 'custom', 'choice', 'single', false) RETURNING id INTO v_choice_group;
  INSERT INTO product_variant_options (variant_id, label, price_adjust) VALUES (v_choice_group, 'Yes', 1) RETURNING id INTO v_choice_opt;
  PERFORM reserve_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1,
            'option_ids', jsonb_build_array(o_l, v_choice_opt))));
  IF (SELECT stock FROM product_skus WHERE id = v_sku2) <> 4 THEN RAISE EXCEPTION 'B5 FAILED: L should have 4'; END IF;
  IF (SELECT count(*) FROM product_skus WHERE product_id = v_prod) <> 2 THEN RAISE EXCEPTION 'B5 FAILED: a choice created a SKU'; END IF;

  -- B6 every change wrote exactly one history row, sale rows carry the order ref
  IF (SELECT count(*) FROM stock_movements WHERE sku_id = v_sku AND reason = 'sale') <> 1 THEN RAISE EXCEPTION 'B6 FAILED: sale rows for M'; END IF;
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> (SELECT sum(change) FROM stock_movements WHERE sku_id = v_sku) THEN
    RAISE EXCEPTION 'B6 FAILED: M stock differs from its history';
  END IF;

  -- B7 the order exists: link the sale to it; cancelling gives stock back ONCE
  INSERT INTO orders (order_code, merchant_id, total) VALUES ('TESTREF-1', 4, 10) RETURNING id INTO v_order;
  IF attach_stock_order('TESTREF-1', v_order) <> 1 THEN RAISE EXCEPTION 'B7 FAILED: attach did not link the sale'; END IF;
  PERFORM release_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1, 'option_ids', jsonb_build_array(o_m))), v_order);
  PERFORM release_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1, 'option_ids', jsonb_build_array(o_m))), v_order);
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> 2 THEN RAISE EXCEPTION 'B7 FAILED: M should be back to 2 (released twice?)'; END IF;
  IF (SELECT count(*) FROM stock_movements WHERE order_id = v_order AND reason = 'order_cancelled') <> 1 THEN
    RAISE EXCEPTION 'B7 FAILED: expected one order_cancelled row';
  END IF;
  IF (SELECT count(*) FROM stock_movements WHERE order_id = v_order AND reason = 'sale') <> 1 THEN
    RAISE EXCEPTION 'B7 FAILED: the sale row is not linked to the order';
  END IF;

  -- B8 a paused option cannot be bought; un-pausing brings it back with the same SKU
  UPDATE product_variant_options SET status = 'paused' WHERE id = o_l;
  PERFORM pg_temp.expect_error(format('SELECT reserve_stock(%L::jsonb)',
      jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1, 'option_ids', jsonb_build_array(o_l)))::text),
      'not available', 'B8 paused option');
  IF (SELECT is_active FROM product_variant_options WHERE id = o_l) THEN RAISE EXCEPTION 'B8 FAILED: is_active not in step with status'; END IF;
  UPDATE product_variant_options SET is_active = true WHERE id = o_l;      -- the OLD way to switch it back on
  IF (SELECT status FROM product_variant_options WHERE id = o_l) <> 'active' THEN RAISE EXCEPTION 'B8 FAILED: status not in step with is_active'; END IF;
  PERFORM reserve_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1, 'option_ids', jsonb_build_array(o_l))));

  -- B9 sku_id in the payload is used directly (what the new backend sends)
  PERFORM reserve_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1, 'sku_id', v_sku2)));
  IF (SELECT stock FROM product_skus WHERE id = v_sku2) <> 2 THEN RAISE EXCEPTION 'B9 FAILED: L should be 2'; END IF;
  PERFORM pg_temp.expect_error(format('SELECT reserve_stock(%L::jsonb)',
      jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1, 'sku_id', (SELECT id FROM product_skus WHERE product_id = 10 LIMIT 1)))::text),
      'no longer available', 'B9 a SKU of another product is refused');

  -- B10 failure path: release without an order id puts stock back (the order was never created)
  PERFORM release_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1, 'sku_id', v_sku2)));
  IF (SELECT stock FROM product_skus WHERE id = v_sku2) <> 3 THEN RAISE EXCEPTION 'B10 FAILED: L should be 3'; END IF;
END $$;

-- ── C. Made to order: daily limit ───────────────────────────────────────────
DO $$
DECLARE v_order bigint; v_order2 bigint; q integer; l jsonb;
BEGIN
  UPDATE products SET daily_limit = 2 WHERE id = 1;
  l := jsonb_build_array(jsonb_build_object('product_id', 1, 'quantity', 2));
  INSERT INTO orders (order_code, merchant_id, total) VALUES ('TESTCAKE-1', 1, 40) RETURNING id INTO v_order;

  PERFORM reserve_stock(l);                                                       -- 2 of 2
  PERFORM pg_temp.expect_error(format('SELECT reserve_stock(%L::jsonb)',
      jsonb_build_array(jsonb_build_object('product_id', 1, 'quantity', 1))::text), 'fully booked', 'C1 limit holds');
  SELECT quantity INTO q FROM product_daily_sales WHERE product_id = 1 AND day = cambodia_today();
  IF q <> 2 THEN RAISE EXCEPTION 'C1 FAILED: daily count is %', q; END IF;

  PERFORM release_stock(l, v_order);                                               -- cancel: frees the slots
  SELECT quantity INTO q FROM product_daily_sales WHERE product_id = 1 AND day = cambodia_today();
  IF q <> 0 THEN RAISE EXCEPTION 'C2 FAILED: cancel did not free the slots (%)', q; END IF;
  PERFORM release_stock(l, v_order);                                               -- cancelled twice: nothing more
  SELECT quantity INTO q FROM product_daily_sales WHERE product_id = 1 AND day = cambodia_today();
  IF q <> 0 THEN RAISE EXCEPTION 'C3 FAILED: second release changed the count (%)', q; END IF;

  PERFORM pg_temp.expect_error(format('SELECT reserve_stock(%L::jsonb)',
      jsonb_build_array(jsonb_build_object('product_id', 1, 'quantity', 3))::text), 'at most 2', 'C4 one order above the limit');

  -- sold out today: switches itself off tomorrow
  UPDATE products SET sold_out_until = cambodia_today() WHERE id = 1;
  PERFORM pg_temp.expect_error(format('SELECT reserve_stock(%L::jsonb)',
      jsonb_build_array(jsonb_build_object('product_id', 1, 'quantity', 1))::text), 'sold out today', 'C5 sold out today');
  UPDATE products SET sold_out_until = cambodia_today() - 1 WHERE id = 1;
  PERFORM reserve_stock(jsonb_build_array(jsonb_build_object('product_id', 1, 'quantity', 1)));   -- yesterday's switch is over

  -- no limit: counts but never refuses; made-to-order sales write no stock history
  UPDATE products SET daily_limit = NULL WHERE id = 2;
  PERFORM reserve_stock(jsonb_build_array(jsonb_build_object('product_id', 2, 'quantity', 50)));
  IF EXISTS (SELECT 1 FROM stock_movements WHERE product_id IN (1, 2) AND reason = 'sale') THEN
    RAISE EXCEPTION 'C6 FAILED: made-to-order sale wrote a stock movement';
  END IF;
  -- a choice group on a made-to-order product never matters to stock
  PERFORM reserve_stock(jsonb_build_array(jsonb_build_object('product_id', 3, 'quantity', 1, 'option_ids', jsonb_build_array(1))));
END $$;

-- ── D. Options: rename, delete, add again ───────────────────────────────────
DO $$
DECLARE v_prod bigint; v_group integer; o_a integer; o_b integer; o_c integer; sku_a uuid; sku_a_code text; sku_b uuid;
        new_sku uuid; new_code text; n integer;
BEGIN
  INSERT INTO products (name, merchant_id, base_price, stock) VALUES ('TEST bag', 4, 30, 0) RETURNING id INTO v_prod;
  INSERT INTO product_variants (product_id, group_name, type) VALUES (v_prod, 'Colour', 'color') RETURNING id INTO v_group;
  INSERT INTO product_variant_options (variant_id, label) VALUES (v_group, 'Black') RETURNING id INTO o_a;
  INSERT INTO product_variant_options (variant_id, label) VALUES (v_group, 'Pink') RETURNING id INTO o_b;
  PERFORM sync_product_skus(v_prod);
  SELECT id, sku_code INTO sku_a, sku_a_code FROM product_skus WHERE product_id = v_prod AND option_key = o_a::text;
  SELECT id INTO sku_b FROM product_skus WHERE product_id = v_prod AND option_key = o_b::text;
  PERFORM adjust_stock(sku_a, p_change => 3, p_reason => 'restock');

  -- D1 syncing again creates nothing
  IF sync_product_skus(v_prod) <> 0 THEN RAISE EXCEPTION 'D1 FAILED: sync made duplicates'; END IF;

  -- D2 rename keeps the same SKU and code
  UPDATE product_variant_options SET label = 'Midnight Black' WHERE id = o_a;
  PERFORM sync_product_skus(v_prod);
  IF (SELECT id FROM product_skus WHERE product_id = v_prod AND option_key = o_a::text) <> sku_a THEN RAISE EXCEPTION 'D2 FAILED: rename changed the SKU'; END IF;
  IF sku_label(sku_a) <> 'Midnight Black' THEN RAISE EXCEPTION 'D2 FAILED: label is %', sku_label(sku_a); END IF;

  -- D2b codes are made by the system from the names: TST-PNK; they follow a rename while the SKU is unlocked
  IF (SELECT sku_code FROM product_skus WHERE id = sku_b) <> 'TST-PNK' THEN
    RAISE EXCEPTION 'D2b FAILED: code is %', (SELECT sku_code FROM product_skus WHERE id = sku_b);
  END IF;
  UPDATE product_variant_options SET label = 'Rose' WHERE id = o_b;
  IF regenerate_sku_codes(v_prod) <> 1 THEN RAISE EXCEPTION 'D2b FAILED: expected exactly one code to change'; END IF;
  IF (SELECT sku_code FROM product_skus WHERE id = sku_b) <> 'TST-ROS' THEN RAISE EXCEPTION 'D2b FAILED: Rose code'; END IF;
  -- the restocked SKU (a real movement) kept its code although it was renamed
  IF (SELECT sku_code FROM product_skus WHERE id = sku_a) <> sku_a_code THEN RAISE EXCEPTION 'D2b FAILED: a locked code changed'; END IF;
  -- abbreviations
  IF sku_abbr('S') <> 'S' OR sku_abbr('Red') <> 'RED' OR sku_abbr('Black') <> 'BLC' OR sku_abbr('XL') <> 'XL'
     OR sku_abbr('T-Shirt') <> 'TSH' OR sku_abbr('') <> 'X' OR sku_abbr('Rose') <> 'ROS' OR sku_abbr('256 GB') <> '256' THEN
    RAISE EXCEPTION 'D2b FAILED: abbreviations';
  END IF;

  -- D3 the code is locked after the first real movement (restock counts), but editable before
  PERFORM pg_temp.expect_error(format('UPDATE product_skus SET sku_code = %L WHERE id = %L', 'NEW-CODE', sku_a), 'locked', 'D3 code lock');
  UPDATE product_skus SET sku_code = 'BAG-PINK' WHERE id = sku_b;   -- no movement yet: still allowed (Advanced settings)

  -- D4 deleting an option with stock is refused until written off; then it retires the SKU for good
  PERFORM pg_temp.expect_error(format('SELECT retire_option(%s)', o_a), 'still has 3 in stock', 'D4 refuse with stock');
  n := retire_option(o_a, true);
  IF n <> 1 THEN RAISE EXCEPTION 'D4 FAILED: % SKUs retired', n; END IF;
  IF (SELECT status FROM product_skus WHERE id = sku_a) <> 'retired' THEN RAISE EXCEPTION 'D4 FAILED: SKU not retired'; END IF;
  IF (SELECT stock FROM product_skus WHERE id = sku_a) <> 0 THEN RAISE EXCEPTION 'D4 FAILED: stock not written off'; END IF;
  IF NOT EXISTS (SELECT 1 FROM stock_movements WHERE sku_id = sku_a AND reason = 'closing_balance' AND change = -3) THEN
    RAISE EXCEPTION 'D4 FAILED: the write-off is not in the history';
  END IF;
  IF (SELECT stock FROM products WHERE id = v_prod) <> 0 THEN RAISE EXCEPTION 'D4 FAILED: product total'; END IF;

  -- D5 a retired SKU stays retired
  PERFORM pg_temp.expect_error(format('UPDATE product_skus SET status = %L WHERE id = %L', 'active', sku_a), 'stays retired', 'D5 retired forever');
  PERFORM pg_temp.expect_error(format('UPDATE product_variant_options SET status = %L WHERE id = %s', 'active', o_a), 'stays deleted', 'D5 option');

  -- D6 adding the same name again = a NEW option, a NEW SKU (new id) and a code that is not reused
  INSERT INTO product_variant_options (variant_id, label) VALUES (v_group, 'Midnight Black') RETURNING id INTO o_c;
  PERFORM sync_product_skus(v_prod);
  SELECT id, sku_code INTO new_sku, new_code FROM product_skus WHERE product_id = v_prod AND option_key = o_c::text;
  IF new_sku IS NULL OR new_sku = sku_a THEN RAISE EXCEPTION 'D6 FAILED: no new SKU'; END IF;
  IF new_code = sku_a_code THEN RAISE EXCEPTION 'D6 FAILED: a retired code was reused (%)', new_code; END IF;
  IF (SELECT stock FROM product_skus WHERE id = new_sku) <> 0 THEN RAISE EXCEPTION 'D6 FAILED: new SKU must start at 0'; END IF;

  -- D7 deleting an option ROW (what older code does) retires the SKUs too and keeps the history
  PERFORM adjust_stock(sku_b, p_change => 2, p_reason => 'restock');
  DELETE FROM product_variant_options WHERE id = o_b;
  IF (SELECT status FROM product_skus WHERE id = sku_b) <> 'retired' THEN RAISE EXCEPTION 'D7 FAILED: delete did not retire the SKU'; END IF;
  IF NOT EXISTS (SELECT 1 FROM stock_movements WHERE sku_id = sku_b AND reason = 'closing_balance' AND change = -2) THEN
    RAISE EXCEPTION 'D7 FAILED: delete lost stock without a history row';
  END IF;
END $$;

-- ── E. Limits ───────────────────────────────────────────────────────────────
DO $$
DECLARE v_prod bigint; g1 integer; g2 integer; g3 integer; i integer;
BEGIN
  INSERT INTO products (name, merchant_id, base_price, stock) VALUES ('TEST big', 4, 30, 0) RETURNING id INTO v_prod;
  INSERT INTO product_variants (product_id, group_name, type, sort_order) VALUES (v_prod, 'A', 'size', 0) RETURNING id INTO g1;
  INSERT INTO product_variants (product_id, group_name, type, sort_order) VALUES (v_prod, 'B', 'color', 1) RETURNING id INTO g2;
  INSERT INTO product_variants (product_id, group_name, type, sort_order) VALUES (v_prod, 'C', 'storage', 2) RETURNING id INTO g3;
  FOR i IN 1..10 LOOP
    INSERT INTO product_variant_options (variant_id, label) VALUES (g1, 'a' || i), (g2, 'b' || i);
  END LOOP;
  INSERT INTO product_variant_options (variant_id, label) VALUES (g3, 'c1');
  IF product_combination_count(v_prod) <> 100 THEN RAISE EXCEPTION 'E1 FAILED: count is %', product_combination_count(v_prod); END IF;
  IF sync_product_skus(v_prod) <> 100 THEN RAISE EXCEPTION 'E1 FAILED: exactly 100 combinations must be allowed'; END IF;

  -- the 2nd storage option would make 200
  INSERT INTO product_variant_options (variant_id, label) VALUES (g3, 'c2');
  PERFORM pg_temp.expect_error(format('SELECT sync_product_skus(%s)', v_prod), '200 combinations', 'E2 limit 100');

  -- 4th variant group is refused, a 4th CHOICE group is fine
  PERFORM pg_temp.expect_error(format('INSERT INTO product_variants (product_id, group_name, type) VALUES (%s, %L, %L)', v_prod, 'D', 'custom'),
                               'at most 3 variant groups', 'E3 groups');
  INSERT INTO product_variants (product_id, group_name, type, kind, required) VALUES (v_prod, 'D', 'custom', 'choice', false);

  -- 31st option in a group
  INSERT INTO products (name, merchant_id, base_price, stock) VALUES ('TEST many', 4, 30, 0) RETURNING id INTO v_prod;
  INSERT INTO product_variants (product_id, group_name, type) VALUES (v_prod, 'A', 'size') RETURNING id INTO g1;
  FOR i IN 1..30 LOOP INSERT INTO product_variant_options (variant_id, label) VALUES (g1, 'o' || i); END LOOP;
  PERFORM pg_temp.expect_error(format('INSERT INTO product_variant_options (variant_id, label) VALUES (%s, %L)', g1, 'o31'),
                               'at most 30', 'E4 options per group');

  -- E5 variants are always single and required
  PERFORM pg_temp.expect_error(format('UPDATE product_variants SET selection = %L WHERE id = %s', 'multi', g1), 'variant_rules', 'E5 variant rules');
END $$;

-- ── F. The history and adjustments ──────────────────────────────────────────
DO $$
DECLARE v_sku uuid; v_mov bigint;
BEGIN
  SELECT id INTO v_sku FROM product_skus WHERE product_id = 10;
  SELECT id INTO v_mov FROM stock_movements WHERE sku_id = v_sku LIMIT 1;

  -- F1 the history cannot be edited or deleted
  PERFORM pg_temp.expect_error(format('UPDATE stock_movements SET change = 99 WHERE id = %s', v_mov), 'cannot be changed', 'F1 update');
  PERFORM pg_temp.expect_error(format('DELETE FROM stock_movements WHERE id = %s', v_mov), 'cannot be changed', 'F1 delete');

  -- F2 adjust_stock rules
  PERFORM pg_temp.expect_error(format('SELECT adjust_stock(%L, p_change => -100, p_reason => %L)', v_sku, 'lost'), 'below 0', 'F2 never below 0');
  PERFORM pg_temp.expect_error(format('SELECT adjust_stock(%L, p_change => 1, p_reason => %L)', v_sku, 'lost'), 'must reduce', 'F2 lost reduces');
  PERFORM pg_temp.expect_error(format('SELECT adjust_stock(%L, p_change => -1, p_reason => %L)', v_sku, 'restock'), 'must increase', 'F2 restock increases');
  PERFORM pg_temp.expect_error(format('SELECT adjust_stock(%L, p_change => 1, p_reason => %L)', v_sku, 'because'), 'reason', 'F2 reason required');
  PERFORM pg_temp.expect_error(format('SELECT adjust_stock(%L, p_reason => %L)', v_sku, 'correction'), 'either', 'F2 change or count');
  PERFORM pg_temp.expect_error(format('SELECT adjust_stock(%L, p_change => 1, p_new_count => 5, p_reason => %L)', v_sku, 'correction'), 'either', 'F2 not both');
  IF adjust_stock(v_sku, p_new_count => 7, p_reason => 'correction') <> 7 THEN RAISE EXCEPTION 'F3 FAILED: no change expected'; END IF;
  IF adjust_stock(v_sku, p_new_count => 9, p_reason => 'correction', p_actor_type => 'staff', p_actor_id => 5, p_note => 'recount') <> 9 THEN
    RAISE EXCEPTION 'F3 FAILED: new count';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM stock_movements WHERE sku_id = v_sku AND change = 2 AND stock_after = 9 AND actor_type = 'staff' AND actor_id = 5 AND note = 'recount') THEN
    RAISE EXCEPTION 'F3 FAILED: the movement does not record who and why';
  END IF;
  -- same number again writes nothing
  IF (SELECT count(*) FROM stock_movements WHERE sku_id = v_sku) <> 2 THEN RAISE EXCEPTION 'F3 FAILED: a no-op adjustment wrote a row'; END IF;
END $$;

-- ── H. Reserved quantity: reserved at checkout, released when shipped, restored when cancelled ─────
DO $$
DECLARE
  v_prod bigint; v_sku uuid; v_o1 bigint; v_o2 bigint; v_o3 bigint; items jsonb;
BEGIN
  INSERT INTO products (name, merchant_id, base_price, stock) VALUES ('TEST reserve', 4, 9, 5) RETURNING id INTO v_prod;
  PERFORM sync_product_skus(v_prod);
  SELECT id INTO v_sku FROM product_skus WHERE product_id = v_prod;
  items := jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 2));
  INSERT INTO orders (order_code, merchant_id, total) VALUES ('RSV-1', 4, 18) RETURNING id INTO v_o1;
  INSERT INTO orders (order_code, merchant_id, total) VALUES ('RSV-2', 4, 18) RETURNING id INTO v_o2;
  INSERT INTO orders (order_code, merchant_id, total) VALUES ('RSV-3', 4, 18) RETURNING id INTO v_o3;

  -- H1 checkout moves stock from available to reserved (5 -> 3 available, 2 reserved)
  PERFORM reserve_stock(items, 'RSV-1');
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> 3 OR (SELECT reserved_quantity FROM product_skus WHERE id = v_sku) <> 2 THEN
    RAISE EXCEPTION 'H1 FAILED: expected 3 available / 2 reserved';
  END IF;
  PERFORM attach_stock_order('RSV-1', v_o1);

  -- H2 only the AVAILABLE quantity can be sold: 3 left, asking 4 fails and changes nothing
  PERFORM pg_temp.expect_error(format('SELECT reserve_stock(%L::jsonb)',
      jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 4))::text), 'just sold out', 'H2 only available stock is sellable');
  IF (SELECT reserved_quantity FROM product_skus WHERE id = v_sku) <> 2 THEN RAISE EXCEPTION 'H2 FAILED: reserved changed'; END IF;

  -- H3 shipped: reserved goes to 0, available stays 3, one order_fulfilled row; shipped twice / delivered = once
  PERFORM fulfill_stock(items, v_o1);
  PERFORM fulfill_stock(items, v_o1);
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> 3 OR (SELECT reserved_quantity FROM product_skus WHERE id = v_sku) <> 0 THEN
    RAISE EXCEPTION 'H3 FAILED: expected 3 available / 0 reserved after shipping';
  END IF;
  IF (SELECT count(*) FROM stock_movements WHERE order_id = v_o1 AND reason = 'order_fulfilled' AND change = 0 AND reserved_change = -2) <> 1 THEN
    RAISE EXCEPTION 'H3 FAILED: expected exactly one order_fulfilled row';
  END IF;

  -- H4 cancelled BEFORE shipping: reserved returns to available (3 -> 4 available after reserving 1 and cancelling it)
  PERFORM reserve_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1)), 'RSV-2');
  PERFORM attach_stock_order('RSV-2', v_o2);
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> 2 OR (SELECT reserved_quantity FROM product_skus WHERE id = v_sku) <> 1 THEN
    RAISE EXCEPTION 'H4 FAILED: expected 2 available / 1 reserved';
  END IF;
  PERFORM release_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1)), v_o2);
  PERFORM release_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1)), v_o2);   -- double cancel
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> 3 OR (SELECT reserved_quantity FROM product_skus WHERE id = v_sku) <> 0 THEN
    RAISE EXCEPTION 'H4 FAILED: expected 3 available / 0 reserved after cancelling before shipping';
  END IF;

  -- H5 cancelled/returned AFTER shipping: available is restored, reserved is not touched (it was already released)
  PERFORM release_stock(items, v_o1);
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> 5 OR (SELECT reserved_quantity FROM product_skus WHERE id = v_sku) <> 0 THEN
    RAISE EXCEPTION 'H5 FAILED: expected 5 available / 0 reserved after cancelling a shipped order';
  END IF;

  -- H6 orders placed before 043 never reserved anything: shipping and cancelling them must not break anything
  INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, sku_id)
    VALUES (v_o3, v_prod, 'TEST reserve', 1, 9, 9, v_sku);
  PERFORM fulfill_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1)), v_o3);    -- reserved is 0: nothing to release
  IF (SELECT reserved_quantity FROM product_skus WHERE id = v_sku) <> 0 THEN RAISE EXCEPTION 'H6 FAILED'; END IF;
  PERFORM release_stock(jsonb_build_array(jsonb_build_object('product_id', v_prod, 'quantity', 1)), v_o3);
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> 6 OR (SELECT reserved_quantity FROM product_skus WHERE id = v_sku) <> 0 THEN
    RAISE EXCEPTION 'H6 FAILED: reserved must never go below 0';
  END IF;

  -- H7 the books balance: available = opening + sum(change), reserved = sum(reserved_change), never negative
  IF (SELECT stock FROM product_skus WHERE id = v_sku) <> (SELECT sum(change) FROM stock_movements WHERE sku_id = v_sku) THEN
    RAISE EXCEPTION 'H7 FAILED: available differs from its history';
  END IF;
  IF (SELECT reserved_quantity FROM product_skus WHERE id = v_sku) <> (SELECT sum(reserved_change) FROM stock_movements WHERE sku_id = v_sku) THEN
    RAISE EXCEPTION 'H7 FAILED: reserved differs from its history';
  END IF;

  -- H8 the low-stock threshold: nullable per SKU, never negative
  UPDATE product_skus SET low_stock_threshold = 3 WHERE id = v_sku;
  UPDATE product_skus SET low_stock_threshold = NULL WHERE id = v_sku;
  PERFORM pg_temp.expect_error(format('UPDATE product_skus SET low_stock_threshold = -1 WHERE id = %L', v_sku), 'low_stock_threshold', 'H8 negative threshold');
END $$;

-- ── G. Old orders and the final invariant ───────────────────────────────────
DO $$
BEGIN
  -- G1 order lines and cart lines from before the change are readable: new columns are empty
  INSERT INTO cart (id, user_id, merchant_id) VALUES (900, NULL, 4);
  INSERT INTO cart_items (cart_id, product_id, quantity, unit_price) VALUES (900, 30, 1, 15);
  IF (SELECT sku_id FROM cart_items WHERE cart_id = 900) IS NOT NULL THEN RAISE EXCEPTION 'G1 FAILED'; END IF;

  -- G2 across everything this script did: every SKU's stock equals the sum of its history
  IF EXISTS (SELECT 1 FROM product_skus s WHERE s.stock <> COALESCE((SELECT sum(change) FROM stock_movements m WHERE m.sku_id = s.id), 0)) THEN
    RAISE EXCEPTION 'G2 FAILED: a SKU stock differs from the sum of its history rows';
  END IF;
  IF EXISTS (SELECT 1 FROM products p WHERE p.stock_mode = 'stocked' AND EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = p.id)
               AND p.stock <> COALESCE((SELECT sum(stock) FROM product_skus s WHERE s.product_id = p.id AND s.status = 'active'), 0)) THEN
    RAISE EXCEPTION 'G2 FAILED: a product total differs from its SKUs';
  END IF;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM product_skus s WHERE s.reserved_quantity <> COALESCE((SELECT sum(reserved_change) FROM stock_movements m WHERE m.sku_id = s.id), 0)) THEN
    RAISE EXCEPTION 'G3 FAILED: a SKU reserved quantity differs from its history';
  END IF;
END $$;

SELECT 'ALL CHECKS PASSED' AS result;

ROLLBACK;
