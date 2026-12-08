#!/usr/bin/env bash
# Thin wrapper: `run.js` owns the daemon lifecycle and the Go suite.

set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
exec bun "$DIR/run.js" "$@"
