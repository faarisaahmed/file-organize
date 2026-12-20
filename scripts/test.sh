#!/bin/bash
# Run every test suite available on this machine (docs/SPEC.md §14). Owner: P00.
#   scripts/test.sh          all suites (slow ones included)
#   scripts/test.sh --fast   skip slow tests (pytest -m "not slow", Playwright --grep-invert @slow)
# Suites: pytest tests/py, node --test tests/js and tests/web/**/*.test.mjs, gen_vectors --check, Playwright tests/web.
# A suite whose runner is missing is reported as skipped, not failed.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
FAST=0
[ "${1:-}" = "--fast" ] && FAST=1
PY="$ROOT/.venv/bin/python"
declare -a RESULTS=()
FAILED=0

run() {
  local name="$1"; shift
  echo "==> $name"
  if "$@"; then RESULTS+=("PASS  $name"); else RESULTS+=("FAIL  $name"); FAILED=1; fi
}
skip() { RESULTS+=("SKIP  $1 ($2)"); }

if [ -x "$PY" ]; then
  if [ $FAST = 1 ]; then run "pytest tests/py (fast)" "$PY" -m pytest -q -p no:cacheprovider -m "not slow" tests/py
  else run "pytest tests/py" "$PY" -m pytest -q -p no:cacheprovider tests/py; fi
  run "gen_vectors --check" "$PY" tools/gen_vectors.py --check
else
  skip "pytest tests/py" "no .venv"
  skip "gen_vectors --check" "no .venv"
fi

if command -v node >/dev/null 2>&1; then
  run "node --test tests/js + tests/web unit tests" node --test "tests/js/**/*.test.mjs" "tests/web/**/*.test.mjs"
  if [ -x node_modules/.bin/playwright ]; then
    if [ $FAST = 1 ]; then run "playwright tests/web (fast)" node_modules/.bin/playwright test --grep-invert @slow
    else run "playwright tests/web" node_modules/.bin/playwright test; fi
  else
    skip "playwright tests/web" "run npm ci"
  fi
else
  skip "node --test tests/js + tests/web unit tests" "no node"
  skip "playwright tests/web" "no node"
fi

echo
printf '%s\n' "${RESULTS[@]}"
exit $FAILED
