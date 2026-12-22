# V2 W2-PHOTOS: photo search and labels in the browser (TinyCLIP-39M)

Brief: docs/V2-PLAN.md §5.1, §5.3, §5.4, §7.5, §7.6, §11.3 W2-PHOTOS.

## Done
- `ml/clip.js` (pure): model tag `tinyclip-39m@3db5c5bb`, preprocessing per preprocessor_config.json, zero-shot ranking,
  the label table's key and check, the int8 vector index, the search rule.
- `ml/labels-worker.js`: vision tower (q8), returns `{labels, embedding}`. Heavy: never alive with the speech worker.
- `ml/clip-text-worker.js`: text tower (q8), light, stays loaded. Its tokenizer comes from tokenizer.json alone.
- `ml/client.js`: `labels()` -> `{labels, embedding, model}`, `embedText(texts)`, `labelTable()`. The table (168 prompts x 512)
  is made once, 16 prompts per call so a query can slip in between, and kept in IndexedDB `sift` / `backup` under
  `clip-labels:<model@revision>:<count>:<hash of the prompts>`: a wipe removes it with the database, removing the model too.
- `stages/labels.js`: declares tinyclip-39m primary; labels plus one float16 image vector per picture.
- `providers/visual.js`: capability `imageSearch` is on exactly while the helper is installed (flips with
  `capabilitiesChanged`); vectors loaded in pages, refreshed by onLibrary; quotes, -word, OR and `ocr:`-style searches get
  no photo results (same rule as meaning search); 50 query vectors cached.
- `ml/tf.js`: threads = min(4, max(1, cores - 1)) when isolated, else 1.
- MobileCLIP removed: catalogue entry, code, licence file, `tools/gen_clip_labels.mjs` (no build step needs a browser).
- Tests: `photos.test.mjs` (Node), `labels.spec.mjs` and `photos.spec.mjs` (CI, real model), small CC0 photos in
  `tests/web/ml/fixtures/photos` (sources in its README). The specs fetch the pinned model themselves when the web job has
  no model cache (`_setup.mjs ensureModels`).
- Screenshots: `tests/e2e/shots/photos.mjs`.

## Calibration (scratch run in Node on the vendored WASM runtime, 293 pictures, not in the repo)
Pictures: public-domain photos, 12 receipts, 10 forms, 14 screenshots, 200 captioned or classed photos, our fixtures.
- Labels: softmax(100 x cosine) over the prompts, summed per label, times a ramp on the label's best cosine (0 at 0.17, 1 at
  0.22). An invoice also counts as a document (forms split between the two; the scan rule asks for `document`).
- Search: mean of the vectors of `q` and `a photo of q`; cosine >= 0.25 and within 0.02 of the picture's best vocabulary
  prompt. 160 captions: right photo first 80 %, in the top 3 94 %; 87 % pass the rule; 2.6 photos returned on average.
  "quarterly budget", "total vat", "insurance policy", "lighthouse": none (receipts reach 0.29 for "total vat").
- A photo from a camera (EXIF, or IMG_/DSC/PXL_ names in JPEG or HEIC) never gets the `screenshot` label: TinyCLIP gives it to
  photos of print, which turned "Text in photo" into "Text in a screenshot" for IMG_5520.heic.
- Known limits: 13 % of long captions fall under the rule; "a restaurant bill" finds few receipts; a drawn barcode alone on
  white is labelled `spreadsheet` 0.45 (MobileCLIP said `barcode`; the spec no longer asks for it); a photo of white paper with
  print is labelled `screenshot` (core/categories already ignores that for camera photos).

## After the review
- `core/search_flow` (both ports, vectors): the closest tier goes by the telling words only. Plain function words
  (`CLOSEST_SKIP`: "a", "on", "with"...) neither bring in files nor count as missing, unless nothing else is typed. There a
  photo that also looks like the query shows 'Looks like' when its word match is only in its text; a match in its name,
  title, tags or labels stays the reason.
- First photo search of a session: a provider may say `cold()` (its model still has to load); `search.js` then waits up to
  `search.providerColdMs` (5 s) once. A provider that is late even then falls back to 600 ms.
- `core/smarttitle` (both ports, vectors): an OCR line names a picture only when it reads like words (`readable`), tuned on
  what tesseract reads in the fixture photos. Existing libraries keep a stored title until the file is read again.
- Real-model exclusivity: `web-e2e.mjs` indexes the fixtures with whisper-tiny.en and TinyCLIP installed and asserts, through
  the test-only leader method `_mlDebug`, that both workers ran and `heavyPeak` is 1. Its label checks target tinyclip-39m.
- MobileCLIP is gone from the demo engine, SPEC and the ml specs.

## Requests
- W2-SPEED (`ci.yml`): the web job could restore the `sift-models` cache like the build job; the specs then skip a fetch of
  about 120 MB and the derive step.
- W3-MAC (`writer.js`, `schema.sql`, `repo.py`): the label source is still stored as `mobileclip`; it means "a CLIP model".
  `stages/labels.js` LABEL_SOURCE is the only place that writes it. The UI specs' fake engine (`tests/web/lib.mjs`, `ui/*`)
  also still offers a model called mobileclip-s0; it is only a made-up catalogue entry.

## CI
- Run 51019124559 (996e04e, everything): labels.spec and photos.spec pass; web-e2e logs `heavyPeak 1` with both workers spawned in all
  three modes; unit-py, unit-js, build, mac-e2e, network-audit, lint and screenshots green. The first search after a restart takes
  869 ms and finds the photo. "dog on a beach": 3 close matches (14 before), the photo first with "Looks like: dog", titled
  "dog". The web job was red for two specs of other packages, both changed since (v2-results:175, v2-search:654).
- Run 51058976571 (1ad335b): the web job is green, with the highlight fix; web-e2e, mac-e2e, build, lint, unit-js and network-audit too.
  unit-py and the photos screenshots got no macOS runner there. unit-py passed at c60ac9a and f0ff42d, which hold all Python changes.
- Not looked at in a picture: after 1dd1a1b "a" is no longer highlighted in file names and the "Remove" chips offer only the
  telling words (`result.terms` is checked by photos.spec and the vectors).
