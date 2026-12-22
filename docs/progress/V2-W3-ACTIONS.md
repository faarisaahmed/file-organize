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
- 51145951728 (0eb78fa, Linux `web`): 611 passed, 1 failed (`ml/speech` "only whisper-tiny.en", not this package), 4 flaky
  (Chromium signal 11 at start, specs of others). All of this package's specs pass, the new toast and rename ones too.
  lint, build, unit-js, network-audit, web-e2e green.
- 51148892641 (a29f35d, Linux `web`): 615 passed, 0 failed, 3 flaky (specs of others); lint, build, unit-js, web-e2e,
  network-audit green.
  unit-py there: 1500 passed, 9 failed, all from the Intel runner (arm64 launcher, setup check, no whisper), not this package.
- 51167289950 (6314cbe, Linux `web`; this package's final code, 59e895b): 615 passed, 1 failed (`ml/speech` "only
  whisper-tiny.en", not this package), 5 flaky (Chromium closed at start, `engine/` specs). All of this package's specs pass.
  lint, build, unit-js, web-e2e, network-audit green (the landing check that failed on 79563ed is fixed by 436b9e0).
- mac-e2e passed on 692162d (51141804568), which contains this package up to 5afbdb0; not yet on the fixes below.

## Second review (fixed)
- The toast counts "left alone" once: the browser's batch leaves out what the plan skipped, the Mac's includes it.
- Rename sheet: what is applied is always what the fields show (typed back after Enter, typed while a plan is on its way);
  a press after a late edit applies when the same files are renamed, else says "The preview changed…".

## Pictures
- Looked at 23 pictures of run 51113415266 (2518a0b, sets=all), light and dark: capsule, menus, popovers, rename and dedupe
  sheets are as designed. Fixed from them: popovers of the capsule touched it (now 8 px clear), the dedupe preview's button
  was so long that Cancel wrapped onto its own line ("to Sift Trash" now).
- Its `undo` step tried a real rename and never finished; most steps of the sets after it (preview, results, search, sheets,
  shell) failed too. Most likely cause (read from the code, not seen): applyPlan asks Chrome for permission to edit the
  dropped folder and nobody answers. The step now only simulates the write; a run has yet to show that this cures it.

- Then 28 pictures of the `actions` set, twice, on a Linux runner with Chrome (runs 51164310876 and 51165954284, from a
  temporary branch, deleted since; no Mac was free for hours): no failed step, no console error, no outside request.
  Looked at: toast-undo (light, dark), toast-redo, phone-menu, phone-rename, phone-capsule (light, dark), tag and Trash
  popovers. The cause above is thereby confirmed: with no edit prompt every step runs.
  The suggestions no longer cover the phone capsule: that was the same blocked page (Enter never arrived), not the search
  view. A step now fails at once if the suggestions are still open after Enter.

## Third review (fixed in 59e895b)
- Popovers overlapped the capsule by 4 px when opened while it was still springing in (the spec was flaky or red for that
  reason): `actions.js` measures the capsule's strip, which does not move. Spec with the entrance held at its first frame.
- On phones the capsule was too wide for its pill, the x sat on its edge: no separators and 36 px buttons up to 400 px of
  room, only the number up to 344 px (the word is still read out). Specs at 390, 360 and 320 px with touch.

## Left
- mac-e2e has not run on the fixes after 5afbdb0: queued in 51167289950 with unit-py and the macOS screenshots (sets=actions).
  `gh run view 51167289950`; pictures: `gh run download 51167289950 -n screenshots -D <dir>`.
- The pictures of the last two fixes and of the steps that used to fail exist with Linux fonts only, until that run is done.
