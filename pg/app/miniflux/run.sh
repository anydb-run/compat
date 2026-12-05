#!/usr/bin/env bash
# Reproducible Miniflux E2E runner.
#
# Builds `anydbd` (unless --no-build), starts a mock daemon on free ports,
# lets the Go harness migrate and exercise the real Miniflux storage and API
# code, then stops the daemon it owns.

set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(realpath "$DIR/../../../..")
ANYDB_DIR="$ROOT/anydb"
DBNAME=miniflux_e2e
PASSWORD=${ANYDBD_PASSWORD:-${PGPASSWORD:-anydb}}
BUILD=1
KEEP=0
DSN=${ANYDB_DSN:-}
BIN=${ANYDBD_BIN:-$ANYDB_DIR/target/debug/anydbd}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build) BUILD=0 ;;
    --keep) KEEP=1 ;;
    --dsn) DSN=$2; shift ;;
    --dsn=*) DSN=${1#*=} ;;
    --dbname) DBNAME=$2; shift ;;
    --dbname=*) DBNAME=${1#*=} ;;
    --bin) BIN=$2; shift ;;
    --bin=*) BIN=${1#*=} ;;
    --help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

free_port() {
  python3 -I -c 'import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()'
}

DAEMON_PID=
LOG_FILE=
cleanup() {
  if [[ -n "$DAEMON_PID" ]]; then
    kill "$DAEMON_PID" 2>/dev/null || true
    wait "$DAEMON_PID" 2>/dev/null || true
  fi
  if [[ -n "$LOG_FILE" && -f "$LOG_FILE" ]]; then
    rm -f "$LOG_FILE"
  fi
}
trap cleanup EXIT INT TERM

if [[ -z "$DSN" ]]; then
  PORT=${ANYDBD_PORT:-$(free_port)}
  ADMIN_PORT=${ANYDBD_ADMIN_PORT:-$(free_port)}
  if [[ "$ADMIN_PORT" == "$PORT" ]]; then
    ADMIN_PORT=$(free_port)
  fi
  if [[ "$BUILD" == 1 ]]; then
    echo "building anydbd"
    (cd "$ANYDB_DIR" && cargo build -p anydb_srv)
  fi
  if [[ ! -x "$BIN" ]]; then
    echo "missing anydbd binary: $BIN" >&2
    exit 1
  fi
  LOG_FILE=$(mktemp)
  ANYDB_PASSWORD="$PASSWORD" "$BIN" \
    --mock \
    --pg-plain-listen "127.0.0.1:$PORT" \
    --admin-listen "127.0.0.1:$ADMIN_PORT" \
    >"$LOG_FILE" 2>&1 &
  DAEMON_PID=$!
  ready=0
  for _ in $(seq 1 300); do
    if PGPASSWORD="$PASSWORD" psql -X -h 127.0.0.1 -p "$PORT" -U anydb -d anydb \
      -c 'SELECT 1' >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.1
  done
  if [[ "$ready" != 1 ]]; then
    echo "anydbd did not become ready; log follows" >&2
    cat "$LOG_FILE" >&2
    exit 1
  fi
  echo "anydbd listening on 127.0.0.1:$PORT"
else
  PORT=
fi

ARGS=(--dbname "$DBNAME")
if [[ -n "$DSN" ]]; then
  ARGS+=(--dsn "$DSN")
else
  ARGS+=(--host 127.0.0.1 --port "$PORT" --user anydb --password "$PASSWORD")
fi
if [[ "$KEEP" == 1 ]]; then
  ARGS+=(--keep)
fi

cd "$DIR"
go run . "${ARGS[@]}"
