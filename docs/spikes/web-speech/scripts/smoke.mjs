// End-to-end check + same-origin proof: tiny.en q8, single thread, 58 s clip, no special headers, sub-path.
// Prints every request the static server saw and every request Playwright saw (page, worker, SW).
//   node scripts/smoke.mjs [chromium|webkit|firefox] [model] [ort: default|plain|asyncify|jspi]
import { startServer } from './serve.mjs';
import { launch, recordRequests, loadavg, wer, keywordHits } from './lib.mjs';
const srv = await startServer({ onRequest: (r) => console.log('[server]', r.method, r.path, r.status, r.bytes) });
const browser = await launch(process.argv[2] || 'chromium');
const ctx = await browser.newContext();
const rec = recordRequests(ctx, srv.origin);
const page = await ctx.newPage();
page.on('console', (m) => console.log('[page]', m.text().slice(0, 300)));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(srv.url + 'bench.html');
console.log(await page.evaluate(() => bench.env()));
const r = await page.evaluate((cfg) => bench.run(cfg), { model: process.argv[3] || 'onnx-community/whisper-tiny.en', media: 'media/speech60.wav', ort: (process.argv[4] && process.argv[4] !== 'default') ? process.argv[4] : null }); // null -> worker picks (plain on CPU)
console.log({ ...r, segments: r.segments.length, wer: wer(r.text), kw: keywordHits(r.text), load: loadavg() });
console.log(r.segments.slice(0, 4));
console.log(rec.summary());
console.log(rec.all.map((r) => `${r.type.padEnd(8)} ${r.url}`).join('\n'));
await browser.close(); await srv.close();
