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

## Requests
- W1-CORE (`search_flow`, both ports + vectors): **"dog on a beach" finds the right photo first, but shows "Text in photo", not
  "Looks like"**. No file has every word, so the closest tier matches the words one by one; "a" and "on" hit stray text that
  OCR read from the photo, and `applyExtraReasons` keeps the word reason for a file that is in both lists. Wanted: in the closest
  tier a file that is also in a meaning/looks list takes that list's reason, or stop words do not count there. The same
  words add unrelated files (14 close matches). `photos.spec.mjs` LOOKS then gets `['looks']` for those queries.
- Smart titles: stray OCR text of photos becomes a title and a rename suggestion ("np cg y | , 4"); it needs a quality floor.
- W2-SPEED (`ci.yml`): the web job could restore the `sift-models` cache like the build job; the specs then skip a fetch of
  about 120 MB and the derive step.
- W3-MAC (`writer.js`, `schema.sql`, `repo.py`): the label source is still stored as `mobileclip`; it means "a CLIP model".
  `stages/labels.js` LABEL_SOURCE is the only place that writes it.
- W3-SHOWCASE: `demo-engine.js`, SPEC §7.1/§10.2/§16 still name MobileCLIP; `web-e2e.mjs` has checks for `mobileclip-s0` that
  no longer run (tinyclip-39m now installs through the Welcome switch there).
- `tests/web/ml/models.spec.mjs` 'bundle' test (skipped in CI, no whisper there) expects only whisper-tiny.en to be served.

## CI
- Run 50982927837 (4bc7474): web-e2e, mac-e2e, unit-py, unit-js, build, network-audit, screenshots (`sets=photos`, looked at) green.
- Run 50991283773 (1739c4d): labels.spec and photos.spec pass on the first try. The web job is still red for two UI specs that are not
  part of this work: v2-preview.spec:266 (Quick Look) and v2-shell.spec:353 (inspector pane).
- The run of 36f1bd3 had web-e2e red because of this work (IMG_5520.heic labelled `screenshot`); fixed in 34518f6.

## Open
- "Looks like" as the reason for queries with "a"/"on" (see the W1-CORE request); the specs check only the place there.
- After a restart the first photo search can come back without photos (about 0.7 s, twice in the CI log) while the text tower loads
  and the provider's deadline passes; repeating the search finds them.
- Files changed outside the brief, because they named MobileCLIP: `ml/catalog.js` (comment), `tests/web/ml/{units.test,_setup}.mjs`,
  `tests/web/e2e/setup.mjs`, `LICENSES/models/mobileclip-s0.txt` (deleted).
