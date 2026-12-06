-- 043_staging_checks.sql
-- READ-ONLY invariant checks for a database where migration 043 has been applied (staging rehearsal,
-- and the smoke test right after a real deployment). Changes nothing. Every line prints PASS or FAIL.
-- Run:  psql -f 043_staging_checks.sql   (any non-PASS line means: stop and look)

SELECT 'every stocked product has at least one live SKU' AS check,
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || string_agg(p.id::text, ',') END AS result
  FROM products p
 WHERE p.stock_mode = 'stocked'
   AND NOT EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = p.id AND s.status <> 'retired')
UNION ALL
SELECT 'made-to-order products have no live SKU',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || string_agg(p.id::text, ',') END
  FROM products p
 WHERE p.stock_mode = 'made_to_order' AND EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = p.id AND s.status <> 'retired')
UNION ALL
SELECT 'products.stock = sum of active SKU stock (stocked products)',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || string_agg(p.id::text, ',') END
  FROM products p
 WHERE p.stock_mode = 'stocked' AND EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = p.id)
   AND p.stock <> COALESCE((SELECT sum(s.stock) FROM product_skus s WHERE s.product_id = p.id AND s.status = 'active'), 0)
UNION ALL
SELECT 'available never negative, reserved never negative',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || string_agg(s.sku_code, ',') END
  FROM product_skus s WHERE s.stock < 0 OR s.reserved_quantity < 0
UNION ALL
SELECT 'SKU available = sum of its history (change)',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || string_agg(s.sku_code, ',') END
  FROM product_skus s
 WHERE s.stock <> COALESCE((SELECT sum(m.change) FROM stock_movements m WHERE m.sku_id = s.id), 0)
UNION ALL
SELECT 'SKU reserved = sum of its history (reserved_change)',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || string_agg(s.sku_code, ',') END
  FROM product_skus s
 WHERE s.reserved_quantity <> COALESCE((SELECT sum(m.reserved_change) FROM stock_movements m WHERE m.sku_id = s.id), 0)
UNION ALL
SELECT 'SKU codes unique per shop (retired included)',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || count(*) || ' duplicates' END
  FROM (SELECT merchant_id, sku_code FROM product_skus GROUP BY 1, 2 HAVING count(*) > 1) d
UNION ALL
SELECT 'at most one live SKU per product + option combination',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || count(*) END
  FROM (SELECT product_id, option_key FROM product_skus WHERE status <> 'retired' GROUP BY 1, 2 HAVING count(*) > 1) d
UNION ALL
SELECT 'no product has more than 3 variant groups or 100 combinations',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || string_agg(product_id::text, ',') END
  FROM (SELECT p.id AS product_id FROM products p
         WHERE (SELECT count(*) FROM product_variants v WHERE v.product_id = p.id AND v.kind = 'variant') > 3
            OR product_combination_count(p.id) > 100) x
UNION ALL
SELECT 'no variant group without an option on a stocked product (set-up unfinished)',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'WARN: ' || string_agg(v.product_id || '/' || v.group_name, ',') END
  FROM product_variants v JOIN products p ON p.id = v.product_id
 WHERE p.stock_mode = 'stocked' AND v.kind = 'variant'
   AND NOT EXISTS (SELECT 1 FROM product_variant_options o WHERE o.variant_id = v.id AND o.status <> 'retired')
UNION ALL
SELECT 'stock history rows are all attached to a real SKU or a made-to-order closing row',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL: ' || count(*) END
  FROM stock_movements WHERE sku_id IS NULL AND reason <> 'closing_balance'
UNION ALL
SELECT 'open orders (pending/confirmed/processing/shipped) listed',
       count(*) || ' open orders: ' || COALESCE(string_agg(id || ':' || status, ', ' ORDER BY id), '-')
  FROM orders WHERE status IN ('pending', 'confirmed', 'processing', 'shipped')
UNION ALL
SELECT 'products needing a stock take (SKUs all at 0 although the old product number was > 0)',
       count(*) || ': ' || COALESCE(string_agg(p.name, ', ' ORDER BY p.id), '-')
  FROM products p
 WHERE p.stock_mode = 'stocked' AND p.stock = 0
   AND EXISTS (SELECT 1 FROM product_skus s WHERE s.product_id = p.id AND s.option_key <> '')
   AND NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.product_id = p.id AND m.reason = 'opening_balance');
