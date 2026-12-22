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
- `.numbers` files have a NUM badge.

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

## Contracts for others
- Sort menu entries: exported `SORTS` in results.js (`{id, label, words}`); W3-QUERY appends to it.
- Arrow keys in the grid are the listbox's own keydown (← →) and stop there with preventDefault.

## Requests
- 512 px thumbnails on the Mac: `engine/mac/http-engine.js` and `mac/sift/server/media.py` know 96/256/1024 only, so
  tiles get 256 px there and are soft at DPR 2 (W3-MAC). The browser engine has 512.
- Not looked at yet: tiles at DPR 2 (the screenshot set runs at scale 1) and the Mac app itself.
- `tests/web/lib.mjs` FakeEngine has no `closest`, `missing`, `meaning`; the spec patches them in the page.
- `tests/e2e/shots/legacy-ux.mjs` clicks `.res-save`; it moved into the ⋯ menu ("Save search").
