// Format matrix: which containers/codecs can each browser turn into 16 kHz mono PCM, and how?
//   node scripts/test-decode.mjs chromium|chrome|firefox|webkit
// "chromium" is Playwright's open-source build (NO AAC / H.264 licences) — "chrome" is the real Google Chrome.
import { startServer } from './serve.mjs';
import { launch } from './lib.mjs';
import { writeFileSync } from 'node:fs';
const kind = process.argv[2] || 'chromium';
const FILES = ['speech60.wav', 'speech60.mp3', 'speech60.m4a', 'speech60.flac', 'speech60.ogg', 'speech60.opus', 'speech60.mp4', 'speech60.mov', 'speech60.webm', 'noaudio.mp4', 'long11.m4a'];
const srv = await startServer();
const browser = await launch(kind);
let ctx = null, page = null, env = null;
const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' timeout')), ms))]);
async function fresh() { // a decoder crash kills (or hangs) the page in WebKit, so be ready to start over in a new context
  if (ctx) within(ctx.close(), 3000, 'close').catch(() => {});
  ctx = await browser.newContext(); page = await ctx.newPage();
  page.on('crash', () => console.log('   [page crashed]'));
  await page.goto(srv.url + 'bench.html'); await page.waitForFunction(() => !!window.bench);
  env ??= await page.evaluate(() => bench.env());
}
await fresh();
console.log(kind, browser.version(), 'AudioDecoder:', env.audioDecoder);
const rows = [];
const HOWS = process.argv.includes('--auto') ? ['auto'] : ['webaudio', 'mediabunny']; // --auto = decodeTo16kMono() (the shipped fallback order)
for (const f of FILES) for (const how of HOWS) {
  if (kind !== 'chromium' && kind !== 'chrome' && f === 'long11.m4a' && how === 'mediabunny' && !process.argv.includes('--long')) continue;
  let r;
  try { r = await within(page.evaluate((a) => bench.decode(a), { media: 'media/' + f, how }), 60000, 'decode 60 s'); }
  catch (e) { r = { ok: false, error: 'PAGE CRASHED OR HUNG / ' + String(e.message).split('\n')[0].slice(0, 80) }; await fresh(); }
  rows.push({ browser: kind, file: f, how, ...r });
  console.log(f.padEnd(14), how.padEnd(11), r.ok ? `OK  ${String(r.ms).padStart(5)} ms  ${r.sec}s rms=${r.rms}${r.info ? '  codec=' + r.info.codec : ''}` : `FAIL ${r.error}`);
}
writeFileSync(`results/decode-${process.argv.includes('--auto') ? 'auto-' : ''}${kind}.json`, JSON.stringify({ version: browser.version(), env, rows }, null, 1));
await browser.close(); await srv.close();
