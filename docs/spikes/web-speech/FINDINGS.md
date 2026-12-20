# web-speech spike: speech-to-text in the browser (GitHub Pages build)

## Decision

**It works. Use transformers.js 4.3.2 + onnxruntime-web (bundled), run Whisper `onnx-community/whisper-tiny.en` (int8, "q8") on the CPU through WASM in a module Worker, and serve it all from the site itself.**
- Make it an **opt-in "Download speech model (58 MB)"** step. That is 43.5 MB of model plus 14.3 MB of ORT WASM plus 0.6 MB of JS. After that first download it is kept in Cache Storage and works offline.
- Offer **"Better accuracy (80 MB)" = `whisper-base.en` q8** as a second option, and `whisper-base` (multilingual, 80 MB) for non-English audio.
- Plain GitHub Pages runs it **single-threaded**. Speed was about 4x realtime in Chromium and about 6x in WebKit, but only 0.5x in (Playwright's) Firefox.
- The `sw.js` service worker (COOP/COEP re-injection, also the offline cache) made the page cross-origin isolated 5/5 times in Chromium, WebKit and Firefox under `/file-organize/`. That turns WASM threads on: about 1.4x faster for tiny.en and about 2.4x for base.en. Ship it as a progressive enhancement. The app must keep working without it.
- whisper.cpp-WASM (`@transcribe/shout`) **fails without isolation** (`Aborted()`) and was slower even with threads. Rejected.
- What to tell users: **"about 15 minutes per hour of audio" in Chrome/Edge/Safari** on an Apple Silicon Mac (tiny.en, one thread), and "slower in Firefox".

## Versions (verified)
| package | version | what is self-hosted (bytes) |
|---|---|---|
| @huggingface/transformers | 4.3.2 | `dist/transformers.min.js` 587,917 (includes ORT JS) |
| onnxruntime-web (dependency of the above, pinned by it) | 1.31.0-dev.20260914-8d85527a0 | `ort-wasm-simd-threaded.{mjs,wasm}` 24,381 + 14,264,838 (**ship this one**); `.asyncify` 53,057 + 26,861,777 (needed only for WebGPU); `.jspi` 50,918 + 16,811,691 (Chromium only) |
| mediabunny | 1.66.8 | `mediabunny.min.mjs` ~752 KB (optional: streaming decode or WebKit .mov) |
| @transcribe/shout / @transcribe/transcriber (whisper.cpp) | 1.0.7 / 3.0.1 | rejected |
| coi-serviceworker | 0.1.7 | not shipped as-is: same idea, merged into `site/sw.js` |
| playwright (tests only) | 1.57.0 | Chromium 143.0.7499.4, WebKit 26.0, Firefox 144.0.2, plus real Chrome 159 for WebGPU |

Model files (from Hugging Face `onnx-community/*`, served from `/file-organize/models/<org>/<name>/…`):
| model (q8 = `encoder_model_quantized` + `decoder_model_merged_quantized` + tokenizer/config JSON) | total | largest file | fits Pages (<100 MB per file)? |
|---|---|---|---|
| whisper-tiny.en (**default**) | 43.5 MB | 30.7 MB | yes |
| whisper-tiny (multilingual) | 43.6 MB | 30.7 MB | yes |
| whisper-base.en (**"better"**) | 79.6 MB | 53.7 MB | yes |
| whisper-base (multilingual) | 79.7 MB | 53.7 MB | yes |
| base.en with fp32 encoder (`encoder_model.onnx` 82.5 MB) | 138.9 MB | 82.5 MB | yes, but big |
| distil-whisper/distil-small.en | 174.8 MB | 92.3 MB | yes (but slow and worse here) |
| whisper-small.en | 251.8 MB | **156.8 MB decoder** | **no** (would have to be split) |
| moonshine-base-ONNX | 66.9 MB | 42.5 MB | yes (no segment timestamps) |
| ggml-small.en-q5_1 (whisper.cpp) | 190 MB | 190 MB | no |

## Measured (58 s `say` clip: names, numbers, dates; Apple Silicon 8 cores)
Single-threaded, no isolation. That is what plain GitHub Pages gives you. Chromium numbers are from the re-run at load average 5-13. The machine was shared with other jobs, so absolute times are pessimistic.

| config | download | warm load | transcribe 58 s | x realtime | peak RSS | WER | keywords (of 21) |
|---|---|---|---|---|---|---|---|
| tiny.en q8, ORT plain (**default**) | 43.5 + 14.3 MB | 1.0 s | 13.7 s | **4.2x** | 653 MB | 1.4 % | 19 |
| tiny.en q8, ORT asyncify | 43.5 + 26.9 MB | 1.9 s | 14.5 s | 4.0x | 840 MB | 1.4 % | 19 |
| tiny.en q8, ORT jspi | 43.5 + 16.8 MB | 1.2 s | 13.8 s | 4.2x | 794 MB | 1.4 % | 19 |
| tiny.en fp32-enc + q8-dec | 66.3 MB | 1.9 s | 14.3 s | 4.0x | 717 MB | 1.4 % | 19 |
| base.en q8 | 79.6 MB | 2.7 s | 35.4 s | 1.6x | 798 MB | 2.1 % | 19 |
| base.en fp32-enc + q8-dec | 138.9 MB | 1.2 s | 20.7 s | 2.8x | 945 MB | 2.1 % | 20 |
| base (multilingual) q8, language:'en' | 79.7 MB | 3.4 s | 53.8 s* | 1.1x* | 1.1 GB | 2.8 % | 19 |
| tiny (multilingual) q8 | 43.6 MB | 3.3 s | 26.5 s* | 2.2x* | 945 MB | 4.3 % | 17 |
| distil-small.en q8 | 174.8 MB | 2.2 s | 110 s* | 0.5x* | 3.3 GB | 6.4 % | 17 |
| small.en q8 | 251.8 MB | 2.6 s | 102 s* | 0.6x* | 1.8 GB | 2.8 % | 18 |
| moonshine-base q8 | 66.9 MB | 1.8 s | 12.0 s* | 4.9x* | 1.2 GB | 7.1 % | 16 (one segment per 30 s window, invented "4.50") |
(* = first run at load average 20-30. Compare the ratios, not the absolute times. `results/matrix-chromium-st.jsonl`, `results/matrix-chromium-core.jsonl`)

Other browsers, same default page (`results/matrix-{webkit,firefox}-xb.log`, `matrix-firefox-plain.log`):
| | tiny.en q8 | base.en q8 |
|---|---|---|
| WebKit 26.0, 1 thread | **5.9x** (9.9 s), WER 1.4 % | 3.0x, WER 2.1 % |
| Firefox 144 (Playwright build), 1 thread | **0.5x** (107 s), same with ORT plain or asyncify | 0.3x |
| Firefox, 4 threads via sw.js | 1.1x (54 s) | - |

Threads (page isolated by `sw.js`, Chromium, `results/matrix-chromium-mt-coi.log`). Under load, 1 thread vs N threads in the same session: tiny.en 5.0x → 7.1x (4 threads), base.en q8 → 3.9x (4 threads), small.en 0.9x, distil-small 1.0x. 8 threads was slower than 4.

WebGPU: there was no adapter in headless Playwright Chromium, even with flags. Real Chrome 159 headless with `--enable-unsafe-webgpu --use-angle=metal` had one (`results/matrix-chrome-gpu.jsonl`, measured at load 12-34):
- **hybrid encoder on WebGPU (fp16) + decoder on WASM (q8)**: tiny.en 6.0x vs 2.5x WASM in the same run (49.9 MB download), base.en 4.0x vs 1.4x.
- All-GPU `dtype:'fp16'` **fails**: "Subgraph output (logits) is an outer scope value" in the merged fp16 decoder.
- All-GPU fp32-enc + q4-dec works but downloads 122 MB, for 4.7x.
- WebGPU needs the asyncify ORT build (+12.6 MB). This could be an "Use GPU if available" option, not the default (unverified on Safari/Firefox).

whisper.cpp WASM (`results/wcpp-chromium.jsonl`, needs isolation):
- tiny.en-q5_1 (32 MB): 0.6x on 1 thread, 2.4x on 4 threads, WER 2.1 %.
- base.en-q5_1: 0.9x on 4 threads.
- small.en: 0.2x.
- Main-thread stalls of 50-200 ms, because its API runs on the page.
- Without isolation: `error: Aborted()` (`results/wcpp-no-coi.txt`). **Rejected.**

Long file: 12 min 25 s m4a, 11 sections each read by a different `say` voice (`results/long-chromium.jsonl`, tiny.en, 1 thread, Chromium, load about 6):
| mode | time | x RT | progress events | first result | peak RSS | max main-thread stall |
|---|---|---|---|---|---|---|
| **sequential** (our 30 s window loop, `speech-worker.js`) | 140 s | 5.3x | 28 (one per window, with segments) | 4.1 s | 1.2 GB | 2 ms |
| builtin (`chunk_length_s:30, stride 5`) | 170 s | 4.4x | 73 (no text until the end) | 11.6 s | 0.8 GB | 8 ms |
| sequential + soft cancel at 20 s | stopped 5.3 s after cancel | - | - | - | - | 2 ms |
- The tab never froze, because everything runs in a module Worker.
- Hard cancel (`worker.terminate()`) is instant. Reloading the model from cache afterwards takes about 1-2 s.
- **Both modes dropped the same ~13 s** (start of section 5): Whisper emitted one 20 s segment (247.9-267.5 s) and skipped the speech inside it. That is a model failure, not a chunking bug.

Same-origin proof:
- Every run logged all requests from the page, worker and service worker through Playwright. **0 third-party requests in every run** (`thirdPartyRequests:0` in every jsonl row; `results/coi-*.json` requests.thirdParty = []).
- `results/smoke-server-log.txt` is the static server's own log of one cold run: 22 requests, all under `/file-organize/`, 58.4 MB plus the media file.
- transformers.js probes each file with `Range: bytes=0-0` (206, 1 byte), then does one full GET.

Audio decoding (`results/decode-*.json`, `decode-auto-*.json`), 16 kHz mono via `OfflineAudioContext(1,1,16000).decodeAudioData`:
| | wav | mp3 | m4a/aac | flac | ogg vorbis | opus | mp4 (aac) | mov (aac) | webm (opus) | 12-min m4a |
|---|---|---|---|---|---|---|---|---|---|---|
| Chromium 143 / Chrome 159 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ 0.7-1.0 s |
| Firefox 144 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ 12.5 s |
| WebKit 26.0 | ✓ | ✓ | ✓ | ✓ | ✗ | ✗ | ✓ | ✗ (mediabunny ✓) | ✓ | ✓ 0.4 s |
- **mediabunny + WebCodecs** streams in a Worker with bounded memory, and decoded everything in Chromium/Firefox, but it was slower (Firefox: 214 s for the 12-min file).
- In WebKit, flac failed with it, and **ogg/opus/webm crashed or hung the page**: AudioDecoder says it supports them, then dies.
- A video with no audio track fails cleanly in every path. Mark the file "no speech".
- The shipped `decodeTo16kMono()` goes Web Audio first (files ≤ 512 MB, main thread), then mediabunny. In WebKit it checks the codec first and skips opus/vorbis. Verified: no crash; ogg/opus in WebKit fail with an error (no fallback; a WASM opus/vorbis decoder would be needed, untested).

Isolation via `site/sw.js` under `/file-organize/` (`results/coi-{chromium,webkit,firefox}.json`):
| | first visit | reloads | new tab | shift-reload | blob: img/audio/workers under COEP | offline reload + transcribe |
|---|---|---|---|---|---|---|
| Chromium 143 | isolated after 1 automatic reload (0.9 s) | 5/5 | isolated | recovered (1 extra reload) | all OK, OPFS OK | ✓ (load 3.3 s from cache) |
| Firefox 144 | same (0.5-2.9 s) | 5/5 | isolated | n/t | all OK, OPFS OK | ✓ |
| WebKit 26.0 | same (0.8 s) | 5/5 | isolated | n/t | all OK (OPFS errors in the Playwright ephemeral context) | Playwright's `setOffline` reload errored in WebKit: **unverified** |
- Cache usage after one tiny.en load is 71 MB. The `transformers-cache` bucket holds the model plus the ORT wasm; `sift-shell-v1` holds the app shell.
- `navigator.storage.persisted()` is false by default. Call `persist()` when the user downloads the model.

## GitHub Pages: hosting the models
- Every shipped file is under 100 MB. `whisper-small.en` (156.8 MB decoder) and `ggml-small` (190 MB) are not, so don't offer them.
- **Don't commit models to git.** Files over 50 MB trigger push warnings, the repo history keeps every version forever, and the repo is public.
- Have a **CI step** (Actions → `actions/upload-pages-artifact` + `deploy-pages`) download pinned model revisions from huggingface.co at build time, verify sha256, and put them in the Pages artifact, exactly as `scripts/vendor.mjs` does locally. The site at runtime only fetches from itself.
- Site size: tiny.en default ≈ 58.4 MB. Adding base.en takes it to ≈ 138 MB, and multilingual base to ≈ 218 MB. Add the 26.9 MB asyncify wasm only if WebGPU is offered.
- From GitHub documentation, not measured: the published site may be at most 1 GB, and bandwidth has a soft limit of 100 GB/month. That is about 1,700 first-time tiny.en downloads a month, since cached users cost nothing.

## Required configuration (see `site/app/speech-worker.js`)
```js
env.allowLocalModels = false; env.allowRemoteModels = true;
env.remoteHost = new URL('../', import.meta.url).href;   // our own /file-organize/, NOT huggingface.co
env.remotePathTemplate = 'models/{model}/';              // default '{model}/resolve/{revision}/'
env.useBrowserCache = true; env.useWasmCache = true;     // Cache Storage "transformers-cache" -> offline
env.backends.onnx.wasm.wasmPaths = { mjs: '<site>/vendor/ort/ort-wasm-simd-threaded.mjs', wasm: '<site>/vendor/ort/ort-wasm-simd-threaded.wasm' }; // else cdn.jsdelivr.net
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? 4 : 1;
```

## Pitfalls
- `env.localModelPath` with an absolute URL silently breaks in 4.3.2 ("Cannot read properties of null (reading 'feature_extractor')"). With a relative path it fetches every file twice. Use the remoteHost trick above.
- If `wasmPaths` is left unset, it falls back to cdn.jsdelivr.net, and the ORT files must match the exact onnxruntime-web version that transformers.js pins.
- Web Audio does not exist in Workers. Decode on the page with `decodeAudioData`, then transfer the Float32Array to the worker.
- The service worker must be at `/file-organize/sw.js`: Pages cannot send `Service-Worker-Allowed`. Each scope gets only one SW, so the offline cache and the COOP/COEP logic must live in the same file.
- The first visit always loads non-isolated plus one reload, and shift-reload bypasses the SW. `register-sw.js` reloads once per tab, with a guard against loops.
- COOP `same-origin` cuts `window.opener` links to other origins, and COEP blocks any cross-origin subresource without CORP. There are none by design.
- Whisper can swallow speech inside an over-long segment (seen once in 12 min). Possible fix: cut windows at silences (energy-based VAD), or re-decode segments whose text is too short for their duration. **Not implemented.**
- Soft cancel waits for the current window (measured 5.3 s). Use `terminate()` for an instant stop.
- tiny.en misspells rare names ("Okafore", "Alvaras"), and read-out years can come out wrong ("3026"). Search should use the FTS trigram/fuzzy layer on transcripts.
- English-only models produce English even for other languages. Offer multilingual base for that.
- Firefox WASM was 8x slower than Chromium in Playwright's patched Firefox build. Real Firefox speed is unverified.
- Headless Playwright Chromium has no WebGPU adapter. The WebGPU numbers come from real Chrome.

## Files implementers should lift
- `site/app/speech-worker.js`: module Worker, same-origin config, sequential 30 s window decoding with progress, soft cancel
- `site/app/speech-client.js`: promise wrapper with load/transcribe/cancel/terminate
- `site/app/audio-decode.js`: `decodeTo16kMono()` with the measured fallback order, plus `streamWithMediabunny()` and a streaming 16 kHz resampler
- `site/sw.js` + `site/app/register-sw.js`: COOP/COEP via service worker, plus offline cache (one SW per scope)
- `scripts/vendor.mjs`: the CI vendoring step (copy runtimes, download pinned models)
- `scripts/serve.mjs`: header-less static server under `/file-organize/` for tests
- Test drivers: `scripts/smoke.mjs` (end-to-end + request log), `bench-matrix.mjs`, `bench-long.mjs`, `test-coi.mjs`, `test-decode.mjs`, `bench-wcpp.mjs`; inputs from `scripts/make-audio.sh`
- Spike only: `site/app/bench.js`, `bench*.html`, `wcpp.html`. `site/models` (1.4 GB) holds comparison models that should not be shipped.
