#!/usr/bin/env bash
# Direct pgAdmin 4 catalog/SQL and PostgreSQL 19 logical replication E2E.
#
#   ./pg/pgadmin_e2e/run_e2e.sh --unit     only the self-contained bun tests
#   ./pg/pgadmin_e2e/run_e2e.sh            unit tests + direct pgAdmin suite
#   ./pg/pgadmin_e2e/run_e2e.sh --repl     live replication suite
#   ./pg/pgadmin_e2e/run_e2e.sh --all      both live suites
#   ./pg/pgadmin_e2e/run_e2e.sh --help     this text
#
# The direct suite builds `anydb_srv` and starts `anydbd` by default. The live
# replication suite additionally expects `pg/docker/pg/up.js` to have started
# `anydb-pg`; connection overrides are read from docker/.env and the
# environment (ANYDBD_HOST, ANYDBD_PORT, ANYDB_DSN, ...).
set -euo pipefail

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$DIR/.." && pwd)
ENV_FILE=${ENV_FILE:-$ROOT/docker/.env}
UNIT_ONLY=0
RUN_REPL=0
RUN_PGADMIN=0
RUNNER_ARGS=()

usage() {
  cat <<'EOF'
anydb pgAdmin / logical replication E2E

Options:
  --unit      run only the self-contained bun tests
  --pgadmin   run the direct pgAdmin catalog/SQL suite (default)
  --repl      run the bidirectional logical replication suite
  --all       run both live suites
  --help      show this help

Extra arguments are forwarded to runner.js (--dsn, --host, --port, --no-build,
--no-start, --chunk, --dml, --json, ...).
EOF
}

# Argument parsing happens before any docker/psql probe so --help and --unit
# work on a machine with no live services.
for arg in "$@"; do
  case "$arg" in
    --help|-h) usage; exit 0 ;;
    --unit) UNIT_ONLY=1 ;;
    --pgadmin) RUN_PGADMIN=1; RUNNER_ARGS+=("--pgadmin") ;;
    --repl) RUN_REPL=1; RUNNER_ARGS+=("--repl") ;;
    --all) RUN_PGADMIN=1; RUN_REPL=1; RUNNER_ARGS+=("--all") ;;
    *) RUNNER_ARGS+=("$arg") ;;
  esac
done

command -v bun >/dev/null 2>&1 || {
  echo 'run_e2e: bun is required' >&2
  exit 1
}

# The unit suite needs no docker, no psql and no daemon.
if [ "$UNIT_ONLY" = 1 ]; then
  exec bun test "$DIR"
fi

# No suite flag means the fast direct pgAdmin suite only.
if [ "$RUN_REPL" = 0 ] && [ "$RUN_PGADMIN" = 0 ]; then
  RUN_PGADMIN=1
  RUNNER_ARGS=(--pgadmin "${RUNNER_ARGS[@]}")
fi

if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi
export ENV_FILE
export ANYDB_PG_CONTAINER=${ANYDB_PG_CONTAINER:-anydb-pg}
export PG19_PORT=${PG19_PORT:-${PG_PORT:-15432}}

if [ "${ANYDBD_KIND:-host}" = host ] && ! command -v psql >/dev/null 2>&1; then
  echo 'run_e2e: psql is required when ANYDBD_KIND=host' >&2
  echo '  install postgresql-client, or set ANYDBD_KIND=docker' >&2
  exit 1
fi

if [ "$RUN_REPL" = 1 ]; then
  command -v docker >/dev/null 2>&1 || {
    echo 'run_e2e: docker is required for the replication suite' >&2
    exit 1
  }
  docker compose version >/dev/null 2>&1 || {
    echo 'run_e2e: the docker compose plugin is required' >&2
    exit 1
  }
  if ! docker inspect -f '{{.State.Running}}' "$ANYDB_PG_CONTAINER" 2>/dev/null |
    grep -qx true; then
    echo "run_e2e: $ANYDB_PG_CONTAINER is not running" >&2
    echo '  start it with: pg/docker/pg/up.js' >&2
    exit 1
  fi
fi

# Unit tests are fast and catch SQL builder regressions before the live run.
if [ "$RUN_REPL" = 1 ] && [ "$RUN_PGADMIN" = 1 ]; then
  bun test "$DIR"
fi

exec bun "$DIR/runner.js" "${RUNNER_ARGS[@]}"
