#!/usr/bin/env bash
# pgAdmin 4 + PostgreSQL 19 bidirectional logical replication E2E.
#
#   ./tool/pgadmin_e2e/run_e2e.sh --unit     only the self-contained bun tests
#   ./tool/pgadmin_e2e/run_e2e.sh --repl     live replication suite
#   ./tool/pgadmin_e2e/run_e2e.sh --gui      live Playwright suite
#   ./tool/pgadmin_e2e/run_e2e.sh            unit + replication + pgAdmin
#   ./tool/pgadmin_e2e/run_e2e.sh --help     this text
#
# The live suites expect `docker/pg/up.js` to have started `anydb-pg` and a
# reachable `anydbd`; connection overrides are read from docker/.env and the
# environment (ANYDBD_HOST, ANYDBD_PORT, PGADMIN_URL, ...).
set -euo pipefail

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/.." && pwd)
ENV_FILE=${ENV_FILE:-$ROOT/docker/pg/.env}
UNIT_ONLY=0
RUN_REPL=0
RUN_GUI=0
RUNNER_ARGS=()

usage() {
  cat <<'EOF'
anydb pgAdmin / logical replication E2E

Options:
  --unit    run only the self-contained bun tests
  --repl    run the bidirectional logical replication suite
  --gui     run the Playwright pgAdmin suite
  --help    show this help

Extra arguments are forwarded to runner.js (--chunk, --dml, --json, ...).
EOF
}

# Argument parsing happens before any docker/curl/playwright probe so --help
# and --unit work on a machine with no live services.
for arg in "$@"; do
  case "$arg" in
    --help|-h) usage; exit 0 ;;
    --unit) UNIT_ONLY=1 ;;
    --repl) RUN_REPL=1; RUNNER_ARGS+=("--repl") ;;
    --gui) RUN_GUI=1; RUNNER_ARGS+=("--gui") ;;
    *) RUNNER_ARGS+=("$arg") ;;
  esac
done

command -v bun >/dev/null 2>&1 || {
  echo 'run_e2e: bun is required' >&2
  exit 1
}

# The unit suite needs no docker, no psql and no pgAdmin.
if [ "$UNIT_ONLY" = 1 ]; then
  exec bun test "$DIR"
fi

# No suite flag means both live suites. Track them independently so
# `--gui --repl` still runs the pgAdmin preflight and Playwright install.
if [ "$RUN_REPL" = 0 ] && [ "$RUN_GUI" = 0 ]; then
  RUN_REPL=1
  RUN_GUI=1
  RUNNER_ARGS=(--repl --gui "${RUNNER_ARGS[@]}")
fi

if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi
export ENV_FILE
export PGADMIN_URL=${PGADMIN_URL:-http://127.0.0.1:${PGADMIN_PORT:-15050}}
export PGADMIN_EMAIL=${PGADMIN_EMAIL:-admin@anydb.local}
export PGADMIN_PASSWORD=${PGADMIN_PASSWORD:-anydb}
export PGADMIN_SERVER=${PGADMIN_SERVER:-anydbd}
export ANYDB_PG_CONTAINER=${ANYDB_PG_CONTAINER:-anydb-pg}
if [ "${ANYDBD_KIND:-host}" = docker ]; then
  export ANYDBD_CONTAINER=${ANYDBD_CONTAINER:-anydbd}
fi
export PG19_PORT=${PG19_PORT:-${PG_PORT:-15432}}

if [ "${ANYDBD_KIND:-host}" = host ] && ! command -v psql >/dev/null 2>&1; then
  echo 'run_e2e: psql is required when ANYDBD_KIND=host' >&2
  echo '  install postgresql-client, or set ANYDBD_KIND=docker' >&2
  exit 1
fi
if [ "${ANYDBD_KIND:-host}" = docker ] && [ -z "${ANYDBD_COMPOSE_FILE:-}" ]; then
  echo 'run_e2e: ANYDBD_COMPOSE_FILE is required when ANYDBD_KIND=docker' >&2
  exit 1
fi

command -v docker >/dev/null 2>&1 || {
  echo 'run_e2e: docker is required for the live suites' >&2
  exit 1
}
docker compose version >/dev/null 2>&1 || {
  echo 'run_e2e: the docker compose plugin is required' >&2
  exit 1
}

if ! docker inspect -f '{{.State.Running}}' "$ANYDB_PG_CONTAINER" 2>/dev/null |
  grep -qx true; then
  echo "run_e2e: $ANYDB_PG_CONTAINER is not running" >&2
  echo '  start it with: docker/pg/up.js' >&2
  exit 1
fi

if [ "$RUN_GUI" = 1 ] && command -v curl >/dev/null 2>&1; then
  if ! curl -fsS --max-time 5 "$PGADMIN_URL" >/dev/null 2>&1; then
    echo "run_e2e: pgAdmin is not reachable at $PGADMIN_URL" >&2
    echo '  start it with: docker compose -f docker/docker-compose.yml up -d pgadmin' >&2
    exit 1
  fi
fi

# Unit tests are fast and catch normalizer/hash regressions before the long run.
if [ "$RUN_REPL" = 1 ] && [ "$RUN_GUI" = 1 ]; then
  bun test "$DIR"
fi

if [ "$RUN_GUI" = 1 ] && ! [ -d "$DIR/node_modules/playwright" ]; then
  echo 'run_e2e: installing playwright for the pgAdmin suite' >&2
  bun install --cwd "$DIR"
  if ! (cd "$DIR" && bun x playwright install chromium); then
    echo 'run_e2e: could not install Chromium; run `bun x playwright install chromium` in tool/pgadmin_e2e' >&2
    exit 1
  fi
fi

exec bun "$DIR/runner.js" "${RUNNER_ARGS[@]}"
