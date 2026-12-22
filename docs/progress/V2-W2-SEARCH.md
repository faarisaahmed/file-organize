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
- History: entries `{n, q, sort, layout, previewId, all?}` live in `sessionStorage['sift.view']` (this tab only); the
  browser's history entries hold only their number (`history.state.sift = {n}`). This differs from the plan's
  `{q, sort, layout, previewId}` on purpose: a page cannot erase history entries it is not on, so searches kept there
  came back with Back after "Delete all Sift data". Now a wipe (`start({restoreView:false})`, `forgetView()`) removes one
  key and every search of the tab is gone. The URL never changes; one entry per burst of typing. Without a usable
  browser history the in-app list works alone. A later visit in the same tab has its own list.
- Recent searches: turning `search.rememberRecent` off erases the stored `search.recent` list.
- `waiting.js`: models by `ModelState.feature` (optional `models` argument), names as fallback, `unavailable:*` ignored.
- Tests: `tests/web/ui/v2-search.spec.mjs` (pure + browser), `main-flow.spec.mjs` updated; `tests/e2e/shots/search.mjs`.

## CI
- Run 50988214918 (commit 2a0e060): lint, unit-js, unit-py, build, web-e2e, mac-e2e, network-audit and screenshots green;
  every test of `v2-search`, `main-flow`, `main-preview` and `sw` passes. The `web` job is still red with 5 failures: `v2-shell`
  (caused by this package, see Requests), `photos` and three in `v2-preview`.
- Run 50999791792 (ff23f9a, later main with this code): the last four pass after their owners' fixes; red are the same
  `v2-shell` test and `v2-firstrun` "Home shelves" (W2-FIRSTRUN).
- Run 51029391386 (dec1e9f, has the wipe fix and the new specs): every `v2-search`, `main-flow` and `v2-shell` test
  passes, with Starred, Folder, wipe + reload + Back, a later visit in the same tab, and recents turned off. Red are
  `engine/lifecycle` "reloading the tab during OCR" and `ml/photos` "without the helper nothing changes" (not this package).
- Screenshots of run 51039790058: no failed step; "typing ha" and the progress line now also in dark.
- After the last review (a0a2fbf): the status also covers the browser's last stage, `embed` ("Finishing up · N left"), and
  any stage it does not know, so it never says "Up to date" while the progress line moves. The status test passes
  (it needs no browser). The `indexing-progress` step now fails in `report.json` when no line shows.
- Run 51059198427 (a0a2fbf, `sets=search`): `01-indexing-progress-light.png` shows the line (2 px high, 36 px wide), as
  dark does. The other pictures of that run are missing: its setup waited 15 min for an `embed` task that stayed
  blocked (see Requests). They were last taken and looked at in run 51039790058; since then only the status changed.
- Browser specs: all 27 `v2-search` and 13 `main-flow` tests pass in run 51058976571 (1ad335b, the commit just before
  a0a2fbf; `web` job green). They have not run on a0a2fbf itself: GitHub had no free macOS runners (runs 51059200976,
  51066647680 and 51095701765 were cancelled for that). The next full CI run on main covers it.
- Screenshots looked at in light and dark, desktop and phone. Fixed from them: "ha" lost its name matches once it
  settled, Photos twice in the Type menu, the old mark in the toolbar, filter counts that ignored hits found by meaning.
- Fixed from the specs: opening Sift wrote a history entry's state; the counts were dropped when "passport type:pdf"
  turned into a pill.

## Notes for other packages
- `ctl.setQuery(q, {savedId})` marks a saved search seen; `ctl.recent()/clearRecent()/removeRecent(q)`.
- `waitingOnModel(queue, models)`, `hitNeeds(hit, queue, models)`: pass `store.get('models')` where it is at hand.

## Requests
- Engine (`engine/web/scheduler.js`, not this package): a task can stay blocked on a helper that is ready. `run()` decides
  `needs_model:<id>` (or `stages/embed.js` returns it), `modelReady(id)` releases the blocked rows, and only then is this
  row's block stored: nothing releases it again. Seen in run 51059198427: `needs_model:potion-base-8M` 1 for 15 min with
  `potion-base-8M:ready`. That ordering is read from the code, not reproduced. Suggested fix: after storing a
  `needs_model:` block, check the model again and release the row when it is ready.
- W3-SHEETS: the Settings switch for `search.rememberRecent` can say that turning it off deletes the recent searches.
- Done here, although the file is W1-SHELL's: the inspector test in `tests/web/ui/v2-shell.spec.mjs` now expects the
  previewed top hit (it kept the `web` CI job red).
