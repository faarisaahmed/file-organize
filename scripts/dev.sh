#!/bin/bash
# Run the Mac app from this clone with SIFT_DEV=1 (DEBUG logs on stderr, devtools in the window). Owner: P00.
#   scripts/dev.sh                 window
#   scripts/dev.sh --headless      serve only; prints the one-time bootstrap URL
#   scripts/dev.sh --browser       open the default browser instead of a window
#   scripts/dev.sh --data-dir DIR  use a throwaway data directory
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PY="$ROOT/.venv/bin/python"
if [ ! -x "$PY" ]; then
  echo "No .venv yet. Create it with Python 3.10.13:" >&2
  echo "  python3.10 -m venv .venv && .venv/bin/pip install -r requirements.txt -r requirements-dev.txt" >&2
  exit 1
fi
export SIFT_DEV=1
export PYTHONPATH="$ROOT/mac${PYTHONPATH:+:$PYTHONPATH}"
cd "$ROOT/mac"
exec "$PY" -m sift "$@"
