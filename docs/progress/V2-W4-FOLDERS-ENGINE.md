# V2 W4-FOLDERS-ENGINE: code-folder merge, folder views and auto-sort in both engines

## Done
- Merged `code-folders` into main (c499ae1). One conflict (`tests/web/engine/core-fixes.spec.mjs`), main's line kept.
- API (`site/app/engine/contract.js` has the typedefs). Same shapes in the Mac engine, the browser engine and the sample engine:
  - `browseFolder(rootId, rel?)`: a folder with its own and total file counts, and its subfolders with `files`, `total`,
    `hasFolders`, `project`. Counts come from the index; empty folders are read from the disk. `exists` is null when the
    browser has no permission to look. One level per call.
  - `folderFiles(rootId, rel?, {sort: 'name'|'newest'|'largest', offset, limit <= 200, deep})`: a page of Hits and `total`.
  - `suggestDestinations(ids, {limit})`: folders where files with the same tags, words or type are, with a `reason`.
  - `createFolder(rootId, rel, name)`: makes the folder through a journaled batch and returns `batchId`.
  - `planOrganize({op: 'newFolder', dest: {rootId, rel}, name})` and `planOrganize({op: 'sort', rules?|ruleIds?})`: previews.
    Without `rules` the enabled rules of the setting `organize.rules` are used. Items of a sort carry `rule` (its id).
- Rule: `{id, name, enabled, match: {kinds?, tags?, olderThanDays?, project?}, from?, dest: {rootId, rel}, template?}`. The first
  rule that matches a file decides. Files already below the destination stay. Files inside a code project move only with a
  `project` rule; files kept private never move. Rules never run by themselves, and are not in the settings export.
- One code path touches files: the organize executor, with its journal, undo and crash recovery. New item kinds `newFolder` and
  `removeFolder` (only while the folder is empty). Undoing a move also removes the folders Sift made for it, while empty.
- After a folder is made or removed: event `library` with `folders: true`.
- Shared logic: `mac/sift/core/folders.py` and `site/app/engine/core/folders.js`, vectors in `tests/vectors/folders.json`.

## For the UI package
- No new capability flags: browsing works in every engine, writes follow the existing `organize` flag.
- Plan warnings to show: `sort_folder_gone`, `sort_next_folder`, `sort_other_folder`, `sort_more`, `sort_not_ready` (contract.js explains them).
- A browser plan covers one added folder. The others need another run (`sort_next_folder`).

- `folderFiles` with `deep: true` sorts everything below the folder for each page: about 1 s per page at the top of a library of
  200,000 files. Show a loading state there. The default (one folder) is fast.

## Requests (files of others, not edited here)
- `tests/web/lib.mjs`: FakeEngine lacks the four methods, the ops `newFolder` and `sort`, and the setting `organize.rules`. The
  contract tests tolerate that until they are added. `site/app/engine/demo-folders.js` has the logic over a plain file list.

## Files outside this package's list that were edited
- `tools/gen_vectors.py` (registers the generator) and `tools/gen_vectors_folders.py` (new).

## Review fixes
- `browseFolder` read the whole library on every call: `GROUP BY f.folder` drew SQLite to the folder index in planFolderGone. It is
  `GROUP BY +f.folder` now, which uses files_status. 200,000 files on the Mac core: root 185 ms -> 0.2 ms, small folder 13 ms -> 0.1 ms.
- `suggestDestinations`, category signal: read every row when few files are photos, receipts and so on (42 ms). It goes
  through files_cats now (0.02 ms; 16 ms, was 4 ms, when half the library matches).
- Query plan tests in both engines. sqlite-wasm, 200,000 files: root 523 ms -> 0.3 ms, small folder 54 ms -> 0.1 ms.
- Undo (or the next change) right when a batch says it is done was refused with "Sift is still changing these files" while the batch
  wrote its journal files (network-audit, run 51259145259). Both engines now wait for that, 10 s at most.

- Browser engine: two changes asked for at the same moment (a double click on New folder, one preview confirmed twice) could both
  start. The busy marker is now taken with no await after the check, and given back on every refusal: one starts, the others get
  `E_CONFLICT` (`batch_running`). `emptySiftTrash` takes it too, so no undo starts while its files are deleted. The Mac engine was
  right already (a lock); it has the same test now.
- Browser `suggestDestinations` leaves out folders that are no longer on the disk, like the Mac engine. Without folder permission it
  answers from the index.

## Tests
- Added: `tests/py/pipeline/test_folders_real.py` (real RootsService and scan), `tests/web/engine/folders-opfs.spec.mjs` (Chromium on
  OPFS: createFolder, undo, readwrite asked for inside the click).
- Mac: `tests/py/organize/test_organize_folders.py`, `test_organize_recovery.py`. Browser: `tests/web/engine/folders.spec.mjs` (Node only).
- Shared: `tests/js/core/folders.test.mjs`. Sample engine: `tests/js/preview/demo-engine.test.mjs`.

## CI
- 51232103395 (c499ae1, the merge): green.
- 51238148646 (a563a71, this package): cancelled by the next push. 51241958302 (f11566e, contains it): all jobs green, among
  them unit-js, unit-py, web, web-e2e, mac-e2e, network-audit.
- 51263048240 (9dd4818, dispatched with the browser specs on Ubuntu and the Mac jobs on macos-26, while no macos-15 runner was
  free): lint, unit-js, unit-py, build, web, web-e2e, mac-e2e, network-audit green. The push runs 51254021772 and 51259145259 lost
  jobs to the missing runners.
