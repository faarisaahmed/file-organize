# V2 W3-ACTIONS: capsule, file menu, popovers, Organize sheet, Undo, toasts

Brief: docs/V2-PLAN.md §11 (W3-ACTIONS), §3.5.13, §4.1 B11.

## Done
- `selection.js/css`: the capsule for 2+ files (Tag, Star, Rename, Move, Trash, x), built once and updated in place so it
  keeps the focus; centred over the results (beside the inspector), icons only below 600 px of room. The list gets room
  at its end (`body.has-capsule`) and a row picked under the capsule scrolls above it. Reveal moved to the file menu.
- `contextmenu.js/css`: file menu by right-click, long press, Shift+F10 and the Menu key on rows, tiles, Home cards and
  the inspector. Copy path, Show everything in <folder>, Find similar names added; Open in new tab / Download in the
  browser. Home's saved searches no longer open a file menu for the file with the same number.
- `tagging`, Trash, Save search and Rename popovers on the kit; popovers above their anchor grow upwards.
- `organize.js/css`: renames edited in place (old name struck through, new one slides in; unticked files stay listed;
  typing survives a new plan; an edit made just before pressing the button is planned first instead of being ignored),
  dedupe button "Preview · frees X" (the choice is planned as soon as the sheet opens, Preview reuses that plan).
- `actions.js`: `undoBatch(batchId, {redo})`, used by the toast's Undo and Redo: no second sheet. ⌘Z and History keep it.
- `toasts.js/css`: bottom centre, above the capsule, material, x icon, short fade out.
- Tests: `tests/web/ui/v2-actions.spec.mjs` (new), `sheets-actions.spec.mjs`; screenshots `tests/e2e/shots/actions.mjs`.

## Requests (files of others, not edited here)
- `ui/css/shell.css`: its rules for `.capsule-anchor`, `.view-selection:has(.selbar…)` and
  `body[data-sidebar="shown"] .p12-toasts` are overridden by `selection.css` / `toasts.css` and can go.

## Shared file edited
- `tests/web/ui/v2-shell.spec.mjs`: item lists and separator count of "context menu per capability" (allowed by the plan's
  table since 46e059d). Its title still says "only Open, Quick Look and Tag"; W1-SHELL may reword it.

## CI
- 51111455105 (f2c0974, Linux `web`): 536 passed, 5 failed: 4 in this package's specs (fixed in d6777dd) and v2-shell's menu list.
- 51113741641 (d6777dd, Linux `web`): 552 passed, 2 failed: v2-shell's menu list (updated since) and `ml/speech` "download
  whisper-tiny.en" (a model listed that the spec expects absent, not this package). 5 flaky, in specs of others.
  `web-e2e` failed on expectations about file contents and photo titles, not on the UI. build, unit-js, network-audit green.
- 51118489946 (690ec70, Linux `web`): 578 passed, 3 failed, all in `v2-mac-caps` (its own search helper, fixed in 99dc4b2);
  v2-shell's menu test passes.
- Later runs of others that contain this package, Linux: 51126003505 (ff228e2) and 51134883319 (3dffe6d): `web` green;
  the 34 tests of `v2-actions` and `sheets-actions` pass in both. mac-e2e last passed on d6777dd (51113741641).

## Left
- **Nobody has looked at the pictures yet.** `sets=actions` waited for a Mac runner for about two hours (51113736283,
  cancelled); 51129398754 (5afbdb0) is still queued. Look at: capsule-3, capsule-grid, capsule-inspector, menu-row,
  menu-tile, tag-popover, trash-popover, rename-preview, dedupe, toast-undo, phone-capsule, phone-menu (light and dark).
  Download: `gh run download 51129398754 -n screenshots -D <dir>`; again: `gh workflow run ci.yml --ref main -f sets=actions
  -f shots_only=true -f fixtures_run=<run id with fixtures>`. `tests/e2e/shots/actions.mjs` itself has not run yet either.
