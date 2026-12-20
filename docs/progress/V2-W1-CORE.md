# V2-W1-CORE: contract and shared core (both ports)

Brief: docs/V2-PLAN.md §7.1-7.3, §4.1 (D2, D4/B1), §11.2 W1-CORE.

## Done
- contract.js: `semanticSearch`, `imageSearch` flags (Mac: both false in `capabilities.py`); ReasonKind `meaning`,
  `looks`; SearchResult tier `closest` + `missing`; Home `kinds`, `langs`, `added`, saved `count`/`newCount`;
  QueueStatus `coverage.embed`, `unavailable:<stage>`; ModelState `feature`/`auto`/`role`; StageResult
  `embeddings`; `THUMB_SIZES` (96/256/512/1024); six new SETTINGS_KEYS; `NEVER_EXPORT_SETTINGS`.
- Settings defaults + validators: `site/app/engine/web/storage.js` (`settingsDefaults()` fresh copies, `RECENT_MAX`),
  `mac/sift/settings.py` (`NEVER_EXPORT`, `RECENT_MAX`). Exports are allowlists, so the history keys never leave.
- constants.json: search.rrfK/fuseWindow/extraTop/providerTimeoutMs/closestMax, semantic.minCos, embed.chunkChars/
  maxChunks, home.addedMax/langsMax/savedCountMax, recent.max.
- B1 Mac: `pipeline/roots.py` makes sure a `settings` event follows the `ui.firstRunAt` write.
- Tests: contract (flags, keys, defaults, validators, export exclusion), Mac settings round trip, B1 event.

## In progress
- core: fuse (RRF), plan.filter_ids, zero-result fallback (per-word correction, closest, missing), prefix reasons,
  run_home additions, vectors.

## Requests (files I do not own)
- `tests/web/lib.mjs` (FakeEngine, no wave-1 owner): add the v2 flags (`semanticSearch`, `imageSearch`: false) to
  `_caps()`, the six v2 settings to `DEFAULT_SETTINGS` (+ checks), `missing: []` to search results and the v2 Home
  fields. `tests/js/contract/fake-engine.test.mjs` tolerates their absence until then.
