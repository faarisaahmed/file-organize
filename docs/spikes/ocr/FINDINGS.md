# Spike "ocr" - Apple Vision from Python (pyobjc) for OCR, labels, barcodes, metadata

Machine: macOS 13.5.2 (22G91), Apple M1, 16 GB, Python 3.10.13 (pyenv), venv in this folder.
Everything below was run here; raw numbers are in `results/*.json`.

**Verdict: feasible, use it.** Vision gives accurate OCR, 1303 content labels and barcode
decoding with zero model downloads, zero network, ~65 MB of venv. Lift `vision_ocr.py`
(and `ocr_worker.py` if you want crash isolation). Four things are NOT obvious and are
handled in the snippet - read "Pitfalls" before changing it.

## Packages (installed cleanly from wheels, no compiler needed)

```
pyobjc-core==12.2.2
pyobjc-framework-Cocoa==12.2.2
pyobjc-framework-Quartz==12.2.2
pyobjc-framework-Vision==12.2.2
pyobjc-framework-CoreML==12.2.2     # pulled in by Vision, not used directly
pillow==12.3.0                      # ONLY for generating test images; vision_ocr.py does not import it
```

- `pip install pyobjc-framework-Vision pyobjc-framework-Quartz` resolves to 12.2.2 on Python 3.10.
  On Python 3.11 the same command gives pyobjc 13.1 (seen, not tested further). Pin the 12.2.2 set.
- All pyobjc-framework-* packages in one venv must share one version (pywebview also brings
  pyobjc: keep it on 12.2.2 too).
- Environment trap: in a directory without a pyenv override, `python3` on this Mac is **3.11.7 with a
  broken hashlib (blake2 errors on every start)**. Inside the project dir `python3` is 3.10.13.
  Create the venv with `~/.pyenv/versions/3.10.13/bin/python3 -m venv` to be safe.

## Files to lift

| file | what |
|---|---|
| `vision_ocr.py` | `ocr_image`, `classify_image`, `detect_barcodes`, `image_metadata`, `analyze_image` (all four from one decode), `supported_ocr_languages` |
| `ocr_worker.py` | long-lived child process wrapper (JSON lines, timeout, auto-restart); `python ocr_worker.py` self-tests |
| `stress_test.py` | memory / thread / process / fork / GIL scenarios |
| `benchmark.py`, `timing.py`, `explore_*.py`, `crash_probe.py`, `gen_inputs.py` | the experiments behind every number here |
| `results/classify_labels_macos13.txt` | the full 1303-label taxonomy (useful for auto-categories UI) |

Return shapes: `ocr_image -> {text, lines:[{text, bbox:[x,y,w,h], confidence}], width, height, tiles, upscaled}`;
bbox is normalised 0..1, **top-left origin, EXIF rotation already applied**. `classify_image -> [{label, confidence}]`.

## (a) OCR - VNRecognizeTextRequest

Accuracy on generated inputs (CER = character error rate vs ground truth; word recall = share of
ground-truth tokens found, file names count as one token). Single pass, language correction on:

| input | px | accurate CER / recall | fast CER / recall |
|---|---|---|---|
| clean document PNG / HEIC (sips) / JPEG q60 | 1275x1650 | 0.000 / 1.00 (all three) | 0.004-0.008 / 0.97-0.99 |
| same document as 12 MP JPEG | 3024x4032 | 0.000 / 1.00 | 0.008 / 0.97 |
| sign rotated 14 deg on noisy photo background, JPEG q80 | 1600x1200 | 0.000 / 1.00 | 0.273 / 0.58 |
| same, pixels sideways 90 deg, no EXIF tag | 1200x1600 | 0.000 / 1.00 | 1.000 / 0.00 (nothing found) |
| same, sideways + EXIF Orientation=6 | 1600x1200 upright | 0.000 / 1.00 | 0.273 / 0.58 |
| Retina-like screenshot (22-26 px text, UI + code) | 1800x840 | 0.025 / 0.95 | 0.035 / 0.90 |
| 1x screenshot (11-13 px text, UI + code) | 900x420 | 0.027 / 0.88 | 0.212 / 0.64 |
| accented Latin (fr/de/es) | 1300x300 | 0.008 / 0.96 | 0.079 / 0.57 (drops accents) |

- **Use `accurate` always.** `fast` is 2-5x quicker but fails on rotated text, small text and accents.
- With the shipped defaults (`language_correction="auto"`, tiling, small-text boost) the two screenshots
  improve to CER 0.014 / recall 0.97 (Retina) and CER 0.008 / recall 0.95 (1x). Remaining errors are
  single characters in code/file names (`utf-8` -> `utf-g`, `IMG_` -> `IMC_`), fine for search with
  prefix/fuzzy matching, not fine for copy-paste of code.
- Formats: JPEG, PNG, HEIC decoded by ImageIO with identical results. EXIF orientation is honoured
  (boxes come back in upright space; verified with tiles too).
- Confidence is quantised: only **0.3 / 0.5 / 1.0** ever appear (218 lines sampled). Correct lines often
  have 0.5 and even 0.3. Do not filter on it; store it for ranking at most.
- Edge cases: blank image -> empty result; non-image / missing file -> `VisionError`; images under
  3x3 px -> `VisionError` ("image is too small").

### Languages on macOS 13.5 (revision 3)
- accurate (14): en-US, fr-FR, it-IT, de-DE, es-ES, pt-BR, zh-Hans, zh-Hant, yue-Hans, yue-Hant, ko-KR, ja-JP, ru-RU, uk-UA
- fast (6): en-US, fr-FR, it-IT, de-DE, es-ES, pt-BR
- No Arabic, Hebrew, Hindi, Thai, Vietnamese on this OS (Arabic sample: nothing recognised).

Measured behaviour of the `languages` setting (one synthetic line per script + one English line):

| setting | Latin+accents | Russian | Chinese | Japanese | Korean |
|---|---|---|---|---|---|
| default (en-US) | ok | ok | **line silently dropped** | dropped | dropped |
| `auto_language=True` (macOS 13+) | ok | ok | ok | wrong (read as Chinese) | ok |
| `[that language, "en-US"]` | ok | ok | ok | ok | ok |
| all 14 with en-US first | ok | ok | dropped | dropped | dropped |

Order matters: the first language picks the model. `auto_language` cost no accuracy on the Latin test
set (same CER on all 10 inputs) and no consistent time. Recommendation: default en-US; a Settings
choice "also read: Chinese / Japanese / Korean" that puts that language first; do not rely on auto for Japanese.

### Speed (M1)
The machine was shared with other heavy jobs for most of the spike (load average 6-32), so treat
these as ranges. Quietest runs (load 6-12):

| call | time per image |
|---|---|
| `ocr_image`, one accurate pass, 0.4-2 MP | 0.11-0.26 s |
| `ocr_image`, one accurate pass, 12 MP | 0.26-0.38 s |
| `ocr_image` fast level | 0.02-0.11 s |
| `classify_image` | 17 ms median over 60 small images; 25-100 ms on larger ones |
| `detect_barcodes` | 15-90 ms |
| `image_metadata` | 0.15-1 ms |
| `analyze_image` (OCR + labels + barcodes + metadata), <= 2 MP | 0.14-0.30 s (0.43-0.71 s when the small-text second pass runs) |
| `analyze_image`, 12 MP screen-like image (6 tiles) | 0.9-1.7 s |
| 300 mixed `ocr_image` calls in a loop (incl. one tiled 12 MP per 8) | 0.16 s/image average |
| 150 mixed `analyze_image` calls | 0.23 s/image average |

- Cold start: `import vision_ocr` 0.36-0.44 s (13.6 s the very first time after `pip install`, one-off
  bytecode/dyld cost); first OCR call 0.7-1.4 s (model load); first classify 0.4 s.
- OCR time grows with the amount of text (~10-25 ms per recognised line), not with pixels: 12 MP costs
  barely more than 2 MP in one pass. Downscaling before OCR did not save time and is not done.
- Planning number: **~4-6 images/s in one worker => 10,000 images in roughly 30-45 minutes**; under
  heavy load it dropped to ~2 images/s.

## (b) Image labels - VNClassifyImageRequest: works on macOS 13 from pyobjc

- Revision 1, fixed taxonomy of **1303 labels** (`results/classify_labels_macos13.txt`): animals, food,
  scenes, objects, plus `document`, `screenshot`, `printed_page`, `receipt`, `handwriting`, `whiteboard`,
  `map`, `diagram`, `people`, `adult`, `child`, `baby`, `crowd`...
- Every call returns all 1303 with independent scores (they do not sum to 1; Owl sums to 4.02).
  Parents come with children at the same score: `animal=1.00, bird=1.00, owl=1.00, raptor=1.00`.
- Examples: Guitar -> `guitar, music, musical_instrument, string_instrument =1.00`; lightning photo ->
  `outdoor, sky, storm, lightning =0.99`; our screenshot -> `document=1.00, screenshot=1.00`; clean
  document -> `document=0.52, printed_page=0.52`; the noisy sign -> `polka_dots=0.44` (true: the
  background is dots).
- Threshold, on 43 scored pictures (40 Apple stock pictures whose file name says what they show + our 3
  document/screenshot images):

| threshold | expected label found | labels per image (mean / max) | images with no label |
|---|---|---|---|
| 0.05 | 41/43 | 7.3 / 22 | 1 |
| 0.1 | 39/43 | 5.5 / 16 | 3 |
| **0.3** | **39/43** | **3.8 / 10** | 8 |
| 0.5 | 35/43 | 3.1 / 8 | 14 |
| 0.7 | 33/43 | 2.5 / 7 | 20 |
| 0.9 | 24/43 | 1.8 / 7 | 29 |

  **Use 0.3**: same hits as 0.1 with a third fewer labels; below 0.1 junk appears (`toucan=0.06` on a
  parrot), above 0.5 real hits are lost (`ocean=0.58`, `document=0.52`). Store the confidence so the UI
  can show only >= 0.6 as chips while search uses everything >= 0.3. The built-in
  `hasMinimumPrecision_forRecall_` filter also works; on the one image tried it selected the same labels
  as the plain threshold.
- Honest limits: the test pictures are 356-512 px icons/wallpaper thumbnails, several of them stylised
  art; there were no photos of people, pets, food or indoor scenes to test (I did not touch the user's
  own photos). Expect better than this on real camera photos, but it is unverified.
- Labels are English identifiers with underscores; map `_` to space before indexing.

## (c) Other cheap local signals

- **Barcodes (`VNDetectBarcodesRequest`)**: QR, Code128, Aztec, PDF417 decoded 4/4 on clean images; QR +
  Code128 pasted small and rotated into the noisy photo decoded 2/2 at 1600x1200 and at 12 MP. No
  false positives on the document. 24 symbologies supported (EAN-13/8, UPC-E, DataMatrix, Code39/93,
  ITF14, GS1 DataBar, MicroQR...). Index the payload text (URLs, ticket/invoice numbers).
- **EXIF / GPS / date via ImageIO** (`image_metadata`, already in pyobjc Quartz): date taken, camera
  make/model, lens, ISO, GPS as decimal lat/lon, orientation, pixel size, format UTI. 0.15-1 ms, no
  pixel decode, and it reads **HEIC**.
  - Pillow 12.3 alone **cannot open HEIC** (`UnidentifiedImageError`); it reads JPEG EXIF fine (2-5 ms).
    Do not add pillow-heif just for metadata - ImageIO covers it.
  - `sips -g all`: works, 22-92 ms per file (process spawn), no GPS in its output.
  - `mdls`: 78-236 ms and only returned file-system attributes here (the folder is not Spotlight
    indexed) - not dependable.
- **Similar-image fingerprint (`VNGenerateImageFeaturePrintRequest`)**: 9 ms, 2048 float32 (8 KB).
  L2 distance: same photo re-encoded 0.075; unrelated pictures 22-30. Good for near-duplicate
  grouping later. pyobjc 12.2.2 does not return the distance from `computeDistance:` (gives
  `(True, None)`); compute L2 from `observation.data()` yourself (shown in `explore_barcode_meta.py`).
- Face / human / cat-dog detectors (`VNDetectFaceRectanglesRequest` etc.) run (11-21 ms) but returned 0
  results on the test set, which has no people or pets: API availability confirmed, accuracy not.

## (d) Threads, processes, memory

| scenario | result |
|---|---|
| 300 x `ocr_image`, main thread | footprint 53.0 -> 51.9 MB (max 60.3). No leak. |
| 150 x `analyze_image`, main thread | 76.3 -> 85.1 MB, peaks to 110 MB right after 12 MP images |
| 400 x `ocr_image` in a worker thread | 63.1 -> 68.0 MB, oscillating 63-87 MB, no trend; text identical to main thread |
| SOAK_PLACEHOLDER |
| 150 x same calls without a per-call autorelease pool (worker thread) | 63 -> 68 MB, peaks 85 MB: no dramatic leak either, but the pool is free - keep it |
| ThreadPoolExecutor, 64 images | 1 thread 5.2 img/s, 2 threads 5.8, 4 threads 5.6, 8 threads 5.6; results identical; footprint 67 -> 150 MB |
| multiprocessing (spawn), 64 images (measured under heavier load) | 1 proc 2.0 img/s, 2 procs 1.1, 4 procs 1.7 - **no gain**; 2.8-7.7 s pool start-up |
| GIL | released during Vision calls: a pure-Python counter thread kept 84 % of its speed while OCR ran |
| `os.fork()` after using Vision | child **aborts** (SIGABRT, "multi-threaded process forked") |

- Vision already spreads one request over CPU cores / GPU / Neural Engine. Extra threads or processes
  buy almost nothing (+10 % at 2 threads). **One worker is the right number.**
- A plain worker thread inside the app process is safe (identical output, flat memory, GIL released, so
  the 127.0.0.1 server stays responsive).
- Footprint is ~50-70 MB steady, with transient peaks of 40-60 MB after a large image because Vision
  frees its buffers asynchronously on its own queues.
- I still recommend the **child process** (`ocr_worker.py`) for the indexer: a file that crashes or hangs
  a decoder cannot take the window down, and a timeout can kill it. Measured: 1.6 s to first result
  including start-up, then the same per-call time as in-process; restart after kill and after timeout
  both verified.

## Pitfalls (each one was hit and measured)

1. **Small text vanishes in large images.** Vision downsizes internally. 11-13 px text: word recall
   0.94 at 900x420, 0.90 at 1800x1680, **0.23 at 2700x2520, 0.00 at 3600x3360**; scrolling captures are
   worse (900x2100: 0.76, 900x8400: nothing at all). Fix in `vision_ocr.py`: overlapping ~1600 px tiles
   via `regionOfInterest` on the same handler, merged with the whole-image pass -> 0.94-1.00 on all of
   those. Cost is proportional to text found (3600x3360 full of text: 3-6 s). Tiling is automatic for
   non-camera images over 1800 px and for camera photos the classifier calls a document; plain camera
   photos get one pass only (large text does not need tiles; tiling a 12 MP image costs ~0.6-0.9 s extra).
2. **Tiny text reads better at 2x.** For 11-13 px glyphs a 2x upscale lifts word recall from 0.85-0.93
   to 0.94-0.98 (4 test images, all built from the same screenshot - small sample). `ocr_image` does a
   second pass on a CoreGraphics-upscaled copy only when the first pass shows a median line height
   under 20 px and the upscaled image stays under 24 MP. Retina screenshots and photos do not trigger it.
3. **Language correction damages code and file names**: `json.load` -> `ison. load`, `.docx` -> `.doc`.
   Off: CER 0.0245 -> 0.0136 (Retina screenshot), 0.0272 -> 0.0217 (1x); no change on the 8 prose inputs.
   Default `"auto"` = on for camera photos (EXIF make/model present), off otherwise. Small sample; if
   real-world prose from scans gets worse, flip the default.
4. **Hard crash at interpreter exit (exit code 133, SIGTRAP)** when a Python `dict` is passed as
   `VNImageRequestHandler` options - i.e. the natural `initWithCGImage_options_(img, {})`. Vision frees
   its image buffer on a GCD thread after the call returns; pyobjc's dict proxy then needs the GIL
   while Python is finalising -> `pthread_exit() called from a thread not created by pthread_create()`.
   Seen 3 times in 56 short runs with `{}`; 0 in 70 runs with the fix (`options=None`, requests and
   language lists as real `NSArray`/`NSString`). The stack in `results/crash_exit_sigtrap_example.ips`
   names the dict proxy directly, so the cause is identified, but 0/70 vs 3/56 is not statistical proof
   on its own. `ocr_worker.py` additionally leaves via `os._exit(0)`. In the GUI app this would show up
   as "Python quit unexpectedly" on quit - keep `_HANDLER_OPTIONS = None` and `_native_array`.
5. Never `fork()` (see table). `multiprocessing` must use `spawn`; `subprocess` is fine.
6. Vision's bounding boxes are bottom-left origin; converted once in `vision_ocr.py`.
7. Lines come back per text line with an axis-aligned box; for rotated text the box is the enclosing
   rectangle (large). Fine for "jump to region", not for tight highlights.
8. On very large text, tiling can add a few junk fragments (`Frachy`, `'W`) next to the correct
   lines. Harmless for search; the merge keeps them because it never drops text it cannot match.

## Not done / not verified

- No real-world photos, handwriting, receipts or low-light shots: all OCR inputs are synthetic renders.
- Multi-page TIFF / animated GIF: only frame 0 is read (`metadata.frames` tells you there are more).
- PDFs and video frames are other spikes' business; `ocr_image` takes image files only. For video,
  feed extracted frames (a CGImage entry point is trivial to add: `_handler(cgimage, 1)`).
- macOS 14+ adds newer revisions (more languages, a smaller 768-float feature print); the code asks
  for defaults, so it should pick them up, but only macOS 13.5.2 was run.
- A system package would not help here: nothing from Homebrew is needed (no tesseract).
