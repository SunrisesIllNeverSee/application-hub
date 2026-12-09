#!/usr/bin/env bash
# ============================================================
# P0 closeout local test runner (migrations 056 + 057, Teams deferred)
# ============================================================
# LOCAL THROWAWAY Postgres only (initdb in $P0_PGROOT, non-default port,
# loopback TCP only). Kept out of supabase/tests/p0 on purpose: the m09 CI runner
# globs p0/*_tests.sql against the full chain with default grants, where this
# suite's pre-056 expectations do not hold. Never connects to Supabase. Usage:
#   P0_PGROOT=/some/scratch/dir ./supabase/tests/teams056/run_056_local.sh
# Exit status is non-zero if any expectation fails.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
P0="$(cd "$HERE/../p0" && pwd)"  # shared fixtures 00-03
REPO="$(cd "$HERE/../../.." && pwd)"
MIG="$REPO/supabase/migrations"
PGROOT="${P0_PGROOT:-$(mktemp -d)}"
PGDATA="$PGROOT/data"
PGPORT="${P0_PGPORT:-54330}"
DB=p0test056
export PGHOST=127.0.0.1 PGPORT PGUSER=postgres PGDATABASE=$DB

psql_q() { psql -X -q -v ON_ERROR_STOP=1 "$@"; }
run_tests() { # $1 = phase
  psql_q -t -A -o /dev/null -c "select set_config('p0.phase','$1',false)" \
    -f "$HERE/30_teams_deferred_tests.sql" 2>&1 \
    | sed -E 's/^psql:[^ ]*:[0-9]+: NOTICE:  //; s/ \| $//'
}
banner() { printf '\n==================== %s ====================\n' "$*"; }
cleanup() { pg_ctl -D "$PGDATA" -m fast stop >/dev/null 2>&1 || true; echo "[runner] local cluster stopped"; }
trap cleanup EXIT

banner "cluster"
mkdir -p "$PGROOT"
[ -d "$PGDATA" ] || initdb -D "$PGDATA" -U postgres -A trust --no-locale -E UTF8 >/dev/null
pg_ctl -D "$PGDATA" -o "-p $PGPORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -l "$PGROOT/server.log" -w start >/dev/null
psql -X -q -d postgres -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB"

banner "load: bootstrap, live baseline, 053, seed, harness, 054, 055 (= production today)"
psql_q -f "$P0/00_bootstrap.sql"
psql_q -f "$P0/01_schema_live_baseline.sql"
psql_q -f "$MIG/053_canonical_promotion.sql"
psql_q -f "$P0/02_seed_synthetic.sql"
psql_q -f "$P0/03_harness.sql"
psql_q -f "$MIG/054_canonical_write_boundary.sql"
psql_q -f "$MIG/055_team_invite_acceptance.sql"

banner "PHASE pre (before 056+057): direct team writes reproduce"
run_tests pre

banner "apply 056 + 057 twice (idempotency)"
# 056/057 are timestamped on main. The live-baseline schema omits team_answers
# (025), which both migrations REVOKE on, so stub it for the local cluster only.
psql_q -c "CREATE TABLE IF NOT EXISTS public.team_answers (id uuid PRIMARY KEY)"
for pass in 1 2; do
  psql_q -f "$MIG/20261021214324_056_deferred_teams_write_boundary.sql"
  psql_q -f "$MIG/20261021214559_057_complete_deferred_teams_write_lockdown.sql"
done
psql -X -At -c "select 'client write grants left on team tables: '||count(*) from information_schema.role_table_grants where table_schema='public' and table_name in ('teams','team_members','team_invites','team_answers') and grantee in ('anon','authenticated') and privilege_type in ('INSERT','UPDATE','DELETE','TRUNCATE')"

banner "PHASE post (after 056+057): client writes refused; service_role and RPC intact"
run_tests post

banner "summary"
psql -X -c "select phase, count(*) total, count(*) filter (where pass) passed, count(*) filter (where not pass) failed from p0.results group by phase order by phase desc"
