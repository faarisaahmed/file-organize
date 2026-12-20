# v2 audit: making the browser app much more powerful (models and capabilities)

Scope: what the browser version can gain in photo understanding, search by meaning, speech, GPU acceleration, OCR
and media playback, within the privacy rules (no third-party requests at runtime, everything self-hosted on the
Pages origin) and the GitHub Pages limits (each file under 100 MB, the whole site well under 1 GB). This audit
changes no product code. Its only repo change is a read-only capability probe in `tests/e2e/screenshots.mjs`
(writes `probe.json` into the CI `screenshots` artifact). It complements `docs/v2-audit/web-engine.md`, which
estimated several of these features. This report replaces those estimates with measurements.

## 1. Summary

**Recommended v2 browser feature set.** Section 9 gives the full list with sizes and budgets.

| # | Feature | Model (licence) | Extra download | Measured speed (WASM, 4 threads) | Measured quality |
|---|---|---|---|---|---|
| 1 | **`.mov` plays in Chrome**: remove a gate, no download | none | 0 | n/a | The CI probe shows Chrome 159 plays the fixture `.mov` even though `canPlayType('video/quicktime')` is `""` |
| 2 | **Search by meaning** (text, OCR text, transcripts), mixed with keyword search by RRF | **potion-retrieval-32M**, static embeddings, int8 at build time (MIT) | **33 MB** (or potion-base-8M int8: 7.7 MB) | **1,780 chunks/s** per worker; query 0.1 ms | SciFact nDCG@10 **62.7** (all-MiniLM-L6-v2: 64.8, but 140x slower); paraphrase MRR 0.91; keyword MRR stays 1.0 after RRF |
| 3 | **Photo search and labels**: "dog on a beach", "receipt", similar photos | **TinyCLIP-ViT-39M-16-Text-19M** q8, both towers (MIT) | **85 MB** | **128 ms per photo**; 12-40 ms per query | Flickr 1k text-to-image R@1 **62.5** / R@5 85.0 (OpenAI CLIP B/32 q8: 46.1 / 72.2, at 154 MB) |
| 3b | Higher-quality photo model, once WebGPU works | SigLIP base/16-224 (Apache-2.0) | 211 MB (text tower over 100 MB: must be split) | 257 ms per photo, 80 ms per query | R@1 **64.2** / R@5 86.0; much stronger on general concepts (ImageNet zero-shot 76 % vs 63.5 %, published) |
| 4 | **Better English speech** | **Moonshine base** (MIT): fp16 encoder + q8 decoder, plus Silero VAD (MIT) for timestamps | **85 MB** | **RTF 0.06** (16x real time) | WER **7.6 %** vs 11.7 % for today's whisper-tiny.en q8 (73 LibriSpeech utterances) |
| 5 | Slightly more accurate default speech | whisper-tiny.en with an **fp16 encoder** instead of q8 (MIT) | +6.4 MB | about the same (RTF 0.10 vs 0.095) | WER 11.2 % vs 11.7 % (73 utterances); 8.9 % vs 10.2 % on a 30-utterance subset |
| 6 | **Better text in photos** (opt-in) | PP-OCRv5 mobile det + latin rec + cls (Apache-2.0) | 28 MB | 1.4-5 s per image (1 thread), about 1.8 s (4 threads), web-ocr spike | Recall 0.95-1.0 on rotated, skewed, noisy and small UI text, where Tesseract gets 0.01-0.7 |
| 7 | **WebGPU lane** for the heavy encoders, falling back to WASM | ORT-web JSPI build (Chrome), asyncify build (Safari 26, Firefox 145) | 17 MB / 27 MB runtime, lazy | CI Chrome on macOS: a real Apple adapter with `shader-f16`, also in workers | needs the CI perf job (section 7) before it ships |

**Top findings**

1. **The `.mov` "can't play here" message comes from our own gate, not from Chrome.** The CI probe ran Google
   Chrome 159 on macOS. `canPlayType('video/quicktime')` returned `""`, but the fixture `.mov` played (1280x720,
   20 s) when its blob was typed `video/quicktime`, `video/mp4`, or untyped. `ui/views/preview/_media.js
   canPlay()` checks `canPlayType` before it mounts the `<video>`, so the screen recording is never tried. Fix:
   try to play and fall back to "can't play" on the element's `error` event. A mediabunny remux (copy codecs, no
   re-encode) is a second fallback.
2. **Static embeddings are the only text-meaning model that fits WASM indexing.** potion-retrieval-32M
   (int8, 33 MB) embeds 1,780 chunks/s per worker. The transformer embedders all run at 6-14 chunks/s with 4
   threads, at 256 tokens: all-MiniLM-L6-v2, arctic-embed-xs, mxbai-xsmall, bge-small, gte-small, e5. A
   25k-file library (about 100k chunks) takes 1 minute with potion and about 2-4 hours with MiniLM. The quality
   gap is small: SciFact nDCG@10 62.7 for potion vs 64.8 for MiniLM. On the spike's paraphrase set the two are
   close too (MRR 0.91-0.93 vs 0.97). int8 quantisation of the static table cost nothing (62.7 -> 62.7) and
   brings it under the 100 MB file limit (fp32 is 129 MB).
3. **For photos, a small MIT model matches the big ones on photo search.** TinyCLIP-39M/16 (85 MB, both towers)
   reached R@1 62.5 on Flickr 1k text-to-image. SigLIP base (211 MB) reached 64.2. OpenAI CLIP B/32 (154 MB)
   reached 46.1, and LAION CLIP B/32 (153 MB) 40.9. TinyCLIP-8M (24 MB, 41 ms per photo) still reached 40.8.
   Caveat: TinyCLIP-39M was trained on YFCC15M, which is Flickr data, so Flickr captions favour it. On general
   concepts SigLIP is far stronger (published ImageNet zero-shot 76.2 % vs 63.5 %). Run a personal-library check
   (receipts, whiteboards, screenshots, documents) in CI before the final pick (section 7).
4. **Moonshine beats Whisper at the same size in WASM.** On 73 LibriSpeech utterances with 4 threads,
   Moonshine base (fp16 encoder, q8 decoder, 83 MB) reached WER 7.6 % at RTF 0.06. whisper-base.en (77 MB) got
   9.9 % at RTF 0.15, and whisper-tiny.en q8 (today's default, 41 MB) 11.7 %. whisper-small.en is the most
   accurate (6.0 %), but its RTF is 0.48 and its 157 MB decoder breaks the 100 MB file limit. Moonshine returns no timestamps, so it needs
   VAD segments for "said at 0:42". Silero VAD (MIT, about 2 MB) gives those and also skips silence.
5. **q8 is not automatically the right precision on ORT-web WASM.** fp16 and fp32 speech encoders ran at the
   same speed as q8. For some models they were clearly more accurate: moonshine-base WER 9.0 -> 7.6 %,
   multilingual whisper-base 11.1 -> 9.7 % (subset). q4 was slower than q8 for vision (CLIP B/32: 377 vs 240 ms
   per photo, 1 thread). For CLIP B/32, fp16 and q8 gave the same retrieval quality (45.2 vs 46.1
   R@1). Unlike MobileCLIP's broken int8 export, these q8 files are fine.
6. **WebGPU is really there on the macOS CI runner.** The CI probe found an Apple adapter (not the fallback
   adapter), `shader-f16` and `subgroups`, and an adapter inside a dedicated worker. A naive 512x512 f32 matmul ran
   at 101 GFLOPS. JSPI was available and WebNN was not. So a CI job can benchmark the real models with
   `device: 'webgpu'` (section 7). q8 graphs (`MatMulInteger`) mostly fall back to the CPU on ORT's WebGPU EP, so
   the GPU path needs fp16/q4f16 files. The fp16 encoders above serve both paths.
7. **The build-time label table no longer needs a browser.** This audit ran transformers.js 4.3.2 on the app's
   exact onnxruntime-web 1.31.0-dev WASM build inside Node 24. `tools/gen_clip_labels.mjs` currently drives
   Playwright Chromium. It can generate CLIP or SigLIP label tables in plain Node, which matters because local
   browsers are off limits on this machine.

## 2. Method

- **Runtime:** transformers.js 4.3.2 (the vendored version) on **onnxruntime-web 1.31.0-dev.20260914 WASM**
  (`ort-wasm-simd-threaded`, the build the app ships), in Node 24.18 (V8, the same WASM engine as Chrome). The
  Node build of transformers.js `require`s `onnxruntime-node`, whose native binding needs macOS 14 (this Mac runs
  13.6). A `Module._load` shim answers that `require` with `onnxruntime-web`, so every number below is ORT-web
  WASM, with SIMD, at `numThreads` 4 (the app's setting when cross-origin isolated) or 1. The harness scripts stay
  in the session scratchpad. They are not product code.
- **Machine:** Apple M1, 8 cores, 16 GB, macOS 13.6. Other agents ran jobs on the same Mac (load average 3-6
  throughout, recorded per result). Some early speech timings were inflated by that load and were re-run. Treat
  speeds as ±20 %. Quality numbers are not affected by load.
- **Data:** Flickr 1k test (Karpathy split, 1,000 images x 5 captions = 5,000 text-to-image queries). LibriSpeech
  `hf-internal-testing/librispeech_asr_dummy` (73 utterances, 481 s, real read speech; WER uses simple
  normalisation: lowercase, punctuation removed, no number normalisation, so absolute WERs run higher than
  published ones). The lecture fixture (`Lecture part 2.m4a`). SciFact (BEIR: 5,183 abstracts, 300 test
  queries). The search spike's 40-document paraphrase and keyword sets. None of this data is in the repo.
- **Browser facts** come from the CI probe (Google Chrome 159, `macos-15` runner, run 50670385783, `probe.json`)
  and from the earlier web spikes. No browser was launched locally.
- **Sizes** are file bytes. GitHub Pages gzips `.wasm` and `.onnx` (verified on the live site:
  `content-encoding: gzip` for `ort-wasm-simd-threaded.wasm` and the whisper encoder), so the actual transfer is
  smaller: q8 ONNX about 55-80 %, fp32 59-93 % of the file size (table in section 9).

## 3. (a) Photo understanding

MobileCLIP-S0 cannot be published (Apple Sample Code License), and neither can MobileCLIP2 (`apple-amlr`). The
candidates below all have licences that allow redistribution.

### 3.1 Measured: Flickr 1k text-to-image retrieval (5,000 queries over 1,000 photos)

| Model (ONNX port) | Licence | Files (MB) | ms per photo, 4 threads (1 thread) | ms per query | R@1 | R@5 | R@10 |
|---|---|---|---|---|---|---|---|
| **TinyCLIP-ViT-39M-16-Text-19M-YFCC15M** q8 (onnx-community) | MIT | **84.7** (one file, both towers) | **128** | 12* | **62.5** | **85.0** | **91.1** |
| SigLIP base-patch16-224 q8 vision + q8 text (Xenova) | Apache-2.0 | 99.5 + 111.5 | 257 | 80 | **64.2** | **86.0** | **90.9** |
| SigLIP base, q4 vision + q8 text | Apache-2.0 | 63.3 + 111.5 | 311 (1,045) | 80 | 64.3 | 86.0 | 90.9 |
| OpenAI CLIP ViT-B/32 q8 + q8 (Xenova) | MIT | 89.1 + 64.5 | 79 (240) | 11 | 46.1 | 72.2 | 80.5 |
| OpenAI CLIP ViT-B/32 fp16 vision + q8 text | MIT | 176.1 + 64.5 | 81 | 10 | 45.2 | 72.3 | 81.7 |
| OpenAI CLIP ViT-B/32 q4 vision + q8 text | MIT | 63.6 + 64.5 | 116 (377) | 11 | 43.8 | 71.0 | 79.9 |
| TinyCLIP-ViT-40M-32-Text-19M-LAION400M q8 | MIT | 85.6 (one file) | 45 | 11* | 41.8 | 69.1 | 79.2 |
| LAION CLIP ViT-B/32 laion2B q8 (onnx-community) | MIT | 152.7 (one file) | 85 | 21* | 40.9 | 66.8 | 76.3 |
| **TinyCLIP-ViT-8M-16-Text-3M-YFCC15M** q8 | MIT | **24.3** (one file) | **41** (112) | 2* | 40.8 | 68.8 | 78.9 |

\* Batched per-query cost. These ports ship one combined file, so the harness ran a dummy image with each text
batch; per-query latency for a split text tower is about that of the B/32 text tower (10-40 ms).
1-thread figures are medians over 40 photos.

- **Quality vs size.** TinyCLIP-39M gives 97 % of SigLIP's R@1 at 40 % of the bytes and twice the speed.
  TinyCLIP-8M matches the OpenAI and LAION B/32 ports at one sixth of their size and twice their speed.
- **Domain caveat (important).** Both YFCC-trained TinyCLIPs saw Flickr photos in training, so Flickr captions
  flatter them. Published ImageNet zero-shot top-1, a non-Flickr reference: SigLIP base 76.2, LAION B/32 66.6,
  TinyCLIP-39M 63.5, OpenAI B/32 63.2, TinyCLIP-40M/32 59.8, TinyCLIP-8M 41.1. Fixed labels like "receipt",
  "whiteboard" or "screenshot" are ImageNet-like concept recognition, where SigLIP leads by a wide margin.
- **Absolute numbers** are below published fp32 CLIP results (OpenAI B/32 is usually quoted near 58 R@1 on
  Flickr30k). This harness's fp16 and q8 runs agree with each other, so the gap is preprocessing (sharp resize)
  and not quantisation. Use the table to rank models, not as absolute claims.
- **Probe queries** ranked sensibly for every model. For example, "a dog on a beach" returned beach dogs as the
  top 3 for SigLIP, both B/32s and both YFCC TinyCLIPs. TinyCLIP-40M/32 returned a garden dog first.

### 3.2 How it would run in Sift

- **Labels:** keep the v1 design (`tools/gen_clip_labels.mjs`): label-prompt text embeddings are computed at
  build time into `labels.json`, and the browser runs only the vision tower per photo. Generate the table in plain
  Node (finding 7). The prompt vocabulary (`labels.json` "mobileclip", 168 prompts) carries over unchanged. Only
  the template might change (SigLIP prefers "a photo of a {}" with lowercase text and `padding: 'max_length'`,
  64 tokens).
- **Photo search by text:** the text tower runs per query in the ml worker, kept warm while the search box has
  focus. Results come from cosine over the stored image vectors (512-d for CLIP and TinyCLIP, 768-d for SigLIP)
  and are fused into results with RRF as a new reason kind ("Looks like: dog on a beach").
- **Similar photos / "More like this":** the same vectors, free.
- **Storage:** 512-d fp16 = 1 KB per photo. 25k photos = 25 MB in OPFS (the reserved `embeddings` table). A
  brute-force query over 25k vectors takes about 10 ms in JS (section 4.3).
- **Combined files:** the onnx-community TinyCLIP and LAION ports ship one `model.onnx` with both towers. For
  Sift, split it at build time into `vision_model` and `text_model` (a pure graph extraction, e.g.
  `onnx.utils.extract_model`, recorded in the vendoring manifest). Each half is then lazy-loaded, and the text
  half stays small. Splitting a model is redistribution of a derivative: keep the MIT notice in
  `LICENSES/THIRD_PARTY.md`.
- **Cost of indexing:** 10k photos at 128 ms = 21 min (TinyCLIP-39M), 7 min (TinyCLIP-8M) or 43 min (SigLIP), in
  the one model-heavy lane, in parallel with OCR. With WebGPU, expect several times faster (unmeasured; section 7).

**Recommendation.** Ship **TinyCLIP-39M/16** as the "Photo search" helper (85 MB, MIT). Keep **TinyCLIP-8M**
(24 MB) as the fallback for low-memory or mobile devices. Promote **SigLIP base** to the default only if the CI
personal-library check (section 7) shows it clearly better on receipts, whiteboards, screenshots and documents.
Its 111.5 MB text file must first be split (ONNX external data in two files under 100 MB) or replaced by the
q4f16 text tower (98.7 MB). Drop OpenAI and LAION B/32: they are bigger and worse here. jina-clip-v2 (CC-BY-NC)
and EmbeddingGemma (Gemma terms) are excluded on licence grounds.

## 4. (b) Search by meaning for text

### 4.1 Measured (WASM; chunks of up to 256 tokens, about 1,000-1,400 chars)

| Model | Licence | File (MB) | Chunks/s, 4 threads | Query ms | Paraphrase MRR (bm25 AND: 0.00) | Keyword MRR after RRF | SciFact nDCG@10 |
|---|---|---|---|---|---|---|---|
| **potion-retrieval-32M** (static) **int8** | MIT | **32.6** | **1,777** | 0.1 | 0.91 | 1.00 | **62.7** |
| potion-retrieval-32M fp32 | MIT | 129.2 (over 100 MB) | 1,760 | 0.1 | 0.91 | 1.00 | 62.7 |
| **potion-base-8M** (static) **int8** | MIT | **7.7** | 2,215 | 0.1 | 0.93 | 1.00 | 52.3 |
| potion-base-8M fp32 | MIT | 30.2 | 2,277 (1 thread: 2,255) | 0.1 | 0.93 | 1.00 | 52.2 |
| all-MiniLM-L6-v2 q8 | Apache-2.0 | 23.0 | 12.9 (1 thread: 3.8) | 5.2 | 0.97 | 1.00 | 64.8 |
| all-MiniLM-L6-v2 fp32 | Apache-2.0 | 90.4 | 12.3 | 5.1 | 0.97 | 1.00 | 65.0 |
| snowflake-arctic-embed-xs q8 | Apache-2.0 | 23.0 | 13.7 | | 0.99 | 1.00 | |
| mxbai-embed-xsmall-v1 q8 | Apache-2.0 | 24.4 | 13.5 | | 0.97 | 1.00 | |
| bge-small-en-v1.5 q8 | MIT | 34.0 | 6.6 | | 0.96 | 1.00 | |
| gte-small q8 | MIT | 34.0 | 6.7 | | 1.00 | 1.00 | |
| multilingual-e5-small q8 | MIT | 118.3 (over 100 MB) | 5.9 | | 0.95 | 1.00 | |
| paraphrase-multilingual-MiniLM-L12-v2 q8 | Apache-2.0 | 118.3 (over 100 MB) | 6.1 | | 0.95 | 1.00 | |

SciFact was run only where it did not take hours. MiniLM at 64.8 matches its published MTEB score (64.5), which
validates the harness. The int8 static tables are row-scaled int8 (one float scale per token), made from the
published fp32 table: quality is unchanged.

- **Speed decides it.** Static embeddings are a table lookup plus a mean, so a 100k-chunk library embeds in
  about 1 minute. Every transformer took 6-14 chunks/s even with 4 threads (2-4 hours for 100k chunks), and 1
  thread is 3.8 chunks/s. That is compute-bound (about 5 GFLOP per 256-token chunk for a 6-layer model), so
  quantisation does not help (fp32 and q8 MiniLM ran at the same speed). Only WebGPU could make transformers
  viable for bulk indexing.
- **Quality is close enough.** potion-retrieval-32M is 2 nDCG points behind MiniLM on SciFact, with no drop for
  int8. The paraphrase set (people's wording, e.g. "bill from the plumber" -> the plumbing invoice) goes from MRR
  0.00 (today's strict bm25) to 0.91.
- **Hybrid ranking works as the spike predicted.** RRF (`k=60`) of strict bm25 with the semantic top 10 kept
  keyword MRR at 1.00 for every model. Semantic-only keyword MRR was 0.88-1.00. Fusion adds meaning without
  hurting exact lookups (`parse_csv`, `$58.12`, `192.168.1.1`). Keep the spike's cosine floor (about 0.35 for
  potion-8M; re-tune per model) for semantic-only hits.
- **Parity with the Mac.** The same static model runs in Python (the spike's `StaticEmbedder`: numpy +
  tokenizers + safetensors) and in JS (transformers.js tokenizer + the table). The two ports must produce the
  same token ids, so add shared-core vectors (`tests/vectors/`) with tokens and embeddings for a few dozen
  strings in both ports.
- **Query-time option:** to get closer to MiniLM quality without indexing cost, re-rank only the top 30
  candidates with MiniLM or arctic-xs (30 x 5 ms = 150 ms) when that helper is installed. This is optional and
  should come later.

### 4.2 Multilingual

The transformer options are over the 100 MB file limit and slow (multilingual-e5-small, paraphrase-multilingual:
118 MB, about 6 chunks/s). potion-multilingual-128M (MIT, 101 languages) is static, so it is fast. Its int8 table
would be about 128 MB, though, so it needs splitting in two files, and the 500k-token tokenizer is 18.6 MB. It
fits v2.x as an opt-in "meaning search in other languages". Not measured.

### 4.3 Vector storage: brute force in a worker vs sqlite-vec

Brute-force cosine plus top-20 in plain JS (V8, one thread, so one worker):

| Vectors | Dims | Float32 ms / RAM | Int8 ms / RAM |
|---|---|---|---|
| 25,000 | 384 | 9.6 / 38 MB | 11.2 / 10 MB |
| 100,000 | 256 | 25.9 / 102 MB | 26.6 / 26 MB |
| 100,000 | 384 | 38.0 / 154 MB | 39.3 / 38 MB |
| 200,000 | 512 | 100.5 / 410 MB | 192.6 / 102 MB |

- At the browser's design point (25k files; at most about 100k chunks) one query is 10-40 ms. Keep vectors as
  fp16 or int8 BLOBs in `embeddings` (OPFS). Load them into an Int8Array in a `semantic` worker: same speed as
  Float32 up to 100k, a quarter of the RAM. Updates are appends.
- **sqlite-vec is not worth it here.** It would need a custom sqlite-wasm build instead of the vendored
  `@sqlite.org/sqlite-wasm`, plus extension loading in the WASM build, for no speed gain at this scale. The search
  spike also found sqlite-vec slower than brute force on the Mac. Revisit only beyond about 500k vectors (and
  consider WASM SIMD dot products first).

## 5. (c) Better speech

### 5.1 Measured (LibriSpeech dummy; ORT-web WASM, 4 threads; dtype = encoder/decoder)

All 73 utterances (481 s). WER is comparable within the table. RTF is compute seconds per audio second (lower is
faster); RTFs marked * come from the clean re-runs on the 30-utterance subset, because the first full batch ran
while the machine was loaded.

| Model | Licence | Files (MB) | WER % | RTF |
|---|---|---|---|---|
| whisper-tiny.en q8/q8 (**today's default**) | MIT (weights) | 10.1 + 30.7 = 40.8 | 11.7 | 0.095* |
| whisper-tiny.en **fp16**/q8 | MIT | 16.5 + 30.7 = 47.2 | 11.2 | 0.101 |
| whisper-tiny.en fp32/fp32 (decoder 118.6 MB: over the limit) | MIT | 151.5 | 10.3 | 0.085 |
| whisper-base (multilingual, today's opt-in) q8/q8 | MIT | 23.2 + 53.7 = 76.9 | 11.4 | 0.150* |
| whisper-base.en q8/q8 | MIT | 76.9 | 9.9 | 0.150* |
| whisper-base.en fp32/q8 | MIT | 136.2 | 9.9 | 0.173 |
| moonshine-tiny q8/q8 | MIT | 7.9 + 20.2 = 28.1 | 10.4 | **0.028*** |
| moonshine-base q8/q8 | MIT | 20.5 + 42.5 = 63.0 | 9.0 | 0.056 |
| **moonshine-base fp16/q8** | MIT | 40.5 + 42.5 = **83.0** | **7.6** | **0.062** |
| moonshine-base fp32/q8 | MIT | 123.3 | 7.6 | 0.047 |
| distil-small.en q8/q8 | MIT | 172.0 | 7.7 | 1.62 (it repeats itself on some clips: a stray "you" in the lecture) |
| **whisper-small.en** q8/q8 (decoder 156.8 MB: over the limit) | MIT | 249.1 | **6.0** | 0.48* |

The same 30 utterances (226 s), for precision comparisons:

| Model | q8 encoder | fp16 encoder | fp32 encoder |
|---|---|---|---|
| whisper-tiny.en | 10.2 % (RTF 0.095) | 8.9 % (0.097) | 8.9 % (0.085) |
| whisper-base.en | 8.7 % (0.150) | 9.3 % (0.177) | 9.1 % (0.159) |
| whisper-base (multilingual) | 11.1 % (0.150) | | 9.7 % (0.161) |
| moonshine-tiny | 9.1 % (0.028) | | 9.7 % (0.028) |
| moonshine-base | 7.5 % (0.052) | | 7.8 % (0.050) |

1 thread (15 utterances): whisper-tiny.en q8 RTF 0.153, whisper-base.en q8 0.323, moonshine-base q8 0.108.

- **Moonshine** (Useful Sensors; English tiny and base under MIT, LICENSE checked) is the best accuracy per
  second in WASM. Moonshine base with an fp16 encoder: 7.6 % WER at 16x real time, in 83 MB. That is better than
  whisper-base.en (9.9 %) at 2.5x its speed, and much better than today's default (11.7 %). **Caveats:** (1) no timestamps. Sift needs "said at 0:42", so feed it
  VAD segments. **Silero VAD v5** (MIT, about 2.3 MB ONNX) gives the start and end of each speech segment, and it
  also skips silence and music. (2) In the transformers.js chunked pipeline, Moonshine base dropped the lecture's
  second sentence after the 52 s quiet gap. VAD segments avoid feeding it long silences. (3) Moonshine's
  non-English models are under a non-commercial "Moonshine Community License": do not ship them.
- **Encoder precision matters little for speed in WASM** (q8, fp16 and fp32 ran within noise of each other).
  The effect on accuracy depends on the model. A higher-precision encoder helped moonshine-base (9.0 -> 7.6 %
  on all 73 utterances) and multilingual whisper-base (11.1 -> 9.7 % on the subset). It helped whisper-tiny.en a
  little (11.7 -> 11.2 % on all 73; 10.2 -> 8.9 % on the subset). It did not help whisper-base.en. fp16 encoders
  also run on the WebGPU EP (section 7), so they are a good default where they help.
- **whisper-small.en** is the accuracy ceiling (6.0 %), but it is about 3x slower than base in WASM (RTF 0.48), and its decoder
  is 157 MB. It is a WebGPU-only option for later, after splitting the decoder's weights into two external-data
  files.
- **Multilingual:** keep `whisper-base` (multilingual) as the "other languages" helper. Switch its encoder from
  q8 to fp32 or fp16. Its English WER on the subset (9.7 % fp32 encoder) is close to base.en's. whisper-small
  (multilingual, 249 MB) and whisper-large-v3-turbo (MIT; q4f16 is 560 MB) are WebGPU-era options only.
- **The "coastal irration" README example does not reproduce here.** whisper-tiny.en q8 heard "coastal erosion"
  through the app's own windowing (`ml/whisper.js` `createTranscriber`). It did so on the 16 kHz conversion and
  through the app's own `Resampler16k` from the 44.1 kHz decode. The miss in CI is specific to that voice and
  decoder. A bigger model or the fp16 encoder adds margin either way.

## 6. (e) Better OCR

From the web-ocr spike (measured in Chromium, WebKit and Firefox), with no change since:

| | Tesseract fast eng (today) | PP-OCRv5 mobile det + latin rec + cls |
|---|---|---|
| Download | about 6 MB | 28.2 MB (on the ORT WASM the app already ships) |
| Clean document | 1.00 recall / 0.8 s | 1.00 / 2.9 s |
| Small UI screenshot text | 0.70 | **0.99** |
| Text on a noisy photo | 0.61 (precision 0.46) | **1.00** |
| Skew 20°, rotated 90/180/270° | 0.05, 0.01-0.02 | **1.00** |
| Text in video (1 fps, per minute of 1080p) | 10 s | 84-96 s |

- **Worth it as an opt-in** ("Better text in photos", 28 MB): screenshots and photos of signs and whiteboards
  are exactly where Tesseract fails, and they are core to "detect text in photos". Keep Tesseract for video
  frames and as the fast first pass. When PP-OCR is installed, run it on photos and screenshots (not on clean
  scanned PDFs, where Tesseract is already perfect and 3x faster).
- **Not worth it:** `tessdata_best` does not run in tesseract.js-core 7 (`missing function
  tesseract::DotProductSSE`), and `best_int` gives no gain at 2x the time. OSD needs 9 MB more, and PP-OCR's
  classifier already handles rotation.
- **Languages:** tessdata_fast language packs are 1-4 MB each (Apache-2.0) and would make good small opt-ins
  (offer the user's `navigator.languages`). PP-OCRv5 has recognisers for other scripts (Apache-2.0), each about
  8-16 MB.
- PP-OCR detection (det) is a convolutional net that suits WebGPU. Measure it in the CI perf job.

## 7. (d) WebGPU and keeping the tab responsive

**What the CI probe found** (Google Chrome 159, macOS 15 runner, 3 vCPUs, cross-origin isolated, run
50670385783):

| Capability | Result |
|---|---|
| `navigator.gpu` adapter | **Apple** (`isFallbackAdapter` false) |
| Features | `shader-f16`, `subgroups`, `subgroup-size-control`, `float32-filterable`, … |
| Limits | maxBufferSize 2 GiB, maxStorageBufferBindingSize 2 GiB |
| Adapter inside a dedicated worker | **yes** |
| Naive 512x512 f32 matmul | 2.65 ms = **101 GFLOPS** (a naive kernel; ORT's tiled kernels are faster) |
| JSPI (`WebAssembly.Suspending`) | **yes** |
| WebNN | no |
| VideoDecoder | H.264, HEVC, AV1, VP9: yes. ProRes: no |

Browser support (vendor release notes): WebGPU is on by default in Chrome and Edge 113+, Safari 26 (macOS Tahoe,
iOS 26) and Firefox 145 (macOS Tahoe on Apple Silicon; Windows since 141; Linux and Intel Macs still in progress).

**Design**

- **Detection:** in the ml or speech worker, `navigator.gpu?.requestAdapter()`. Use the GPU only when an adapter
  exists, it is not `isFallbackAdapter`, it has `shader-f16` (needed for fp16 files) and
  `maxStorageBufferBindingSize` ≥ 256 MB. Then run a 1-second self-test (load the model, run one input, compare
  with the WASM output). Cache the verdict per browser version in settings. Expose it as the existing `webgpu`
  capability flag, which is currently always false.
- **Runtime files:** the app ships only the plain `ort-wasm-simd-threaded` build (14.3 MB, 3.7 MB gzipped).
  transformers.js 4.3.2's WebGPU EP needs the **JSPI** build (16.8 MB, 4.1 MB gz; Chrome has JSPI) or the
  **asyncify** build (26.9 MB, 6.7 MB gz; Safari and Firefox). Vendor both. Fetch the right one only when a GPU
  helper first runs, through the same `sift-models-v1` cache and hash checks. Both come from the same
  onnxruntime-web package (MIT) already listed in THIRD_PARTY.
- **Model files:** ORT's WebGPU EP runs fp16 and q4f16 (`MatMulNBits`) well. Dynamically quantised q8
  (`MatMulInteger`) mostly falls back to the CPU and is slow. So the GPU path wants fp16 encoders (whisper
  tiny.en fp16 encoder 16.5 MB, base.en 41.3 MB; moonshine-base fp16 encoder 40.5 MB) and fp16 or q4f16 vision
  towers (SigLIP vision q4f16 54.6 MB, CLIP B/32 53.3 MB). Prefer one file that serves both paths: the fp16
  encoders above do (same speed as q8 in WASM, better WER). That avoids hosting two copies.
- **Not freezing the tab:** all inference already runs in dedicated workers, and the leader is a worker too.
  Keep it that way, and keep the rule of one model-heavy worker at a time (memory). Add:
  (1) `numThreads = min(4, hardwareConcurrency - 1)`: the CI runner has 3 cores, and 4 threads plus the leader
  plus the UI would oversubscribe it.
  (2) Yield between batches (one photo, one 30 s audio window) so cancellation stays instant. The speech worker
  already does this.
  (3) Pause the heavy lanes while the user types in the search box. Search latency matters more than indexing
  throughput.
  (4) On the GPU, cap work per submit at a few hundred ms (GPU work can make the compositor stutter on
  integrated GPUs).
  (5) Battery: run GPU helpers only when the tab is visible, or when `navigator.getBattery` reports charging (it
  is a Chromium-only API; elsewhere use visibility alone).
- **Verification plan (the next CI step):** the screenshots job proves WebGPU works on the macOS runner. Add a
  `webgpu-perf` mode to `tests/e2e/screenshots.mjs` (or a sibling script in the same job). It would load each
  candidate model in the real worker with `device: 'webgpu'` and with `'wasm'`, time 20 photos, a 30 s audio
  window and 100 text chunks, assert that the outputs agree (cosine > 0.99), and write `perf.json`. Run the
  personal-library photo check (receipts, whiteboards, screenshots, documents, rendered from fixtures and
  generated images) in the same job to settle TinyCLIP vs SigLIP.

## 8. (f) Cheap wins: playback, formats, other browsers

- **`.mov` (and probably `.mkv`) playback in Chrome:** see finding 1. Chrome's `canPlayType` says `""` for
  `video/quicktime` and `"maybe"` for `video/x-matroska`, but its demuxer plays both QuickTime and Matroska
  (H.264, HEVC on macOS, VP9, AV1). Change `canPlay()` from a gate to a hint: mount the `<video>`, and show
  "can't play here" only on `error`, or when the WebCodecs probe says the codec cannot be decoded (ProRes,
  MPEG-4 Part 2). Optional second fallback: remux to MP4 with mediabunny (already vendored; container change
  only, no re-encode; seconds for typical phone clips). That covers odd QuickTime files Chrome's demuxer rejects.
- **HEVC iPhone videos:** Chrome 159 on macOS reports HEVC decode support (VideoDecoder and `canPlayType`). Make
  sure the video lane and the preview do not exclude HEVC by codec name. Firefox cannot decode HEVC with
  WebCodecs (web-ocr spike), so keep showing metadata and transcript there.
- **ProRes:** decodable only in Safari's `<video>` (spike). In Chrome and Firefox, keep metadata and "Open in your
  player".
- **Audio:** Chrome reports FLAC and Opus as "probably" and CAF and AIFF as `""`. AIFF via Web Audio
  `decodeAudioData` works in Chromium for PCM AIFF. Check that the speech lane tries Web Audio before refusing
  `.aif`/`.aiff`/`.caf` by MIME.
- **Safari 26 and Firefox 145:** both now have WebGPU (Apple Silicon, macOS Tahoe for Firefox), so the GPU lane
  helps them too. Neither has JSPI in the probe sense, so give them the asyncify build. Safari decodes HEIC and
  HEVC natively, and it is the only one that plays ProRes. Neither has the File System Access API, so read-only
  dropped folders stay as they are in v1, and the File System Observer is Chromium-only. `navigator.storage.
  persist()` is already requested, which matters before multi-hundred-MB helpers are stored.

## 9. Recommended v2 browser feature set, sizes and budget

### 9.1 Helpers (Settings → Helpers), each one opt-in, downloaded from this site, hash-checked

| Helper | Files | File MB | Transfer MB (gzip) | What it adds | Expected speed (WASM, 4 threads; GPU should be several times faster) |
|---|---|---|---|---|---|
| Speech (English), default | whisper-tiny.en, **fp16 encoder** + q8 decoder (+ tokenizer files) | 49.9 | about 36 | as today, 0.4-1.3 pts lower WER | 10x real time |
| **Meaning search** | potion-retrieval-32M int8 table + tokenizer | 33.3 | about 31 | "bill from the plumber" finds the plumbing invoice | 1,780 chunks/s; 25k files in about 1 min |
| **Photo search & labels** | TinyCLIP-39M/16 q8 (vision + text, split at build) + label table | 85 | about 61 | "dog on a beach", labels, similar photos | 128 ms per photo (10k photos in about 21 min) |
| **Better English speech** | moonshine-base fp16 encoder + q8 decoder + Silero VAD | 85.3 | about 71 | WER 7.6 % vs 11.7 % today; 2.5x faster than whisper-base.en | 16x real time |
| Speech (other languages), as today | whisper-base, fp32 or fp16 encoder + q8 decoder | 95-136 | about 79-90 | | 6x real time |
| **Better text in photos** | PP-OCRv5 mobile det + latin rec + cls | 28.2 | about 25 | screenshots, signs, rotated scans | 1.8-5 s per image |
| GPU acceleration (automatic, with any helper above) | ORT JSPI or asyncify build | 16.8 / 26.9 | 4.1 / 6.7 | WebGPU EP | measure in CI |

Meaning search could also be **built in** with potion-base-8M int8 (7.7 MB, SciFact 52.3), and potion-retrieval
offered as the quality upgrade. That matches the original request ("very easy to … use") better: no download is
needed for the headline feature.

### 9.2 Pages budget

| | MB on the site |
|---|---|
| Today: app shell + vendor | about 42 |
| Today: whisper-tiny.en q8 + whisper-base q8 | 123 |
| Changes: tiny.en fp16 encoder (+6.4), whisper-base fp16 encoder (-23.2 + 41.3) | +24.5 |
| Additions: potion-retrieval-32M int8 (+ potion-base-8M int8) | 33 (+8) |
| Additions: TinyCLIP-39M/16 (+ TinyCLIP-8M) | 85 (+24) |
| Additions: moonshine-base (fp16 encoder) + Silero VAD | 85 |
| Additions: PP-OCRv5 | 28 |
| Additions: ORT JSPI + asyncify | 44 |
| **Total** | **about 465 (497 with both small fallbacks)** |
| Optional later: SigLIP base instead of TinyCLIP-39M | +126 |

Every file stays under 100 MB (the largest is TinyCLIP-39M at 84.7 MB before splitting). The whole site stays
near half of the 1 GB limit. The site also carries `privacy.html` and other assets, so keep a CI check that fails
the build above about 800 MB, and one for any file of 95 MB or more.

### 9.3 Licences (all checked against the upstream card or LICENSE file)

| Model | Licence | Redistribute from a public site? |
|---|---|---|
| potion-base-8M, potion-retrieval-32M, potion-multilingual-128M (minishlab) | MIT | yes (keep the notice; our int8 table is a derivative) |
| TinyCLIP 8M / 39M / 40M / 61M (microsoft/Cream, wkcn on HF; ONNX by onnx-community) | MIT | yes (the onnx-community 39M card has no licence tag: cite the upstream MIT) |
| SigLIP base (google) | Apache-2.0 | yes (include NOTICE text) |
| OpenAI CLIP B/32 | MIT (GitHub LICENSE; the HF card has no tag) | yes |
| LAION CLIP B/32 laion2B | MIT | yes |
| Whisper tiny.en / base / base.en / small.en (OpenAI) | MIT (code and weights on GitHub; HF cards say Apache-2.0) | yes |
| distil-small.en | MIT | yes |
| Moonshine tiny / base, English (Useful Sensors) | MIT (LICENSE: "English Tiny and Base … MIT") | yes |
| Moonshine non-English models | Moonshine Community License, non-commercial | **no** |
| Silero VAD | MIT | yes |
| all-MiniLM-L6-v2, paraphrase-multilingual-MiniLM-L12-v2, mxbai-embed-xsmall-v1, arctic-embed-xs/s | Apache-2.0 | yes |
| bge-small-en-v1.5, gte-small, multilingual-e5-small | MIT | yes |
| PP-OCRv5 (PaddleOCR; RapidOCR ONNX exports) | Apache-2.0 | yes |
| tessdata_fast language packs | Apache-2.0 | yes |
| MobileCLIP-S0 / MobileCLIP2 | Apple Sample Code License / apple-amlr | **no** |
| jina-clip-v2 | CC-BY-NC-4.0 | **no** |
| EmbeddingGemma | Gemma terms | no (not an OSI licence; use restrictions) |

Record each shipped model in `tools/vendor.d/*.json` licences (or in the models-web.json flow) so
`LICENSES/THIRD_PARTY.md` is generated. Model weights must stay out of git: they are fetched at build time with
pinned SHA-256, as today.

## 10. Open questions and next steps

1. **CI perf and personal-library job** (section 7): WebGPU vs WASM timings for TinyCLIP-39M, SigLIP, moonshine,
   whisper fp16 encoders and PP-OCR det, plus the receipt, whiteboard, screenshot and document photo check. This
   decides TinyCLIP vs SigLIP and whether the WebGPU lane ships in v2.0 or v2.1.
2. **Build tooling:** add vendoring item kinds for (a) "split combined ONNX into vision and text" and (b)
   "quantise a static-embedding table to int8". Both are deterministic, so pin the output hashes as today.
   Alternatively, publish the derived files from a pinned build in CI artifacts. They may not be committed.
3. **Shared core:** the static embedder (tokenizer + table + mean + L2), the chunker and RRF fusion are shared
   logic. Write them in both ports with vectors, the same way as the query parser.
4. **Schema:** the reserved `embeddings` table fits (`model` names the model and revision; `vec` holds fp16 or
   int8). Add a `kind` (text chunk vs image) or use `col = 'image'`.
5. **UI flags:** `semanticSearch`, `imageSearch`, `similarImages` (proposed in web-engine.md), plus `webgpu`
   (exists). The Mac can adopt the same potion and TinyCLIP models later for parity, keeping Vision for labels.

### Reproducing these numbers

Each measurement script is about 100 lines. The harness is: `Module._load` maps `onnxruntime-node` to
`onnxruntime-web`; set `env.wasm.wasmPaths` to `node_modules/onnxruntime-web/dist/` and `numThreads` to 1 or 4;
then use the transformers.js Node build normally. Model files come from the pinned Hugging Face repos named
above. The eval sets are public: Flickr 1k (`nlphuji/flickr_1k_test_image_text_retrieval`), LibriSpeech dummy
(`hf-internal-testing/librispeech_asr_dummy`), BEIR SciFact, and the search spike's sets in
`docs/spikes/search/semantic_spike.py`. The CI probe is `probeCapabilities()` in `tests/e2e/screenshots.mjs`.
