// demo.js - (1) a tiny manual UI: pick files -> detect / extract / thumbnail / preview, all through the worker;
//           (2) with ?auto=1 the whole measurement suite that tools/run_demo.mjs drives in Chromium, WebKit and Firefox.
// Every URL is relative to the document, so the page works unchanged under https://<user>.github.io/file-organize/.
import { createEngineClient } from './js/client.js';

const WORKER = new URL('js/worker.js', document.baseURI);
const QS = new URLSearchParams(location.search);
const engine = createEngineClient(WORKER, { hardTimeoutMs: 90000, inheritCsp: QS.get('worker') !== 'url' });
const $ = (s) => document.querySelector(s);
const log = (...a) => { $('#log').textContent += a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') + '\n'; };
const T = () => performance.now();
const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;

// ---------------------------------------------------------------- previews that need the main thread
/** <img>/<video>/<audio> straight from an object URL: zero copies, the browser streams from the File */
function mediaProbe(tag, file, timeout = 8000) {
  return new Promise((resolve) => {
    const el = document.createElement(tag === 'img' ? 'img' : tag), url = URL.createObjectURL(file), t0 = T();
    const done = (ok, extra = {}) => { clearTimeout(timer); URL.revokeObjectURL(url); resolve({ ok, ms: round(T() - t0), ...extra }); };
    const timer = setTimeout(() => done(false, { error: 'timeout' }), timeout);
    if (tag === 'img') { el.onload = () => done(true, { width: el.naturalWidth, height: el.naturalHeight }); el.onerror = () => done(false, { error: 'decode error' }); } else {
      el.preload = 'metadata'; el.muted = true;
      el.onloadedmetadata = () => done(true, { duration: round(el.duration, 2), width: el.videoWidth || undefined, height: el.videoHeight || undefined, textTracks: el.textTracks ? el.textTracks.length : undefined });
      el.onerror = () => done(false, { error: el.error ? `media error ${el.error.code}` : 'error' });
    }
    el.src = url;
  });
}
/** a video poster frame: <video> seek + canvas (HTMLVideoElement does not exist in workers) */
function videoThumb(file, size = 256, at = 1) {
  return new Promise((resolve) => {
    const v = document.createElement('video'), url = URL.createObjectURL(file), t0 = T();
    const fail = (error) => { URL.revokeObjectURL(url); resolve({ ok: false, error }); };
    const timer = setTimeout(() => fail('timeout'), 10000);
    v.muted = true; v.preload = 'auto'; v.playsInline = true;
    v.onloadedmetadata = () => { v.currentTime = Math.min(at, (v.duration || 1) / 2); };
    v.onseeked = () => {
      const s = size / Math.max(v.videoWidth, v.videoHeight), c = document.createElement('canvas');
      c.width = Math.round(v.videoWidth * s); c.height = Math.round(v.videoHeight * s);
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      c.toBlob((blob) => { clearTimeout(timer); URL.revokeObjectURL(url); resolve({ ok: !!blob, ms: round(T() - t0), bytes: blob?.size, type: blob?.type, width: c.width, height: c.height, blob }); }, 'image/webp', 0.8);
    };
    v.onerror = () => { clearTimeout(timer); fail(v.error ? `media error ${v.error.code}` : 'error'); };
    v.src = url;
  });
}
/** share of pixels that are not (near) white: tells a rendered page from a blank one */
async function inkRatio(blob) {
  const bm = await createImageBitmap(blob), c = document.createElement('canvas'); c.width = bm.width; c.height = bm.height;
  const ctx = c.getContext('2d'); ctx.drawImage(bm, 0, 0); const d = ctx.getImageData(0, 0, c.width, c.height).data;
  let ink = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) ink++;
  return round(ink / (d.length / 4), 4);
}

// ---------------------------------------------------------------- manual UI
async function show(file) {
  const r = await engine.extract(file, { progress: true }, { onProgress: (n, total) => { $('#status').textContent = `${file.name}: page ${n}/${total}`; } });
  const tr = document.createElement('tr'), flags = [r.needsOcr && 'needsOcr', r.needsTranscription && 'needsTranscription', r.truncated && 'truncated', r.det.mismatch && 'name/content mismatch', r.error && 'ERROR: ' + r.error].filter(Boolean).join(', ');
  for (const [v, cls] of [[file.name], [r.det.kind], [r.det.mime], [r.det.language || ''], [r.method], [r.ms, 'num'], [r.text.length, 'num'], [(r.title ? r.title + ' ' : '') + JSON.stringify(r.meta).slice(0, 160)], [flags, r.error ? 'bad' : '']]) { const td = document.createElement('td'); td.textContent = v; if (cls) td.className = cls; tr.append(td); }
  tr.onclick = () => preview(file, r); $('#rows tbody').append(tr);
  return r;
}
async function preview(file, r) {
  const thumb = $('#thumb'); thumb.replaceChildren();
  const code = $('#code');
  if (r.det.hl || r.det.kind === 'code') { const h = await engine.highlight(r.text.slice(0, 200000), r.det.hl); code.className = 'hljs'; code.innerHTML = h.html; } else { code.className = ''; code.textContent = r.text.slice(0, 20000); }
  let blob = null;
  if (r.det.kind === 'video') { const v = document.createElement('video'); v.controls = true; v.src = URL.createObjectURL(file); thumb.append(v); return; }
  if (r.det.kind === 'audio') { const a = document.createElement('audio'); a.controls = true; a.src = URL.createObjectURL(file); thumb.append(a); }
  if (r.det.mime === 'image/svg+xml') blob = file; else { try { blob = (await engine.thumbnail(file, r.det, 256, `${file.name}|${file.size}|${file.lastModified}`)).blob; } catch (e) { log('thumbnail failed', String(e)); } }
  if (blob) { const img = document.createElement('img'); img.src = URL.createObjectURL(blob); thumb.append(img); }
}
$('#pick').onchange = async (e) => { for (const f of e.target.files) { try { await show(f); } catch (err) { log(f.name, String(err)); } } $('#status').textContent = 'done'; };

// ---------------------------------------------------------------- automated suite
const SAMPLES = new URL('samples/', document.baseURI);
const cache = new Map();
async function sample(name) {
  if (!cache.has(name)) { const res = await fetch(new URL(encodeURIComponent(name), SAMPLES)); if (!res.ok) throw new Error('missing sample ' + name); cache.set(name, new File([await res.blob()], name, { lastModified: 1700000000000 })); }
  return cache.get(name);
}
async function section(R, name, fn) { const t0 = T(); try { R[name] = await fn(); } catch (e) { R[name] = { error: String(e && e.stack ? e.stack : e).slice(0, 600) }; } R.sectionMs[name] = round(T() - t0); $('#status').textContent = `${name} done`; }

async function auto() {
  const R = { ua: navigator.userAgent, sectionMs: {}, features: {
    moduleWorker: true, offscreenCanvas: typeof OffscreenCanvas === 'function', decompressionStream: typeof DecompressionStream === 'function',
    showDirectoryPicker: typeof window.showDirectoryPicker === 'function', webkitGetAsEntry: 'webkitGetAsEntry' in DataTransferItem.prototype, crossOriginIsolated: self.crossOriginIsolated,
    webCodecs: typeof VideoDecoder === 'function', gpu: 'gpu' in navigator } };
  window.__results = R;
  let t0 = T(); R.init = await engine.init(); R.init.ms = round(T() - t0);
  const manifest = await (await fetch(new URL('manifest.json', SAMPLES))).json();
  const only = new URLSearchParams(location.search).get('only');

  await section(R, 'samples', async () => {
    const rows = [];
    for (const m of manifest) {
      if (only && !m.file.includes(only)) continue;
      const file = await sample(m.file);
      const t = T(); let r;
      try { r = await engine.extract(file, {}, { timeoutMs: 120000 }); } catch (e) { r = { det: {}, text: '', meta: {}, error: 'WATCHDOG/CRASH ' + String(e).slice(0, 200), method: 'crash' }; }
      const hay = r.text + '\n' + JSON.stringify(r.meta) + '\n' + (r.title || '');
      const missing = m.needles.filter((n) => !hay.includes(n)), present = (m.absent || []).filter((n) => r.text.includes(n));
      const tagsOk = !m.tags || Object.entries(m.tags).every(([k, v]) => r.meta[k] === v);
      const videoOk = !m.video || (Math.abs((r.meta.duration ?? -99) - m.video.duration) < 0.6 && (r.meta.width ?? r.meta.tracks?.find((x) => x.width)?.width) === m.video.width);
      const subsOk = !m.subtitles || m.subtitles.every((s) => r.text.includes(s));
      const ocrOk = !m.ocrPages || JSON.stringify(r.ocrPages) === JSON.stringify(m.ocrPages);
      const pass = r.det.kind === m.kind && missing.length === 0 && present.length === 0 && (!m.title || r.title === m.title) && (m.expectError ? !!r.error : !r.error) && tagsOk && ocrOk && videoOk && subsOk && (!m.language || r.det.language === m.language) && (!m.truncated || r.truncated);
      rows.push({ file: m.file, bytes: file.size, kind: r.det.kind, expectedKind: m.kind, mime: r.det.mime, language: r.det.language, encoding: r.det.encoding, method: r.method, ms: r.ms, roundTripMs: round(T() - t), chars: r.text.length,
        title: r.title, pass, missing, present, error: r.error, needsOcr: r.needsOcr, needsTranscription: r.needsTranscription, truncated: r.truncated, ocrPages: r.ocrPages, tagsOk, videoOk, subsOk,
        meta: JSON.stringify(r.meta).slice(0, 300), symbols: r.symbols?.length, mismatch: r.det.mismatch, note: m.note });
    }
    return rows;
  });

  await section(R, 'pdf', async () => {
    const out = {};
    const big = await sample('text_200p.pdf');
    let t = T(); const r = await engine.extract(big, { progress: true }, { onProgress: (n) => { out.progressEvents = n; } });
    out.text200 = { ms: round(T() - t), pages: r.meta.pages, chars: r.text.length, pagesPerSec: round(r.meta.pages / ((T() - t) / 1000)), bytes: big.size };
    t = T(); const r2 = await engine.extract(big); out.text200_second = { ms: round(T() - t), chars: r2.text.length };
    for (const [name, page, width, label] of [['text_200p.pdf', 1, 256, 'thumb256_text'], ['text_200p.pdf', 100, 1654, 'ocrRes1654_text_p100'], ['scanned.pdf', 1, 256, 'thumb256_scanned'], ['scanned.pdf', 2, 1654, 'ocrRes1654_scanned_p2'], ['chromium_print.pdf', 1, 512, 'w512_embeddedFonts'], ['cjk_cmap.pdf', 1, 512, 'w512_cjk_noEmbeddedFont'], ['mixed.pdf', 2, 1654, 'ocrRes1654_mixed_p2']]) {
      try { const f = await sample(name); t = T(); const p = await engine.renderPdfPage(f, page, width); out[label] = { ms: round(T() - t), w: p.width, h: p.height, pngBytes: p.blob.size, ink: await inkRatio(p.blob) }; } catch (e) { out[label] = { error: String(e).slice(0, 300) }; }
    }
    for (const name of ['mac_encrypted.pdf', 'corrupt.pdf']) { try { const x = await engine.extract(await sample(name)); out[name] = { error: x.error, ms: x.ms }; } catch (e) { out[name] = { crash: String(e) }; } }
    return out;
  });

  await section(R, 'thumbnails', async () => {
    const out = {};
    for (const name of ['photo.png', 'photo.jpg', 'photo.webp', 'photo.gif', 'photo.bmp', 'photo.tiff', 'icon.ico', 'mac_photo.avif', 'mac_photo_exif.heic', 'big_24mp.jpg', 'text_3p.pdf', 'scanned.pdf', 'roadmap.pptx', 'memo_cover.mp3']) {
      try { const f = await sample(name); const t = T(); const r = await engine.thumbnail(f, null, 256); out[name] = r.blob ? { ms: round(T() - t), bytes: r.blob.size, type: r.blob.type } : { none: true, ms: round(T() - t) }; } catch (e) { out[name] = { error: String(e).split('\n')[0].slice(0, 160) }; }
    }
    const f = await sample('big_24mp.jpg'); const key = 'big|' + f.size + '|' + Math.random();
    let t = T(); const a = await engine.thumbnail(f, null, 256, key); out.cacheMiss = { ms: round(T() - t), cached: a.cached };
    t = T(); const b = await engine.thumbnail(f, null, 256, key); out.cacheHit = { ms: round(T() - t), cached: b.cached, bytes: b.blob?.size };
    return out;
  });

  await section(R, 'mainThreadPreviews', async () => {
    const out = {};
    for (const n of ['photo.png', 'photo.jpg', 'photo.webp', 'photo.gif', 'photo.bmp', 'photo.tiff', 'icon.ico', 'mac_photo.avif', 'mac_photo_exif.heic', 'drawing.svg']) { try { out[n] = await mediaProbe('img', await sample(n)); } catch (e) { out[n] = { error: String(e) }; } }
    for (const n of ['clip.mp4', 'clip_moov_at_end.mov', 'clip.webm', 'clip.mkv', 'clip.avi']) { try { out[n] = await mediaProbe('video', await sample(n)); } catch (e) { out[n] = { error: String(e) }; } }
    for (const n of ['memo.mp3', 'memo.m4a', 'memo.flac', 'memo.opus', 'memo.wav', 'memo.aiff']) { try { out[n] = await mediaProbe('audio', await sample(n)); } catch (e) { out[n] = { error: String(e) }; } }
    for (const n of ['clip.mp4', 'clip.webm', 'clip.mkv']) { try { const r = await videoThumb(await sample(n)); delete r.blob; out['videoThumb ' + n] = r; } catch (e) { out['videoThumb ' + n] = { error: String(e) }; } }
    return out;
  });

  await section(R, 'highlight', async () => {
    const unit = `export interface Item<T> { id: number; value: T; tags: string[] }\n/** doc comment */\nexport async function process<T>(items: Item<T>[], fn: (x: T) => Promise<string>): Promise<Map<number, string>> {\n  const out = new Map<number, string>();\n  for (const it of items) {\n    if (it.tags.includes("skip") || it.id % 7 === 0) continue; // filter\n    out.set(it.id, \`\${await fn(it.value)}:\${it.tags.join(",")}\`);\n  }\n  return out;\n}\n`;
    const code = unit.repeat(500);                                     // 5,000 lines, ~200 KB of TypeScript
    const out = { lines: code.split('\n').length, chars: code.length };
    out.compare = await engine.call('bench', ['compareHighlight', code, 'typescript'], { timeoutMs: 120000 });
    const py = await (await fetch(new URL('samples_code/00/inventory.py', document.baseURI))).text();
    const t = T(); const h = await engine.highlight(py, 'python'); out.smallPythonFirst = { ms: round(T() - t), highlighted: h.highlighted, sample: h.html.slice(0, 120) };
    return out;
  });

  await section(R, 'compare', async () => {
    const out = {};
    const run = (name, ...args) => engine.call('bench', [name, ...args], { timeoutMs: 180000 });
    out.docx = await run('compareDocx', await sample('memo.docx'));
    out.xlsxBig = await run('compareSheet', await sample('big.xlsx'));
    out.xlsxSmall = await run('compareSheet', await sample('budget.xlsx'));
    out.xls = await run('compareSheet', await sample('budget.xls'));
    out.ods = await run('compareSheet', await sample('budget.ods'));
    out.zipBigXlsx = await run('compareZip', await sample('big.xlsx'));
    out.zipManyMembers = await run('compareZip', await sample('many_members.zip')).catch((e) => ({ error: String(e).slice(0, 200) }));
    const html = await (await sample('page.html')).text();
    out.htmlTricky = await run('compareHtml', html);
    // the browser's own parser as ground truth (main thread only): text of the body with script/style/template removed
    const ref = (src) => { const d = new DOMParser().parseFromString(src, 'text/html'); d.querySelectorAll('script,style,template,title').forEach((n) => n.remove()); d.querySelectorAll('img[alt]').forEach((n) => n.replaceWith(' ' + n.alt + ' ')); return d.documentElement.textContent; };
    const wordsOf = (s) => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1));
    const cmp = (a, b) => { const A = wordsOf(a), B = wordsOf(b); return { ours: A.size, dom: B.size, missing: [...B].filter((w) => !A.has(w)).slice(0, 20), extra: [...A].filter((w) => !B.has(w)).slice(0, 20) }; };
    out.htmlTrickyVsDom = cmp(out.htmlTricky.ownText, ref(html));
    const bigHtml = '<!doctype html><html><head><title>Big &amp; long</title><style>p{margin:0}</style></head><body>' + Array.from({ length: 40000 }, (_, i) => `<div class="row r${i}"><h3>Row ${i} &mdash; heading</h3><p>Paragraph <b>number</b> ${i} with <a href="/x?a=1&amp;b=${i}">a link</a>, an entity &eacute; and <span style="x">inline</span>text.</p><script>var i${i} = "<p>no</p>";</script></div>`).join('\n') + '</body></html>';
    out.htmlBig = await run('compareHtml', bigHtml);
    let t = T(); const refText = ref(bigHtml); out.htmlBig.domParserMs = round(T() - t);
    const own = await engine.extract(new File([bigHtml], 'big.html')); out.htmlBig.viaExtractMs = own.ms; out.htmlBigVsDom = cmp(own.text, refText);
    const files = []; for (const m of manifest) if (m.file !== 'huge.txt') files.push(await sample(m.file));
    out.detect = await run('compareDetect', files);
    return out;
  });

  await section(R, 'languages', async () => {
    const man = await (await fetch(new URL('samples_code/manifest.json', document.baseURI))).json();
    const items = [];
    for (const m of man) items.push({ name: m.name, bytes: new Uint8Array(await (await fetch(new URL(`samples_code/${m.dir}/${encodeURIComponent(m.name)}`, document.baseURI))).arrayBuffer()) });
    const r = await engine.call('bench', ['langBatch', items]);
    let ok = 0; const wrong = [];
    man.forEach((m, i) => { const got = r.res[i].detect?.language ?? null; if (got === m.language) ok++; else wrong.push(`${m.name}: expected ${m.language}, got ${got}`); });
    return { files: man.length, correct: ok, wrong, ms: round(r.ms, 2), results: r.res };
  });

  await section(R, 'robustness', async () => {
    const out = {};
    const mem0 = await engine.call('memory');
    let t = T(); const huge = await engine.extract(await sample('huge.txt')); out.hugeTxt = { fileBytes: (await sample('huge.txt')).size, ms: round(T() - t), chars: huge.text.length, truncated: huge.truncated, kind: huge.det.kind };
    out.memoryBefore = mem0; out.memoryAfterHuge = await engine.call('memory');
    for (const n of ['bomb.zip', 'bomb.tar.gz', 'many_members.zip', 'many_members.tgz', 'zip64.zip']) { t = T(); const r = await engine.extract(await sample(n)); out[n] = { ms: round(T() - t), entries: r.meta.entries, truncated: r.truncated, inflated: r.meta.inflatedBytes, error: r.error }; }
    // watchdog: a call that never returns must not take the engine down
    const before = engine.restarts; t = T();
    try { await engine.call('hang', [], { timeoutMs: 1500 }); out.watchdog = { error: 'hang returned?!' }; } catch (e) { out.watchdog = { rejectedAfterMs: round(T() - t), message: String(e.message).slice(0, 80), restarts: engine.restarts - before }; }
    t = T(); const again = await engine.extract(await sample('notes.md')); out.watchdog.recoveredMs = round(T() - t); out.watchdog.recoveredOk = again.text.includes('MDNEEDLE');
    out.memoryEnd = await engine.call('memory');
    return out;
  });

  await section(R, 'csp', async () => {
    // Is a third-party request even ATTEMPTED?  third-party.invalid can never resolve; run_demo.mjs additionally aborts every non-local request.
    const out = { violations: [] };
    document.addEventListener('securitypolicyviolation', (e) => out.violations.push({ directive: e.violatedDirective, blocked: e.blockedURI }));
    try { await fetch('https://third-party.invalid/probe-main', { mode: 'no-cors' }); out.mainThread = 'request went out'; } catch (e) { out.mainThread = 'fetch rejected: ' + e.message; }
    out.worker = await engine.call('bench', ['probeFetch', 'https://third-party.invalid/probe-worker-blob-bootstrap']);
    // the same probe from a worker started the ordinary way (network URL): does the page's <meta> CSP reach it?
    const plain = createEngineClient(WORKER, { inheritCsp: false });
    out.workerFromUrl = await plain.call('bench', ['probeFetch', 'https://third-party.invalid/probe-worker-network-url']); plain.terminate();
    out.workerMode = QS.get('worker') === 'url' ? 'network-url' : 'blob-bootstrap';
    await new Promise((r) => setTimeout(r, 200));
    return out;
  });

  R.restarts = engine.restarts;
  log(R);
  window.__done = true;
}
if (new URLSearchParams(location.search).has('auto')) auto().catch((e) => { window.__results = { fatal: String(e && e.stack ? e.stack : e) }; window.__done = true; });
// handles for tools/dbg.mjs (developer loop) - harmless in the demo
Object.assign(window, { __engine: engine, __sample: sample });
