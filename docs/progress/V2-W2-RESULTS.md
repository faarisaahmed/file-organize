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

## Contracts for others
- Sort menu entries: exported `SORTS` in results.js (`{id, label, words}`); W3-QUERY appends to it.
- Arrow keys in the grid are the listbox's own keydown (← →) and stop there with preventDefault.

## Requests
- 512 px thumbnails: `engine/web/render.js` (W2-SPEED), `engine/mac/http-engine.js`, `mac/sift/server/media.py` know
  96/256/1024 only. Tiles ask for 512; until those land the engines answer with their nearest size, so tiles are
  not sharp at DPR 2 yet.
- W2-SEARCH, bug in `_search.js` `runFacets()`: a filter typed after a word ("passport type:pdf") is absorbed and the
  query becomes "type:pdf passport"; the facets of the old spelling are then dropped (`composeQ(...) === q` is false),
  so the filter bar has no counts and "Remove <filter> (N files)" is missing from the empty state. Compare with the
  absorbed form of `q`, or run the facets again when absorb changed the query.
- W2-FIRSTRUN: `views/home.js` still puts curly quotes around examples and saved searches.
- `tests/web/lib.mjs` FakeEngine has no `closest`, `missing`, `meaning`; the spec patches them in the page.
- `tests/e2e/shots/legacy-ux.mjs` clicks `.res-save`; it moved into the ⋯ menu ("Save search").
