# CODEFOLDERS-MAC: the Mac engine scans code folders with the shared core

Branch `code-folders`. Rules: `core/exclusions.py` ScanFilter (CODEFOLDERS-CORE.md). Contract: `site/app/engine/contract.js`
(`SkipSummary`, `ScanPreview`, `RootSettings`, `Root.attention`, `Root.skipped`, `QueueStatus.scanning`), same shapes as the
browser engine (CODEFOLDERS-WEB.md).

## Files

- `mac/sift/pipeline/scan.py` `RootFilter` = the core ScanFilter + excludes naming one place (`a/b`, `docs/**`) looked up in a
  set (up to 5,000 of them, as in the browser) + `gitignoreOff` (below).
- `mac/sift/pipeline/scan.py`: `walk()` lists a folder, reads its ignore files, classifies its children; a skipped folder is
  never listed (a virtualenv found by `pyvenv.cfg` is listed once, itself only). `RootRules` = one root's ScanFilter fed from the
  disk. Ignore files are not read through symlinks (like git), above 1 MiB, or when they are iCloud placeholders.
- `mac/sift/pipeline/skips.py` (new): `Tally` (kept and skipped by folder, reason, project -> summary and preview),
  `SkipCounter` (files inside skipped folders, counted on its own thread after the pass), storage.
- `mac/sift/pipeline/reconcile.py`: uses the walk's filter for rows that are now skipped; `on_walk` hook for the question.
- `mac/sift/pipeline/roots.py`, `mac/sift/rpc/roots.py`: `rootSkipSummary(rootId, {countMs?})`, `scanPreview(rootId)`, settings
  `include`, `respectGitignore`, `acceptLarge`, `rescan(id, {acceptLarge})`.
- `mac/sift/pipeline/watch.py`: events are judged by the root's own filter.
- `mac/sift/stages/text.py`: `sniff_generated` -> skip 'generated' / 'longline' with empty text, unless `include` names the file.
- `mac/sift/db/repo.py` `insert_file`, `mac/sift/pipeline/apply.py` `add_new_file`: new rows in a few statements, not ~18.

## Behaviour

- No schema change and no migration: the report is the settings row `scan.report.<rootId>`, the counts per skipped folder
  `scan.counts.<rootId>` (at most 20,000 folders). Both go with the root. Nothing is written when a pass finds nothing new.
- Counts start by themselves after each full pass; only folders not counted before are counted, all again after 7 days.
  A run stops after 3 minutes and goes on after the next pass, or when the page calls `rootSkipSummary` with `countMs`.
- `system` folders (`~/Library`, `.Trash`) and folders the user excluded are never opened, not even to count; nor are
  Desktop, Documents, Downloads, Movies, Music and Pictures of the home folder when a rule skips them (macOS would ask for
  permission). They are not `uncounted`; their `files` stays null in `topSkipped`, which keeps 20 rows for excluded ones.
- A skipped folder that cannot be read, or whose disk is gone, stays `uncounted` (not 0). `canCount: false` when what is left
  cannot be counted before the next walk (also after a restart with the folder offline).
- More than `scan.confirmFiles` (50,000) files to add and no earlier OK: no new file is written, the root is
  `needs_attention` with `{reason:'large_folder', files}`. Rows it already had are kept up to date meanwhile (changed, moved,
  deleted), by full passes and events. `acceptMissing` is not an answer to this question. When it is answered the root
  reads `scanning` until the queued pass has run.
- Events ask too: files that arrive count from the last finished full pass; above the limit the partial pass writes nothing and
  queues a full one, which asks. What came in smaller pieces before that is indexed already.
- Adding a parent of existing folders: `acceptLarge` is not carried over (the rows it takes over do not count as new). A
  child with "Respect .gitignore" off keeps that for its own folder only: `gitignoreOff: ["child"]` in the root's stored
  settings, not in the API. Changing `respectGitignore` of the parent replaces it.
- `.git/HEAD` and `.git/info/exclude` events list the repository's folder again: a new branch goes into the report, a changed
  exclude file queues a full pass.
- `topSkipped` keeps up to 50 of its 100 rows for `build-ambiguous` folders, however small: a committed `vendor/` or `target/`
  is what the rules can get wrong.
- Partial passes (FSEvents) reuse the filter of the last full walk. When an ignore file, folder marker or project marker of a
  known folder changed, or a project came or went (a clone, a deleted repository), they queue a full pass.
- While a folder waits for the answer to the large-folder question and nothing of it is indexed, events only look for changed
  rules: a new `.gitignore` or `.siftignore` queues a full pass, which may find that the question is not needed any more.
- A root that lies inside a repository (`repo/packages`) obeys the `.gitignore`, `.ignore`, `.siftignore` and `.git/info/exclude`
  files above it, up to the repository, as if the whole repository had been added (`scan.py` `RootIgnores`; `source` reads
  `../.gitignore`). They do not count when the repository ignores the added folder itself or all that is in it: it was added on
  purpose. Changes to them are seen by the next full pass. The browser cannot read above the folder it was given.
- A worktree or submodule (`.git` is a file) has its branch, `core.ignorecase` and exclude file read when its git folder is
  under the root too; nothing outside the root is opened for that. A new branch there shows after the next full pass.
- Taking back an `include` deletes the settings row `scan.sniffed.<rootId>`: the next full pass looks at the indexed text of
  code files (no file is read), and generated ones lose it. The same check runs once for a folder indexed before this change.
- Only kept files the index does not have (by path or inode) count for the large-folder question, so old rows the rules drop
  now do not hide it (as in the browser, which counts by path only). Globs are stored untrimmed, for folder names that start
  or end with a space.
- A file kept private for its content stays so when only its modification time changes (same size and quick hash).
- Organize asks the root's filter (`skips_path`): a file moved into a git-ignored or build folder counts as leaving the index,
  with the usual warning, and its tags and stars are kept in `import.pending` at once.
- An `exclude` of the form `name/**` is not listed at all.
- Rows an ignore file or rule now covers are deleted; their tags and stars go to `import.pending`.
- `files.sensitivity` is 2 (not 1) for lockfiles, minified and generated names: names-only in every way, but not in
  "kept private" counts or `is:private` (the browser engine does the same).

## Not done

- Git's global excludes file (`core.excludesFile`, `~/.config/git/ignore`) is not read.
- An `include` of a top-level folder cannot be anchored (core rule), as in the browser.
- UI: `views/banners.js` has no text for `large_folder` yet (see CODEFOLDERS-WEB.md).

## Results

`tools/make_code_workspace.py measure /tmp/ws1m --engines mac --full` (the tool now answers the question and also times the
counting). This Mac was busy (load 11-26), so wall times vary by 2x or more between runs.

| 1M (988,418 files) | v1 (CODEFOLDERS-measure.md) | now |
|---|---:|---:|
| kept | 374,650 | 175,835 = the oracle, 0 wrongly kept, 0 wrongly dropped |
| folders listed | ~1.22M entries | 324 folders (177,192 `classify` calls) |
| walk | 21.5-25 s | 6.7-9.9 s (16-39 s at the highest load) |
| whole first pass | 237 s | 125 s in one run, 229 s in another, both with the walk done twice (question, then yes) |
| index size | 627 MB | 254 MB |
| counting the skipped files afterwards | - | 22-29 s for 812,578 files, in the background |

Old and new code back to back on the 200k workspace, twice each: 59 s and 49 s before (55,067 rows), 19 s and 29 s now
(36,591 rows); CPU 39 s and 36 s before, 15 s and 20 s now. ("Before" is 5923ff0, which already had the new name rules.)

After the review fixes (cdbb476), at load 18-28 with the test suite running beside it: 1M kept 175,835 = the oracle, walk 13-31 s
(plain directory walk 13 s), whole first pass 198 s, counting 33 s. 200k: walk 0.8 s, whole pass 10.8 s, oracle exact.
`tests/py`: 1446 passed, 14 skipped.

After the second review's fixes, same tool: 1M kept 175,835 = the oracle, 324 folders listed, walk 9-19 s and 3.9 s when cached
(plain directory walk 9-10 s), whole first pass 134 s (load 13-20; 359 s in a run at load 20-25), counting 24-44 s. 200k, old
(a06bae6) and new code in turn, twice each: 12.2 / 12.0 s before, 11.2 / 11.0 s now. `tests/py`: 1454 passed, 14 skipped.
`test_fixtures_generate_and_are_deterministic` failed 3 of 3 times for the reviewer on this Mac and passed 2 of 2 times now with
the generator unchanged: two files with `say` speech differed, cause not found.

CI at 5c83919 (run 51042307361): all jobs passed, `unit-py` 1455 passed on its second attempt (the first got no macOS runner).

Names-only by name: 41 of the oracle's 47 files (and `.envrc`, a private name); the others need their content (`sniff_generated`, text stage).
