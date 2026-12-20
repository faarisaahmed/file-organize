# V2 web-power: browser models and capabilities research

Task: measure how to make the browser app much more powerful within the privacy and GitHub Pages constraints
(photo understanding with a redistributable model, search by meaning, better speech, WebGPU, OCR, cheap media
wins). No product code changes. Report: `docs/v2-audit/web-power.md`.

## Status

- [x] Harness: transformers.js 4.3.2 Node build on **onnxruntime-web 1.31.0-dev WASM** (the app's exact runtime)
      in Node 24 (`onnxruntime-node` is answered with `onnxruntime-web`; the native binding needs macOS 14).
      Scripts live in the session scratchpad, not in the repo.
- [x] Speech: whisper tiny.en/base.en/base/small.en, distil-small.en, moonshine tiny/base on LibriSpeech
      (73 utterances, 481 s) + the lecture fixture; precision variants.
- [x] Capability probe added to `tests/e2e/screenshots.mjs` (probe.json in the screenshots artifact).
- [x] Photos: CLIP B/32 (OpenAI, LAION), TinyCLIP 8M/39M/40M, SigLIP base on Flickr 1k text-to-image retrieval.
- [x] Text: potion, MiniLM, bge/gte/arctic/mxbai, multilingual-e5 on the spike set + SciFact; vector search timing.
- [x] CI probe ran (run 50670385783): WebGPU Apple adapter + shader-f16 in page and worker, JSPI yes, .mov plays in Chrome 159 despite canPlayType('video/quicktime') = ''.
- [x] Report written and pushed: docs/v2-audit/web-power.md.

## Next (not done here)

- CI perf job: WebGPU vs WASM for the recommended models + a personal-library photo check (TinyCLIP-39M vs SigLIP).

## Notes

- Timings share this Mac with other agents' jobs; each result records the load average. Re-run anything that matters.
