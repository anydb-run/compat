#!/usr/bin/env bash
#
# Build and install the anydb_pgext PostgreSQL extension into the image's
# PostgreSQL 19 installation.

set -euo pipefail

src=${1:-/opt/anydb/plugin/pgext}
pg_config_path=$(command -v pg_config)

if [[ ! -f "$src/Cargo.toml" ]]; then
  printf 'anydb_pgext source not found at %s; skipping extension build\n' "$src"
  exit 0
fi

# pgrx keeps its managed PostgreSQL installations in ~/.pgrx. Reuse the one
# from the official image instead of downloading another copy.
if [[ ! -f "$HOME/.pgrx/config.toml" ]]; then
  cargo pgrx init --no-run --pg19 "$pg_config_path"
fi

# Run cargo outside /opt/anydb so an inherited .cargo/config.toml can never
# force build-std with panic_abort; pgrx needs panic = "unwind".
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT
cd "$work_dir"

CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$src/target"} \
  cargo pgrx install --release \
    --manifest-path "$src/Cargo.toml" \
    --pg-config "$pg_config_path"
