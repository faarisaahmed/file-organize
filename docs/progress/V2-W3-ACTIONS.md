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
- Screenshots `sets=actions`: 51113736283 (d6777dd).
