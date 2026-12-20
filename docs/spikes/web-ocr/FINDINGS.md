# web-ocr spike: in-browser OCR, photo labels, text in video, image decoding

Browser app (GitHub Pages, `/file-organize/`, no custom headers). Everything below ran for real in Playwright
(Chromium 143 headless, installed Google Chrome 159 headless, WebKit 26, Firefox 144), plus release Firefox 139
driven headless without Playwright. Mac: Apple Silicon, 8 cores. All test inputs were generated (PIL, native ffmpeg,
`sips`, tifffile), except 28 real photos for labelling (public sample images the earlier session downloaded; real photos cannot be synthesised).

## Decision summary

| Area | Ship in v1 | Per-user download | Notes |
|---|---|---|---|
| OCR default | **tesseract.js 7.0.0, `tessdata_fast` eng, LSTM-only cores** | ~6.0 MB (one 3.9 MB core + 1.97 MB gz data + 174 KB JS) | 0.7-2.3 s/image, 1 worker = 263 MB RSS. Fails on rotated, >10 deg skewed and noisy-background text |
| OCR "better" (opt-in download) | **PP-OCRv5 mobile det + latin rec + cls on onnxruntime-web 1.31.1** | 28.2 MB | Recall 0.95-1.0 on every input incl. rotated/noisy (tesseract 0.01-0.6). 1.4-5 s/image single-thread (Chromium) |
| Chromium TextDetector | **skip** | - | Hidden behind a flag; returned 0 words (headless Chromium) or timed out (Chrome 159 with flag) |
| Photo labels | **optional download**: MobileCLIP-S0 vision **fp16** + precomputed label table on the same ORT | 23.4 MB (+15 MB ORT wasm if PP-OCR is not already installed) | top-1 0.964, top-5 1.0 (n=28), 211 ms/image WASM. **int8 files are broken** |
| Text in video | **mediabunny 1.66.8 (demux) + WebCodecs** at 1 fps, frame-diff skip, tesseract | 0.77 MB | 1080p: ~10 s wall per minute of video, word recall 0.99-1.0 |
| Video fallback | ffmpeg.wasm 0.12.15 + core 0.12.10 (single-thread): **optional, only for ProRes/MPEG-4 Part 2/AVI** | 32.3 MB, GPL-2.0+ | 4x slower than WebCodecs; JPEG output crashes (use PNG) |
| Image decode | native `createImageBitmap` in a worker; lazy fallbacks libheif-js (HEIC), utif+pako (TIFF), libraw-wasm (RAW); exifr for EXIF | fallbacks only when needed: 2.0 / 0.08 / 1.5 MB | SVG must be rasterised on the main thread |

Zero third-party requests were recorded in every run (Playwright `context.on('request')`, including workers and the
service worker; Chromium also had DNS disabled except 127.0.0.1). No CSP violations under the strict meta CSP
`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' blob: data:; ...`.

## Exact packages (all vendored as prebuilt files by `tools/vendor.sh`; nothing is bundled at app build time)

| Package | Version | License | Files to self-host (bytes) |
|---|---|---|---|
| tesseract.js | 7.0.0 | Apache-2.0 | tesseract.esm.min.js 63,220; worker.min.js 111,307 |
| tesseract.js-core | 7.0.0 | Apache-2.0 | tesseract-core-{relaxedsimd-lstm,simd-lstm,lstm}.wasm.js 3.90 MB each (worker downloads one); non-lstm simd/relaxedsimd cores 4.69 MB each are needed only for OSD (not recommended) |
| tessdata_fast 4.1.0 eng (GitHub tesseract-ocr/tessdata_fast) | 4.1.0 | Apache-2.0 | eng.traineddata.gz 1,967,615 |
| @tesseract.js-data/eng (best_int) | 1.0.0 | MIT | eng.traineddata.gz 2,952,873 (no better than fast, 2x slower; skip) |
| onnxruntime-web | 1.31.1 | MIT | ort.wasm.min.mjs 53,725; ort-wasm-simd-threaded.mjs 24,738; ort-wasm-simd-threaded.wasm 14,848,852 |
| PP-OCR ONNX (RapidOCR v3.10.0 exports of PaddleOCR, modelscope.cn) | PP-OCRv5 mobile | Apache-2.0 | det 4,819,576; latin rec 7,904,513 (or en rec 7,872,351); cls 585,532; `<rec>.chars.json` 3 KB |
| MobileCLIP-S0 (Xenova/mobileclip_s0) | - | Apple sample-code licence (check before shipping) | onnx/vision_model_fp16.onnx 22,876,479; label table models/labels/mobileclip_s0.json 460,562 |
| @huggingface/transformers | 4.3.2 | Apache-2.0 | dev-time only (builds the label table); not needed at runtime |
| mediabunny | 1.66.8 | MPL-2.0 | mediabunny.min.mjs 767,157 |
| @ffmpeg/ffmpeg + @ffmpeg/util + @ffmpeg/core | 0.12.15 / 0.12.2 / 0.12.10 | MIT / MIT / **GPL-2.0-or-later** | core wasm 32,232,419 + js 111,804 + ~20 KB wrapper |
| libheif-js | 1.23.7 | LGPL-3.0 | libheif-bundle.mjs 2,035,181 (wasm embedded) |
| utif + pako | 3.1.0 + 2.2.0 | MIT, MIT/Zlib | utif.mjs 85,628 (esbuild ESM bundle of both) |
| libraw-wasm | 1.6.0 | ISC (LibRaw: LGPL-2.1/CDDL) | libraw.wasm 1,417,725; libraw.js 69,155; worker.js 69,537; index.js 1,557 |
| exifr | 7.1.3 | MIT | full.esm.mjs 75,505 (lite 45,456 has no HEIC/PNG/AVIF) |

Installed but not used: mp4box 2.6.0 (mediabunny does demux + WebCodecs config in one file), @ffmpeg/core-mt
(needs SharedArrayBuffer; not tested), @gutenye/ocr-models. Dev/test only: playwright 1.57.0, esbuild 0.28.2.

## (1) OCR - measured (Chromium 143, WASM, single image, warm worker)

Inputs (site/fixtures/ocr, truth.json): clean 1x document; 1x UI screenshot with 11-13 px text; text on a noisy
photo-like background; phone photo of a page (perspective, blur); clean page rotated 90/180/270; skewed 7 and 20 deg.
Recall/precision = bag-of-words vs truth (CER is reading-order sensitive, so it is high for rotated/2-column inputs even when every word is found).

| Image | tess fast | tess best_int | PP-OCRv5 en+cls (latin identical) | PP-OCRv4 en+cls |
|---|---|---|---|---|
| doc_clean | 1.00 / 777 ms | 1.00 / 1836 ms | 1.00 / 2.9 s | 1.00 / 2.7 s |
| screenshot_small | 0.70 / 695 ms (0.82 with 2x upscale, 1.75 s) | 0.69 | **0.99** / 3.1 s | 0.97 |
| photo_noisy | 0.61 (prec 0.46) / 1.2 s | 0.50 | **1.00** / 2.6 s | 1.00 |
| phone_page | 1.00 / 2.3 s | 1.00 | 0.95 / 4.9 s (1.00 at detMaxSide 1600, 5.6 s) | 0.98 |
| skew7 / skew20 | 0.92 / **0.05** | 0.93 / 0.06 | 1.00 / 1.00 | 1.00 / 1.00 |
| rot90 / rot180 / rot270 | **0.02 / 0.01 / 0.02** | 0.01 | 1.00 / 1.00 / 1.00 (needs cls; without cls rot90/180 = 0) | 1.00 |

- Tesseract `tessdata_best` (float) does not run: tesseract.js-core 7 aborts with `missing function: tesseract::DotProductSSE`. `best_int` = no gain, 2x slower. Use `fast`.
- tesseract `rotateAuto` fixes 7 deg skew (0.99) but not 20 deg or 90 deg. OSD (`detect`) reports the right angle (0/90/180/270, 0.85 s) but needs the legacy core (4.7 MB) + osd.traineddata (4.3 MB gz); PP-OCR handles rotation natively, so skip OSD.
- PP-OCR time is 75-85% recognition; latency grows with the number of text lines. detMaxSide 1280 is the sweet spot (960 loses small text: phone_page 0.62).
- Parallelism, 12 images, no isolation: tesseract pool 1/2/4/8 workers = 1007/450/281/176 ms per image, RSS 263/468/579/832 MB. PP-OCR pool (one ORT session per worker) 1/2/4/6 = 5.8/3.3/1.7/1.3 s per image (this mix is heavier than the table), RSS 366-507 MB.
- PP-OCR with ORT WASM threads (cross-origin isolated through `sw-coi.js`): doc_clean 3.45 s (1 thread) -> 2.25 s (2) -> 1.84 s (4) -> 2.72 s (8). Use 4 threads when isolated, otherwise N single-thread workers.
- Both return lines with bounding boxes and confidence (`lib/tess.js linesOf()`, `lib/ppocr.js` gives quads too).
- WebKit 26 (Playwright): identical accuracy; tesseract 0.8-2.3 s, PP-OCR 3.5-7.1 s per image (about 2x Chromium).
- Release Firefox 139 (headless, not Playwright): tesseract 1.46 s per image, PP-OCR doc_clean 13.4 s / photo_noisy 5.4 s (2-4.6x Chromium). Playwright's patched Firefox 144 was 10-30x slower (PP-OCR doc_clean 91 s) and is not representative.
- WebGPU: headless Playwright Chromium has no adapter. Installed Chrome reports an Apple Metal-3 adapter, but WebGPU OCR/labels were **not** benchmarked. All numbers are WASM.
- TextDetector (Shape Detection API): not exposed in Chromium 143 headless without flags; with `--enable-experimental-web-platform-features` it is "available" but found 0 of 110 words (it detects boxes only and has no macOS text backend). Chrome 159 with the flag: `detect()` timed out. Not usable; Safari/Firefox do not have it.

## (2) Photo labels (Chromium 143 WASM, 28 photos, 168-label vocabulary, models/labels)

| Model / precision | Download | ms per image | top-1 / top-5 | Note |
|---|---|---|---|---|
| **MobileCLIP-S0 vision fp16 + label table (direct ORT)** | 22.9 MB + 0.46 MB | **211** | **0.964 / 1.0** | recommended; load 1.7 s; 592 MB RSS |
| MobileCLIP-S0 vision fp32 + table | 45.5 MB | 220 | 0.964 / 1.0 | same quality, 2x bytes |
| MobileCLIP-S0 vision **int8 ("quantized")** | 11.8 MB | 268 | **0.0 / 0.11** | broken output - do not use |
| TinyCLIP-ViT-8M-16 combined q8 (transformers.js) | 24.3 MB | 176 | 0.821 / 0.964 | first run failed with "Invalid array length"; a later run worked |
| CLIP ViT-B/32 q8 vision+text (transformers.js) | 89 + 64 MB | 288 | 0.893 / 0.964 | free-text search worked well ("big cats" -> tiger, cats) |
| MobileNetV4-conv-small ImageNet fp32 / int8 | 15.1 / 3.9 MB | 34 / 39 | search hit top-5 0.643 / 0.107 | ImageNet classes do not match the words people search for; int8 broken too |

- Runtime path without transformers.js: `lib/labels.js` runs the vision encoder on the same `ort.wasm.min.mjs` as PP-OCR and does a dot product against a text-embedding table computed once at dev time (`tools/run-labels.mjs` writes `site/models/labels/mobileclip_s0.json`). The embedding is also stored for "similar photos".
- Free-text queries ("vacation by the sea") need the text tower at runtime: MobileCLIP text q8 is 42.8 MB. Label quality with the q8 text tower was fine (top-1 0.857 with fp16 vision), but per-query search quality for that pair was not measured. v1: fixed vocabulary only.
- Recommendation: **optional download** ("Recognise what's in photos", 23.4 MB, or 38 MB if the ORT wasm is not already present), not part of the default shell.

## (3) Text in video (installed Chrome 159: it has H.264/HEVC; Playwright Chromium has no proprietary codecs)

Test videos: 1920x1080, 30 fps, 60 s. `slides.mp4` = 10 slides x 6 s + a moving "webcam" box; `screen.mp4` = editor
gaining a code line every 2 s, then 5 browser pages, small text, moving cursor. 50 and 45 ground-truth lines.

Frame extraction at 1 fps (60 frames per 1080p minute): **WebCodecs via mediabunny 2.9 s** (48 ms/frame; also works inside
a worker: 2.5 s), playback + requestVideoFrameCallback 3.7-5.1 s (and it dropped frames: 36 of 60 once),
`<video>` seek + canvas 10.4-12.4 s, ffmpeg.wasm 11.4 s (PNG output). At 4 fps WebCodecs takes 3.8 s (decoding dominates, not sampling).

Full pipeline (sample 1 fps -> 32x18 grey signature diff skips unchanged frames, re-OCR at least every 5 s -> tesseract
-> merge identical lines into `[{t_start, t_end, text}]`):

| Video | OCR | OCR calls | Wall time per minute | Word / line recall | Mean start error |
|---|---|---|---|---|---|
| slides | tesseract, skip on | 20 of 60 | **10.2 s** | 1.00 / 1.00 | 0.96 s |
| slides | tesseract, skip off | 60 | 29.0 s | 1.00 / 1.00 | 0.92 s |
| slides | tesseract, seek extraction | 20 | 16.8 s | 1.00 / 1.00 | 0.96 s |
| slides | PP-OCR | 20 | 95.9 s | 1.00 / 0.98 | 4.4 s |
| screen | tesseract, skip on | 14 | **10.0 s** | 0.99 / 0.956 | 2.3 s |
| screen | tesseract, skip off | 60 | 38.8 s | 0.99 / 0.956 | 0.56 s |
| screen | tesseract, maxGap 2 s | 32 | 21.7 s | 0.99 / 0.956 | 0.56 s |
| screen | PP-OCR | 14 | 83.8 s | 0.99 / **1.00** | 3.0 s |

Poster frame: WebCodecs 73-104 ms, 4.5 KB WebP at 320 px. RSS during the pipeline: 385 MB.

Decode matrix (5 s 640x360 clips; "WC" = mediabunny demux + WebCodecs `VideoDecoder`):

| Container/codec | Chrome 159 | Chromium 143 (Playwright) | WebKit 26 | Firefox 144 |
|---|---|---|---|---|
| H.264 in mp4/m4v/mov | video + WC | video + WC | video + WC | video + WC |
| H.264 in mkv | video + WC | video + WC | WC only (video times out) | WC only |
| HEVC (hvc1) mp4/mov, 8 and 10-bit | video + WC | fail | video + WC | video only (WC canDecode=false) |
| HEVC in mkv | video + WC | fail | WC only | fail |
| VP8/VP9 webm, VP9 mkv | video + WC | video + WC | video + WC | webm: both; mkv: WC only |
| AV1 mp4/webm | video + WC | video + WC | **fail** (this Mac has no AV1 hardware decoder) | video + WC |
| MPEG-4 Part 2 (mp4, avi) | fail | fail | mp4: video only; avi: fail | fail |
| ProRes mov | fail | fail | video only | fail |

When nothing can decode a file, mediabunny still reads duration, dimensions and codec name ("demuxed (prores) but
canDecode=false"), so index the metadata and show "Can't read this video's frames in this browser". ffmpeg.wasm core
0.12.10 decodes ProRes, MPEG-4 Part 2/AVI and HEVC (5 s clip: 0.2-0.6 s, plus 0.2-0.6 s load). It needs no
SharedArrayBuffer (single-thread core). Offer it only as an explicit add-on download (32 MB, GPL).

## (4) Image decoding breadth (2400x1600 test image in every format, `lib/decode-worker.js`)

Worker path: sniff magic bytes -> `createImageBitmap(blob)` -> on failure, lazy-load a fallback -> 512 px thumbnail
from OffscreenCanvas -> `convertToBlob` WebP (WebKit cannot encode WebP and returns PNG, so fall back to JPEG) -> exifr.

| Format | Chromium 143 | WebKit 26 | Firefox 144 (Playwright build, slow WASM) |
|---|---|---|---|
| JPEG / PNG / WebP / GIF / BMP | native, 2-90 ms | native, 27-116 ms | native, 3-382 ms |
| AVIF | native 18-45 ms | native 360-500 ms | native 51-61 ms |
| JPEG, EXIF Orientation=6 | native, auto-rotated (2400x1600) | same | same |
| HEIC (made by macOS `sips`) | **libheif 148-227 ms** | **native 58-120 ms** | libheif 8.8-14.7 s |
| TIFF 8-bit LZW / 16-bit deflate | **utif 284-374 ms** | **native 102-172 ms** | utif 0.8-2.5 s |
| DNG (synthetic Bayer RGGB 12-bit) | libraw (halfSize) 139-351 ms | libraw 333-485 ms | libraw 8.3 s, 2.9 s isolated |
| SVG | workers cannot decode it: main-thread `<img>` + canvas, 21-30 ms | same, 72-88 ms | same, 86-195 ms |
| AVIF through libheif | fails ("display failed": this build has no AV1 decoder; not needed because native AVIF works everywhere) | | |

EXIF via exifr 7.1.3 full: date, make/model, GPS (51.5007, -0.1246) and orientation read correctly from JPEG and HEIC
(1-5 ms). Make/model/date also come from the DNG (GPS was not written into it). All fallbacks and exifr were lazy-loaded same-origin only in all three browsers (0 third-party requests, 0 CSP violations).

## Pitfalls (each one hit during the spike)

1. **No CDN defaults**: tesseract.js needs `workerPath`, `corePath` (a *directory*), `langPath`, `workerBlobURL:false`, `cacheMethod:'none'` (lib/tess.js). ORT needs `env.wasm.wasmPaths`. transformers.js needs `allowRemoteModels=false`, `localModelPath` as a root-relative **path** (a full URL breaks AutoTokenizer in 4.3.2), and `backends.onnx.wasm.wasmPaths`. transformers.js 4.3.2 pins its own ORT `1.31.0-dev.20260914` "asyncify" wasm, so the top-level ORT wasm cannot be swapped in. This is another reason to use ORT directly at runtime.
2. tesseract.js: passing `logger: undefined` crashes ("m is not a function"); `tessdata_best` float crashes; the legacy/OSD path needs non-lstm cores.
3. PP-OCR alphabets must come from each ONNX file's own metadata (`tools/onnx_meta.py` -> `*.chars.json`). The PaddleOCR repo dict files do not match the RapidOCR `latin` export (502 vs 836 chars), which gives 0 recall. Re-extracted: latin = en on the English set. Accented text was **not** tested.
4. **int8 ("quantized") ONNX files of MobileCLIP-S0 vision and MobileNetV4 give garbage on ORT-web WASM.** Use fp16 (or fp32). Always check a quantized model's accuracy.
5. Cross-origin isolation on GitHub Pages: `sw-coi.js` re-serves same-origin responses with COOP/COEP/CORP. That makes `crossOriginIsolated === true` after one automatic reload (measured in Chromium, WebKit and Firefox). Merge it into the app's offline service worker. It is not available in private windows without service workers, so always keep a single-thread path.
6. libraw-wasm uses shared `WebAssembly.Memory` + pthread workers. It works un-isolated in Chromium and WebKit, but Firefox is 3x slower un-isolated, and a full-size un-isolated Firefox decode did not finish in 15 s. Wrap it in a timeout. It also **transfers (detaches) the ArrayBuffer you pass**, so give it `buf.slice(0)` if you still need the bytes (EXIF parsing failed silently until this was fixed).
7. ffmpeg.wasm core 0.12.10: any JPEG output (`mjpeg` encoder) crashes with "memory access out of bounds". PNG, BMP and rawvideo work.
8. Playwright's bundled Chromium has no H.264/HEVC/AAC decoders, so measure video with `channel:'chrome'`. `canPlayType` returns "" for .mov and .mkv in Chrome even though they play. Do not use it as a gate; try to decode instead.
9. Playwright string predicates (`waitForFunction('window.ready')`) are eval'd and fail under the strict CSP after a service-worker reload, so use function predicates. The full OCR run hung in Playwright Firefox, which is why release Firefox was measured via `tools/run-release-browser.mjs`.
10. exifr returns EXIF date-times (which have no time zone) as JS Dates in the *browser's* local zone (16:32:05 became 20:32:05Z here). Store the original string (`reviveValues:false`) or treat it as a local time.
11. Is `.wasm`/`.onnx` gzipped by GitHub Pages? Not verified (local server sends identity). Budget for the raw sizes above.

## Recommended v1 architecture (browser app)

- Indexing worker pool (`navigator.hardwareConcurrency/2`, max 4): decode-worker (thumbnail + EXIF) -> tesseract (fast) on images that look like they contain text, using lines + bboxes + confidence.
- Settings -> "Better text recognition" (28.2 MB, one-time, same-origin): PP-OCRv5 det + latin rec + cls. It replaces tesseract for photos, rotated scans and screenshots. Use 4 ORT threads when `crossOriginIsolated`, else 2-4 single-thread workers.
- Settings -> "Recognise what's in photos" (23.4 MB): MobileCLIP-S0 fp16 + label table (+ stored embeddings).
- Video: mediabunny + WebCodecs at 1 fps with frame-diff skip + tesseract, around 10 s per 1080p minute. Undecodable codecs get metadata only, plus an optional ffmpeg.wasm add-on.

## Files implementers should lift

- `site/lib/tess.js`: self-hosted tesseract.js worker factory, scheduler pool, `linesOf()` (lines/words + bbox + confidence)
- `site/lib/ppocr.js`, `site/lib/ppocr-worker.js`: dependency-free PP-OCR det/cls/rec pipeline on onnxruntime-web
- `site/lib/labels.js` (runtime), `site/lib/labels-worker.js` + `site/lib/label-vocab.js` (dev-time table builder)
- `site/lib/video.js`, `site/lib/video-worker.js`: WebCodecs/seek/playback frame sources, signature diff, `videoText()` segments, posters
- `site/lib/decode-worker.js`: format sniffing, native decode + HEIC/TIFF/RAW fallbacks, thumbnails, EXIF
- `site/sw-coi.js` + `site/lib/coi.js`: cross-origin isolation without server headers
- `tools/vendor.sh`: exactly which files to copy out of node_modules / download; `tools/serve.mjs`: GitHub-Pages-like server
- Drivers: `tools/run-ocr.mjs`, `run-threads.mjs`, `run-labels.mjs`, `run-video.mjs`, `run-ffmpeg.mjs`, `run-decode.mjs`, `run-release-browser.mjs`; fixture generators `gen_images.py`, `gen_videos.py`, `gen_formats.py`
- Raw results: `results/*.json|log` (e.g. ocr-chromium.log, threads-chromium.json, labels-chromium.log, video-chrome-full.log, ffmpeg-chrome.json, decode-*.json, ocr-release-firefox.json)

Reproduce: `npm ci && tools/vendor.sh && python3 tools/gen_images.py site/fixtures/ocr && python3 tools/gen_videos.py site/fixtures/video && .venv/bin/python tools/gen_formats.py site/fixtures/formats`, then `PLAYWRIGHT_BROWSERS_PATH=../_playwright node tools/run-<x>.mjs <browser>`.
