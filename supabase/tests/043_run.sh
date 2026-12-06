#!/bin/bash
# Throw-away local test of migration 043 (never touches production). Needs Docker.
#   docker run -d --name inv-pg -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:15-alpine
# Usage: bash supabase/tests/043_run.sh [fresh|apply|test|rollback|all]
set -u
export MSYS_NO_PATHCONV=1
C=inv-pg; DB=t043
HERE="$(cd "$(dirname "$0")/.." && pwd -W)"
q() { docker exec -i $C psql -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q "$@"; }
sync() { docker exec $C rm -rf /sql; docker cp "$HERE" $C:/sql_src; docker exec $C sh -c 'rm -rf /sql && mkdir /sql && cp /sql_src/migrations/043_*.sql /sql_src/tests/*.sql /sql_src/tests/043_fixtures/*.sql /sql/ && rm -rf /sql_src'; }
fresh() {
  sync
  docker exec $C psql -U postgres -q -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" -c "CREATE DATABASE $DB"
  q -f /sql/baseline_live_shape.sql
  docker exec $C pg_dump -U postgres -s $DB > /tmp/t043_pre.sql
  echo "fresh baseline loaded"
}
case "${1:-all}" in
  fresh) fresh;;
  apply) sync; q -f /sql/043_inventory_foundation.sql;;
  test) sync; q -f /sql/043_inventory_test.sql;;
  rollback) sync; q -f /sql/043_rollback.sql;;
  all) fresh && q -f /sql/043_inventory_foundation.sql && q -f /sql/043_inventory_test.sql;;
esac
