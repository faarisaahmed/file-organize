// Video benchmark driver:  node tools/run-video.mjs [chrome|chromium|webkit|firefox] [matrix|quick]
// NOTE: Playwright's bundled Chromium has no H.264/HEVC/AAC decoders - use `chrome` (installed Google Chrome)
// for anything that represents what users run.
import fs from 'node:fs';
import { open } from './harness.mjs';
const browserName = process.argv[2] || 'chrome';
const mode = process.argv[3] || 'full';
const h = await open(browserName);
const { page } = h;
await page.goto(h.base + 'demos/video.html'); await page.waitForFunction('window.ready', null, { timeout: 60000 });
const call = (fn, ...a) => page.evaluate(([fn, a]) => window.api[fn](...a), [fn, a]);
const safe = async (label, p) => { try { const r = await p(); console.log(label, JSON.stringify(r)); return r; } catch (e) { console.log(label, 'ERROR', e.message.split('\n')[0].slice(0, 300)); return { error: e.message.split('\n')[0].slice(0, 300) }; } };
const out = { browser: browserName, env: await call('env') };
console.log(JSON.stringify(out.env));

const files = fs.readdirSync(new URL('../site/fixtures/video/codecs/', import.meta.url)).sort();
out.codecMatrix = await call('codecMatrix', files);
for (const [f, r] of Object.entries(out.codecMatrix)) console.log(`  ${f.padEnd(22)} canPlayType=${r.canPlayType.padEnd(9)} <video>: ${r.videoElement.padEnd(48)} webcodecs: ${r.webcodecs}`);

if (mode !== 'matrix') {
  out.extract = [];
  for (const name of ['slides.mp4', 'screen.mp4']) for (const method of ['webcodecs', 'seek', 'playback'])
    out.extract.push(await safe(`  extract ${name} ${method}`, () => call('extract', name, method, 1)));
  out.extract.push(await safe('  extract slides.mp4 webcodecs every 0.25 s', () => call('extract', 'slides.mp4', 'webcodecs', 0.25)));
  out.worker = await safe('  webcodecs inside a worker', () => call('extractInWorker', 'slides.mp4', 1));
  out.poster = await safe('  poster', () => call('poster', 'slides.mp4'));
  out.pipeline = [];
  const runs = mode === 'quick' ? [['slides.mp4', { ocr: 'tess' }], ['screen.mp4', { ocr: 'tess' }]] : [
    ['slides.mp4', { ocr: 'tess' }], ['slides.mp4', { ocr: 'tess', skip: false }], ['slides.mp4', { ocr: 'tess', method: 'seek' }], ['slides.mp4', { ocr: 'pp' }],
    ['screen.mp4', { ocr: 'tess' }], ['screen.mp4', { ocr: 'tess', skip: false }], ['screen.mp4', { ocr: 'tess', maxGap: 2 }], ['screen.mp4', { ocr: 'pp' }],
  ];
  for (const [name, o] of runs) out.pipeline.push(await safe(`  pipeline ${name} ${JSON.stringify(o)}\n   `, () => call('pipeline', name, o)));
  out.rssMB = await h.rendererRssMB();
  if (mode === 'full') out.ffmpeg = await safe('  ffmpeg.wasm slides.mp4 fps=1', () => call('ffmpeg', 'slides.mp4'));
}
out.cspViolations = await page.evaluate(() => api.violations);
out.network = h.networkSummary();
console.log('CSP violations:', out.cspViolations, 'network:', JSON.stringify(out.network));
fs.writeFileSync(new URL(`../results/video-${browserName}-${mode}.json`, import.meta.url), JSON.stringify(out, null, 1));
await h.close();
