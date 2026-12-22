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
- `tests/web/ui/v2-shell.spec.mjs`, "context menu per capability": it lists the seven wave-1 items, so it fails with the
  items this package had to add. New lists:
  Mac `[/^Open/, /Quick Look/, /Show in Finder/, /Tag…/, /Rename…/, /Move…/, /Move to Trash/, /Copy path/, /Show everything in/, /Find similar names/]`;
  snapshot browser `[/Open in new tab|Download/, /Quick Look/, /Tag…/, /Show everything in/, /Find similar names/]` and
  `.menu-sep:visible` count 2 instead of 1.
- `ui/css/shell.css`: its rules for `.capsule-anchor`, `.view-selection:has(.selbar…)` and
  `body[data-sidebar="shown"] .p12-toasts` are overridden by `selection.css` / `toasts.css` and can go.

## CI
- See the last lines; run ids are added as runs finish.
