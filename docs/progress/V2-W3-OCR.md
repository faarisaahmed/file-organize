# V2 W3-OCR: better text in photos (PP-OCRv5 mobile, opt-in helper)

Brief: docs/V2-PLAN.md §5.1 (ppocr-v5), §5.3, §5.4, §11.4 W3-OCR.

## Done
- `ml/ppocr.js` (pure, Node-testable): detector input and DB post-processing, upright crops (bilinear, averaged when they shrink),
  180-degree classifier, CTC, reading order. Beyond the spike: a pixel budget instead of a side limit for the detector (tall
  screenshots keep readable text), small pictures enlarged, a doubtful line is also read the other way up, reading order follows the
  text on a turned page, and words of a large heading are joined into one line. Output has the shape of `ocr.js` `linesOf()`.
- `ml/ppocr-worker.js`: det, cls and rec on the vendored ORT JS API and the app's one ORT wasm.
- `ml/client.js` (amendment of 2026-12-22): heavy lane `ppocr` and `photoText(image, {signal, onStart})`. One picture at a time. It keeps the
  heavy slot for turns of up to 20 s and through gaps of 1 s, then lets speech or labels go first. Only then does the model change.
- `stages/ocr.js`: declares `ppocr-v5` as optional. Images go to PP-OCR while it is installed; scanned pages and video frames stay
  with Tesseract. If PP-OCR fails on an image, Tesseract reads it. If it gets no turn within 40 s (a long recording holds the slot),
  Tesseract reads it for now (`noTurn`) and the photo is read again later.
- Reading photos again (`scheduler.js`, amendment of 2026-12-22, bef351c): once the helper is installed, images Tesseract has read are
  queued again, 40 at a time, newest first, only when no other lane (but embed) has worked for 3 s. The old text stays until PP-OCR's
  is stored; on a failure, no turn, removal, stop or crash the row is `done` again as before. A failed one is marked in `tasks.args`
  (`{"tried": n}`, n = install number in the setting `ocr.photoHelper`), so it is tried once per install, also after a reload.
  `leader.js` needed no change: its `modelReady` and `modelsOffered` calls are enough. 25,000 photos: 0.1 to 0.3 s once, in the worker.
- Tests: `tests/web/ml/ppocr.spec.mjs` (15 tests need no browser: `npx playwright test tests/web/ml/ppocr.spec.mjs -g
  "ppocr.js|ocr stage with|MlClient.photoText"`; 5 run the real models in CI).
  `tests/web/engine/read-again.spec.mjs`: 8 tests of the rules for reading again, no browser.

## Good to know
- `modelReady` also fires at every start with the helper installed, so it does not mean "installed just now"; the stored number does.
- The alphabet is Latin script. In the local runs one Polish word came out with a wrong accent; everything else was right.

## Requests
None.

## CI
- Run 51124349100 (0abf50d, browser jobs on Linux, fixtures of run 51118489946): web, web-e2e, network-audit, build, lint and unit-js
  green. All ppocr, ocr and read-again specs passed at the first try, among them real PP-OCR beside real speech (never more than one
  loaded) and the whole engine: an upside-down picture read by Tesseract, helper installed, then found by its text. web-e2e ran
  without the helper; its OCR rows are unchanged. Its Mac jobs (unit-py, mac-e2e, screenshots) were still queued; no Mac code changed.
- Run 51110479381 (e6c0f00, Linux runner for the browser specs): web, web-e2e, network-audit, build, lint and unit-js green. Its Mac jobs
  (unit-py, mac-e2e, screenshots) were still queued and were cancelled; no Mac code changed here.
- Recall on the pictures drawn by the spec, Tesseract -> PP-OCR: upright 1.00 -> 1.00, rotated 90/180/270 0.03/0.00/0.09 -> 1.00,
  skewed 20 degrees 0.29 -> 1.00, noisy 0.21 -> 1.00, 11 px UI text 1.00 -> 1.00 (Tesseract already reads this one, because the app
  enlarges small pictures for it; the spike's 0.70 was without that). 0.5 to 1.3 s a picture there, 3.5 s for the first with the load.
- Box edges are held to 0.9 of the letter size + 3 px in every case.
- Five specs of other packages passed on retry: the test browser closed under them, as in earlier runs.
