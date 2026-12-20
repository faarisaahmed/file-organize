// whisper.cpp WASM (@transcribe/shout 1.0.7) benchmark. Needs cross-origin isolation -> wcpp.html uses sw.js.
//   node scripts/bench-wcpp.mjs [chromium] [media] [--no-coi-only]
import { startServer } from './serve.mjs';
import { launch, recordRequests, procSampler, loadavg, wer, keywordHits } from './lib.mjs';
import { appendFileSync } from 'node:fs';
const kind = process.argv[2] || 'chromium', media = process.argv[3] || 'media/speech60.wav';
const srv = await startServer();
const browser = await launch(kind);
// 0. without isolation it must fail: document how
{
  const ctx = await browser.newContext({ serviceWorkers: 'block' }); const page = await ctx.newPage();
  await page.goto(srv.url + 'wcpp.html'); await page.waitForFunction(() => !!window.wcpp);
  const r = await page.evaluate(() => Promise.race([wcpp.run({ model: 'models/ggml/ggml-tiny.en-q5_1.bin', media: 'media/speech60.wav', threads: 1 }).then(() => 'worked'), new Promise((r) => setTimeout(() => r('hung for 20 s'), 20000))]).catch((e) => 'error: ' + String(e.message || e).slice(0, 200)));
  console.log('without cross-origin isolation ->', r); await ctx.close();
}
if (process.argv.includes('--no-coi-only')) { await browser.close(); await srv.close(); process.exit(0); }
for (const [model, threads] of [['tiny.en-q5_1', 1], ['tiny.en-q5_1', 4], ['tiny.en-q5_1', 8], ['base.en-q5_1', 4], ['small.en-q5_1', 4]]) {
  const ctx = await browser.newContext(); const rec = recordRequests(ctx, srv.origin); const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  try {
    await page.goto(srv.url + 'wcpp.html');
    await page.waitForFunction(() => self.crossOriginIsolated === true && !!window.wcpp, null, { timeout: 30000 });
    const ps = await procSampler(browser);
    const r = await page.evaluate((c) => wcpp.run(c), { model: `models/ggml/ggml-${model}.bin`, media, threads });
    const proc = await ps.stop();
    const audioSec = r.segments.at(-1)?.end ?? 58;
    const row = { engine: 'whisper.cpp-wasm', browser: kind, model, threads, loadMs: r.loadMs, transcribeMs: r.transcribeMs, xRealtime: +(58.04 / (r.transcribeMs / 1000)).toFixed(1), ...proc,
      maxMainThreadStallMs: r.maxMainThreadStallMs, progressEvents: r.progressEvents, segments: r.segments.length, wer: wer(r.text), kw: keywordHits(r.text), loadavg: loadavg(), thirdPartyRequests: rec.thirdParty().length, text: r.text, segs: r.segments };
    appendFileSync(`results/wcpp-${kind}.jsonl`, JSON.stringify(row) + '\n');
    const { text, segs, ...short } = row; console.log(JSON.stringify(short));
  } catch (e) { console.log('FAILED', model, threads, String(e.message).slice(0, 400)); }
  await ctx.close();
}
await browser.close(); await srv.close();
