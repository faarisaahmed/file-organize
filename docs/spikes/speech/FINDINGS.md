# Speech-to-text spike: FINDINGS (Mac app)

**Decision: use whisper.cpp on the Metal GPU through the `pywhispercpp` wheel, with the `base` model by default, plus Silero VAD (ONNX, vendored) in front of it.**
Audio is decoded by piping ffmpeg into 16 kHz mono. The model is one plain `.bin` file in an app-owned folder,
fetched by a stdlib-only opt-in downloader with a pinned hash. After that, nothing touches the network: this is proven at kernel level (see section 4).

Machine: Apple M1, 8 cores, 16 GB, macOS 13.5.2, pyenv Python 3.10.13. Numbers come from `bench.py` with a fresh process per run.
Other spikes were running at the same time, so the load varied. "Quiet" means load average about 5 (results/bench2.jsonl). "Busy" means load average 12-24.

## 1. What to lift

| File | Purpose |
|---|---|
| `transcribe.py` | `transcribe(path, model_dir, on_progress, *, model_size="base", language=None, cancel=None)` returns `{language, language_probability, duration, segments:[{start,end,text}], has_audio, speech_seconds, model, engine, elapsed}`. Typed errors: `ModelNotInstalled`, `FfmpegNotFound`, `DecodeError`, `Cancelled`, each with a stable `.code`. `full_text(result)` gives the text for FTS. |
| `vad.py` | Silero VAD v6 on onnxruntime: speech spans, chunking into windows of 28 s or less, and mapping from packed time back to file time. |
| `vendor/silero_vad_v6.onnx` | 1.2 MB, MIT. Ship it in the repo; no download needed. (Taken from the faster-whisper 1.2.1 wheel, `faster_whisper/assets/`.) |
| `download_models.py` | The only online code. It uses urllib only, makes one GET per model to a URL pinned to a commit, checks size and SHA-256, writes to `.part` and then does an atomic rename. It supports resume (Range), cancel and progress. |
| `prove_offline.py` | Regression test for the offline guarantee. Keep it in CI. |
| `test_transcribe.py` | End-to-end test with 32 checks (formats, languages, silence/music, corrupt input, a 10 min file, cancel, sources left untouched). |

The other files are experiments that produced the numbers below. Implementers do not need them: `bench.py`, `edgecases.py`, `exp_*.py` and `alt_faster_whisper_download.py`.

## 2. Packages (installed cleanly into a venv, cp310 arm64 wheels, no compiler needed)

```
pywhispercpp==1.5.1      # bundles whisper.cpp 1.8.5 / ggml 0.13.1 dylibs incl. Metal; wheel tag macosx_11_0_arm64
onnxruntime==1.23.2      # Silero VAD (66 MB on disk; likely shared with the search spike's ONNX embeddings)
numpy==2.2.6
```
System requirements: `ffmpeg` and `ffprobe`. `transcribe.find_tool` looks in `$SIFT_FFMPEG`, `PATH`, `/opt/homebrew/bin` and `/usr/local/bin`, because an app launched from Finder does not inherit the shell PATH.
pywhispercpp also pulls in `requests`, `tqdm` and `platformdirs`, which it uses for its own download-by-name feature. We never use that feature, because we always pass a full file path.

Install footprint (site-packages measured per engine in `sizes/`):

| Engine | Install size | Notes |
|---|---|---|
| **pywhispercpp 1.5.1** | **72 MB** with deps (native libs about 12 MB, the rest is mostly numpy) | Metal GPU, no torch |
| faster-whisper 1.2.1 (ctranslate2 4.9.4) | 233 MB | CPU only on macOS (int8/f32); also pulls av, tokenizers, huggingface_hub, onnxruntime |
| mlx-whisper 0.4.3 (mlx 0.29.3) | 950 MB | pulls **torch 2.11**, numba, scipy, tiktoken |
| pyobjc-framework-Speech 12.2.2 | 29 MB | see section 6 |

## 3. Measured: 58 s English clip (`say` voice, names, numbers, a phone number, a "password")

Times are warm, model already loaded, run on the quiet machine. WER is computed after normalising number formatting. "Hard words" counts how many of these 10 the transcript got right: Okafor, Whitaker, Priya, Raman, Alvarez, giraffe, photosynthesis, Portland, Seattle, 0142.

| Engine / model | Time | x realtime | Peak RSS | normWER | Hard words |
|---|---|---|---|---|---|
| whisper.cpp Metal tiny | 0.89 s | 65x | 287 MB | 6.3% | 5/10 |
| **whisper.cpp Metal base** | **1.36 s** | **43x** | **399 MB** | **2.8%** | **8/10** |
| whisper.cpp Metal small | 3.75 s | 15x | 822 MB | 4.2% | 8/10 |
| whisper.cpp CPU-only base | 3.65 s | 16x | 552 MB | 2.8% | 8/10 |
| mlx-whisper tiny / base / small | 0.76 / 1.27 / 3.53 s | 76 / 46 / 16x | 375 / 495 / 943 MB | 5.6 / 2.8 / 7.0% | 5 / 8 / 8 |
| faster-whisper int8 tiny / base / small (beam 5) | 6.9 / 5.7 / 15.3 s | 8.5 / 10 / 3.8x | 529 / 603 / 1211 MB | 6.3 / 2.1 / 3.5% | 5 / 9 / 8 |
| faster-whisper f32 base | 10.8 s | 5.4x | 763 MB | 1.4% | 9/10 |

- whisper.cpp and mlx are equally fast. faster-whisper is 4-10x slower on this Mac because CTranslate2 has no GPU path here. (ctranslate2 4.9.4 prints a tip about an "experimental MPS backend", which we did not test.) It also uses 20-55 CPU-seconds per minute of audio, compared with about 0.4 for whisper.cpp Metal, which would hurt a background indexer.
- On clean TTS speech, `small` was no more accurate than `base`. **Use `base` by default** and offer `small` (or `large-v3-turbo-q5_0`, which is listed in the downloader but not benchmarked) as an "accuracy" option.
- Errors are spelling-level ("Ocafour", "Blue Jouraf 99", "5.55-0142"). The search spike's trigram index should absorb them.
- Model load time is 0.16-0.6 s when warm. **The first load after install took 28 s** (tiny, bench1) and later loads took under 0.6 s. This is probably the one-time Metal shader compile plus a cold disk. The UI should say "preparing speech model…" on first use.
- Busy machine (load average 24, the test run in this session): the 58 s clip took 3.4-12 s (5-17x realtime). The 10.5 min file took **91 s (6.9x)**, against **15.5 s (40.8x)** at moderate load. Throughput depends heavily on contention, so run speech indexing at low priority and one file at a time.

Quality checks in `test_transcribe.py`, all passing again in this session (32/32, `results/test_results_base.json`):
- **Formats:** wav, mp3, m4a, flac, ogg, opus, aac, mp4, mov and mkv all decode through the ffmpeg pipe. Every one found 8/8 key phrases with timestamps ending inside the clip.
- **Language auto-detect:** fr p=0.996, es p=0.985, de p=0.995, all correct. Detection runs once on up to 30 s of VAD speech, then that language is pinned for the whole file.
- **Silence, white noise, 3 kinds of music, and an mp4 with no audio track:** each returns `segments=[]` and `language=None` in 0.5-1.7 s.
- **30 s silence + speech + 30 s music:** the first segment starts at 29.81 s (truth 30.0) and the last ends at 87.78 s (truth 88.0).
- **Speech over music:** 8/8 key phrases.
- **Long file (10.5 min, 10 repeats):** all 10 repeats found. Maximum timestamp error is 0.25 s. 34 progress callbacks, monotonic. RSS is flat at 482 MB, because audio is read in 5-minute blocks.
- **Cancel:** an Event set at 2.0 s raised `Cancelled` after 2.14 s, and the module still worked afterwards.
- **Bad input:** a corrupt mp3, a text file and a missing path each give `DecodeError`. A missing model gives `ModelNotInstalled`, with no download attempt and no directory created.
- **Source files:** all 35 sample files were byte-identical afterwards. Nothing is written next to them and no temp audio files are created.

## 4. Model download, cache location, offline proof

- **URL (pinned):** `https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-<size>.bin`. It answers `302` to an HF CDN host; `us.aws.cdn.hf.co/xet-bridge-us/...` was re-checked in this session and the host varies by region. One GET per model, User-Agent `sift-model-downloader`, no token and no cookies.
- **Sizes and SHA-256** are pinned in `download_models.MODELS`. tiny is 77.7 MB, base 148.0 MB, small 487.6 MB, large-v3-turbo-q5_0 574.0 MB. `verify()` re-hashed the local tiny/base/small files and all three were OK (base takes 0.5 s, small 1.8 s).
- **Cache:** there is none. The model is just `<model_dir>/ggml-<size>.bin`. Suggested location: `~/Library/Application Support/Sift/models/`. No `~/.cache/huggingface` and no HF env vars are involved, because huggingface_hub is not a dependency of the chosen stack.
- **Offline proof:** `prove_offline.py`, run in this session, gave **PASS**.
  1. The child process runs under `sandbox-exec` with `(deny network*)`. A control run showed `urlopen("https://huggingface.co")`, which fails with `[Errno 1] Operation not permitted`, so the sandbox really blocks network.
  2. Inside the same sandbox, with `HTTP(S)_PROXY`/`ALL_PROXY` pointed at a dead port and `HF_HUB_OFFLINE=1`, transcribing `speech60.mp4` **on a worker thread** produced 13 segments in English.
  3. Wrappers on `socket.connect` and `getaddrinfo` recorded **0 attempts**.

  This also shows that Metal and whisper.cpp work off the main thread.
- For comparison, the rejected engines download through huggingface_hub. faster-whisper makes `GET /api/models/Systran/faster-whisper-<size>/revision/main` and then fetches 4 files (75 / 141 / 464 MB). mlx-whisper fetches `weights.npz` (74 / 144 / 481 MB). Both need `HF_HOME` pinned and `HF_HUB_OFFLINE=1` set to stay offline.

## 5. How the pipeline handles the hard cases (`transcribe.py` + `vad.py`)

- **Decode:** `ffmpeg -i <file> -vn -sn -dn -ac 1 -ar 16000 -f s16le -` is read from a pipe in 300 s blocks (about 19 MB each). ffmpeg's stderr goes to a temp file rather than a PIPE, which avoids a deadlock. `ffprobe` runs first to detect "no audio track" and to get the duration for progress.
- **VAD first, always.** We measured these problems without it:
  - whisper.cpp fed a silent lead-in emitted `[BLANK_AUDIO]` for every window and **missed all the speech** in `mixed_sil_speech_music.mp3` (results/edge.jsonl).
  - faster-whisper without VAD hallucinated "You" on silence and spent 142 s on 30 s of music.
  - whisper.cpp's built-in VAD cost about 35 CPU-seconds per minute.
  - Silero via onnxruntime uses about 1 s of CPU per hour of audio. Blocks peaking below -60 dBFS skip even the VAD.
- **Independent chunks of 28 s or less** of packed speech, with `no_context=True`. Over 8 random slices of the long file, independent chunks found the most key phrases: 297, against 289 for whole-file `no_context=True` and 254 for `no_context=False`, which loses content after seeks (results/exp_offsets_base.txt). Beam-5 was 1.3-1.9x slower with no gain (results/exp_decode_base.txt), so decoding is greedy.
- **Timestamps:** segment-level, with a maximum error of 0.25 s. `PackedSpeech.to_original` maps them back across removed silences. An utterance that crosses a block edge is carried into the next block (up to 60 s), or cut at the quietest point if someone talks without stopping.
- **Clean-up:** sound annotations such as `[BLANK_AUDIO]`, `(upbeat music)`, `[Music]` and `♪` are dropped, so music files do not match a search for "music". Runs of identical segments are collapsed to at most 2.
- **Progress:** `on_progress(done_s, total_s)` is called per chunk and per block. **Cancel:** a `threading.Event`, checked between chunks and inside whisper.cpp via `abort_callback`, takes effect in about 1-2 s.
- **Concurrency:** one whisper context per process with a module lock, at most one model held in RAM, and `unload_models()` to free 0.3-0.8 GB when idle.

## 6. Apple SFSpeechRecognizer (pyobjc): rejected

`apple_speech_probe.py` is read-only; it never requests authorization. The probe showed:
- Running from the venv python, the main bundle is `.venv/bin`, with **no bundle id and no `NSSpeechRecognitionUsageDescription`**. Authorization status is `notDetermined`.
- 63 locales are supported, but **on-device recognition is available only for en-US** on this Mac. fr-FR, es-ES, de-DE and ja-JP log "Required assets are not available".
- There is **no language auto-detect**: the locale must be chosen up front.

Using it would mean shipping a signed .app with the usage string and getting through a TCC prompt. A process that requests speech access without the usage string gets terminated by TCC (documented macOS behaviour; we deliberately did not trigger it on the user's Mac). The API is also built for short utterances (historically about 1 minute per request) and file recognition is callback-based. It loses to whisper.cpp on every axis that matters here.

## 7. Pitfalls found

- **pywhispercpp `Model.transcribe(**params)` keeps parameters between calls on the same Model.** Always pass every parameter you care about (`language`, `no_context`, `translate`, ...) on every call.
- Passing a *model name* to pywhispercpp `Model(...)` triggers its own downloader. Always pass an absolute path; `transcribe.py` checks the file exists first.
- whisper.cpp prints `whisper_lang_id: unknown language 'auto'` when `language="auto"`. That message is harmless. Native logs are redirected to `transcribe.NATIVE_LOG` through `whisper_log_set` to keep stderr clean.
- whisper.cpp rejects inputs shorter than 1 s, so they are zero-padded to 1.1 s.
- Whisper can glue the end of one sentence and the start of the next into a single segment. That is fine for search, but the timestamp is then the start of the glued segment.
- Feeding Whisper a block of 10,000 Silero windows in one call used about 300 MB, so `vad.py` feeds 1000 windows per call.
- ffmpeg on a Homebrew path is a runtime dependency. A distributable app must either require Homebrew ffmpeg or bundle an LGPL build of ffmpeg/ffprobe. This is a licence and packaging decision, not tested here.

## 8. Not covered

- **Browser version (GitHub Pages):** this spike is Mac-only. whisper.cpp compiles to WASM and could reuse the same ggml files, served from the app's own origin. transformers.js with ONNX Whisper is the other candidate. Neither was tested here, so speed, memory and model size in the browser are unmeasured.
- Real-world audio (phone recordings, accents, crosstalk) was not available. All test speech is macOS `say` TTS, so the WER figures above are optimistic.
- `large-v3-turbo` and ctranslate2's experimental MPS device were not benchmarked.
