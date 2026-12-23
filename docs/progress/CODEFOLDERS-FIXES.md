# CODEFOLDERS-FIXES: findings of the review before the merge

| | what was wrong | now |
|---|---|---|
| R1 | the large-folder question read "Most of X seems to be gone" and could not be answered | see CODEFOLDERS-UI.md |
| R2 | a project with `pyvenv.cfg` in it (`python -m venv .`) was skipped whole | kept when it has `.git`, a project marker or somebody's files at its top; only the environment's own folders (`bin`, `lib`, `lib64`, `include`, `share`, `Scripts`, `conda-meta`, `pkgs`, more for conda) are skipped, unless git keeps them. The `.gitignore` of `*` that venv and uv write into it is not applied |
| R3 | "Respect .gitignore" off hid more: committed `build/`, `bin/`, `dist/` | ignore files are always read; with the setting off only `.siftignore` hides, the others still say what git keeps. A test checks for every vector tree that off keeps at least what on keeps |
| R4 | no UI for skips, includes, projects | see CODEFOLDERS-UI.md |
| R5 | the browser lost the settings of a folder absorbed by its parent | carried over for that folder only, as on the Mac, `gitignoreOff` included; "index it however large" is not |
| R6 | an include for a top-level folder brought back every folder of that name | `/data` = the one at the top. The review lists give that form |
| R7 | a home folder kept as a dotfiles repository (`*`, `!.zshrc`) was emptied | an ignore file of the root that ignores a made-up file and a made-up folder is not applied (`.siftignore` always is). And the first pass whose ignore files would take more than `missing.massShare` (and `massMin`) of the index out keeps those rows and asks: `attention.reason 'many_ignored'`. Once per folder: Mac setting `scan.settled.<id>`, browser `roots.scans[id].settled` |
| R8 | a root with a `.gitignore` but no `.git`: the engines disagreed | one rule in the shared `ScanFilter`: it counts as a folder of a repository. Below the root such a file still does not count, as in git |
| R9 | patterns with many stars took exponential time | more than two stars: `_Linear` / `Linear` in `ignore.py` / `ignore.js`, time (text x pattern) at most, checked against git by the vectors |
| R10 | the browser opened excluded folders and the Trash to count them | never opened, never "uncounted", `files` null; 20 rows of the review are kept for excluded ones, as on the Mac |
| R11 | the Mac refused globs of more than 300 characters, which its own review lists can hold | 4096, as in the browser |

The answer to 'many_ignored' is for that question only: files that vanished meanwhile are asked about on their own.

## CI

- `-f web_linux=true` (dispatch) runs the browser specs on Linux (all but lifecycle.spec), `-f fixtures_run=<run id>` takes the fixtures of an earlier run: made because
  the macOS runners were not available for hours ("not acquired by Runner", capacity). Run 51099977648: 176 specs ok
  (one needed its retry: the runner's browser died at launch). The specs and their pictures found three things, fixed:
  the sheet asked the engine twice when it opened, "Include" on a folder the user had skipped left the row without
  "Included", wide row gaps on a phone.
- `-f web_runner=macos-15-intel` is the same input as on main; the fixtures job runs into its 15 minutes there.
- Dark theme: `--line` has the colour of the sheet background on this branch, so lists in every sheet have no lines.
  Left to the redesign on main.
- Last code commit: run 51124600834 has lint, build, unit-js, web (Intel Mac), web-linux, web-e2e and network-audit
  green; it was cancelled afterwards to free the runners, with its unit-py, mac-e2e and screenshots never started.
  unit-py last passed in 51106691654, mac-e2e in 51084040753 (f42e077); no Python, vector or tool file changed since.
  The push run 51124584881 still waits for Apple silicon runners.
