// Image-decoding breadth driver (part 4):  node tools/run-decode.mjs [chromium|chrome|webkit|firefox]
// For each fixture: native createImageBitmap path, then the forced WASM/JS fallback path; once without and once with
// cross-origin isolation (libraw-wasm needs it). Writes results/decode-<browser>.json and a screenshot of the thumbnails.
import fs from 'node:fs';
import { open } from './harness.mjs';
const browserName = process.argv[2] || 'chromium';
const files = fs.readdirSync(new URL('../site/fixtures/formats/', import.meta.url)).filter(f => f !== 'truth.json').sort();
const out = { browser: browserName, runs: {} };
for (const coi of [false, true]) {
  const h = await open(browserName); const { page } = h;
  await page.goto(h.base + 'demos/decode.html' + (coi ? '?coi=1' : ''));
  // function predicates, not strings: string predicates are eval()ed and the page CSP forbids eval
  if (coi) await page.waitForFunction(() => window.ready && self.crossOriginIsolated, null, { timeout: 30000 }).catch(() => {});
  await page.waitForFunction(() => window.ready, null, { timeout: 30000 });
  const env = await page.evaluate(() => window.api.env());
  const key = coi ? 'isolated' : 'plain'; out.runs[key] = { env, files: {} };
  console.log(`\n== ${browserName} ${key}`, JSON.stringify(env));
  for (const f of files) for (const forceFallback of [false, true]) {
    if (forceFallback && !/\.(heic|tif|avif)$/.test(f)) continue;     // fallback decoders exist only for these (+RAW, which is always fallback)
    const label = f + (forceFallback ? ' [fallback]' : '');
    let r; try { r = await page.evaluate(([f, o]) => window.api.run(f, o), [f, { forceFallback }]); } catch (e) { r = { error: e.message.split('\n')[0].slice(0, 200) }; }
    out.runs[key].files[label] = r;
    const ex = r.exif ? ` exif date=${r.exif.date} cam=${r.exif.make}/${r.exif.model} gps=${r.exif.lat?.toFixed?.(4)},${r.exif.lon?.toFixed?.(4)} orient=${r.exif.orientation}` : '';
    console.log(`  ${label.padEnd(26)} ${r.error ? 'ERROR ' + r.error : `${r.decoder} ${r.width}x${r.height} decode ${r.ms?.decode ?? '-'} ms, thumb ${r.ms?.thumb ?? '-'} ms (${r.thumbType} ${r.thumbBytes} B), exif ${r.ms?.exif ?? '-'} ms, total ${r.totalMs} ms` + (r.nativeError ? ` [native failed: ${r.nativeError}]` : '') + ex}`);
  }
  out.runs[key].rssMB = await h.rendererRssMB();
  out.runs[key].cspViolations = await page.evaluate(() => window.api.violations);
  out.runs[key].network = h.networkSummary();
  console.log('  CSP violations:', out.runs[key].cspViolations, 'network:', JSON.stringify(out.runs[key].network), 'rss', out.runs[key].rssMB);
  if (coi) await page.screenshot({ path: new URL(`../results/decode-${browserName}.png`, import.meta.url).pathname, fullPage: true });
  await h.close();
}
fs.writeFileSync(new URL(`../results/decode-${browserName}.json`, import.meta.url), JSON.stringify(out, null, 1));
