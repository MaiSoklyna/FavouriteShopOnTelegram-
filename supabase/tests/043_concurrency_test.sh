#!/bin/bash
# Concurrency tests for migration 043 on the THROWAWAY local database (never production).
# Run after:  bash supabase/tests/043_run.sh fresh && bash supabase/tests/043_run.sh apply
# Several real database sessions compete at the same moment.
export MSYS_NO_PATHCONV=1
C=inv-pg; DB=t043
psqlq() { docker exec -i $C psql -U postgres -d $DB -q -t -A "$@"; }
fail=0
ok()   { echo "  PASS  $1"; }
bad()  { echo "  FAIL  $1"; fail=1; }
check() { if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1: got '$2', expected '$3'"; fi; }

buy() {  # buy <product_id> <qty> [sku_id|option_ids]  -> prints OK / the error
  local pid=$1 q=$2 extra=${3:-}
  local line="{\"product_id\": $pid, \"quantity\": $q$extra}"
  if out=$(psqlq -v ON_ERROR_STOP=1 -c "SELECT reserve_stock('[$line]'::jsonb)" 2>&1); then echo OK; else echo "ERR:$out"; fi
}
count_ok() { grep -c '^OK' "$@" | awk -F: '{s+=$NF} END {print s+0}'; }

TMP=$(mktemp -d)

echo "Test 1: six buyers, ONE unit left"
psqlq -c "SELECT adjust_stock(id, p_new_count => 1, p_reason => 'correction') FROM product_skus WHERE product_id = 11" >/dev/null
for i in 1 2 3 4 5 6; do buy 11 1 > $TMP/t1_$i & done; wait
check "exactly one buyer got it" "$(cat $TMP/t1_* | grep -c '^OK')" 1
check "the other five were refused with a sold-out message" "$(cat $TMP/t1_* | grep -c 'just sold out')" 5
check "stock is 0, not negative" "$(psqlq -c "SELECT stock FROM product_skus WHERE product_id = 11")" 0
check "product total is 0" "$(psqlq -c "SELECT stock FROM products WHERE id = 11")" 0

echo "Test 2: ten buyers across two SKUs of one product (4 Red, 4 White, 4 Sky)"
psqlq -c "SELECT adjust_stock(id, p_new_count => 4, p_reason => 'correction') FROM product_skus WHERE product_id = 20" >/dev/null
RED=$(psqlq -c "SELECT id FROM product_skus WHERE product_id = 20 AND sku_code = 'PHK-RED'")
WHITE=$(psqlq -c "SELECT id FROM product_skus WHERE product_id = 20 AND sku_code = 'PHK-WHT'")
for i in 1 2 3 4 5; do buy 20 1 ", \"sku_id\": \"$RED\"" > $TMP/t2_r$i & buy 20 1 ", \"sku_id\": \"$WHITE\"" > $TMP/t2_w$i & done; wait
check "8 of 10 succeeded (4 + 4)" "$(cat $TMP/t2_* | grep -c '^OK')" 8
check "Red is 0" "$(psqlq -c "SELECT stock FROM product_skus WHERE id = '$RED'")" 0
check "White is 0" "$(psqlq -c "SELECT stock FROM product_skus WHERE id = '$WHITE'")" 0
check "product total = sum of SKUs (Sky 4)" "$(psqlq -c "SELECT stock FROM products WHERE id = 20")" 4
check "Red reserved 4 and White reserved 4 (what the orders hold)" "$(psqlq -c "SELECT sum(reserved_quantity) FROM product_skus WHERE id IN ('$RED','$WHITE')")" 8
check "history matches stock for every SKU of the product" \
  "$(psqlq -c "SELECT count(*) FROM product_skus s WHERE s.product_id = 20 AND s.stock <> COALESCE((SELECT sum(change) FROM stock_movements m WHERE m.sku_id = s.id), 0)")" 0

echo "Test 3: two-product orders in opposite order, 20 at once (no deadlocks)"
psqlq -c "SELECT adjust_stock(id, p_new_count => 50, p_reason => 'correction') FROM product_skus WHERE product_id IN (10, 41)" >/dev/null
for i in $(seq 1 10); do
  psqlq -v ON_ERROR_STOP=1 -c "SELECT reserve_stock('[{\"product_id\":10,\"quantity\":1},{\"product_id\":41,\"quantity\":1}]'::jsonb)" > $TMP/t3_a$i 2>&1 &
  psqlq -v ON_ERROR_STOP=1 -c "SELECT reserve_stock('[{\"product_id\":41,\"quantity\":1},{\"product_id\":10,\"quantity\":1}]'::jsonb)" > $TMP/t3_b$i 2>&1 &
done; wait
check "no deadlock errors" "$(cat $TMP/t3_* | grep -ci 'deadlock')" 0
check "all 20 orders succeeded" "$(cat $TMP/t3_* | grep -ci 'error')" 0
check "product 10 stock 30" "$(psqlq -c "SELECT stock FROM products WHERE id = 10")" 30
check "product 41 stock 30" "$(psqlq -c "SELECT stock FROM products WHERE id = 41")" 30

echo "Test 4: made to order, daily limit 5, eight buyers"
psqlq -c "UPDATE products SET daily_limit = 5 WHERE id = 2; DELETE FROM product_daily_sales WHERE product_id = 2" >/dev/null
for i in $(seq 1 8); do buy 2 1 > $TMP/t4_$i & done; wait
check "exactly 5 got a slot" "$(cat $TMP/t4_* | grep -c '^OK')" 5
check "3 were told it is fully booked" "$(cat $TMP/t4_* | grep -c 'fully booked')" 3
check "today's count is 5" "$(psqlq -c "SELECT quantity FROM product_daily_sales WHERE product_id = 2")" 5

echo "Test 5: cancel racing a cancel (same order released twice at once)"
psqlq -c "INSERT INTO orders (order_code, merchant_id, total) VALUES ('RACE-1', 2, 1)" >/dev/null
OID=$(psqlq -c "SELECT id FROM orders WHERE order_code = 'RACE-1'")
psqlq -c "SELECT adjust_stock(id, p_new_count => 10, p_reason => 'correction') FROM product_skus WHERE product_id = 10" >/dev/null
for i in 1 2 3 4; do
  psqlq -v ON_ERROR_STOP=1 -c "SELECT release_stock('[{\"product_id\":10,\"quantity\":3}]'::jsonb, $OID)" > $TMP/t5_$i 2>&1 &
done; wait
check "stock went up by 3 once (10 -> 13)" "$(psqlq -c "SELECT stock FROM product_skus WHERE product_id = 10")" 13
check "one order_cancelled row" "$(psqlq -c "SELECT count(*) FROM stock_movements WHERE order_id = $OID AND reason = 'order_cancelled'")" 1

echo "Test 6: the same order shipped 4 times at once (reserved released once)"
psqlq -c "INSERT INTO orders (order_code, merchant_id, total) VALUES ('FUL-1', 5, 1)" >/dev/null
FID=$(psqlq -c "SELECT id FROM orders WHERE order_code = 'FUL-1'")
BEFORE=$(psqlq -c "SELECT reserved_quantity FROM product_skus WHERE product_id = 41")
for i in 1 2 3 4; do
  psqlq -v ON_ERROR_STOP=1 -c "SELECT fulfill_stock('[{\"product_id\":41,\"quantity\":3}]'::jsonb, $FID)" > $TMP/t6_$i 2>&1 &
done; wait
check "reserved went down by 3 once" "$(psqlq -c "SELECT reserved_quantity FROM product_skus WHERE product_id = 41")" "$((BEFORE - 3))"
check "one order_fulfilled row" "$(psqlq -c "SELECT count(*) FROM stock_movements WHERE order_id = $FID AND reason = 'order_fulfilled'")" 1
check "available untouched by shipping (30)" "$(psqlq -c "SELECT stock FROM product_skus WHERE product_id = 41")" 30

rm -rf "$TMP"
if [ $fail = 0 ]; then echo; echo "ALL CONCURRENCY CHECKS PASSED"; else echo; echo "SOME CHECKS FAILED"; exit 1; fi
