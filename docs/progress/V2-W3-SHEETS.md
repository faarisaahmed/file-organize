# W3-SHEETS: settings, activity, helpers, banners, shortcuts, polish

## Done
- Settings: a macOS-preferences sheet (760 px, nav on `--bg-pane`, eight sections, grouped cards). New panels: Search
  (meaning switch, remember recent searches, Clear) and Tags (counts, rename, merge by renaming onto an existing name,
  delete with a confirmation; the sidebar follows through `refreshHome`).
- Helpers: one card per feature from `listModels` `feature`/`role`/`auto`; Silero VAD joins the speech card. The meaning
  table is "Built in". A download button never says 0 bytes (`downloadLabel`).
- Activity: `stageRows()` (pure) decides the rows. Stages the engine cannot run, and stages that wait for a model that is
  not in the list, are hidden (D1). 4 px bars, "Understanding meaning", offers for better text in photos (20 or more
  photos with text) and for speech in other languages; each offer is asked once (`sift.ui` in localStorage).
- Banners and Shortcuts use the kit (`.kbd`, svg icons, no text glyphs). Shortcuts list the palette, the sidebar, Quick
  Look and the file menu.
- Polish: `--text-3` is now 4.5:1 or better on every surface it is used on, `--danger-fill` for filled Delete buttons,
  darker light-mode `--warn`; kit fields inside sheets; the wave-0 placeholder rules are gone.

- Flags that change at run time: Settings and Activity read `liveCaps(ctx)` (`helpers.js`: `store.info.capabilities` over
  `engine.capabilities`) and follow `info`. On the Mac the meaning switch appears as soon as its helper is installed.
- `--fs-pill`, `--tile-min` and the shell rules that `selection.css` / `toasts.css` override are removed (one line of
  `css/welcome.css` now uses `--fs-micro`).

## Tests
- `tests/web/ui/v2-sheets.spec.mjs` (pure and FakeEngine), updated `sheets-settings` and `sheets-states`.
- `tests/e2e/shots/sheets.mjs`, set name `sheets`.

## CI (Linux browser runs, fixtures of run 51102489659)
- 51110963160 (79092ca): one failure in this package (6 px bar), fixed in 3429b0d.
- 51113415266 (2518a0b), 51116249204 (030abd7): all specs of this package pass. The runs are red because of other
  packages: speech, `v2-shell`, `v2-mac-caps`, and two web-e2e rows ("passport drawer", "is:unnamed type:photo").
- The contrast specs attach a picture of each sheet, light and dark, to `playwright-report` (uploaded when web fails).
  Reviewed there, with the runner's fonts.
- 51120895280 (4cbdf62): all specs of this package pass; red only from `v2-mac-caps`.
- 51124838795 (587a759, the last code commit): web green (596 passed, 2 flaky engine specs of other packages), with the
  new run-time flags test; web-e2e, network-audit, unit-js, build and lint green. unit-py and mac-e2e wait for a Mac.
- 51141896565 and 51141804568 (both 692162d, Linux browser jobs): every spec of this package passes. `web` is green in the
  second; in the first one test of `ml/speech.spec` failed twice ("only whisper-tiny.en … nothing is fetched"). It runs in
  the engine harness, without this UI, and passes on the same commit in the other run. mac-e2e (51141804568) and unit-py (51141896565)
  green on 692162d.
- 51176984494 (e5f4cbe, the last code commit): every spec of this package passes; web-e2e, network-audit, unit-js, build and
  lint green. `web` is red only from the same `ml/speech.spec` test. Its Mac jobs and pictures were still queued.

## Screenshots looked at
51116887966 (3d34269, sets=all, macOS, real engine): 29 pictures of this set. Activity while indexing and idle, all eight
Settings panels, Helpers, Shortcuts, phone Settings and phone Activity, with Mac fonts. Fixed after them (692162d):
- Helpers offered "Speech (English) · Older version · Download 44 MB" next to the newer helper: the engine sends a legacy
  model once although it is not installed, and `helperCards()` now leaves it out (plan §5.2: listed only while installed).
- Privacy said "0 bytes" for the downloaded models. A browser only knows the total, so those rows say "Included above".
- The gap above the first helper card was missing; a83ae75 had fixed it already.
- The banner step used `engine.emit`, which the real engine does not have.

The steps `tags-merge` and `confirm` failed there only because Chrome's prompt to edit files, raised by the `actions` set
before them, blocked the page (W3-ACTIONS fixed that in a29f35d).

51141896565 (692162d, sets=sheets): all 33 pictures, no failed step, no console error, nothing off origin. The merge row,
the confirmation, the banner and the fixes above look right. Fixed after it: the columns of "Where Sift keeps its data"
line up, and "Using … of …" shows the same total as that list.

## Left
- Optional (W3-MAC request 4): the `html.mac-vibrancy` rules still come from `VIBRANCY_CSS` in `mac/sift/shell/window.py`.
  They work there; moving them needs an edit in both files at once.
