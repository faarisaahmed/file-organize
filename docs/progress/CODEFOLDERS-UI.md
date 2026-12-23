# CODEFOLDERS-UI: the folder sheet, skip lines, the large-folder question

Everything about code folders in the page is in one view, `site/app/ui/views/folders.js` (+ `css/folders.css`, slot `#view-folders`,
sheet name `folders`, `sheetArgs {rootId, back?: {sheet, args}}`). `banners.js`, `settings.js` and `activity.js` only call its helpers:
`questionOf`, `questionStateText`, `questionBanner`, `skipText`.

- **Large folder** (`attention.reason 'large_folder'`): a calm banner (level info) with the file count, *Review* and *Index
  everything* (`rescan(id, {acceptLarge: true})`). Review lists the top-level folders of `scanPreview` with a checkbox each;
  unticked ones add their `exclude` glob in one `setRootSettings(id, {exclude, acceptLarge: true})`. It says so when the browser
  has no room for all of them (`maxFiles`).
- **Ignore files that would empty much of an index** (`'many_ignored'`): *Leave them out* (`rescan(id, {acceptMissing: true})`) or
  *Keep them* (`setRootSettings(id, {respectGitignore: false})`), in the banner and in the sheet.
- **What is skipped**: the same sheet without an open question. Reasons with counts, the skipped folders with *Include*, the biggest
  kept ones with *Skip* (always the globs the engine gives), folders the user skipped can be included again, and the
  `.gitignore` switch. It asks `rootSkipSummary` again with `countMs: 1000` until `uncounted` is 0 or `canCount` is false.
- **Projects** are listed there too; each one searches `in:<folder of the root>/<project>`.
- **Settings > Sources**: a skip line with *Review*, the `.gitignore` switch and an "Always include" list per folder. **Activity**: live
  counts from `queue.scanning[].skipped`, the skip line and *Review* per source.

The status pill in the top bar still says only "Finding files…": `topbar.js` is rewritten on main, so it is not touched here.
There is no Projects facet in the filters: the index has no project column.

For the merge with main: `VIEWS` in `ui/app.js`, `SHEETS` in `ui/actions.js`, the slot and stylesheet in `index.html` and the view
list in `tests/web/p00-smoke.spec.mjs` each get one entry, `folders`.

Tests: `tests/web/ui/folders.spec.mjs` on the sample-files engine (`?demo`); it also writes pictures (light, dark, phone), which the CI
job `web` uploads as `folders-shots`.
