# CODEFOLDERS-MAC: the Mac engine scans code folders with the shared core

Branch `code-folders`. Rules: `core/exclusions.py` ScanFilter (CODEFOLDERS-CORE.md). Contract: `site/app/engine/contract.js`
(`SkipSummary`, `ScanPreview`, `RootSettings`, `Root.attention`, `Root.skipped`, `QueueStatus.scanning`), same shapes as the
browser engine (CODEFOLDERS-WEB.md).

## Files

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
- More than `scan.confirmFiles` (50,000) files to add and no earlier OK: the pass stops before writing, the root is
  `needs_attention` with `{reason:'large_folder', files}`. Watcher events are ignored while it waits. The 15-minute pass still
  walks it (so the preview stays right). `acceptMissing` is not an answer to this question.
- `topSkipped` keeps up to 50 of its 100 rows for `build-ambiguous` folders, however small: a committed `vendor/` or `target/`
  is what the rules can get wrong.
- Partial passes (FSEvents) reuse the filter of the last full walk. When an ignore file, folder marker or project marker of a
  known folder changed, they queue a full pass.
- An `exclude` of the form `name/**` is not listed at all.
- Rows an ignore file or rule now covers are deleted; their tags and stars go to `import.pending`.
- `files.sensitivity` is 2 (not 1) for lockfiles, minified and generated names: names-only in every way, but not in
  "kept private" counts or `is:private`. **The browser engine still stores 1**, so there they count as private.

## Not done

- Organize (`organize/planner.py`) judges a destination with the stateless rules only: a file moved into a git-ignored folder
  keeps its row until the next pass.
- Files indexed before this change keep their text when they are generated, until they change (a `stageVersions.text` bump
  would re-read everything).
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

Names-only by name: 41 of the oracle's 47 files (and `.envrc`, a private name); the others need their content (`sniff_generated`, text stage).
