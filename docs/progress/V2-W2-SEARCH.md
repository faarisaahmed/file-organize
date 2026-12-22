# V2 W2-SEARCH: toolbar, suggestion palette, filter bar, typing state, auto-preview, history

Brief: docs/V2-PLAN.md §3.5.3-§3.5.5, §4.1 D1, §4.2, §11.2 W2-SEARCH.

## Done
- `views/topbar.js`, `css/topbar.css`: centred 680 px field (36 px), kit pills, Back/Forward buttons, quiet status with the
  lock merged in, 2 px progress line, placeholders from `home.examples`, phone toolbar with a ⋯ menu. The status never
  mentions a download. `.tb-brand` shows only while the sidebar is hidden.
- `views/suggest.js`, `css/suggest.css`: the palette (Filters, Files, Recent, Saved, Actions; `>` = actions only), an ARIA
  combobox. Opens on ⌘K, a click, typing, and ↓ without a result list; `/` and `.focus()` only focus the field.
  Enter with no active row searches; the row is active by itself only when the whole text is a type word ("pdf").
- `views/chips.js`, `css/chips.css`: Type, Date, Folder, Tag, Starred and ⋯ (Size, Language, Found in; `.chip-more`,
  `.p11-pop.mf` kept) as popover kind `filterbar`, on Home too, plus at most three suggestions that narrow.
- `views/preview/_search.js`: `result.typing`, auto-preview of the top hit from 1,000 px (previewId only; closing it is
  respected for that query), history, recent searches, `saved.seenAt`.
- History: entries `{n, q, sort, layout, previewId, all?}` in `history.state.sift` and `sessionStorage['sift.view']`; the
  URL never changes; one entry per burst of typing. Without a usable browser history the in-app list works alone.
- `waiting.js`: models by `ModelState.feature` (optional `models` argument), names as fallback, `unavailable:*` ignored.
- Tests: `tests/web/ui/v2-search.spec.mjs` (pure + browser), `main-flow.spec.mjs` updated; `tests/e2e/shots/search.mjs`.

## CI
- Run 50988214918 (commit 2a0e060): lint, unit-js, unit-py, build, web-e2e, mac-e2e, network-audit and screenshots green;
  every test of `v2-search`, `main-flow`, `main-preview` and `sw` passes. The `web` job is still red with 5 failures: `v2-shell`
  (caused by this package, see Requests), `photos` and three in `v2-preview`.
- Run 50999791792 (ff23f9a, later main with this code): the last four pass after their owners' fixes; red are the same
  `v2-shell` test and `v2-firstrun` "Home shelves" (W2-FIRSTRUN).
- Screenshots looked at in light and dark, desktop and phone. Fixed from them: "ha" lost its name matches once it
  settled, Photos twice in the Type menu, the old mark in the toolbar, filter counts that ignored hits found by meaning.
- Fixed from the specs: opening Sift wrote a history entry's state; the counts were dropped when "passport type:pdf"
  turned into a pill.

## Notes for other packages
- `ctl.setQuery(q, {savedId})` marks a saved search seen; `ctl.recent()/clearRecent()/removeRecent(q)`.
- `waitingOnModel(queue, models)`, `hitNeeds(hit, queue, models)`: pass `store.get('models')` where it is at hand.

## Requests
- `tests/web/ui/v2-shell.spec.mjs` ("inspector: hidden until a file is focused", W1-SHELL): expects `data-pane=closed`
  after a search at 1,280 px. The required auto-preview opens the pane there; the expectation has to become `open`
  (line 247, and the `#view-preview` hidden check on line 248). This keeps the `web` CI job red until it is changed.
