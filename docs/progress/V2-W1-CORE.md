# V2-W1-CORE: contract and shared core (both ports)

Brief: docs/V2-PLAN.md §7.1-7.3, §4.1 (D2, D4/B1), §11.2 W1-CORE. Python (`mac/sift/core`) is the source of truth;
the JS ports match it byte for byte (all search-family vectors, incl. the new fuse.json, pass in Node sqlite-wasm).

## Done
- **contract.js**: `semanticSearch`, `imageSearch` flags (Mac: both false in `capabilities.py`); ReasonKind `meaning`,
  `looks` (Reason gains `charStart?`); SearchResult tier `closest` + `missing: string[]` (always present); Home
  `kinds`, `langs`, `added`, saved `count`/`newCount`; QueueStatus `coverage.embed`, `unavailable:<stage>`; ModelState
  `feature`/`auto`/`role`; `Embedding` typedef + StageResult `embeddings`; `THUMB_SIZES` = [96, 256, 512, 1024]; six
  new SETTINGS_KEYS; `NEVER_EXPORT_SETTINGS` = [search.recent, saved.seenAt]; `emptyQueueStatus().coverage.embed`.
- **Settings**: defaults + validators in `engine/web/storage.js` (`settingsDefaults()` returns fresh copies,
  `RECENT_MAX`) and `mac/sift/settings.py` (`NEVER_EXPORT`, `RECENT_MAX`). search.recent: string[] <= 20 (each 1-2000
  code points); saved.seenAt: {"<digits>": epoch s >= 0} (<= 1000 keys); ui.sidebar auto|shown|hidden;
  ui.sidebarCollapsed: string[] <= 50 (1-64). Exports are allowlists, so the history keys never leave the device.
- **constants.json**: search.rrfK 60, fuseWindow 200, extraTop 50, providerTimeoutMs 600, closestMax 50;
  semantic.minCos 0.35; embed.chunkChars 1000, maxChunks 64; home.addedMax/langsMax/savedCountMax 12; recent.max 20.
- **B1 (Mac)**: `pipeline/roots.py` guarantees a `settings` event after writing `ui.firstRunAt` (the real Settings
  publishes it; any store without its own bus gets one from `state.bus`).
- **core/fuse** (`rrf(lists, k)`), **plan**: `filter_ids(cq, ids, match=False)` / `filterIds`, `plan_doc_text`,
  `plan_count_after`, `plan_term_known`; `plan_names_hl` also returns hl_title/hl_tags/hl_path.
- **snippet**: `extend_marks` / `extendMarks` (grow a trigram mark to the whole token: 'harb' -> 'Harbour').
- **fuzzy**: `prefix_stems_sql`, `prefix_order`, `surface_close` (correct typos after the porter stem:
  'timetabel' -> 'timetable' through the stem 'timet', checked against the surface word's edit distance).
- **search_flow** (both ports):
  - `run_search(db, q, opts, now, shared=None, extra=None)` / `runSearch(db, q, opts, now, shared, extra)` (extra is the
    6th argument). `extra = {lists: [{kind: 'meaning'|'looks', items: [{id, score, col?, charStart?, charEnd?}]}]}`.
    Fused only for sort relevance when the tier is ranked or the strict total is 0 (also the closest tier): items
    normalised (known kinds, integer ids, best score first, one per id), filtered through `filter_ids`, top extraTop,
    RRF k=60 with the lexical top fuseWindow, tie-break by id; the lexical #1 stays first in the ranked tier (keyword
    queries keep their top hit); extra-only hits get `meaning` (doc_text[col] substring, whitespace collapsed, escaped,
    <= 240 cp, charStart) / `looks` (escaped query words, col 'image') reasons; hits in both keep the lexical reason
    with moreReasons + (number of lists holding them); total += extra-only count (late lexical hits beyond the fetched
    window are not counted twice). Hit scores in fused results are RRF scores.
  - Zero results with free-text words: per-word correction (a word without a close term stays; prefix-stem rule
    above); else the query's top-level words OR-ed (same filters, negations, scopes; unscoped words skip the `path`
    column so a folder word does not flood the list), tier `closest`, best first, <= closestMax; `missing` = the
    query's words that no file holds (also set when no closest list is possible, e.g. one word). `opts.noClosest`
    (internal, used by Home examples) skips the closest list.
  - Prefix/names-merge hits always carry a reason: name, else tags/title/path from the fts_names trigram highlights.
  - `run_home` adds `kinds`, `langs`, `added` and saved `count`/`newCount` (settings['saved.seenAt'] via the existing
    settings argument; signature unchanged).
- **Vectors**: regenerated (corpus.json unchanged); new fuse.json (8 rrf + 22 search-with-extra cases); search.json
  fallback/prefix cases; home.json saved.seenAt cases; plan/snippet/fuzzy cases. `gen_vectors.EXTERNAL` registers
  embed.json (tools/gen_vectors_embed.py, W1-ENGINE); `--check` and both presence tests accept it.
- **Tests**: contract (flags, keys, defaults, validators, export exclusion, coverage.embed, THUMB_SIZES), Mac settings
  round trip, B1 event, fusion/zero-result/home property tests (tests/js/core/search_flow.test.mjs), vector checks
  in both ports.

## CI
- Commits f21aabd (contract) and 9d5e5b1 (core). The push runs for them were cancelled by newer pushes; run
  50684042846 (workflow_dispatch at 6439be2, includes both) is green on unit-py, mac-e2e, fixtures, lint, build,
  web-e2e, screenshots and network-audit. In `web`, tests/web/core/search_flow.spec.mjs (search family vectors on
  sqlite-wasm in Chromium) and tests/web/engine/app.spec.mjs (Home keys) pass.
- Failures not from W1-CORE: unit-js `catalog: models-web.json ... pinned` (models catalogue); web
  v2-shell.spec (Esc order, footer), thumbs.spec (contain/cover), and "browser has been closed" infra flakes.
- tests/web/engine/providers.spec.mjs (W1-ENGINE), browser part: the trace shows `search('landlord')` -> total 0,
  `missing: ['landlord']`, so fts_docs did not yet hold the text when the search ran (the v1 lexical count, before
  any fusion). `boot()` waits on `doc_text ... LIKE '%landlord%'` through `waitForFunction(async () => ...)`; that
  returned after 3 ms, before the scan had indexed the files. 'kitchen pipe' -> Lease first is the same cause: with no
  lexical hit, only the meaning list is left. Request to W1-ENGINE: poll with `expect.poll(...)` or wait for
  `engine.search('landlord')` to return a hit.

## Notes for other packages
- W1-ENGINE (`engine/web/search.js`): `flow.runSearch(a, query, op, now(), shared, extra)`.
- W2-RESULTS: `result.tier === 'closest'` + `result.missing` drive "No file has all these words. Closest matches:" and
  the "Remove ‹word›" chips; `missing` may be non-empty with total 0 (nothing close either).
- Negated words (`harbour -ferry`) are not applied to extra-list items (only the compiled filters are).

## Edits outside my files (direct consequences of the §7.1 contract change; no wave owner)
- `tests/py/api/test_api_userdata.py` (test_saved_rpcs): compares id/name/query of Home saved entries (now + count,
  newCount).
- `tests/web/engine/app.spec.mjs`: Home key list + added, kinds, langs.

## Requests (files I do not own)
- `tests/web/lib.mjs` (FakeEngine, no wave-1 owner): add the v2 flags (`semanticSearch`, `imageSearch`: false) to
  `_caps()`, the six v2 settings to `DEFAULT_SETTINGS` (+ checks), `missing: []` to search results and the v2 Home
  fields. `tests/js/contract/fake-engine.test.mjs` tolerates their absence until then.
- `site/app/engine/demo-engine.js` (W3-SHOWCASE): same additions for the demo engine.
