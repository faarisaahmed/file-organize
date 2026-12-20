# Spike: text in videos, video metadata, thumbnails (Mac app)

Machine: macOS 13.5.2, Apple M1 (8 cores, 16 GB), Python 3.10.13 (pyenv), Homebrew ffmpeg/ffprobe 8.1.2.
**Caveat on timings:** other spikes were running at the same time. Load average was 10-32 on 8 cores, so
wall-clock numbers are inflated and noisy. CPU-seconds (this process + ffmpeg child) are the stable metric.
The "quiet" column below was measured at load ~10.

## Verdict
Feasible. On 7 synthetic test videos, ffmpeg frame sampling plus a cheap change gate plus Apple Vision OCR
found **86/88 on-screen strings (98 %) and 205/209 distinct words**. It runs **11-30 OCR calls per video-minute**
instead of 60 (OCR every second), at **~2.6-6.3 CPU-s per video-minute at 1080p**. Measured at load ~10, that was
**~4-7 s wall per video-minute**. Each result keeps timestamps (`[{t_start, t_end, text}]`); hits land within 0-1 s
of the true appearance (mean 0-0.8 s, max 2 s).
All 14 tested containers/codecs work. A 2 h 1080p video is capped at 1800 samples and 630 OCR calls, and found
24/24 strings. **Must-know:** the common per-call `VNImageRequestHandler` pattern leaks about one frame per call (a
10 min video reached 2 GB). `vision_ocr.py` fixes it with a per-thread `VNSequenceRequestHandler`, which held a flat
~250-335 MB (pitfall 0).
Test data (890 MB, mostly the two long videos) can be regenerated with `make_test_videos.py`.

## Files to lift
| file | what |
|---|---|
| `video_index.py` | `probe(path)`, `video_text(path, on_progress)`, `extract_subtitles`, `poster_frame`, `extract_audio_wav`, `audio_pcm_stream`, `keyframe_gap`. Needs ffmpeg/ffprobe, numpy, `vision_ocr.py`. |
| `vision_ocr.py` | Minimal pyobjc Vision helper (leak-free: one VNSequenceRequestHandler per thread): `ocr_raw` (raw RGB/gray bytes, no PNG encode), `ocr_file`, `detect_text_boxes` (detection only, cheap), `ocr_tiled` (2x2 fallback), `preferred_languages`. Shared with the image-OCR spike's use case. |
| `bench.py` | Recall/timing benchmark against `testdata/ground_truth.json` (`--gates`, `--containers`, `--set k=v`). |
| `make_test_videos.py` | Regenerates every test video and the ground truth (PIL-rendered text piped into ffmpeg). |
| `exp_scene_select.py` | Measures the scene-detection approach, which was rejected (kept for the record). |

## Packages (installed cleanly into `.venv`, Python 3.10.13, arm64 wheels, no compiler)
```
pyobjc-core==12.2.2
pyobjc-framework-Cocoa==12.2.2
pyobjc-framework-Quartz==12.2.2
pyobjc-framework-Vision==12.2.2      # pulls pyobjc-framework-CoreML==12.2.2
numpy==2.2.6
pillow==12.3.0                       # test-video generation only, not needed at runtime
```
External binaries: `ffmpeg` + `ffprobe` (Homebrew 8.1.2 here). **The shipped app must bundle its own ffmpeg/ffprobe**,
for example a static LGPL arm64 build, or require Homebrew ffmpeg. Do not assume it exists. This Homebrew build has
**no drawtext (no libfreetype) and no libwebp**. Test text is rendered with PIL and thumbnails are JPEG.

## The algorithm (video_text)
1. **Sample**: one ffmpeg process with `fps=1/interval:start_time=0,scale<=1920,format=rgb24` writes raw frames to a pipe.
   No temp files. Sample n is at exactly `n*interval`. A reader thread with a bounded queue (8 frames, about 50 MB)
   overlaps decoding with OCR. VideoToolbox decode (`-hwaccel videotoolbox`) is used for h264/hevc/prores/mpeg2/mjpeg.
   If no frame decodes it retries automatically in software. **AV1 + `-hwaccel videotoolbox` fails outright on M1**,
   so it always uses software. ffmpeg applies rotation itself.
2. **Change gate ("smart")**: 48x27 tile-mean signature per sample, about 1-2 ms.
   - *Mostly static picture* (slides, screen recordings): OCR only when a tile has **settled** (held a new value for
     2 samples) and differs from the last OCRed frame. A moving cursor, caret or spinner never settles, so it costs nothing.
   - *Moving picture* (>= 2 % of tiles changing, e.g. camera footage or a talk with captions): run Vision **text
     detection** (`VNDetectTextRectanglesRequest`, about 10-20 ms on a half-size frame). OCR only when the set of text boxes
     changes, or every 5 s while text is present (15 s when there is none). Mixed frames (screen recording with a
     webcam inset) still react to abrupt changes in their calm tiles.
3. **OCR**: `VNRecognizeTextRequest`, accurate level, **language correction OFF**. Correction mangles code,
   identifiers and URLs. Languages: the user's first system language plus en-US. The whole-frame result is empty at
   times when text is present (see pitfalls), so it retries as 2x2 tiles.
4. **Track and merge**: each OCR line is followed across frames. Matches can be exact, fuzzy (ratio >= 0.82), a typed
   prefix, or a change in digits only (clocks/counters), so **one physical line becomes one `{t_start, t_end, text}`
   entry**. For each line it reports the reading that stayed on screen longest, so half-typed or mid-crossfade readings
   lose. Lines that share a lifetime are joined with `\n`.
5. **Caps**: `interval = max(1 s, duration/1800)` (so at most 1800 samples). There is a token-bucket OCR cap of
   `max_ocr=600` per video (+30 burst). `on_progress(fraction)` returning False cancels and returns partial results.
   Videos > 30 min decode **keyframes-only** (`-skip_frame nokey`), *but only if* `keyframe_gap()` (a packet-flag scan,
   30-140 ms) shows median keyframe spacing <= max(2*interval, 4 s). Otherwise they get a full (hardware) decode,
   because keyframes-only loses content on sparse-GOP files (below).

## Measurements

### Recall and cost, default parameters (interval 1 s, smart gate), 1080p unless noted
| video (what it stresses) | dur | OCR calls | OCR/min | strings | words | mean/max dt | CPU-s/min | wall s/min (load~10) |
|---|---|---|---|---|---|---|---|---|
| titles (6 title cards, hard cuts) | 30 s | 6 | 12 | 6/6 | 16/16 | 0.0/0.0 | 6.3* | 6.5 |
| slideshow (6 slides, crossfades, 24 bullets) | 60 s | 11 | 11 | 24/24 | 76/76 | 0.8/1.0 | 2.6 | 5.6 |
| screenrec (VS Code-like, 14 px mono text typed live, cursor, terminal, toast) | 60 s | 24 | 24 | 23/24 | 67/69 | 0.6/2.0 | 4.3 | 5.8 |
| mixed (screenrec + moving picture-in-picture video) | 60 s | 27 (+7 tiled) | 27 | 23/24 | 67/69 | 0.7/1.0 | 6.1 | 6.4 |
| talk (camera-like motion bg, lower-third captions, `say` speech track, mov_text subs) | 60 s | 22 | 22 | 9/9 | 28/28 | 0.0/0.0 | 4.8 | 6.7 |
| clock (burned-in running clock, 720p) | 20 s | 10 | 30 | 1/1 | 3/3 | 0.0/0.0 | 3.6 | 4.3 |
| motion (no text at all) | 30 s | 12 | 24 | - | - | - | 4.8 | 7.0 |

\*includes the one-time Vision model load (~1-2 s) on a short clip. Totals: **86/88 strings, 205/209 words.**
The only consistent miss is `if __name__ == '__main__':`. Vision reads the dunders as `_name_` / `main_`, so the
words `name` and `main` are still found. "motion" yields 5 short garbage segments (texture read as text), which is
harmless for search.

### Gate comparison (same videos, load 14-20): OCR calls per video
| video | none (every sample) | diff (any pixel change) | smart |
|---|---|---|---|
| titles / slideshow | 30 / 60 | 6 / 11 | 6 / 11 |
| screenrec / mixed | 60 / 60 | 60 / 60 (cursor blinks) | 24 / 27 |
| talk / clock / motion | 60 / 20 / 30 | 60 / 20 / 30 | 22 / 10 / 12 |
Recall was identical across gates (smart lost 1 word on screenrec). Smart needs 55-80 % fewer OCR calls on anything with motion.

### Rejected: ffmpeg scene detection (`select='gt(scene,X)'`), coverage = upper bound on recall
| selector | titles | slideshow | screenrec | mixed | talk |
|---|---|---|---|---|---|
| scene>0.4 / 0.3 / 0.1 | 5 fr, 5/6 | 1 fr, 4/24 | 1 fr, 0/24 | 1 fr, 0/24 | 1 fr, 0/9 |
| scene>0.02 | 6 fr, 6/6 | 1 fr, 4/24 | 1 fr, 0/24 | 1 fr, 0/24 | 23 fr, 9/9 |
| scene>0.1 OR gap>=5 s | 6 fr, 6/6 | 12 fr, 24/24 | 12 fr, 23/24 | 12 fr, 23/24 | 12 fr, 8/9 |
Crossfades and typing never cross a scene threshold, so pure scene detection misses whole slides and the whole screen recording.
With a max gap added it becomes fixed 5 s sampling with up to 5 s timestamp error, and it still misses text.

### Sampling interval (smart gate)
- 0.5 s: 15-39 OCR/min, no recall gain (slideshow got worse once, 23/24, from mid-fade readings).
- **1 s (default)**: as in the table above.
- 2 s: 7-18 OCR/min, same recall on slides/screenrec/talk, dt max 3.5 s. Reasonable for a "battery saver" mode.
- 4 s: loses strings (screenrec 21/24, talk 8/9). Too coarse for short-lived text.
- Keyframes-only on these x264 files (GOP 8.3-10 s): slideshow 20/24, screenrec 20/24, mixed 19/24, titles 5/6, with dt up to
  9 s. That is why `keyframe_gap()` now guards it.

### Decode cost, 60 s 1080p h264 at 8.5 Mb/s, fps=1 to rgb24 (load ~23)
| mode | CPU-s | wall s |
|---|---|---|
| VideoToolbox (as used) | 2.62 | 9.2 (GPU contended) |
| VideoToolbox, frames stay on GPU + `hwdownload,format=nv12` | 1.39 | 8.0 |
| software, auto threads | 14.8 | 3.9 |
| software `-threads 2` | 10.7 | 6.1 |
| software `-skip_frame noref -skip_loop_filter all` | 7.6 | 2.0 |
| software `-skip_frame nokey` (keyframes only) | 0.54 | 0.36 |
VideoToolbox costs about 1/6 of the CPU of software decode, so it is the right default for a background indexer. The
GPU-resident variant halves CPU again. It is not adopted yet because `format=nv12` would need p010 for 10-bit HEVC.

### Long videos
| file | mode | samples | OCR | strings / words | CPU | wall (load) | wall per video-min |
|---|---|---|---|---|---|---|---|
| 10 min talk 1080p | full VT decode, interval 1 | 600 | 202 (+50 tiled) | 9/9, 28/28 | 62.7 s | 206 s (24) | 20.6 s (load-inflated) |
| 10 min talk, `max_ocr=60` | same | 600 | 90 (+25 tiled), 349 skipped by budget | 9/9, 28/28 | 51.4 s | 193 s (32) | 19.3 s |
| 2 h slides 1080p | keyframes-only, interval 4 (old rule) | 1800 | 630, 360 skipped by budget | 20/24, 65/76 | 101 s | 196 s (20) | 1.6 s |
| 2 h slides 1080p | **full VT decode, interval 4 (new rule, gap 8.3 s)** | 1800 | 630, 540 skipped by budget | **24/24, 76/76** | 285 s | 820 s (5-12) | 6.8 s |

**Memory: found and fixed a real leak (pitfall 1).** Before the fix, the 10 min talk grew linearly from 390 MB to
2042 MB (about 3 MB per sample), and the 2 h full-decode run peaked at 2.86 GB. After the fix, the 10 min talk held
**245-295 MB (max 335 MB)** with identical recall: the 7-video bench is still 86/88 strings and 205/209 words.
Still recommended: run video OCR in a separate worker process, recycled every N files, so the server/UI process
stays small.

### Metadata / subtitles / poster / audio (load ~10-23)
- `probe()`: 90-210 ms per file under load (ffprobe JSON). It returns display width/height (rotation and SAR applied;
  the rotated test reports coded 720x1280, display 1280x720, rotation -90), codecs, fps, 10-bit/HDR flag, audio
  tracks, subtitle tracks (text vs bitmap), chapters, cover art, `com.apple.quicktime.creationdate`
  (local TZ) before `creation_time` (UTC), and ignores 1904/1970 zero dates. Location and device come from QuickTime
  tags. Never raises: `ok=False` plus `error` for garbage or missing files.
- Embedded **text subtitles** (mov_text in mp4, subrip in mkv; ass/webvtt are handled by the same path) come out as
  timestamped cues in 100-200 ms. This is free, exact search content; always index it. Sidecar `.srt/.vtt` files are
  picked up too. Bitmap subs (PGS/VobSub/DVB) are flagged and skipped.
- `poster_frame()`: seeks to min(10 % of duration, 30 s) with `-noaccurate_seek`, `thumbnail=24` picks a
  representative frame, 480 px JPEG of 6-30 KB, 130-330 ms (1.6 s for the 8.5 Mb/s 1080p file under load). It falls back
  to frame 0, and to cover art for audio files.
- `extract_audio_wav()`: 16 kHz mono s16le WAV (32 kB/s), 100-290 ms for 12-60 s clips. `audio_pcm_stream()` gives
  the same data on a pipe with no temp file, for the transcriber.

### Containers and codecs: video_text recall on 15 s clips, 3 strings each
mov(h264/aac), mkv(hevc/opus/srt), webm(vp9/opus), avi(mpeg4/mp3), gif, mp4(av1), rotated mp4, mp4(hevc 10-bit),
mov(prores), ts(mpeg2), wmv(wmv2), flv, 3gp, m4v: **all 14 at 3/3**. Audio-only m4a: probe ok, no poster, WAV ok.
Truncated/garbage mp4 and missing file: `probe` returns `ok=False`, `video_text` raises `VideoError`.

## Recommended defaults
`interval=1.0, max_samples=1800, max_ocr=600, max_side=1920, keyframes_after=1800, keyframe_gap_max=4,
gate="smart", correction=False, languages=[system primary, "en-US"], hwaccel=True, threads=2` (polite background).
- **Cap for very long videos:** at most 1800 samples (interval stretches past 30 min) and at most 630 OCR calls per
  file. Keyframes-only above 30 min only when keyframes are dense. A 2 h 1080p video costs **~1.7 CPU-min and
  ~3 min wall with dense keyframes, or ~4.7 CPU-min and ~14 min wall with a full hardware decode** (sparse GOP;
  decode dominates). That is acceptable for a background pass that shows progress and can be cancelled. Index subtitles and the audio transcript first; frame OCR is the slowest pass.
- Store each segment as a time-coded chunk (`t_start`, `t_end`, `text`) in the FTS table so a hit can seek the player.

## Pitfalls found
0. **Memory leak in the textbook pyobjc Vision pattern.** Creating a new `VNImageRequestHandler` per call keeps
   about one decoded copy of every image alive until the calling *thread* exits, even inside
   `objc.autorelease_pool()`. RSS growth per call, 1080p, same frame 90x:
   | input | growth |
   |---|---|
   | rgb24 CGImage | +15 MB |
   | rgbx32 CGImage | +20 MB |
   | `initWithURL` PNG/JPEG (`ocr_file`) | +3 MB (41 to 897 MB over 240 calls) |
   | gray8 CGImage | flat |
   | CIImage wrapper | flat |
   | VNSequenceRequestHandler | flat |
   A thread that exits frees it (1528 to 311 MB). `gc.collect()`, sleeping and spinning the NSRunLoop do not.
   It hides under heavy CPU load: one early run looked flat at 412 ms/call. **Fix (in `vision_ocr.py`):** reuse one
   `VNSequenceRequestHandler` per thread (`performRequests_onCGImage_error_` / `performRequests_onImageURL_error_`).
   After the fix: rgb24 224 MB after 90 calls, rgbx 286 MB, `ocr_file` 126-187 MB over 240 calls, same speed
   (60-90 ms/call at 1080p when the machine is quiet). **The image-OCR spike and the app must use this helper, not
   per-call handlers.**
1. **Vision returns zero lines for a whole frame that plainly has text.** It is deterministic for that frame, returns
   in about 60 ms, and was seen with a busy picture-in-picture inset. The fix is in `video_text`: retry as 2x2 tiles
   (`ocr_tiled`) when text was present a moment ago or the detector sees >= 2 boxes. This fired 7 times on mixed and
   50 times on the 10 min talk.
2. With language correction off, blurry Latin text is sometimes read as Cyrillic look-alikes (`COLПTS`). When the OCR
   languages are Latin-only, lines that are mostly non-Latin are dropped.
3. `NSLocale.preferredLanguages()` in a plain Python process listed 35 languages. Passing all of them (with CJK)
   switches Vision to a slower multi-script model, so only the first plus en-US is used. Make it a setting.
4. Build a new `VNRecognizeTextRequest` per call and wrap each call in `objc.autorelease_pool()`. Hand Vision raw
   pixels through `CGImageCreate`; encoding PNGs costs more than the gate.
5. Text detection must see at least ~half-resolution 1080p. At 1280 px wide it finds nothing in 14 px screen text.
   OCR frames below 1280 px lose small text, hence `max_side=1920`.
6. AV1 with `-hwaccel videotoolbox` fails on M1, and keyframes-only loses content on sparse-GOP encodes (both handled).
7. x264's default GOP (250 frames) puts no keyframe at crossfade slide changes, so keyframe-based sampling is unreliable.

## Not covered / for other spikes
- **Browser app (GitHub Pages) was not measured here.** The gate and tracker logic is plain array math and ports to a
  Web Worker, fed by `<video>` seek + `OffscreenCanvas`/`WebCodecs`. OCR would have to be a WASM engine (for example
  tesseract) and would be far slower than Vision, so the browser version should probably sample at 2-5 s and index
  embedded subtitles first. That needs its own measurement.
- Bitmap subtitle OCR (PGS/VobSub) and HDR tone-mapping before OCR were not tested.
- Optional, not adopted: piping `format=gray` frames (1/3 of the bytes) works with Vision (a gray8 CGImage was also
  leak-free, 67 ms/call). Recall was not re-benchmarked in gray, and colored text on a background of similar
  luminance could suffer, so frames stay RGB.
- Concurrency (several videos at once) was not benchmarked. Use one video worker at a time with ffmpeg `-threads 2`.
