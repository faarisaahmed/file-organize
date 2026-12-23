#!/bin/bash
# Set up Sift for Mac in this folder (docs/SPEC.md §13.3). Owner: P14.
#
#   scripts/setup.sh                 check this Mac, then install everything Sift needs
#   scripts/setup.sh --check         only check; changes nothing
#   scripts/setup.sh --no-launcher   do not install ~/Applications/Sift.app
#
# 1. Preflight (changes nothing): Apple Silicon + macOS 13 or newer, Python 3.10, 2 GB free disk space, and,
#    optionally, ffmpeg. Everything missing is listed with the exact fix; if anything required is missing it stops.
# 2. Creates .venv here and installs the pinned, hash-checked packages from requirements.lock.txt (wheels only, so
#    no developer tools are needed).
# 3. Writes ~/Library/Application Support/Sift/launch-target (the path of this folder's scripts/run.sh).
# 4. Copies mac/launcher/Sift.app to ~/Applications/Sift.app, but only if it differs (by code signature) from the
#    one already there, so updates keep the macOS folder permissions you granted. A git clone builds Sift.app when it
#    has none or its sources changed (needs the Command Line Tools), and otherwise skips this step.
#
# Safe to run again at any time (that is also how you repair or update an install).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
SUPPORT_DIR="$HOME/Library/Application Support/Sift"
APPS_DIR="$HOME/Applications"
VENV="$ROOT/.venv"
LOCK="$ROOT/requirements.lock.txt"
LAUNCHER_SRC="$ROOT/mac/launcher/Sift.app"
BUNDLE_ID="local.sift.app"
MIN_FREE_KB=$((2 * 1024 * 1024))
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
PATH="$PATH:/usr/bin:/bin:/usr/sbin:/sbin"

if [ -t 1 ]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; N=$'\033[0m'; else B=; G=; Y=; R=; N=; fi
ok()   { printf '  %s✓%s %s\n' "$G" "$N" "$*"; }
miss() { printf '  %s✗%s %s\n' "$R" "$N" "$*"; }
opt()  { printf '  %s○%s %s\n' "$Y" "$N" "$*"; }
step() { printf '\n%s%s%s\n' "$B" "$*" "$N"; }
die()  { printf '\n%sSetup stopped:%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------------------------------------------
# Preflight helpers (read-only)

PY_CHECK='import sys, platform, venv, ensurepip
sys.exit(0 if sys.version_info[:2] == (3, 10) and platform.machine() == "arm64" else 1)'

is_py310() {   # usable arm64 Python 3.10 with venv + ensurepip
  [ -n "${1:-}" ] && [ -x "$1" ] && "$1" -I -c "$PY_CHECK" >/dev/null 2>&1
}

python_candidates() {
  local p root
  if command -v pyenv >/dev/null 2>&1; then
    p="$(cd "$ROOT" && PYENV_VERSION= pyenv which python3.10 2>/dev/null || true)"
    [ -n "$p" ] && echo "$p"
    root="$(pyenv root 2>/dev/null || true)"
    if [ -n "$root" ] && [ -d "$root/versions" ]; then
      # newest 3.10.x first
      ls -1d "$root"/versions/3.10* 2>/dev/null | sort -rV | while read -r d; do echo "$d/bin/python3.10"; done
    fi
  fi
  echo /opt/homebrew/bin/python3.10
  echo /opt/homebrew/opt/python@3.10/bin/python3.10
  echo /Library/Frameworks/Python.framework/Versions/3.10/bin/python3.10
  echo /usr/local/bin/python3.10
  p="$(command -v python3.10 2>/dev/null || true)"
  [ -n "$p" ] && echo "$p"
  return 0
}

find_python() {   # prints the Python 3.10 to use, or nothing
  if [ -n "${SIFT_PYTHON:-}" ]; then
    is_py310 "$SIFT_PYTHON" && echo "$SIFT_PYTHON"
    return 0
  fi
  local c
  while read -r c; do
    if is_py310 "$c"; then echo "$c"; return 0; fi
  done < <(python_candidates)
  return 0
}

find_ffmpeg() {   # same places as mac/sift/ffmpeg.py
  local d
  if command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then command -v ffmpeg; return 0; fi
  for d in /opt/homebrew/bin /usr/local/bin; do
    if [ -x "$d/ffmpeg" ] && [ -x "$d/ffprobe" ]; then echo "$d/ffmpeg"; return 0; fi
  done
  return 0
}

has_clt() {   # Command Line Tools present (never runs the /usr/bin/clang shim, which pops up an install dialog)
  local dev
  dev="$(/usr/bin/xcode-select -p 2>/dev/null || true)"
  [ -n "$dev" ] && { [ -x "$dev/usr/bin/clang" ] || [ -x "$dev/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang" ]; }
}

free_kb() {
  df -Pk "$1" 2>/dev/null | awk 'NR == 2 { print $4 }'
}

is_apple_silicon() {
  [ "$(uname -m 2>/dev/null)" = "arm64" ] || [ "$(sysctl -in hw.optional.arm64 2>/dev/null)" = "1" ]
}

macos_major() {
  local v
  v="$(sw_vers -productVersion 2>/dev/null || echo 0)"
  echo "${v%%.*}"
}

# Sets PY and HAVE_FFMPEG; prints one line per item; returns 1 if anything required is missing.
preflight() {
  local failed=0 major kb ff
  PY=""
  HAVE_FFMPEG=0
  step "Checking this Mac (nothing is changed yet)"

  if [ "$(id -u)" = "0" ]; then
    miss "Please run setup as yourself, not with sudo: Sift installs only into your own user folders."
    failed=1
  fi

  major="$(macos_major)"
  if [ "$(uname -s)" != "Darwin" ] || ! is_apple_silicon || ! [ "$major" -ge 13 ] 2>/dev/null; then
    miss "Sift needs an Apple Silicon Mac with macOS 13 or newer."
    failed=1
  else
    ok "Apple Silicon Mac with macOS $(sw_vers -productVersion 2>/dev/null)"
  fi

  PY="$(find_python)"
  if [ -n "$PY" ]; then
    ok "Python 3.10 ($PY)"
  elif [ -n "${SIFT_PYTHON:-}" ]; then
    miss "SIFT_PYTHON is set to $SIFT_PYTHON, which is not a working Python 3.10 for Apple Silicon. Unset it or point it at python3.10, then run this again."
    failed=1
  else
    miss "Python 3.10 not found. Install the python.org 3.10.11 macOS installer (python.org/downloads/release/python-31011/) or run \`brew install python@3.10\`, then run this again."
    failed=1
  fi

  kb="$(free_kb "$ROOT")"
  if [ -z "$kb" ] || ! [ "$kb" -ge "$MIN_FREE_KB" ] 2>/dev/null; then
    miss "Not enough free disk space: Sift needs 2 GB free (about $(( ${kb:-0} / 1024 / 1024 )) GB free now). Empty the Trash or delete large files, then run this again."
    failed=1
  else
    ok "$(( kb / 1024 / 1024 )) GB free disk space"
  fi

  if [ ! -f "$LOCK" ] || [ ! -f "$ROOT/mac/sift/__main__.py" ] || [ ! -f "$ROOT/scripts/run.sh" ]; then
    miss "This Sift folder is incomplete ($ROOT). Download Sift again: curl -fsSL https://faarisaahmed.github.io/file-organize/install.sh | bash"
    failed=1
  fi

  ff="$(find_ffmpeg)"
  if [ -n "$ff" ]; then
    HAVE_FFMPEG=1
    ok "ffmpeg ($ff)"
  else
    opt "Optional: Speech and text in videos need ffmpeg: \`brew install ffmpeg\` (requires Homebrew from brew.sh). You can add it later."
  fi

  if [ "$failed" != 0 ]; then
    printf '\nNothing was changed. Fix the items marked ✗ above, then run this again:\n  "%s/scripts/setup.sh"\n' "$ROOT"
    return 1
  fi
  return 0
}

# ---------------------------------------------------------------------------------------------------------------
# Install steps

install_packages() {
  local vpy="$VENV/bin/python" log
  step "Installing Sift's Python packages"
  if [ -e "$VENV" ] && ! is_py310 "$vpy"; then
    echo "  The existing .venv does not use Python 3.10; making a new one."
    rm -rf "$VENV"
  fi
  if [ ! -x "$vpy" ]; then
    "$PY" -m venv "$VENV" || die "could not create $VENV with $PY."
  fi
  log="$VENV/sift-setup.log"
  : > "$log"
  echo "  Downloading and checking about 450 MB of pinned packages. This takes a few minutes the first time."
  # Hash-checked wheels only; proxy_tools (a pywebview dependency) exists only as a pure-Python sdist (docs/progress/P00.md).
  if ! "$vpy" -m pip install --disable-pip-version-check --no-input --require-hashes --only-binary :all: \
        --no-binary proxy_tools -r "$LOCK" 2>&1 | tee -a "$log" | while IFS= read -r line; do
          case "$line" in
            Collecting*) printf '    %s\n' "${line#Collecting }" ;;
            "Successfully installed"*) printf '  %s\n' "Installed." ;;
          esac
        done; then
    echo
    tail -n 15 "$log" | sed 's/^/    /'
    die "the packages could not be installed. Check your internet connection and run this again. Full log: $log"
  fi
  if ! PYTHONPATH="$ROOT/mac" "$vpy" -c 'import sift.app, webview, uvicorn, starlette, Vision, numpy, onnxruntime, pywhispercpp' \
        >>"$log" 2>&1; then
    tail -n 15 "$log" | sed 's/^/    /'
    die "the packages were installed but Sift cannot load them. Full log: $log"
  fi
  ok "Python packages ready ($VENV)"
}

write_launch_target() {
  local tmp
  mkdir -p "$SUPPORT_DIR"
  chmod 700 "$SUPPORT_DIR"
  tmp="$(mktemp "$SUPPORT_DIR/.launch-target.XXXXXX")"
  printf '%s\n' "$ROOT/scripts/run.sh" > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$SUPPORT_DIR/launch-target"
  ok "Sift.app will start this copy ($ROOT)"
}

cdhash() {   # code-directory hash of a signed bundle, or nothing
  /usr/bin/codesign -dvvv "$1" 2>&1 | awk -F= '/^CDHash=/ { print $2; exit }'
}

bundle_id() {
  /usr/bin/plutil -extract CFBundleIdentifier raw -o - "$1/Contents/Info.plist" 2>/dev/null || true
}

register_app() {   # so Spotlight, Launchpad and `open -a Sift` find it right away (best effort)
  if [ -x "$LSREGISTER" ]; then "$LSREGISTER" -f "$1" >/dev/null 2>&1 || true; fi
}

# True when the Sift.app an earlier setup built in this git clone is older than its sources (an update brought new ones).
# A release ships Sift.app together with its sources, so it is never rebuilt.
launcher_outdated() {
  local src="$ROOT/mac/launcher" app="$LAUNCHER_SRC/Contents"
  [ -e "$ROOT/.git" ] || return 1
  ! /usr/bin/cmp -s "$src/Sift.icns" "$app/Resources/Sift.icns" || ! /usr/bin/cmp -s "$src/Info.plist" "$app/Info.plist" \
    || [ "$src/stub.m" -nt "$app/MacOS/Sift" ]
}

# Installs $LAUNCHER_SRC (building it first if absent or outdated, and possible) as $APPS_DIR/Sift.app when its cdhash differs.
install_launcher() {
  local dest="$APPS_DIR/Sift.app" new old py="${1:-}"
  step "Installing Sift.app"
  if [ ! -d "$LAUNCHER_SRC" ]; then
    if has_clt && [ -n "$py" ]; then
      echo "  No prebuilt Sift.app in this folder; building one with the Command Line Tools."
      "$py" "$ROOT/mac/launcher/make_launcher.py" --out "$ROOT/mac/launcher" >/dev/null \
        || { opt "Could not build Sift.app. Start Sift with: \"$ROOT/scripts/run.sh\""; return 0; }
    else
      opt "This copy has no Sift.app and no developer tools to build one. Start Sift with: \"$ROOT/scripts/run.sh\""
      return 0
    fi
  elif launcher_outdated && has_clt && [ -n "$py" ]; then
    echo "  Sift.app has changed in this version; building it again."
    "$py" "$ROOT/mac/launcher/make_launcher.py" --out "$ROOT/mac/launcher" >/dev/null \
      || opt "Could not build the new Sift.app; the one from before is kept."
  fi
  if ! /usr/bin/codesign --verify --strict "$LAUNCHER_SRC" >/dev/null 2>&1 || [ "$(bundle_id "$LAUNCHER_SRC")" != "$BUNDLE_ID" ]; then
    opt "The Sift.app in this folder is damaged (signature check failed); skipped. Start Sift with: \"$ROOT/scripts/run.sh\""
    return 0
  fi
  if [ -e "$dest" ] && [ "$(bundle_id "$dest")" != "$BUNDLE_ID" ]; then
    opt "$dest belongs to another app; left alone. Start Sift with: \"$ROOT/scripts/run.sh\""
    return 0
  fi
  new="$(cdhash "$LAUNCHER_SRC")"
  old=""
  [ -d "$dest" ] && old="$(cdhash "$dest")"
  if [ -n "$old" ] && [ "$old" = "$new" ]; then
    ok "Sift.app is already up to date ($dest)"
  else
    mkdir -p "$APPS_DIR"
    rm -rf "$APPS_DIR/.Sift.app.new"
    /usr/bin/ditto "$LAUNCHER_SRC" "$APPS_DIR/.Sift.app.new"
    rm -rf "$dest"
    mv "$APPS_DIR/.Sift.app.new" "$dest"
    if [ -n "$old" ]; then
      ok "Sift.app updated ($dest). macOS may ask again for access to your folders."
    else
      ok "Sift.app installed ($dest)"
    fi
  fi
  register_app "$dest"
  LAUNCHER_INSTALLED=1
}

usage() {
  sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

main() {
  local check_only=0 launcher=1 a
  for a in "$@"; do
    case "$a" in
      --check) check_only=1 ;;
      --no-launcher) launcher=0 ;;
      -h|--help) usage; return 0 ;;
      *) echo "setup.sh: unknown option $a (see --help)" >&2; return 2 ;;
    esac
  done
  printf '%sSift setup%s  (%s)\n' "$B" "$N" "$ROOT"
  preflight || return 1
  if [ "$check_only" = 1 ]; then
    printf '\nEverything Sift needs is here. Run without --check to install.\n'
    return 0
  fi
  install_packages
  step "Connecting the Sift app to this folder"
  write_launch_target
  LAUNCHER_INSTALLED=0
  [ "$launcher" = 1 ] && install_launcher "$VENV/bin/python"

  step "${G}Sift is ready.${N}"
  if [ "$LAUNCHER_INSTALLED" = 1 ]; then
    echo "  Open it: double-click Sift in your Applications folder ($APPS_DIR/Sift.app), or run: open -a Sift"
    echo "  Or from Terminal: \"$ROOT/scripts/run.sh\""
  else
    echo "  Start it: \"$ROOT/scripts/run.sh\""
  fi
  if [ "$HAVE_FFMPEG" = 0 ]; then
    echo "  Optional: for speech and text in videos, install ffmpeg: brew install ffmpeg (needs Homebrew from brew.sh)."
  fi
  echo "  Uninstall: \"$ROOT/scripts/uninstall.sh\""
  return 0
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
