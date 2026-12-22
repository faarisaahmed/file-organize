# V2 W2-RESULTS: result list, grid, results tools, empty states

Brief: docs/V2-PLAN.md §11.3 (W2-RESULTS), §3.5.5-§3.5.7, §4.1 D1 D2 B14, §4.2.

## Done
- `ui/views/results.js`, `ui/css/results.css` rewritten: 64 px rows, fluid grid (`gridMetrics`), results tools in
  `#results-tools`, check boxes, ⋯ (sets the `context` popover), +N, skeleton rows, closest matches with
  "Remove <word>", typing state, true zero, quiet paging errors.
- `ui/views/preview/_common.js`: titles without quotes + sparkle (`smartMark`), kind tiles, code reasons as the source
  line (`codeLine`), `fileText` cache, `menu()` on the kit's `.menu`.
- `ui/thumbfit.js`: `isPage`, `miniMode`, `miniLines`, `miniTokens`; `ui/kinds.js`: `langName`.
- Tests: `tests/web/ui/v2-results.spec.mjs` (new), `thumbs`, `main-units`, `review-ui` specs, `tests/js/ui/*`.
- Screenshots: `tests/e2e/shots/results.mjs` (`-f sets=results`).

- Row pictures ask for 256 px, not the plan's 96: sizes name the longer side, and a 44 px `cover` box at DPR 2 needs 88 px
  on the shorter one (a 96 px rendition of a 4:3 photo has 72, of a 16:9 poster 54).
- A match on part of a symbol ("parse" in `parseManifestHs`) has no line from the engines: `findCodeLine` looks it up in
  the text (an identifier that holds the word, else a whole word, else any occurrence).
- Pictures that are not 4:3 are cropped around their middle (the thumb box had an auto row that grew with the picture).
- `.numbers` files have a NUM badge.

- Failed search: while its message is shown the store still holds the result from before it; `current()` in results.js is
  what is on screen (null then), so rows, empty state, lines, new-matches pill and `#results-tools` stay away until a
  new result arrives. Specs: failure after rows, after nothing found, and of a further page ("Try again" in the footer).
- Touch (`pointer: coarse`): 40 px targets. The star and ⋯ of a row get a column of their own; check box, tile star and +N
  grow an unseen edge; the folder on line 2 takes no taps (the inspector's path has the same filter). `hover: none`: an
  unseen tile star takes no taps, the active tile shows its star.

## Decisions
- Check boxes on every row (§3.5.6 "once anything is selected") show when the selection was started with a check box or
  holds two files or more. A plain click also selects its row, and boxes on every row after each click would be noise.

## CI
- 50977104118 (0e91117 + the packages landed by then): unit, build, mac-e2e, network-audit green; `web` failed one test
  of this package (empty state, caused by facets dropped in `_search.js`, since fixed there) and 14 of others.
- 50990881826 (0c26801, full run): every spec of this package passes (`v2-results`, `thumbs`, `main-units`,
  `review-ui`); unit-js, unit-py, build, mac-e2e, web-e2e, network-audit green.
  The screenshots job rendered but its upload failed (network). `web` is red for three specs of other packages: `ml/photos` ("tropical sunset"), `v2-preview` (Quick Look: Tab trap,
  height), `v2-shell` (inspector test expects a closed pane, the auto-preview opens it).
- Screenshots `sets=results`: 50982996128 (first look; fixed after it: star/menu over the date on two-line rows, tint
  of tiles without a picture, reason text on narrow tiles, badge contrast, `.env` tile) and 50997192190 (30 pictures,
  no failed step, console error or external request; fixes confirmed).
- 51009239009 (2575e68, `sets=results`, 34 pictures, no failed step, console error or external request): at DPR 2 every
  picture has more pixels than it covers (0.34-0.71 of its own size in tiles, rows and pages) except two fixtures whose
  originals are 64x64 and 320x240 (`sharpGrid`, `sharpList`, `sharpDocuments` in report.json).
- 51029391386 (dec1e9f, `sets=results`): 34 pictures, clean; crops centred. `web` (second attempt): `v2-results` 20/20, `thumbs`,
  `main-units` and `review-ui` pass; the job is red for `ml/photos` only. mac-e2e and unit-py got no macOS runner.
- 51019961859 (46ec1bd): `thumbs`, `main-units`, `review-ui` and
  `v2-results` pass except two `v2-results` tests with faults of their own (sizes cleared too late; a row measured
  while it rises), fixed in dec1e9f.
- 51052212556 (7669d00): `v2-results` 20/20, `thumbs`, `main-units`, `review-ui` pass; `web` red for `ml/photos` only.
- 51058005255 (7d24252, failed search + touch): `v2-results` 24/24 at the first try, `thumbs`, `main-units`, `main-flow`,
  `review-ui` pass; unit-js, unit-py, build, web-e2e, network-audit green; `web` red for `ml/photos:42` only (486 passed);
  mac-e2e got no macOS runner. Screenshots `sets=results`: 39 pictures, no failed step, console error or external request
  (new: `touch-*`, `failed`).

## Contracts for others
- Sort menu entries: exported `SORTS` in results.js (`{id, label, words}`); W3-QUERY appends to it.
- Arrow keys in the grid are the listbox's own keydown (← →) and stop there with preventDefault.

## Requests
- 512 px thumbnails on the Mac: `engine/mac/http-engine.js` and `mac/sift/server/media.py` know 96/256/1024 only, so
  tiles get 256 px there and are soft at DPR 2 (W3-MAC; now in its brief in docs/V2-PLAN.md). The browser engine has 512.
- Not looked at yet: the Mac app itself.
- `tests/web/lib.mjs` FakeEngine has no `closest`, `missing`, `meaning`; the spec patches them in the page.
- `tests/e2e/shots/legacy-ux.mjs` clicks `.res-save`; it moved into the ⋯ menu ("Save search").
