# CODEFOLDERS-WEB: the browser engine scans code folders with the shared core

Branch `code-folders`. Rules: `core/exclusions.js` ScanFilter (CODEFOLDERS-CORE.md). Contract shared with the Mac:
`engine/contract.js` (`SkipSummary`, `ScanPreview`, `RootSettings`, `Root.attention`, `Root.skipped`, `QueueStatus.scanning`).

## Files

- `engine/web/scan.js` (new): `walkHandle` / `walkFiles` (one walker, two sources), `ScanTally` (kept and skipped by folder,
  reason, project -> summary and preview), `SkipCounter` (counts the files of skipped folders later, in slices).
- `engine/web/fs.js`: uses them; root settings `include`, `respectGitignore`, `acceptLarge`; large-folder question;
  `rootSkipSummary`, `scanPreview`; reconcile batches moves, changed files and names-only flips (200 per transaction, 8
  quick hashes at a time); hash tasks once per size after the rows.
- `stages/text.js`: `sniffGenerated` -> skip 'generated' / 'longline' with empty text, unless `include` names the file.
- `organize/planner.js` knows `include`; `leader.js` hands the text stage the root's settings.
- Internal setting `roots.scans`: summary + preview per root, so both survive a reload.

## Behaviour

- Up to 12 folders are listed at a time; each is listed whole, its `.gitignore` / `.ignore` / `.siftignore` / `.git/{HEAD,
  config,info/exclude}` read, then its children classified. Skipped folders are never opened. Sizes and dates: 32 `getFile()`
  at a time, at most 2,000 handles waiting (the listing pauses), so the browser never holds one handle per file.
- More than `constants.scan.confirmFiles` (50,000) files **to add** and no earlier OK: reading stops at once, the walk only
  counts on, nothing is indexed; the root goes to `needs_attention` with `attention {reason:'large_folder', files}`.
  Answer: `setRootSettings(id, {exclude:[...], acceptLarge:true})` or `rescan(id, {acceptLarge:true})`. The OK is remembered
  for the root. Changing the rules without it scans again and asks again only if still too many. No rescans on focus,
  start or file events while the question is open. Already indexed files of that root stay searchable.
- `rootSkipSummary(id, {countMs})`: file counts inside skipped folders are unknown until asked for (`uncounted`); call with
  `countMs` (e.g. 1500) until it is 0 **or `canCount` is false** (folder not connected, or what is left is not readable).
  Counts carry over to the next scan. Snapshots know every count at once. After a reload with the large-folder question open,
  the first call lists the folder again (no file read, nothing indexed). Access lost while counting: begun folders start over.
- `include: 'X/*'` (what the review offers for loose files) means the loose files of X that an ignore file skips, never its
  folders (core rule, both ports). Loose `*.pyc`, `.coverage`, `*.tsbuildinfo` get `include: null`.
- `scan.js` `RootFilter` = core ScanFilter + excludes naming one place (`a/b`, `docs/**`) looked up in a set: `docs/**` is not
  opened and is one row in the review; up to 5,000 excludes (every top-level folder of the question can be unticked).
- A `.gitignore` directly in the root counts even without `.git` beside it: the root is a folder of a repository (the browser
  cannot see its top) or an unpacked copy. Limits: ignore files *above* the root are not seen, and a sub-folder with no
  `.gitignore` of its own at the top has its deeper ones ignored (the Mac finds the repository in both cases).
- `files.sensitivity` = 2 for lockfiles, minified and generated names, as on the Mac: names-only, but not `is:private` and not
  in "kept private". Older rows are corrected by the next scan.
- A file kept private because its text held a private key stays so on rescans (each scan used to clear the mark and read it
  again), until its content changes. A new modification time alone is not a change (same size and quick hash).
- Taking back an `include` reads the files it named again, so generated ones lose their text.
- `topSkipped` keeps up to 50 rows for `build-ambiguous` folders, as on the Mac.
- `scanning[]` in the queue status carries `skipped` and `byReason` live.
- Rows an ignore file or rule now covers are deleted, not "vanished"; their tags and stars go to `import.pending` and come
  back when the folder is included again.
- FileSystemObserver events inside skipped folders cause no scan, except `.git/HEAD`, `.git/info/exclude` and a new or
  removed `.git` of a repository that is walked (as on the Mac); a big folder is rescanned at most a fifth of the time.
- A truncated walk (web.maxFiles) never adds past the limit even when it sees other files than the walk before.

## Second review (fixes)

- **Large-folder question**: only kept files that are not in the index yet count (`walkTree` `known`). Before, every old row
  raised the limit, so an index full of v1 junk hid the question. Files the index has never ask again. A folder of more than
  50,000 files that was *renamed* inside a root without an OK does ask: its new paths are unknown to the index.
- **Organize**: `outside_root` (planner `markOutside`) and the move targets (`fs.listDir`) use the scan's rules: ignore files,
  project outputs, virtualenvs, `respectGitignore`. `scan.js` `feedFolders` lists only the folders down to the destination, as
  they are on the disk now. Moves into such a folder still work, with the warning; tags and stars wait in `import.pending`.
  A virtualenv as a *listed* target is known from the last scan only (the plan's warning does not need one).
- **Globs** are stored as given (not trimmed) and `exclude` / `namesOnly` work for folder names that start or end with a
  space. Typed ones are trimmed by the settings page. `include` for such a name still has no effect: the core trims it twice.

## For the UI package

- **`views/banners.js` shows every `needs_attention` root as "Most of X seems to be gone"**: it needs a branch for
  `attention.reason === 'large_folder'` (open the preview sheet; `scanPreview`), and Settings' "Check again" likewise.
- Use the `exclude` / `include` globs the lists give, not `rel`: a glob without `/` names every folder of that name, so a
  top-level folder is excluded as `docs/**`. An `include` for a top-level folder cannot be anchored (core rule: `x/**` = `x`),
  so it also brings back other skipped folders of that name.
- Projects can be searched by folder name today: `in:acme-web` (core/query.js). A Projects facet can be built from
  `rootSkipSummary().projects`.
- `scanPreview.maxFiles` is what the browser can take: say so when `files` is larger (the rest is cut off in listing order).
- Safari/Firefox drops (`views/welcome.js` `walkEntry`) and `webkitdirectory` still hand over every file, node_modules
  included, before the engine sees one; the engine filters them, but the drop walk could prune with `classifyWhy(rel, true)`.


## For the merge with main

- `engine/web/leader.js` and `tests/web/ml/units.test.mjs` conflict; `fs.js` merges cleanly.
- `sensitivity` can be 2 here (names-only, not private). Code on main that tests `sensitivity === 1` to keep a file from being
  read or embedded must become "any non-zero": check `engine/web/providers/semantic.js`, `engine/web/writer.js` (embeddings) and
  `ui/views/preview/pdf.js`. `= 1` in `core/query.js` and `scheduler.js` is meant (is:private, the kept-private count).

## Results

Kept files against the workspace oracle (`tools/make_code_workspace.py`), browser walk:

| | before (v1) | now |
|---|---:|---:|
| 1M, node stand-in handles, no cap: kept / wrongly kept / wrongly dropped | 374,650 / 198,815 / 0 | 175,835 / 0 / 0 |
| ... folders listed, entries seen, time | -, -, 19.6 s | 324, 177,192, 4.0 s |
| 1M snapshot, `walkFiles` over the 988,376 Files | 10.3 s, 4.0M classify calls | 3.5 s, 177k calls |
| 200k, whole pass on sqlite-wasm in memory (walk + 36,591 rows) | not measured | 16 s (almost all database rows); rescan 2.5 s |

The snapshot has no row for a bundle folder (1 file fewer), as before. Building the File list itself (42 s at 1M in the stand-in)
is the browser's work and cannot be pruned.

Real Chromium on a real folder (CI, macos-15 runner, `scan-real.spec.mjs`, scale 100k = 127,813 entries, 19,032 kept, exact
match with the oracle): **walk with sizes 2.0 s, listing only 0.6 s; listing every entry 13.3 s**. In the engine: the
large-folder question after 0.9 s, all 81,006 skipped files counted in 5.2 s, 7,429 files indexed in 13.3 s.

## Tests

`tests/web/engine/scan.spec.mjs` (node, no browser) and `scan-real.spec.mjs` (Chromium in CI; `SIFT_SCAN_SCALE` sets the
size). CI run 51016392333 on a06bae6: every job passed except unit-py, which got no macOS runner and did not run (that commit
changes no Python; unit-py passed on cdbb476). web: 347 passed, 2 only on their second try (`sw.spec` install-first boot,
`organize-opfs.spec` page closed between ops; neither is about scanning).

## Not done

- No Projects facet: the index has no project column; projects are listed in `rootSkipSummary().projects` only.
- At 1M entries a workspace keeps more than `web.maxFiles` (100,000): the browser still stops there, in listing order.
- Files the text stage read before this version keep their text even if they are generated code, until they change.
