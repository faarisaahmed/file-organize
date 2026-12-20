// Long-file behaviour (11 min 45 s clip, 11 sections read by 11 different voices).
// Checks: progress events, main-thread responsiveness, memory, soft cancellation latency,
// and whether sections are dropped or duplicated by the chunking strategy.
//   node scripts/bench-long.mjs [chromium] [--model onnx-community/whisper-tiny.en] [--modes sequential,builtin,cancel]
import { startServer } from './serve.mjs';
import { launch, recordRequests, procSampler, loadavg } from './lib.mjs';
import { appendFileSync } from 'node:fs';

const kind = process.argv[2]?.startsWith('--') ? 'chromium' : (process.argv[2] || 'chromium');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const model = arg('--model', 'onnx-community/whisper-tiny.en');
const modes = arg('--modes', 'sequential,builtin,cancel').split(',');
const dtype = arg('--dtype', 'q8');

const srv = await startServer();
const browser = await launch(kind);
for (const mode of modes) {
  const ctx = await browser.newContext();
  const rec = recordRequests(ctx, srv.origin);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  try {
    await page.goto(srv.url + 'bench.html');
    await page.waitForFunction(() => !!window.bench);
    const ps = await procSampler(browser);
    const cfg = { model, dtype, media: 'media/long11.m4a', mode: mode === 'cancel' ? 'sequential' : mode, cancelAfterMs: mode === 'cancel' ? 20000 : 0 };
    const r = await page.evaluate((c) => bench.run(c), cfg);
    const proc = await ps.stop();
    // section bookkeeping: each voice starts with "This is section number N."
    const text = r.text.toLowerCase();
    const sectionsFound = [];
    const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'];
    for (let n = 1; n <= 11; n++) {
      const re = new RegExp(`section (number )?(${n}|${words[n - 1]})\\b`, 'g');
      sectionsFound.push((text.match(re) || []).length);
    }
    const giraffes = (text.match(/giraffe/g) || []).length; // once per section in the reference -> 11
    const row = {
      browser: kind, model, dtype, mode, audioSec: r.audioSec, decodeMs: r.decodeMs, loadMs: r.loadMs, transcribeMs: r.transcribeMs, xRealtime: r.xRealtime,
      ...proc, maxMainThreadStallMs: r.maxMainThreadStallMs, progressEvents: r.progressEvents, firstProgressMs: r.firstProgressMs,
      cancelled: r.cancelled, cancelLatencyMs: r.cancelLatencyMs, segments: r.segments.length, lastSegmentEnd: r.segments.at(-1)?.end,
      sectionMentions: sectionsFound, giraffeCount: giraffes, loadavg: loadavg(), thirdPartyRequests: rec.thirdParty().length,
    };
    appendFileSync(`results/long-${kind}.jsonl`, JSON.stringify({ ...row, text: r.text, segs: r.segments }) + '\n');
    console.log(JSON.stringify(row));
  } catch (e) {
    console.log('FAILED', mode, String(e.message).slice(0, 500));
  }
  await ctx.close();
}
await browser.close(); await srv.close();
