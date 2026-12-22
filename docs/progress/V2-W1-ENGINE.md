# V2 W1-ENGINE: embed core and browser engine hooks

Brief: docs/V2-PLAN.md §5.3-§5.4, §7.1, §7.4-§7.6, §11.0, §11.2 W1-ENGINE.

## Done
- `core/embed` in both ports (`mac/sift/core/embed.py` source of truth, `site/app/engine/core/embed.js`):
  BERT normalizer + pre-tokenizer + WordPiece, special tokens matched in the raw text like HF added tokens, [UNK]
  dropped, first 512 ids; SIFTE8 int8 table read/write; quantisation (`quantize_rows`, `quantize_safetensors` for
  the Mac); embed (mean of dequantised rows, L2, float32); chunker; float16; cosine. (commit f8afd6a)
- `tools/gen_vectors_embed.py` -> `tests/vectors/embed.json` (synthetic 210-token vocab, 16-d table; `--check`).
- Tests: `tests/js/core/embed.test.mjs`, `tests/py/core/test_embed.py` (incl. numpy and pure-Python paths agree).
- Verified locally against the model2vec reference (model2vec 0.6.0, tokenizers 0.21.1, potion-base-8M `main`):
  0 token-id mismatches over 325 texts (accents, CJK, Greek, Cyrillic, Arabic, Devanagari, Hangul, emoji,
  control chars, special tokens); int8 table vs fp32 reference cosine >= 0.99993; vocab.txt line order equals
  tokenizer.json ids; JS and Python give bit-identical vectors on the real table. `quantize_safetensors` on the
  potion `model.safetensors` gives a file byte-identical to W1-INFRA's pinned `embeddings.int8.bin` (same SHA-256).
- Browser engine hooks (commits 80bef22, 8c67628, eef67d5):
  - `providers/index.js` = [semantic, visual]; `semantic.js` / `visual.js` are stubs of the §7.5 shape (capabilities
    all false, candidates -> []). semantic declares potion-base-8M primary; visual declares nothing yet (TinyCLIP is
    declared by W2-PHOTOS, so Helpers does not list an 89 MB model that does nothing).
  - `search.js`: providers are asked only on submitted searches with free text, sort relevance, in parallel, each
    bounded by `search.providerTimeoutMs`; `search.meaning` off silences the semantic one; a late/throwing provider
    adds nothing; results go to `flow.runSearch(db, q, opts, now, shared, {lists})` (6th argument, W1-CORE's
    signature). Typing never calls a provider. Exports `providerQuery`, `cleanCandidates`, `providerOn`.
  - `leader.js`: provider init(ctx {db, repo, writer, spawnWorker, ml, models, settings, emit, constants}) in the
    background (a failing one stays off); warm() 2 s after boot when idle (only when the provider's primary model is
    installed; again when it becomes ready); onLibrary(ids) with each library debounce; close() on stop/wipe;
    capabilities merged into engineInfo (`workerCaps(providers)`, `mergeProviderCaps`); B1 `settings` event after
    ui.firstRunAt; test hook `providers`; version re-runs also re-queue rows skipped as 'not ready'.
  - Declared models (§7.6): `ml/models.js` `declaredModels/primaryModelOf/listDeclared/autoModelIds`; the leader
    gives handlers a filtered `ctx.ml` view so `listModels`, `status().models` and `models` events carry only
    declared models (legacy only while installed) with feature/auto/role; `downloadModels` refuses undeclared ids.
    Auto models (potion) download in the background after the first folder (or at start when roots exist), once per
    session, never before a folder exists, and only when a non-stub stage or provider declares them: the W1 stubs
    carry `stub: true`, so W1 fetches nothing (the first push fetched potion after "add folder" and failed the
    network audit's "0 requests to /app/models/ before Download"; fixed by the stub gate). Table-only models (no
    .onnx) skip the ML runtime download.
  - `ml/catalog.js`: feature, auto, role, needsRuntime; `serve: false` (build-only) files dropped.
  - `writer.js`: StageResult `embeddings` (+ optional `embeddingModel`) replace the rows of file + model; vectors are
    dropped when a file becomes private; embed is re-queued when content/ocr/transcript change (not for private files,
    only when the stage is registered); `blockFor` gives `unavailable:<stage>` when the catalogue lacks the stage's
    primary model (D1, MobileCLIP).
  - `scheduler.js`: `embed` lane (1 slot, background: runs last, waits while the writer is backed up),
    `coverage.embed`, unavailable rows only in `blockedByReason` (not counted as waiting work, so waitIdle ends),
    `modelsOffered()` releases/blocks rows once the catalogue is known.
  - `stages/embed.js` stub (lane embed, priority 8, `applies` false, skips 'not ready', declares potion primary).
- Tests: `tests/web/engine/providers.spec.mjs` (Node part: provider calls, timeout, setting, supersession, fusion
  through the real search_flow when W1-CORE's extra lands, scheduler/embed lane/D1, catalogue v2, model store
  without runtime, declared models + handlers, capability merge; browser part (CI): fake provider through the real
  WebEngine + leader: meaning hits, timeout, setting off, init failure, onLibrary, warm, declared models + auto
  download + B1). `tests/web/engine/writer.spec.mjs`: embeddings write/replace/clear/private, embed re-queue, D1.
- Local runs (no browser): node --test js/web/audit 168/169 (the one failure is pre-existing, see requests),
  pytest tests/py/core 560 passed, tests/audit 44 passed, Node-only Playwright specs (providers node part, writer,
  services, core-fixes, fs) 67 passed, lint_mutations clean.

## Review fixes (round 2)
- IMPORTANT (new dead end after D1): `search.js` fileDetail no longer counts rows blocked `unavailable:<stage>` as
  pending, so a photo whose labels stage is unavailable no longer shows "Still reading this file" for ever in the
  preview. The results glyph comes from `core/plan.js` fileSelect (W1-CORE): request below.
- Capabilities timing: `engineInfo()` now waits (at most `PROVIDER_INIT_WAIT_MS` = 3 s) for every provider init, so
  flags a provider settles inside init (even a slow one) reach the page's single read at start. A flag that changes
  later: the provider calls `ctx.capabilitiesChanged()`, the leader emits a `capabilities` event `{capabilities}`
  when the merged worker flags differ (the page acts on it once W1-CORE lists the event; request below).
- Stub-only models are not offered: `declared` (listModels, status().models, `models` events, downloadModels) is
  built from non-stub stages and providers only, so potion-base-8M is neither listed nor fetched while only the W1
  stubs declare it (the live site 404s its files today).
- The catalogue counts as known only when `ml.ready()` resolved with a non-empty list: a failed catalogue fetch no
  longer turns whisper/embed rows into `unavailable:<stage>` for the session.
- The stub embed stage adds no work: `repo.enqueueEmbed` ignores a stage with `stub: true` (v1 work exactly, nothing
  counts toward 'Reading'). New `repo.backfillEmbed(db, limit)`: once the stage is real, the leader queues embed at
  start, in batches of 500, for every file that is there, not private and has no embed row (files indexed before
  W2-MEANING).
- Tests: providers.spec Node part `fileDetail` unavailable vs needs_model; browser part: slow init caps, later
  change event, onLibrary with removed ids (removeRoot), close() on an orderly stop (`_pagehide`), warm once at
  >= 1.9 s after init, B1 zero settings-with-firstRunAt before the first folder and one after, stub-only model
  neither listed nor in status().models. writer.spec: the stub is never queued; backfillEmbed.
- Local (no browser, PLAYWRIGHT_BROWSERS_PATH pointed at a missing folder): writer.spec 16/16, providers.spec Node
  part 9/9, services/core-fixes/fs 45/45, node --test 163/164 (the failure is W1-INFRA's units.test.mjs "catalog",
  pre-existing), lint_mutations clean.

## Finish round (wave 1 closed; other owners' open items done here too)
- Endless "Still reading this file" on every photo: closed in the results grid as well. `core/plan` (both ports) has
  `waiting_sql()` / `waitingSql()`: a task counts as pending when queued, running, or blocked on something that can
  change; `unavailable:<stage>` never counts (fileSelect `pending_deep`, planPending, the Mac's `file_detail`).
  plan.json regenerated; behaviour tests in both ports.
- `capabilities` is a real event now (contract EVENTS, `mac/sift/events.py`, SPEC §6.3): the leader emits the worker flags,
  WebEngine merges the window's own, replaces `engine.info` / `engine.capabilities` and re-emits; ui/app.js re-applies the
  `data-cap` elements and updates store `info`. engineInfo() cannot lose a change that arrives while it answers.
- Mac Home saved-search counts: `run_home` / `runHome` take `home` (last argument) and the Mac service passes its home
  folder, so `in:~/Documents` counts what search finds.
- Disk images (cause of the red unit-py): hdiutil refuses an image another process holds ("Resource temporarily
  unavailable", e.g. right after `hdiutil create`); `formats/textutil.py` now asks again, for at most 5 s in a scan, instead
  of dropping the format. Tests hold a real lock.
- unit-js: the catalogue id list in `tests/web/ml/units.test.mjs` follows models-web.json.
- Network audit: allows the pinned files of the `auto` models the engine lists, only after the first folder (with the W1
  stubs none is listed, so it still demands 0 requests), in both sessions. W2-MEANING needs no change there.
- MobileCLIP HEAD probe (there since v1): the published catalogue no longer names `publish: false` models, so the page asks
  for nothing; the audit checks for 0 probes on local builds. `build-site --unpublished` keeps the entries for the two test
  set-ups that add the files themselves.
- Screenshot runner: a set whose module cannot be loaded is recorded (`failed: [{step: 'load'}]`) and skipped.
- `.gitignore` `!LICENSES/models/`; `pages.yml` pins Python 3.10 for the derive venv and hashes derive_model.py and
  requirements-build.txt in its model cache key.
- Playwright: the test build of Chromium 143 aborted the browser process (its own dangling-pointer debug check) when OPFS
  pages closed, which made the next test fail ("browser has been closed"; organize-opfs.spec twice in a row once).
  playwright.config.mjs turns that check off, keeping Playwright's own switches. thumbs.spec retries its style reads.
  The browser can still end between two tests for another reason (3 retried tests in run 50962423141, none in the next
  run); the web job now logs `pw:browser`, so the log names the exit code or FATAL line if it happens again.

## CI
- Finish round: run 50965517323 is green on every job, web 367 passed with no retry (run 50962423141 also green, 3 retries).
- Pushes to main kept cancelling each other's `web` job, so a `workflow_dispatch` run (shots_only=false, sets=shell)
  checked eef67d5: run 50688622645. All 16 providers.spec tests (Node and browser parts) and the writer.spec additions
  passed; network-audit, web-e2e, lint, build, mac-e2e and fixtures green. Not caused by this package: unit-js
  "catalog" (W1-INFRA's models-web.json, see requests), v2-shell.spec footer test (W1-SHELL), and flaky retries
  (browser crashes in lifecycle/tabs-wipe, thumbs.spec).
- The first push (80bef22) failed network-audit through the auto potion fetch after "add folder"; fixed in 8c67628
  (stub gate). The first browser run of providers.spec failed on fixture timing; fixed in eef67d5.

## Precision rules (for W1-INFRA derive_model.py `static-int8` and W2-MEANING's parity test)
- scale = float32(max|x| / 127) computed in double from the float32 inputs (1.0 for an all-zero row);
  q = clamp(sign(x) * floor(|x| / scale + 0.5), -127, 127) with |x| and scale widened to double.
- embed: sums in double, tokens in order then dimensions; mean; L2 in double; one float32 rounding at the end.

## For W2-MEANING (and W2-PHOTOS for providers/visual.js)
- Replace `stages/embed.js`, drop `stub: true`, and add `embed` to `constants.stageVersions` (the writer and the
  leader's version re-runs read only `constants.stageVersions`; `stage.version` is ignored). Return
  `{embeddings: [{col, charStart, charEnd, model, vec: f16 bytes}], embeddingModel}`; `embeddingModel` with an empty
  list clears the file's vectors.
- Backfill is in place: with a real stage, the leader queues embed at start for every file without an embed row
  (`repo.backfillEmbed`), and the writer re-queues on content/ocr/transcript changes. `applies()` stays false unless
  you also want the generic rule to queue it after meta for new title-only files (photos without text): the backfill
  only runs at start, so decide whether new text-less files should be embedded (title chunk) and set `applies`.
- The embed lane is 1 slot, runs last and waits while more than 50 writer jobs are pending; its queued rows count in
  QueueStatus.stages.embed (the topbar 'Reading' state).
- Capabilities rule: settle `capabilities` before `init()` resolves (engineInfo waits for init, up to 3 s). A flag that
  flips later must be followed by `ctx.capabilitiesChanged()`: the page then re-applies its `data-cap` elements, but views
  that read `engine.capabilities` only while mounting do not follow. Prefer a flag that means "this engine can answer
  meaning searches" (decided in init: model offered / installed) and let candidates return [] while vectors load.
- Drop `stub: true` from `providers/semantic.js` too; until then potion is not listed and not fetched. ctx.models
  gives `list()`, `isReady(id)`, `url(id)`.
- model2vec note: some model2vec versions cut raw text to `max_length * median_token_length` characters before
  tokenizing. Chunks (<= embed.chunkChars = 1000 code points) are never affected; only 512-token embeddings of long
  raw text could differ from the reference. Our rule is "first 512 tokens" (plan §7.4).

## Requests to other owners
- W1-CORE: contract.js StageResult could document `embeddingModel` (string; replace that model's rows even when
  `embeddings` is empty). JS `runSearch` extra is the 6th argument (matches the Python signature).
- P07/e2e owner: `tests/web/e2e/setup.mjs` waitIdle could treat `unavailable:*` as final (already excluded from the
  status stage counts here, so it does not hang).
