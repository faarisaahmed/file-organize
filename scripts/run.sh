#!/bin/bash
# Start Sift from this folder (docs/SPEC.md §13.3). Owner: P14.
#
#   scripts/run.sh                  open the Sift window
#   scripts/run.sh --browser        use your default browser instead of a window
#   scripts/run.sh --headless       serve only; prints the one-time address (for scripts and tests)
#   scripts/run.sh --help           all options
#
# ~/Applications/Sift.app starts this same script: setup.sh writes its path to
# ~/Library/Application Support/Sift/launch-target. The app asks for `--print-launch-config` first, so it can run
# Python inside its own process (and macOS shows "Sift" instead of "python"); the environment comes from here.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
PY="$ROOT/.venv/bin/python"

if [ ! -x "$PY" ] || [ ! -f "$ROOT/mac/sift/__main__.py" ]; then
  echo "Sift is not set up in $ROOT yet. Run this first:" >&2
  echo "  \"$ROOT/scripts/setup.sh\"" >&2
  exit 1
fi

# Finder starts apps with a minimal PATH; Homebrew's ffmpeg lives in /opt/homebrew/bin.
SIFT_PATH="${PATH:-/usr/bin:/bin}"
for d in /opt/homebrew/bin /usr/local/bin /usr/bin /bin /usr/sbin /sbin; do
  case ":$SIFT_PATH:" in *":$d:"*) ;; *) SIFT_PATH="$SIFT_PATH:$d" ;; esac
done

if [ "${1:-}" = "--print-launch-config" ]; then
  # key=value lines for Sift.app's stub (mac/launcher/stub.m). libpython is empty when this Python has no shared
  # library; the stub then execs this script instead.
  LIBPY="$("$PY" -I -S -c '
import os, sys, sysconfig
v = sysconfig.get_config_var
cands = []
fw, name = v("PYTHONFRAMEWORKPREFIX"), v("PYTHONFRAMEWORK")
if fw and name:
    cands.append(os.path.join(fw, name + ".framework", "Versions", sysconfig.get_python_version(), name))
for key in ("LDLIBRARY", "INSTSONAME"):
    n = v(key)
    if n and n.endswith(".dylib"):
        cands.append(os.path.join(v("LIBDIR") or "", n))
print(next((os.path.realpath(c) for c in cands if os.path.isfile(c)), ""))
' 2>/dev/null || true)"
  printf 'python=%s\n' "$PY"
  printf 'libpython=%s\n' "$LIBPY"
  printf 'cwd=%s\n' "$ROOT/mac"
  printf 'pythonpath=%s\n' "$ROOT/mac"
  printf 'path=%s\n' "$SIFT_PATH"
  exit 0
fi

export PATH="$SIFT_PATH"
export PYTHONPATH="$ROOT/mac"
unset PYTHONHOME
cd "$ROOT/mac"
exec "$PY" -m sift "$@"
