#!/bin/bash
# Remove Sift and all of its data from this Mac (docs/SPEC.md §13.3, §3.15, §5.5). Owner: P14.
#
#   scripts/uninstall.sh
#
# Quits Sift if it is running, then, after you type "yes", deletes:
#   ~/Library/Application Support/Sift   index, undo history, settings, downloaded models, launch-target, and the
#                                        installed app (app/) when Sift was installed with install.sh
#   ~/Library/Caches/Sift                thumbnails and scratch files
#   ~/Library/Logs/Sift                  logs
#   ~/Library/WebKit/local.sift.app      the window's web data
#   ~/Applications/Sift.app              the launcher
# plus the small macOS leftovers named after Sift's bundle id (web caches, saved window state, preferences) and
# Sift's entries in Privacy & Security (folder access). Your own files and folders are never touched.
# A Sift folder you set up from a git clone elsewhere is left in place; the script tells you where it is.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
BUNDLE_ID="local.sift.app"
SUPPORT_DIR="$HOME/Library/Application Support/Sift"
PATH="$PATH:/usr/bin:/bin:/usr/sbin:/sbin"

data_paths() {
  printf '%s\n' \
    "$SUPPORT_DIR" \
    "$HOME/Library/Caches/Sift" \
    "$HOME/Library/Logs/Sift" \
    "$HOME/Library/WebKit/$BUNDLE_ID" \
    "$HOME/Applications/Sift.app"
}

leftover_paths() {   # created by macOS/WebKit for the bundle, not by Sift itself (shell spike, FINDINGS.md)
  printf '%s\n' \
    "$HOME/Library/Caches/$BUNDLE_ID" \
    "$HOME/Library/HTTPStorages/$BUNDLE_ID" \
    "$HOME/Library/HTTPStorages/$BUNDLE_ID.binarycookies" \
    "$HOME/Library/Saved Application State/$BUNDLE_ID.savedState" \
    "$HOME/Library/Preferences/$BUNDLE_ID.plist"
}

# PID of a running Sift (from the single-instance lock, §9.8), or nothing.
running_pid() {
  local pid cmd
  pid="$(tr -dc '0-9' < "$SUPPORT_DIR/sift.lock" 2>/dev/null || true)"
  [ -n "$pid" ] || return 0
  kill -0 "$pid" 2>/dev/null || return 0
  cmd="$(ps -o command= -p "$pid" 2>/dev/null || true)"
  # Only a process that is recognisably Sift: the Sift.app stub, or python running `-m sift`.
  case "$cmd" in
    *Sift.app/Contents/MacOS/Sift*|*" -m sift"*) echo "$pid" ;;
  esac
  return 0
}

alive() {   # running and not a zombie
  local st
  st="$(ps -o stat= -p "$1" 2>/dev/null || true)"
  [ -n "$st" ] && [ "${st#Z}" = "$st" ]
}

quit_sift() {
  local pid i
  pid="$(running_pid)"
  [ -n "$pid" ] || return 0
  echo "Quitting Sift…"
  kill -TERM "$pid" 2>/dev/null || true
  for i in $(seq 1 40); do                # orderly shutdown takes at most ~5 s (§9.10)
    alive "$pid" || return 0
    sleep 0.25
  done
  kill -KILL "$pid" 2>/dev/null || true
  sleep 0.5
}

app_dir_from_target() {   # the folder the launcher points at, if it is outside the data dir
  local t
  t="$(head -n 1 "$SUPPORT_DIR/launch-target" 2>/dev/null || true)"
  [ -n "$t" ] || return 0
  t="$(dirname "$(dirname "$t")")"
  case "$t" in "$SUPPORT_DIR"/*) ;; *) echo "$t" ;; esac
}

keep_note() {
  echo "The Sift folder $1 was left in place (it may be a copy you work in); delete it yourself if you no longer need it."
}

main() {
  local p answer found=0 other
  case "${1:-}" in
    -h|--help) sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; return 0 ;;
    "") ;;
    *) echo "uninstall.sh: unknown option $1 (see --help)" >&2; return 2 ;;
  esac

  echo "This removes Sift and everything it stored on this Mac:"
  while IFS= read -r p; do
    if [ -e "$p" ] || [ -L "$p" ]; then echo "  $p"; found=1; fi
  done < <(data_paths; leftover_paths)
  if [ "$found" = 0 ]; then
    echo "  (nothing: Sift's data is already gone)"
  fi
  echo "Your own files and folders are not touched. Tags, saved searches and undo history are lost."
  printf 'Type yes to remove Sift: '
  answer=""
  IFS= read -r answer || true
  if [ "$answer" != "yes" ]; then
    echo
    echo "Nothing was removed."
    return 1
  fi

  other="$(app_dir_from_target)"
  quit_sift
  while IFS= read -r p; do
    if [ -e "$p" ] || [ -L "$p" ]; then
      if ! rm -rf -- "$p" 2>/dev/null; then
        chmod -R u+w -- "$p" 2>/dev/null || true
        rm -rf -- "$p" 2>/dev/null || echo "Could not remove $p" >&2
      fi
    fi
  done < <(data_paths; leftover_paths)
  # Forget cached preferences and Sift's folder-access grants: only Sift's own bundle id, best effort. These go
  # through macOS services for the logged-in user (not $HOME), so tests with a temporary HOME set
  # SIFT_UNINSTALL_SKIP_SYSTEM=1.
  if [ -z "${SIFT_UNINSTALL_SKIP_SYSTEM:-}" ]; then
    defaults delete "$BUNDLE_ID" >/dev/null 2>&1 || true
    tccutil reset All "$BUNDLE_ID" >/dev/null 2>&1 || true
  fi

  echo "Sift was removed."
  # A folder outside the data dir (a git clone) survives; say where, once per folder.
  [ -d "$ROOT" ] && keep_note "$ROOT"
  [ -n "$other" ] && [ "$other" != "$ROOT" ] && [ -d "$other" ] && keep_note "$other"
  return 0
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
