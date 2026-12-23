# V2 W4-SKIPS-UI: code folders in the interface

On the APIs of CODEFOLDERS-READY.md (`scanPreview`, `rootSkipSummary`, `setRootSettings`, `Root.attention`, `Root.skipped`). No engine
change. The sheet of CODEFOLDERS-UI.md was the start; it is now the view `skips` (`ui/views/skips.js`, `css/skips.css`, slot
`#view-skips`, sheet name `skips`, `sheetArgs {rootId, back?}`). The name `folders` belongs to W4-FOLDERS-UI.

## What there is
- **Message after a scan**: "Skipped 640,900 files in node_modules, git-ignored files, build folders and more." with *Review*. Once per folder
  (localStorage `sift.skipsTold`), from 100 skipped files on, after the count is complete or 12 s, never over a sheet.
- **Large folder** (more than 50,000 files to add): the confirmation opens by itself when a folder that was just scanned for the first
  time asks (after Welcome has closed; not over a search, another sheet or Quick Look). Otherwise the banner, the Home card ("Waiting for
  your OK"), the status in the toolbar, Settings and Activity lead to it. A checkbox per top-level folder, the running total, a warning when the
  browser has no room for all.
- **Review**: headline with reasons, `Respect .gitignore` for this folder, then one list at a time: *Skipped* (chips narrow it by reason),
  *Searchable*, *Projects*. Include and Skip are one click, with *Undo* until the next scan ends.
- **Project ▾** in the filter bar (`ui/views/skips/_projects.js`): only when a folder holds code projects. With a search it counts the
  matches in each project (24 biggest, one short search each) and leaves out those without. From 9 projects on there is a "Find a
  project" field. Packages inside a project are only listed when looked for by name. A project is `in:<root>/<folder>`, so it
  shares the place with *Folder*: choosing one replaces the other. The search palette offers projects while typing.
- Settings: the skip line with reasons, the switch has the same words.

## For others
- Store key `skips`: rootId -> SkipSummary of the last scan, kept by the watcher in `skips.js`.
- `skipText(counts, summary?)`, `questionOf(root)`, `questionStateText(root)`, `questionBanner(root, {store, call})`, `GIT_SWITCH` from
  `views/skips.js`; `projectsOf(roots, skips)`, `projectQuery(rootName, rel)` from `views/skips/_projects.js`.
- The sample engine has six projects (`SAMPLE_PROJECTS`); `state.scans[rootId] = {summary, preview}` stands in for a scan there and in
  `tests/web/lib.mjs`.

## Tests and pictures
- `tests/web/ui/skips.test.mjs` (Node), `tests/web/ui/skips.spec.mjs` (Chromium in CI), made-up workspace in `skips-scan.mjs`.
- Pictures: `gh workflow run ci.yml --ref main -f sets=skips -f shots_only=true` (`tests/e2e/shots/skips.mjs`).

## Not done
- Safari and Firefox drops still hand over every file before the engine filters them (CODEFOLDERS-WEB.md).

## CI (web on Ubuntu, dispatched by hand)
- Run 51280484514 (3b8e2e3, the last code change here): all of `skips.spec.mjs` passes; lint, unit-js, build, web-e2e and network-audit are green.
  The `web` job is red for two specs of `folders.spec.mjs` (the folder browser), not for this feature. 86590f3 changes that spec; its run had not finished.
- Run 51280451202 (a179bdf, one commit earlier): mac-e2e and the pictures are green.
- Pictures looked at: run 51278054230 (b7b12f9), light, dark and phone. The one change after it only scrolls the review to its top.
- `unit-py` had not finished in any of these runs when this was written. No Python file was changed here.
