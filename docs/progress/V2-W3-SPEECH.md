# V2 W3-SPEECH: Moonshine base + Silero VAD as the default English speech helper

Brief: docs/V2-PLAN.md §5.1, §5.3, §5.4, §11.1 (amendments for wave 3), §11.4 W3-SPEECH.

## Done
- `ml/vad.js`: Silero VAD v5 (64 samples of context, 2x1x128 state) and a streaming segmenter: threshold 0.5 (released at 0.35),
  min speech 250 ms, min silence 300 ms, 200 ms padding, padded segments under 300 ms apart joined (never past 25 s), speech over
  25 s cut at its least speech-like frame. The silence gate stays: after 0.5 s under the old peak limit the model is not run.
- `ml/moonshine.js`: fp16 encoder, q8 decoder, one VAD segment at a time, token limit per second of audio. `speechRoute()` picks
  the model: Moonshine + VAD, else whisper-base, else whisper-tiny.en.
- Times inside long segments (`timeSentences`): people who talk without a 0.3 s pause give 25 s segments, too coarse for "Said at".
  The text is cut into sentences and each one ends at a real pause near where its share of the letters says. Against known
  sentence starts (two voices, 42 s without long pauses) the starts we give were within 0.8 s.
- `ml/whisper.js`: whisper-base with the fp16 encoder. transformers.js 4.3.2 decodes a multilingual Whisper as English unless it is
  told the language, so the "many languages" helper wrote every language down as English. The language is now asked from the model.
- `ml/audio.js`: resampling in pieces no longer drifts (about 0.5 s per hour before).
- `ml/speech-worker.js`: with Moonshine and whisper-base both installed, whisper-base names the language of the first ~6 s of
  speech and takes over when it is at least 50 % sure that it is not English.
- Switch-over, one commit (ce558f6): stage roles, `bundle` of whisper-tiny.en off, whisper-base q8 encoder removed, `client.js`
  (`ensureSpeech`), `leader.js` MODEL_SUBSTITUTES, ids in the specs, network audit, perf and e2e. The browser now runs the lecture
  row as written ("coastal erosion"); its perEngine override is gone.

- Continue round (3863a45, 5afbdb0):
  - A file that waited for `silero-vad` (Moonshine there, its VAD not) stayed blocked when whisper-base was installed instead. Now it is
    read (`MODEL_SUBSTITUTES`; test in `core-fixes.spec`).
  - Update specs over the whole engine and the real app (`speech.spec`, "speech helpers installed before Moonshine"): with only
    whisper-tiny.en it stays listed and ready, reads new recordings and nothing is fetched; with only the old whisper-base (q8 encoder)
    new recordings wait, the download is offered, nothing fails, old transcripts stay, and whisper-base then fetches one file only.
  - The real whisper-base next to Moonshine on a Spanish recording (LibriVox, public domain, `tests/web/ml/fixtures/speech`).

## Measured (Node, the app's ORT WASM build, 1 thread; numbers and spellings such as "42,000" and "flower pot" count as right)
| Recording | Moonshine WER | whisper-tiny.en WER | Moonshine + VAD time | whisper-tiny.en time |
|---|---|---|---|---|
| Lecture part 2 (57 s; CI's fixture and this Mac's) | 0 % | 0 % | 1.7-2.9 s | 6.5-8.9 s |
| Kitchen memo (13 s) | 0 % | 0 % | 1.9 s | 3.1 s |
| New Recording 12, as Chrome decodes it (3 s) | 0 % | 0 % | 1.0 s | 2.6 s |
| Talk, Samantha (40 s without long pauses) | 0 % | 0 % | 12.5 s | 12.4 s |
| Talk, Daniel (43 s without long pauses) | 1.6 % | 0.8 % | 13.1 s | 15.2 s |

- The lecture's WER is 0 % for both in CI's browser too (printed by `speech.spec.mjs`). These clean voices hardly tell the two
  apart; the audit's 73 LibriSpeech recordings do (7.6 % against 11.7 %).
- Silence, pink noise, a sine-tone song and a synthetic chord: Moonshine writes nothing. whisper-tiny.en wrote "A" for the song,
  "." for the noise and "I'm not sure if I'm going to do it." for the chord. Real music with singing was not tried.
- Language detection with whisper-base: Spanish, German, French and English samples all right in Node (96 % sure or more). In CI's
  browser the Spanish recording gives `es` at 7.4 % WER; Moonshine alone writes an invented English sentence for it.
- Every segment gets 0.2 s of silence on both sides. A recording that begins with its first word came back as "blue Drora" in
  Chrome (6 of 16 slightly changed copies here); with the silence 0 of 16, and a word lost at a 25 s cut came back.

## Good to know
- Transcripts made before stay as they are until the file is read again.
- With whisper-base installed next to Moonshine both are in the speech worker's memory.
- whisper-base needs the fp16 encoder since W1-INFRA; who installed it before that is offered the missing 41 MB. The old q8 encoder
  (23 MB) stays in the model cache: nothing removes files the catalogue no longer names (`ml/models.js`).
- Open, not in this package's files: the speech row in Activity (`ui/views/activity.js`) downloads only the model it names. Its button
  fetches moonshine-base without silero-vad, so the row then asks for a second, small download. Welcome and Helpers fetch both.

## Edits past the amendment's wording
- `leader.js`: also the one use of MODEL_SUBSTITUTES in `declaredModels()`. With it, the legacy whisper-tiny.en became an offered one.
- `LICENSES/THIRD_PARTY.md`: regenerated by `tools/vendor.mjs` (the removed encoder file); `vendor --check` fails without it.

## CI
- Run 51134883319 (3dffe6d, Linux, fixtures of run 51133253166: made by this `make_fixtures.py`, no perEngine override for the lecture): lint,
  unit-js, build, network-audit, web and web-e2e green. web-e2e: 98 of 98 rows in each of the three modes, 0 outside requests, "coastal erosion"
  found at 0:00. All 22 `speech.spec` tests pass on the first try. `web` has 2 flaky tests of other packages (`lifecycle`, `live-settings`).
- mac-e2e, which makes its own fixtures: green after ce558f6 in runs 51113741641 (d6777dd) and 51113415266 (2518a0b), 100 passed each.
- unit-py has not finished in CI after ce558f6 (no Mac runner was free). The same command on this Mac: 1523 passed, 6 skipped.
- An Intel runner cannot make the fixtures: Homebrew has no ffmpeg bottle for it and the build passes the 15 minutes. Run 51133253166 used a
  temporary branch (deleted) with a prebuilt ffmpeg. Its artifact lasts 3 days.
- The site is not deployed by a push: people get this with the next run of the Pages workflow.
