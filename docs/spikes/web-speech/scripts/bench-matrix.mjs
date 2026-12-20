// Benchmarks a list of {model,dtype,device,threads,ort} configs on the 58 s clip.
// For every config: fresh browser context (cold cache) -> full run; then a warm model load.
//   node scripts/bench-matrix.mjs <browser> <name> [--coi] [--media media/speech60.wav] [--only substr]
// --coi loads bench-coi.html, which registers the header-injecting service worker (threads available).
import { startServer } from './serve.mjs';
import { launch, recordRequests, procSampler, loadavg, wer, keywordHits } from './lib.mjs';
import { appendFileSync, mkdirSync } from 'node:fs';

const [, , kind = 'chromium', name = 'st'] = process.argv;
const coi = process.argv.includes('--coi');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const media = arg('--media', 'media/speech60.wav'), only = arg('--only', '');
const W = 'onnx-community/whisper-';
const MIX = { encoder_model: 'fp32', decoder_model_merged: 'q8' }; // fp32 encoder + int8 decoder
const SETS = {
  // single-threaded (what plain GitHub Pages gives you)
  st: [
    { model: W + 'tiny.en' }, { model: W + 'tiny.en', ort: 'plain' }, { model: W + 'tiny.en', ort: 'jspi' },
    { model: W + 'base.en' }, { model: W + 'base', language: 'en' }, { model: W + 'tiny', language: 'en' },
    { model: 'distil-whisper/distil-small.en' }, { model: W + 'small.en' }, { model: 'onnx-community/moonshine-base-ONNX' },
    // is an fp32 encoder faster than the int8 one on single-threaded WASM?
    { model: W + 'tiny.en', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' } }, { model: W + 'base.en', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' } },
  ],
  // the decision-relevant single-threaded subset, re-run when the machine was quieter
  core: [
    { model: W + 'tiny.en' }, { model: W + 'tiny.en', ort: 'jspi' }, { model: W + 'tiny.en', ort: 'plain' },
    { model: W + 'tiny.en', dtype: MIX }, { model: W + 'base.en' }, { model: W + 'base.en', dtype: MIX },
  ],
  // cross-browser smoke: the default config only (JSPI does not exist in Firefox/Safari)
  xb: [{ model: W + 'tiny.en' }, { model: W + 'base.en' }],
  // multi-threaded (needs cross-origin isolation)
  mt: [
    { model: W + 'tiny.en', threads: 1 }, { model: W + 'tiny.en', threads: 4 },
    { model: W + 'tiny.en', dtype: MIX, threads: 1 }, { model: W + 'tiny.en', dtype: MIX, threads: 2 }, { model: W + 'tiny.en', dtype: MIX, threads: 4 }, { model: W + 'tiny.en', dtype: MIX, threads: 8 },
    { model: W + 'base.en', threads: 4 }, { model: W + 'base.en', dtype: MIX, threads: 2 }, { model: W + 'base.en', dtype: MIX, threads: 4 },
    { model: 'distil-whisper/distil-small.en', threads: 4 }, { model: W + 'small.en', threads: 4 },
  ],
  // WebGPU (headless Chromium needs --enable-unsafe-webgpu --use-angle=metal; real Chrome has it by default)
  gpu: [
    { model: W + 'tiny.en' },                                                                               // WASM baseline in the same browser
    { model: W + 'tiny.en', device: 'webgpu', dtype: 'fp16' },                                               // everything on GPU, half floats
    { model: W + 'tiny.en', device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } },
    { model: W + 'tiny.en', device: { encoder_model: 'webgpu', decoder_model_merged: 'wasm' }, dtype: { encoder_model: 'fp16', decoder_model_merged: 'q8' } }, // hybrid
    { model: W + 'tiny.en', device: { encoder_model: 'webgpu', decoder_model_merged: 'wasm' }, dtype: MIX },
    { model: W + 'base.en' },
    { model: W + 'base.en', device: { encoder_model: 'webgpu', decoder_model_merged: 'wasm' }, dtype: { encoder_model: 'fp16', decoder_model_merged: 'q8' } },
    { model: W + 'base.en', device: { encoder_model: 'webgpu', decoder_model_merged: 'wasm' }, dtype: MIX },
  ],
};
mkdirSync('results', { recursive: true });
const out = `results/matrix-${kind}-${name}${coi ? '-coi' : ''}.jsonl`;
const srv = await startServer();
const browser = await launch(kind, { args: name === 'gpu' ? ['--enable-unsafe-webgpu', '--enable-gpu', '--use-angle=metal'] : [] });
for (const cfg of SETS[name].filter((c) => JSON.stringify(c).includes(only))) {
  const ctx = await browser.newContext();
  const rec = recordRequests(ctx, srv.origin);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  try {
    await page.goto(srv.url + (coi ? 'bench-coi.html' : 'bench.html'));
    if (coi) await page.waitForFunction(() => self.crossOriginIsolated === true && !!window.bench, null, { timeout: 30000 });
    else await page.waitForFunction(() => !!window.bench);
    const ps = await procSampler(browser);
    const r = await page.evaluate((c) => bench.run(c), { ...cfg, media });
    const proc = await ps.stop();
    const warm = await page.evaluate((c) => bench.loadOnly(c), cfg);
    const row = {
      browser: kind, ...cfg, threads: r.threads, coi: r.crossOriginIsolated, audioSec: r.audioSec,
      downloadMb: +(r.downloadedBytes / 1e6).toFixed(1), coldLoadMs: r.loadMs, warmLoadMs: warm.loadMs, transcribeMs: r.transcribeMs,
      xRealtime: r.xRealtime, ...proc, cpuXRealtime: proc.cpuSec ? +(r.audioSec / proc.cpuSec).toFixed(1) : null, maxMainThreadStallMs: r.maxMainThreadStallMs,
      segments: r.segments.length, wer: wer(r.text), kw: keywordHits(r.text), loadavg: loadavg(), thirdPartyRequests: rec.thirdParty().length, requests: rec.all.length, text: r.text,
      segs: r.segments,
    };
    appendFileSync(out, JSON.stringify(row) + '\n');
    const { text, segs, ...short } = row;
    console.log(JSON.stringify(short));
  } catch (e) {
    console.log('FAILED', JSON.stringify(cfg), String(e.message).slice(0, 600));
    appendFileSync(out, JSON.stringify({ browser: kind, ...cfg, error: String(e.message).slice(0, 600) }) + '\n');
  }
  await ctx.close();
}
await browser.close(); await srv.close();
