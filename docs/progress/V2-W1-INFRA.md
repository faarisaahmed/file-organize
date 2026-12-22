# V2 W1-INFRA: models catalogue, derived model files, build gates, licences, CI dispatch, screenshot runner

Brief: docs/V2-PLAN.md §5.1-§5.2, §7.4, §7.7, §10, §11.0, §11.2 W1-INFRA.

## Done
- `site/app/shared/models-web.json`: new entries with pinned revision, bytes, SHA-256, `feature`, `auto`,
  `licenceFile`, `upstream` (every model has the last two):
  - `potion-base-8M` (MIT, `auto: true`, feature `meaning`): `embeddings.int8.bin` (7,677,304 B) derived by
    `static-int8` from `model.safetensors` (`serve: false`), `vocab.txt`, `config.json`, `tokenizer_config.json`.
  - `tinyclip-39m` (MIT via microsoft/Cream, feature `photos`, `bundle: true`): `onnx/vision_model_quantized.onnx`
    (39.7 MB, `pixel_values -> image_embeds`) and `onnx/text_model_quantized.onnx` (45.0 MB,
    `input_ids, attention_mask -> text_embeds`) derived by `onnx-extract` from `onnx/model_quantized.onnx`
    (84.7 MB, `serve: false`). IO names confirmed with onnx; outputs checked bit-identical to the combined model
    with onnxruntime. `tokenizer.json`, `preprocessor_config.json`, `config.json`.
  - `moonshine-base` (MIT, English only, feature `speech`, `bundle: true`): fp16 encoder, merged q8 decoder,
    tokenizer, configs. Label "Clearer speech (English)" so it is not confused with whisper-tiny.en in the
    transition (W3-SPEECH may rename).
  - `silero-vad` (MIT, feature `speech`, `bundle: true`): `onnx/model.onnx`.
  - `ppocr-v5` (Apache-2.0, feature `ocr`, `bundle: false`): served as `det.onnx` (PP-OCRv5 mobile det),
    `rec.onnx` (PP-OCRv5 latin mobile rec), `cls.onnx` (PP-OCR mobile v2.0 cls) and `rec.chars.json` (derived by
    `onnx-meta`: `["", ...chars, " "]`, 504 classes = the rec model's output width). Files are the RapidOCR v3.10.0
    exports; fetched from the byte-identical HF mirror `ml-resources/RapidOCR` @ `9e3e86b1…` (the ModelScope host
    is not allowed in `site/` by tools/scan_external_urls.mjs; hashes are the same as ModelScope's).
  - `whisper-base` gains `onnx/encoder_model_fp16.onnx` (q8 encoder kept). `whisper-tiny.en` and `mobileclip-s0`
    unchanged apart from `feature`/`auto`/`upstream`/`licenceFile`.
- `tools/derive_model.py` (ops `static-int8`, `onnx-extract`, `onnx-meta`; deterministic; documented in its header)
  and `requirements-build.txt` (onnx 1.19.1, numpy 2.2.6, protobuf 6.33.0, ml_dtypes 0.5.4, typing_extensions
  4.15.0; every wheel hash from PyPI; CPython 3.10-3.13). The int8 table is byte-identical to W1-ENGINE's
  `mac/sift/core/embed.py quantize_safetensors` on the real potion table (sha256 `01f6f4b2…`).
- `tools/build-site.mjs`: absolute `https://` `src`; `derive` (source pinned by `fromSha256`/`fromBytes`, derive
  venv `node_modules/.cache/sift-derive-venv` bootstrapped from requirements-build.txt with `--require-hashes` only
  when a derived file is not cached, stamp = sha256 of requirements-build.txt; output verified against the file's
  pinned bytes + SHA-256, then cached by hash); `serve: false` files are fetched and verified but not published;
  dist gets the *served view* of models-web.json (no `base`/`src`/`derive`/`serve`, no serve:false files), so the
  published site names no third-party model host; gates: per file 95 MB, dist 700 MB.
  Local `node tools/build-site.mjs --out dist --models`: every file verified, **dist 386.6 MB**, largest file
  51.2 MB (whisper-base decoder), external-URL scan clean.
- `tools/vendor.d/ml.json`: `transformers/ort.wasm.min.mjs` (ORT JS API of the same onnxruntime-web
  1.31.0-dev.20260914-8d85527a0 the app ships, wasm-only build, `sourceMappingURL` stripped, lazy like the rest of
  `vendor/transformers/`, next to the wasm it loads) for W3-OCR.
- `tools/vendor.mjs`: generated "Models" section in LICENSES/THIRD_PARTY.md from published entries (publish !==
  false, independent of bundle) with licence, upstream, pinned source, served files with derived-file notes and the
  `LICENSES/models/<id>.txt` text; `stripSourceMappingURL` item option. `LICENSES/models/*.txt` for every model.
- Tests: `tests/js/tools/build-site.test.mjs` (absolute src, derive verification and cache reuse, serve:false,
  served catalogue, gates, catalogue pins, the real derive CLI when numpy is available), `tests/js/tools/
  vendor.test.mjs` (models section, every published model listed with a redistributable licence),
  `tests/py/tools/test_derive_model.py` (static-int8 golden bytes on a synthetic safetensors file, plain-Python
  reference, ONNX ops on generated graphs when onnx is installed).

## Notes for other packages
- Any change to models-web.json must be followed by `node tools/vendor.mjs` (THIRD_PARTY.md is generated from it;
  `vendor --check` in CI fails otherwise) and new pins (bytes + sha256; derived files: run
  `node tools/build-site.mjs --out dist --models` once and copy the printed mismatch values).
- Runtime catalogue (W1-ENGINE `ml/catalog.js`): in dist, serve:false files and build-time fields are already
  stripped; when served from `site/` directly (Playwright specs) they are present, so `catalog.js` should still drop
  `serve: false` files.

- `.github/workflows/ci.yml`: `workflow_dispatch` inputs `sets` (default `all`) and `shots_only` (boolean, default
  true: a dispatch then skips lint, unit-py, unit-js, build, web, web-e2e, mac-e2e and network-audit and runs only
  fixtures + screenshots); concurrency group
  `ci-${{ github.ref }}-${{ github.event_name == 'workflow_dispatch' && github.run_id || 'push' }}` (pushes never
  cancel dispatches); model cache key hashes models-web.json, tools/derive_model.py and requirements-build.txt; the
  build job pins Python 3.10 (derive venv); the screenshots step passes `--sets "$SETS"`.
- `tests/e2e/screenshots.mjs` is the runner of §10: `--sets a,b|all|legacy` (`--final` = `legacy-final`), modules
  `tests/e2e/shots/<set>.mjs` exporting `set {name, needs: fixtures|demo|landing|fake, viewport, scale, themes?,
  strict?, fake?, query?}` and `run(t)`, plus optional `beforeIndex(t)` / `whileIndexing(t)` hooks for fixture sets
  (Welcome open before the drop / right after the drop). `t`: page, context, browser, set, env, shoot(name,
  {themes, fullPage, clip, selector, page, settleMs}), search, selectHit, focusRow, runQuery, closeAll,
  escapeDialogs, waitThumbs, waitIdle, setViewport, newPage, step, fail, log, dir, data. Output
  `<out>/<set>/<nn>-<name>-<theme>.png` + `<out>/report.json` (per set: shots with KB, failed steps, console errors,
  off-origin requests, ms, data; fixture setup; model states). Only strict sets (`final`, `legacy-final`) fail the
  job (console errors, off-origin requests, failed steps, PNG >= 400 KB). Fixture sets share one indexed context;
  landing/demo/fake sets get their own.
- v1 sets moved unchanged into `tests/e2e/shots/legacy-final.mjs` (README set + video render timings + capability
  probe -> `legacy-final/probe.json`), `legacy-audit.mjs`, `legacy-ux.mjs`, `legacy-delight.mjs`; shared helpers in
  `tests/e2e/shots/_lib.mjs`. Test: `tests/js/tools/screenshots.test.mjs`.

## How to see the UI (for every package)
```sh
gh workflow run ci.yml --ref main -f sets=<set,set> -f shots_only=true
gh run list --workflow ci.yml --event workflow_dispatch --limit 3
gh run watch <id>
gh run download <id> -n screenshots -D <scratch dir>     # <set>/<nn>-<name>-<theme>.png + report.json
```

## CI runs
- Legacy screenshots: dispatch run **50681913427** (`-f sets=legacy`, commit 3a0d818): success; it kept running
  through four pushes to main (their push runs were cancelled among themselves, not the dispatch). Output:
  legacy-final 6 PNGs (landing + 5 README scenes, max 113 KB, 0 console errors, 0 off-origin requests) +
  probe.json, legacy-audit 16 scenes x light/dark (the v1 a-01..a-16; `narrow-900` fails exactly as in v1 run
  50661415132: the search field is covered at 900 px), legacy-ux 36, legacy-delight 16. Fixture setup 32 s; model
  states: whisper-tiny.en, tinyclip-39m, moonshine-base, silero-vad ready (the v1 engine downloads every
  `bundle: true` model until W1-ENGINE's stage declarations land, so the Welcome offer reads 281 MB for now).
- Push run 50681472960 (catalogue commit): build, network-audit (incl. CSP audit), web, web-e2e, mac-e2e, unit-py,
  lint green; unit-js red only on the unowned catalogue-ids assertion listed under Requests.

## Left
- Nothing in this package; see Requests.

## Requests (all three done in W1-ENGINE's finish round)
- `tests/web/ml/units.test.mjs` (unowned): the test "catalog: models-web.json parses…" asserts the exact id list
  `['whisper-tiny.en', 'whisper-base', 'mobileclip-s0']`; it must become the new catalogue order
  `['potion-base-8M', 'tinyclip-39m', 'moonshine-base', 'silero-vad', 'ppocr-v5', 'whisper-tiny.en', 'whisper-base',
  'mobileclip-s0']` (or assert inclusion). Until then unit-js is red on that one assertion.
- `.gitignore` (unowned): the `models/` rule also matches `LICENSES/models/`; the licence texts were added with
  `git add -f`. Add `!LICENSES/models/` to make that explicit.
- `.github/workflows/pages.yml` (unowned): model cache key should also hash `tools/derive_model.py` and
  `requirements-build.txt` (as ci.yml now does); add `actions/setup-python` (3.10) to its build job for a pinned
  derive Python (the runner's python3 3.12 works too: every pin has cp312 wheels).
