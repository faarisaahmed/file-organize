// vendor.mjs - DEV-TIME ONLY.  Copies / bundles third-party libraries into site/vendor so the deployed site is 100% same-origin.
//   node tools/vendor.mjs            (after `npm install`)
// Nothing here runs in the browser.  The app's own code is NOT bundled; only dependencies are, each into ONE ES module
// (esbuild --bundle --format=esm --minify), so app code imports e.g. '../../vendor/fflate.js' with a plain relative URL.
// Prints a size table (raw / gzip) and writes site/vendor/SIZES.json.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NM = path.join(ROOT, 'node_modules');
const V = path.join(ROOT, 'site/vendor');
fs.rmSync(V, { recursive: true, force: true });
fs.mkdirSync(V, { recursive: true });
const ver = (p) => JSON.parse(fs.readFileSync(path.join(NM, p, 'package.json'), 'utf8')).version;
const cp = (from, to) => { fs.mkdirSync(path.dirname(path.join(V, to)), { recursive: true }); fs.cpSync(path.join(NM, from), path.join(V, to), { recursive: true }); };

/** bundle `entry code` into site/vendor/<out> as a single minified ES module */
async function bundle(out, code, extra = {}) {
  await build({
    stdin: { contents: code, resolveDir: ROOT, loader: 'js' }, outfile: path.join(V, out), bundle: true, format: 'esm', minify: true,
    platform: 'browser', target: 'es2022', legalComments: 'none', logLevel: 'warning', ...extra,
  });
}

// --- required set ------------------------------------------------------------------------------------------------------
// pdf.js: prebuilt ESM, copied as-is (already minified).  cMaps + standard fonts + wasm decoders + ICC are fetched at runtime
// from the URLs we pass to getDocument(), so they must be deployed too.  quickjs-eval (PDF scripting sandbox) is NOT needed.
// LEGACY build on purpose: the modern 6.x build calls Map.prototype.getOrInsertComputed / Math.sumPrecise / Uint8Array.fromBase64,
// which Chromium 143, Firefox 144 and Safari 26.0 do not all have (measured: text extraction worked, rendering threw).
cp('pdfjs-dist/legacy/build/pdf.min.mjs', 'pdfjs/pdf.min.mjs');
cp('pdfjs-dist/legacy/build/pdf.worker.min.mjs', 'pdfjs/pdf.worker.min.mjs');
cp('pdfjs-dist/cmaps', 'pdfjs/cmaps');
cp('pdfjs-dist/standard_fonts', 'pdfjs/standard_fonts');
cp('pdfjs-dist/iccs', 'pdfjs/iccs');
for (const f of fs.readdirSync(path.join(NM, 'pdfjs-dist/wasm'))) if (!f.startsWith('quickjs') && !f.includes('QUICKJS')) cp('pdfjs-dist/wasm/' + f, 'pdfjs/wasm/' + f);
cp('pdfjs-dist/LICENSE', 'pdfjs/LICENSE');

await bundle('fflate.js', `export { Inflate, inflateSync, Gunzip, gunzipSync, unzlibSync, zipSync, strToU8, strFromU8 } from 'fflate';`);
await bundle('entities.js', `export { decodeHTML, decodeXML } from 'entities/decode';`);
await bundle('postal-mime.js', `export { default } from 'postal-mime';`);
await bundle('music-metadata.js', `export { parseBlob, parseBuffer } from 'music-metadata';`);
await bundle('mp4box.js', `export { createFile, DataStream, MP4BoxBuffer } from 'mp4box';`);

// highlight.js: core + one small file per language, loaded on demand (prebuilt ES modules from @highlightjs/cdn-assets)
cp('@highlightjs/cdn-assets/es/core.min.js', 'hljs/core.min.js');
cp('@highlightjs/cdn-assets/es/languages', 'hljs/languages');
for (const f of fs.readdirSync(path.join(V, 'hljs/languages'))) if (!f.endsWith('.min.js')) fs.rmSync(path.join(V, 'hljs/languages', f));
cp('@highlightjs/cdn-assets/styles/github.min.css', 'hljs/github.min.css');
cp('@highlightjs/cdn-assets/styles/github-dark.min.css', 'hljs/github-dark.min.css');
cp('@highlightjs/cdn-assets/LICENSE', 'hljs/LICENSE');

// --- optional, lazy-loaded -----------------------------------------------------------------------------------------------
// SheetJS: only for .xlsb / .numbers / odd legacy sheets that the built-in readers cannot handle.
await bundle('optional/xlsx.js', `export { read, utils } from 'xlsx';`);
// 7-Zip (wasm): only to LIST .7z / .rar members (their headers are LZMA-compressed, so no pure-JS shortcut).
cp('7z-wasm/7zz.es6.js', 'optional/7zz.es6.js');
cp('7z-wasm/7zz.wasm', 'optional/7zz.wasm');

// --- comparison only (NOT recommended for deployment; measured in FINDINGS.md) -------------------------------------------
cp('mammoth/mammoth.browser.min.js', 'compare/mammoth.browser.min.js');
cp('jszip/dist/jszip.min.js', 'compare/jszip.min.js');
await bundle('compare/file-type.js', `export { fileTypeFromBuffer, fileTypeFromBlob } from 'file-type';`);
await bundle('compare/htmlparser2.js', `export { Parser } from 'htmlparser2';`);
await bundle('compare/jschardet.js', `import j from 'jschardet'; export const detect = j.detect;`);
await bundle('compare/hljs-common.js', `export { default } from 'highlight.js/lib/common';`);
await bundle('compare/hljs-full.js', `export { default } from 'highlight.js';`);
await bundle('compare/prism.js', `import Prism from 'prismjs'; import 'prismjs/components/prism-python.js'; import 'prismjs/components/prism-typescript.js'; import 'prismjs/components/prism-rust.js'; import 'prismjs/components/prism-go.js'; import 'prismjs/components/prism-java.js'; import 'prismjs/components/prism-c.js'; import 'prismjs/components/prism-cpp.js'; import 'prismjs/components/prism-bash.js'; import 'prismjs/components/prism-json.js'; export default Prism;`, { define: { 'self.WorkerGlobalScope': 'undefined' } }).catch((e) => console.warn('prism bundle failed', e.message));
await bundle('compare/shiki-web.js', `export { createHighlighter } from 'shiki/bundle/web'; export { createJavaScriptRegexEngine } from 'shiki/engine/javascript';`).catch((e) => console.warn('shiki bundle failed', e.message));

// --- size table ----------------------------------------------------------------------------------------------------------
const sizes = [];
function walk(dir, group) {
  let raw = 0, gz = 0, n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const s = walk(p, null); raw += s.raw; gz += s.gz; n += s.n; } else { const b = fs.readFileSync(p); raw += b.length; gz += zlib.gzipSync(b, { level: 9 }).length; n++; }
  }
  if (group) sizes.push({ path: group, files: n, raw, gz });
  return { raw, gz, n };
}
const one = (rel) => { const b = fs.readFileSync(path.join(V, rel)); sizes.push({ path: rel, files: 1, raw: b.length, gz: zlib.gzipSync(b, { level: 9 }).length }); };
for (const f of ['pdfjs/pdf.min.mjs', 'pdfjs/pdf.worker.min.mjs']) one(f);
for (const d of ['pdfjs/cmaps', 'pdfjs/standard_fonts', 'pdfjs/wasm', 'pdfjs/iccs']) walk(path.join(V, d), d + '/');
for (const f of ['fflate.js', 'entities.js', 'postal-mime.js', 'music-metadata.js', 'mp4box.js', 'hljs/core.min.js']) one(f);
walk(path.join(V, 'hljs/languages'), 'hljs/languages/ (lazy, one per language)');
for (const f of ['hljs/github.min.css', 'optional/xlsx.js', 'optional/7zz.es6.js', 'optional/7zz.wasm']) one(f);
for (const f of fs.readdirSync(path.join(V, 'compare'))) one('compare/' + f);
const versions = Object.fromEntries(['pdfjs-dist', 'fflate', 'entities', 'postal-mime', 'music-metadata', 'mp4box', '@highlightjs/cdn-assets', 'highlight.js', 'xlsx', '7z-wasm', 'mammoth', 'jszip', 'file-type', 'htmlparser2', 'jschardet', 'prismjs', 'shiki'].map((p) => [p, ver(p)]));
fs.writeFileSync(path.join(V, 'SIZES.json'), JSON.stringify({ versions, sizes }, null, 1));
const kb = (n) => (n / 1024).toFixed(0).padStart(7) + ' KB';
for (const s of sizes) console.log(s.path.padEnd(52), String(s.files).padStart(4), kb(s.raw), kb(s.gz), '(gzip)');
console.log(JSON.stringify(versions));
