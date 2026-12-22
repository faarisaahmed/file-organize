# CODEFOLDERS-READY: the branch `code-folders` can be merged

`code-folders` holds main up to `6314cbe` and every CI job has passed on it (`ae81c1a`, section 10). Main has moved since; at 88bd50d it still merges without
conflicts, and that merged tree passes the JS tests, the vector check and the Python core, db, pipeline and organize tests. This page is the engine API for the UI.
The types are in `site/app/engine/contract.js`; both engines return the same shapes. Background: CODEFOLDERS-CORE / -MAC / -WEB / -UI.md.

There is no schema change and no migration. The first scan after the update drops rows that are now skipped; their tags and stars wait in
`import.pending` and come back when the folder is included again. When ignore files would take out more than `missing.massShare` (20 %) of a
folder's indexed files, it asks first (`many_ignored`). What the built-in rules skip (packages, caches, build output) goes without a question.

## 1. State of a folder: `status().roots`, event `roots`

```js
Root = { ...as before,
  state: 'ok' | 'scanning' | 'needs_permission' | 'needs_attention' | 'offline' | 'removed',
  attention: null
    | { reason: 'many_vanished' | 'volume_changed', vanished: number }   // as before
    | { reason: 'large_folder' | 'many_ignored', files: number },        // new
  settings: { exclude: string[], namesOnly: string[], include: string[], respectGitignore: boolean },
  skipped: SkipCounts | null }                                           // null before the first scan
SkipCounts = { files: number, folders: number, uncounted: number }
```
`folders` = folders skipped whole, never opened by the scan. `uncounted` = how many of those have files nobody has counted yet: while it is
above 0, `files` means "at least".

| `attention.reason` | meaning | answers |
|---|---|---|
| `large_folder` | more than `constants.scan.confirmFiles` (50,000) files to add; no new file was indexed | `rescan(id, {acceptLarge: true})`, or `setRootSettings(id, {exclude: [...], acceptLarge: true})` |
| `many_ignored` | ignore files would take `files` indexed files out for the first time; they are still searchable | take them out: `rescan(id, {acceptMissing: true})`; keep them: `setRootSettings(id, {respectGitignore: false})` |

`acceptLarge` is remembered for the folder. `acceptMissing` does not answer `large_folder`.

## 2. While scanning: event `queue`

```js
QueueStatus.scanning = [{ rootId, found: number, skipped?: SkipCounts, byReason?: { [SkipReason]: SkipCounts } }]
```

## 3. Before a large folder: `scanPreview(rootId) -> ScanPreview`

```js
{ rootId, needsConfirm: boolean, scannedAt: number | null,
  files: number,             // files the scan would index
  looseFiles: number,        // of them directly in the folder
  threshold: number,         // 50000
  maxFiles: number | null,   // how many this engine can still take (browser); null = no limit (Mac)
  skipped: SkipCounts,
  folders: [{ rel, name, files, skippedFolders: number,
              exclude: string,          // the glob to add when the user unticks it
              project: string | null,   // project NAME when the folder is a code project
              kind: string | null }] }  // 'node', 'python', 'rust' ... (core/projects)
```
`folders`: every top-level folder with files, biggest first. When the chosen files are more than `maxFiles`, say so: the browser takes them in
listing order and leaves the rest out.

## 4. What was skipped: `rootSkipSummary(rootId, {countMs?}) -> SkipSummary`

```js
{ rootId, scannedAt: number | null, respectGitignore: boolean,
  included: { files, namesOnly },
  skipped: SkipCounts,
  byReason: [{ reason: SkipReason, files, folders, uncounted }],
  topSkipped: [{ rel, reason, files: number | null, direct: boolean,
                 project: string | null,        // project ROOT (its folder), not its name
                 include: string | null,        // the glob that brings it back; null: cannot be
                 source?, line?, pattern? }],   // the ignore-file rule: "*.log" in acme-web/.gitignore line 3
  topIncluded: [{ rel, files, exclude: string }],
  projects: CodeProject[],
  canCount: boolean }
SkipReason = 'vcs' | 'system' | 'bundle-inner' | 'junk' | 'excluded' | 'deps' | 'venv' | 'cache' | 'build' | 'build-ambiguous'
           | 'gitignore' | 'git-exclude' | 'ignorefile' | 'siftignore'
CodeProject = { root, name, kind, kinds: string[], branch: string | null, parent: string | null, files, langs: string[] }
```
- `countMs` (0 to 10000, default 0): also count files in skipped folders for up to that long. Call again (1000 is a good step) until
  `skipped.uncounted` is 0 **or `canCount` is false**; then show "at least".
- Lists are biggest first, 100 rows at most. Some rows are kept for `build-ambiguous` (a committed `vendor/` or `target/`, which the
  rules can get wrong) and for the user's own `excluded` folders, however small.
- `direct: false`: the folder `rel` is skipped whole (`files` null until counted). `direct: true`: single files in `rel` are.
- `projects[].parent` is the enclosing project (monorepo packages); a list of projects can show those with `parent === null`.
- `langs`: at most 3, most files first.

## 5. Include and exclude: `setRootSettings(rootId, patch) -> Root`

```js
patch = { exclude?: string[], namesOnly?: string[], include?: string[], respectGitignore?: boolean, acceptLarge?: boolean }
```
Each list given replaces the old one; keys left out stay. A new scan starts by itself. Limits: 5,000 `exclude`, 500 `include`, 500 `namesOnly`,
4,096 characters each (`E_BAD_REQUEST` above).

- Skip: add `topIncluded[].exclude` or `ScanPreview.folders[].exclude` to `settings.exclude`.
- Bring back: add `topSkipped[].include` to `settings.include`. For reason `excluded`, take the glob out of `settings.exclude` instead.
- **Use the globs the lists give, do not build them from `rel`**: a glob without `/` names every folder of that name, so a top-level folder is
  excluded as `docs/**` and included as `/docs`.
- `respectGitignore: false` ignores `.gitignore`, `.ignore` and `.git/info/exclude`; `.siftignore` always counts. `exclude` beats `include`.

## 6. Project filter

There is no `project:` key and no project column in the index, so no counts per project in the facets. A project is searched by its folder,
`in:<folder name>/<project.root>` (`in:"..."` when it holds a space): `projectQuery(rootName, rel)` in `ui/views/folders.js`.

## 7. UI that is already here

The branch brings a working sheet from before the redesign, carried over to the v2 tokens: `ui/views/folders.js`, `css/folders.css`, opened with
`store.set({sheet: 'folders', sheetArgs: {rootId, back?: {sheet, args}}})`, and small hooks in `banners.js`, `settings.js`, `activity.js`
(`questionOf`, `questionStateText`, `questionBanner`, `skipText`). Restyle or replace it freely; `tests/web/ui/folders.spec.mjs` covers it on the
sample engine. Not done: the status text in the top bar says nothing about skipped files; there is no Projects facet.

## 8. Rules for code on main

- `files.sensitivity` can be **2**: names-only by a rule (lockfile, minified, generated name), not private. Test "never read" as non-zero;
  `= 1` only for "kept private" and `is:private`. Fixed here: `semantic.js`, `writer.js`, `scheduler.js`, `preview/pdf.js`.
- A text task skipped as `generated` / `longline` clears the text it stored before; the file keeps a meaning vector of its name.
- New vector files: `ignore.json`, `projects.json` (`tools/gen_vectors_codefolders.py`), registered in `gen_vectors.EXTERNAL`.

## 9. Measured

Synthetic workspace `tools/make_code_workspace.py` (seed 7), `measure --full`. "Before" = main at 3dffe6d (without this branch), "after" = this
branch, the same Mac, which was busy (load 10 to 34): wall times vary by 5x between runs of the same code, so all runs are listed. CPU time of
the whole Mac command is the steadier number.

| 1M workspace (988,418 files) | before | after |
|---|---:|---:|
| files indexed, both engines (browser without its limit) | 374,650 | **175,835** = exactly the files the generator says to keep |
| ... that should have been skipped | 198,815 | 0 |
| folders listed by the Mac scan | 36,873 | 324 |
| Mac scan alone, 6 runs each | 19 to 93 s | 6.6 to 18 s |
| Mac first pass (scan + index rows), 3 runs each | 286, 588, 1,624 s | 83, 135, 393 s |
| Mac CPU time, whole command, 2 runs each | 232, 306 s | 128, 143 s |
| Mac index size | 546 MB | 247 MB |
| browser scan, folder handles, no limit, 1 run | 9.7 s | 3.8 s |
| browser scan, folder handles, limit of 100,000 files | 100,000, 77,686 of them junk | 100,000, no junk, after the question |
| browser scan, folder upload (Safari, Firefox), without the browser's own listing, 1 run | 8.0 s | 3.3 s |

| 200k workspace (197,617 files), 1 run | before | after |
|---|---:|---:|
| files indexed | 77,721 | 36,591 (exact) |
| Mac scan / first pass | 4.0 to 8.1 s / 94 s | 0.8 to 1.1 s / 33 s |
| browser scan, folder handles | 9.1 s | 1.5 s |

The first pass "after" at 1M includes the large-folder question, so its scan runs twice. Counting the 812,578 skipped files takes another 18 to 69 s in the
background. Browser times are the real engine code under node with stand-in file handles, not a real browser; real Chromium numbers (128k entries)
are in CODEFOLDERS-WEB.md. A workspace of this size still keeps more files than the browser takes (100,000).

## 10. Tests

CI on `ae81c1a`:

| job | run | result |
|---|---|---|
| lint, unit-js, build, fixtures, unit-py (1,730 passed), web on macOS (662 passed, 4 only on their retry), web-e2e, network-audit | 51168883188 | green |
| mac-e2e, and unit-py again, on macos-26 | 51182339418 | green |
| web on Linux, web-e2e, network-audit, perf 5k | 51168889331 | green |

No single run is green from end to end: GitHub had no Apple silicon Mac for `mac-e2e` in the first and third run ("not acquired by Runner"), so it
never started there. It passed in the second one, on the same commit.

Locally on the same code: 256 JS tests, 100 Mac end-to-end and offline tests (all but the screenshot test, which opens a browser). The full Python
suite (1,762 passed, 14 skipped) ran locally one merge earlier (bfb014b); no Python source changed since.

- `speech.spec` "only whisper-tiny.en: ... nothing is fetched" often fails its first try and passes the retry. It does the same on main without this
  branch (run 51138094000). The cause was not found.
- On an Intel runner (`mac_runner=macos-15-intel`) nine `unit-py` tests that need Apple silicon fail, the same nine as on main, and `mac-e2e` runs out
  of time building ffmpeg.
