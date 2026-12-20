// P08 browser formats (docs/SPEC.md §6.7, §7.1, §14.1): the ExtractClient contract, extraction of every fixture kind
// (canaries), symbolDefs, embeddedTitle, the watchdog, kinds vs the filetypes/lang vectors, imageSize without decode
// and the 100 MP refusal, thumbnails and page renders (HEIC, TIFF, PDF), and the meta/text stage result shapes.
// Runs the real extract worker under the app CSP (harness: tests/web/formats/fixtures/). Owner: P08.
import { test, expect } from 'playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../lib.mjs';
import { ROOT, ensureFixtures, fixtureManifest, routeHarness, openHarness } from './_lib.mjs';

let srv;
test.beforeAll(async () => { ensureFixtures(); srv = await startServer(); });
test.afterAll(() => srv && srv.close());
test.beforeEach(async ({ context }) => { await routeHarness(context); });

const vectors = (name) => JSON.parse(readFileSync(path.join(ROOT, 'tests/vectors', name), 'utf8'));

// filetypes.json entries where content decides over the extension (detect.js header; same rule as the Mac's
// sift.formats.detect): text in an extension-less file, an HTML doctype, a PDF named .txt, a PNG named .jpg.
const CONTENT_WINS = [
  (e, r) => e.name === 'noext' && r.kind === 'text' && e.out.kind === 'other',
  (e, r) => e.name === 'noext' && r.kind === 'document' && r.mime === 'text/html',
  (e, r) => e.name === 'a.txt' && r.kind === 'pdf' && r.mime === 'application/pdf',
  (e, r) => e.name === 'a.jpg' && r.kind === 'image' && r.mime === 'image/png',
];

test('ExtractClient contract: methods, ExtractedJS shape, never rejects on bad input', async ({ page }) => {
  const h = await openHarness(page, srv);
  const out = await page.evaluate(async () => {
    const x = __p08.fresh();
    const methods = ['extract', 'renderThumb', 'renderPage', 'decodeImage', 'imageSize', 'close'].filter((m) => typeof x[m] !== 'function');
    const code = await x.extract(await __p08.file('code/kestrel.ts'), { name: 'kestrel.ts', ext: 'ts', kind: 'code' });
    const junk = await x.extract(new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 0, 0, 9])], 'broken.docx'), { name: 'broken.docx' });
    const bin = await x.extract(new File([new Uint8Array(64).fill(7)], 'thing.xyz'), {});
    const empty = await x.extract(new File([], 'empty.txt'), {});
    const nullThumb = await x.renderThumb(new File(['hello'], 'a.txt'), {}, 256);
    const nullPage = await x.renderPage(new File(['hello'], 'a.txt'), {}, 1, 800);
    const nullSize = await x.imageSize(new File(['hello'], 'a.txt'), {});
    return { methods, keys: Object.keys(code).sort(), code, junk, bin, empty, nullThumb, nullPage, nullSize };
  });
  expect(out.methods).toEqual([]);
  for (const k of ['text', 'embeddedTitle', 'metaText', 'symbols', 'symbolDefs', 'pages', 'cues', 'needsOcr', 'ocrPages',
    'fields', 'truncated', 'method', 'error']) expect(out.keys).toContain(k);
  expect(out.code.error).toBeNull();
  expect(out.code.text).toContain('render_kestrel');
  expect(out.junk.error).toMatch(/^E_(CORRUPT|UNSUPPORTED_FORMAT)$/);
  expect(out.bin.error).toBe('E_UNSUPPORTED_FORMAT');
  expect(out.empty.error).toBeNull();
  expect(out.empty.text).toBe('');
  expect(out.nullThumb).toBeNull();
  expect(out.nullPage).toBeNull();
  expect(out.nullSize).toBeNull();
  expect(h.errors).toEqual([]);
});

test('every fixture kind extracts in the browser with its canary; embeddedTitle; meta-only kinds', async ({ page, context }) => {
  const external = [];
  context.on('request', (r) => { if (!r.url().startsWith(srv.origin) && !/^(data|blob):/.test(r.url())) external.push(r.url()); });
  const h = await openHarness(page, srv);
  const m = fixtureManifest();
  const textual = m.entries.filter((e) => e.engines.includes('web') && ['text', 'code', 'page', 'meta'].includes(e.expect && e.expect.reasonKind)
    && !e.needs && !e.query.includes(':') && !e.mustNotMatch);
  const res = await page.evaluate(async (entries) => {
    const x = __p08.fresh();
    const out = [];
    for (const e of entries) {
      const f = await __p08.file(e.file);
      const ex = await x.extract(f, { name: f.name });
      out.push({ file: e.file, query: e.query, reason: e.expect.reasonKind, page: e.expect.page || null, ex });
    }
    return out;
  }, textual);
  expect(res.length).toBeGreaterThanOrEqual(12);
  const audio = [];
  for (const r of res) {
    const words = r.query.toLowerCase().split(/\s+/);
    const hay = (r.reason === 'meta' ? r.ex.metaText : r.ex.text).toLowerCase();
    if (r.ex.error === 'E_UNSUPPORTED_FORMAT' && r.reason === 'meta') { audio.push(r); continue; }   // audio tags: the meta stage
    expect(r.ex.error, r.file).toBeNull();
    for (const w of words) expect(hay, `${r.file}: "${w}"`).toContain(w);
    if (r.page) {
      const seg = r.ex.pages.find((p) => p.page === r.page);
      expect(seg, r.file).toBeTruthy();
      const cps = [...r.ex.text];
      expect(cps.slice(seg.charStart, seg.charEnd).join('').toLowerCase()).toContain(words[0]);
    }
  }
  expect(audio.map((r) => r.file)).toEqual(['audio/song.mp3']);
  const byFile = Object.fromEntries(res.map((r) => [r.file, r.ex]));
  expect(byFile['docs/book.epub'].embeddedTitle).toBeTruthy();
  expect(byFile['docs/Lease agreement - Draft 2.pdf'].embeddedTitle).toBe('Lease agreement - Draft 2');
  expect(byFile['docs/Lease agreement - Draft 2.pdf'].fields.pages).toBe(3);
  expect(byFile['docs/page.html'].embeddedTitle).toBe('Ferry update');
  expect(byFile['archives/bundle.zip'].text).toBe('');
  // a junk title is not a title (Mac clean_title): "Untitled 3.docx" must not surface "Untitled"
  expect(byFile['docs/Untitled 3.docx'].embeddedTitle || '').not.toMatch(/^untitled/i);
  expect(external).toEqual([]);
  expect(h.errors).toEqual([]);
});

test('symbolDefs: code-point spans, 1-based lines, symbols text', async ({ page }) => {
  await openHarness(page, srv);
  const res = await page.evaluate(async () => {
    const x = __p08.fresh();
    const out = {};
    for (const p of ['code/kestrel.ts', 'code/lib.rs', 'code/quota.c', 'code/parse_invoice.py', 'code/main.go', 'code/Budget.cs', 'code/run-backup']) {
      const f = await __p08.file(p);
      out[p] = await x.extract(f, { name: f.name });
    }
    // a non-BMP character before the symbol: offsets must be code points
    out.emoji = await x.extract(new File(['// \u{1F680} launch\nfunction go_rocket() {}\n'], 'r.js'), { name: 'r.js' });
    return out;
  });
  const want = { 'code/kestrel.ts': ['render_kestrel', 3], 'code/lib.rs': ['ferry_timetable_rs', 3], 'code/quota.c': ['check_quota_c', 3],
    'code/parse_invoice.py': ['parse_invoice', 4], 'code/main.go': ['lighthouseBeacon', 5], 'code/Budget.cs': ['ForecastBudgetCs', 3],
    'emoji': ['go_rocket', 2] };
  for (const [p, [name, line]] of Object.entries(want)) {
    const ex = res[p];
    const d = ex.symbolDefs.find((s) => s.name === name);
    expect(d, `${p} ${name}`).toBeTruthy();
    expect(d.line).toBe(line);
    expect([...ex.text].slice(d.charStart, d.charEnd).join('')).toBe(name);
    expect(ex.symbols).toContain(name);
  }
  expect(res['code/run-backup'].text).toContain('backup done');
});

test('watchdog: a hanging file is killed at its timeout, the worker restarts, the next file works; abort kills too', async ({ page }) => {
  await openHarness(page, srv);
  const out = await page.evaluate(async () => {
    const url = new URL('./hang-worker.js', location.href).href;
    const x = __p08.createExtractClient({ spawnWorker: __p08.spawnWorker, count: 1, workerUrl: url });
    await x.extract(new File(['warm'], 'warm.txt'), {});           // worker booted: the timing below is the watchdog's alone
    const t0 = performance.now();
    let err = null;
    try { await x.extract(new File(['x'], 'hang.txt'), { name: 'hang.txt' }, { timeoutMs: 1500 }); } catch (e) { err = e.code; }
    const took = performance.now() - t0;
    const after = await x.extract(new File(['print("ok after restart")\n'], 'ok.py'), { name: 'ok.py' });
    const ac = new AbortController();
    const p = x.extract(new File(['x'], 'hang.txt'), { name: 'hang.txt' }, { signal: ac.signal, timeoutMs: 60000 });
    setTimeout(() => ac.abort(), 300);
    let aborted = null;
    try { await p; } catch (e) { aborted = e.code; }
    const crash = await x.extract(new File(['x'], 'crash.txt'), { name: 'crash.txt' }, { timeoutMs: 10000 });
    const again = await x.extract(new File(['hello again'], 'b.txt'), { name: 'b.txt' });
    // a hung extract does not block renders queued behind it: they get a fresh worker after the kill
    const stats = x.stats();
    x.close();
    let closed = null;
    try { await x.extract(new File(['x'], 'c.txt'), {}); } catch (e) { closed = e.code; }
    return { err, took, after, aborted, crash, again, stats, closed };
  });
  expect(out.err).toBe('E_TIMEOUT');
  expect(out.took).toBeGreaterThan(1400);
  expect(out.took).toBeLessThan(6000);
  expect(out.after.error).toBeNull();
  expect(out.after.text).toContain('ok after restart');
  expect(out.aborted).toBe('E_CANCELLED');
  expect(out.crash.error).toBe('E_CORRUPT');
  expect(out.again.text).toBe('hello again');
  expect(out.stats.killed).toBeGreaterThanOrEqual(3);
  expect(out.stats.timeouts).toBe(1);
  expect(out.closed).toBe('E_CANCELLED');
});

test('scheduling: one job per worker, interactive renders jump queued extracts, workers recycle', async ({ page }) => {
  await openHarness(page, srv);
  const out = await page.evaluate(async () => {
    const x = __p08.createExtractClient({ spawnWorker: __p08.spawnWorker, count: 1, maxJobsPerWorker: 3 });
    const pdf = await __p08.file('docs/Lease agreement - Draft 2.pdf');
    const img = await __p08.file('local:rot6.jpg');
    const done = [];
    const ps = [
      x.extract(pdf, {}).then(() => done.push('e1')), x.extract(pdf, {}).then(() => done.push('e2')),
      x.extract(pdf, {}).then(() => done.push('e3')), x.imageSize(img, {}).then(() => done.push('size')),
    ];
    const during = x.stats();
    await Promise.all(ps);
    const after = x.stats();
    x.close();
    return { done, during, after };
  });
  expect(out.done[0]).toBe('e1');
  expect(out.done[1]).toBe('size');
  expect(out.during).toMatchObject({ workers: 1, busy: 1, queued: 3 });
  expect(out.after.recycled).toBe(1);
  expect(out.after.spawned).toBe(2);
});

test('kinds agree with tests/vectors/filetypes.json and lang.json', async ({ page }) => {
  await openHarness(page, srv);
  const ft = vectors('filetypes.json').entries;
  const lv = vectors('lang.json').entries.filter((e) => e.name);
  const res = await page.evaluate(async ({ ft, lv }) => {
    const { createFileDetector } = await import('../engine/web/extract/formats/detect.js');
    const { classify } = await import('../engine/core/filetypes.js');
    const j = async (n) => (await fetch(`../shared/${n}`)).json();
    const shared = { filetypes: await j('filetypes.json'), languages: await j('languages.json') };
    const d = createFileDetector(shared);
    const b64 = (s) => Uint8Array.from(atob(s || ''), (c) => c.charCodeAt(0));
    const a = [], b = [];
    for (const e of ft) { const r = await d.detect(new Blob([b64(e.headB64)]), e.name); a.push({ ext: r.ext, kind: r.kind, mime: r.mime ?? null, lang: r.lang ?? null }); }
    for (const e of lv) {
      const head = b64(e.headB64);
      const r = await d.detect(new Blob([head]), e.name);
      const c = classify(e.name, head.length ? head : null, shared);
      b.push({ kind: r.kind, lang: r.lang ?? null, ckind: c.kind });
    }
    return { a, b };
  }, { ft, lv });
  const bad = [];
  ft.forEach((e, i) => {
    const r = res.a[i];
    const same = ['ext', 'kind', 'mime', 'lang'].every((k) => (r[k] ?? null) === (e.out[k] ?? null));
    if (!same && !CONTENT_WINS.some((f) => f(e, r))) bad.push({ name: e.name, got: r, want: e.out });
  });
  expect(bad).toEqual([]);
  const lbad = [];
  lv.forEach((e, i) => {
    const r = res.b[i];
    const wantLang = ['code', 'data', 'text'].includes(r.kind) ? (e.out.id ?? null) : null;   // files.lang only for textual kinds
    if (r.lang !== wantLang || r.kind !== r.ckind) lbad.push({ name: e.name, got: r, want: { lang: wantLang } });
  });
  expect(lbad).toEqual([]);
});

test('meta(): fixture kinds through the worker match the manifest (content beats extension where it should)', async ({ page }) => {
  await openHarness(page, srv);
  const m = fixtureManifest();
  const files = [...new Set(m.entries.filter((e) => e.file !== 'links/key-link' && e.file !== 'links/loop').map((e) => e.file))];
  const kinds = Object.fromEntries(m.entries.map((e) => [e.file, e.kind]));
  const got = await page.evaluate(async (files) => {
    const x = __p08.fresh();
    const out = {};
    for (const p of files) { const f = await __p08.file(p); const r = await x.meta(f, { name: f.name }); out[p] = r.kind; }
    return out;
  }, files);
  // HTML is a document (filetypes.json, as the Mac detect); a PEM key without an extension is text (content)
  const OVERRIDE = { 'docs/page.html': 'document', 'private/id_ed25519': 'text' };
  for (const p of files) expect(got[p], p).toBe(OVERRIDE[p] || kinds[p]);
});

test('imageSize reads headers only; decodeImage is EXIF-rotated', async ({ page }) => {
  await openHarness(page, srv);
  const out = await page.evaluate(async () => {
    const x = __p08.fresh();
    const huge = await __p08.file('local:huge.png');
    const rot = await __p08.file('local:rot6.jpg');
    const tif = await __p08.file('local:tiny.tif');
    const heic = await __p08.file('photos/IMG_5520.heic');
    const shot = await __p08.file('Screenshots/Screenshot 2024-05-01 at 10.00.00.png');
    const size = { huge: await x.imageSize(huge, {}), rot: await x.imageSize(rot, {}), tif: await x.imageSize(tif, {}),
      heic: await x.imageSize(heic, {}), shot: await x.imageSize(shot, {}) };
    const bmp = await x.decodeImage(rot, {}, 1024);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext('2d');
    g.drawImage(bmp, 0, 0);
    const top = [...g.getImageData(Math.floor(bmp.width / 2), 5, 1, 1).data];
    const bottom = [...g.getImageData(Math.floor(bmp.width / 2), bmp.height - 5, 1, 1).data];
    const small = await x.decodeImage(shot, {}, 320);
    const rs = await x.decodeImage(rot, {}, 20);                 // resized AND rotated: the long side is the displayed height
    const c2 = new OffscreenCanvas(rs.width, rs.height);
    const g2 = c2.getContext('2d');
    g2.drawImage(rs, 0, 0);
    const rsTop = [...g2.getImageData(Math.floor(rs.width / 2), 1, 1, 1).data];
    return { size, rot: { w: bmp.width, h: bmp.height, isBitmap: bmp instanceof ImageBitmap, top, bottom },
      small: { w: small.width, h: small.height }, rs: { w: rs.width, h: rs.height, top: rsTop } };
  });
  expect(out.size.huge).toEqual({ width: 12000, height: 12000 });
  expect(out.size.rot).toEqual({ width: 40, height: 80 });
  expect(out.size.tif).toEqual({ width: 64, height: 48 });
  expect(out.size.shot).toEqual({ width: 2560, height: 1600 });
  expect(out.size.heic && out.size.heic.width).toBeGreaterThan(0);
  expect(out.rot.isBitmap).toBe(true);
  expect([out.rot.w, out.rot.h]).toEqual([40, 80]);
  expect(out.rot.top[0]).toBeGreaterThan(200);           // orientation 6: the stored left (red) is on top
  expect(out.rot.top[2]).toBeLessThan(60);
  expect(out.rot.bottom[2]).toBeGreaterThan(200);
  expect(Math.max(out.small.w, out.small.h)).toBe(320);
  expect([out.rs.w, out.rs.h]).toEqual([10, 20]);
  expect(out.rs.top[0]).toBeGreaterThan(180);
});

// §7.5 out-of-memory guard. The extract worker is the spy worker (fixtures/spy-worker.js): createImageBitmap is
// counted inside it, so "refused" means "no decoder ever saw the bytes", not "decoded, then dropped". Every image
// here is one Chromium decodes fine, so a null can only come from the guard.
test('pixel guard runs before any decode: client limits, late JPEG headers, unreadable sizes, header-only 144 MP', async ({ page }) => {
  await openHarness(page, srv);
  const out = await page.evaluate(async () => {
    const url = new URL('./spy-worker.js', location.href).href;
    const client = (maxPixels) => __p08.createExtractClient({ spawnWorker: __p08.spawnWorker, count: 1, workerUrl: url,
      limits: { webImageMaxPixels: maxPixels } });
    const spy = async (x) => { const r = await x.imageSize(new File(['x'], '__spy__'), {}); return { decodes: r.width, maxPixels: r.height }; };
    const canvasBlob = async (w, h, type) => {
      const c = new OffscreenCanvas(w, h);
      const g = c.getContext('2d');
      g.fillStyle = '#c00'; g.fillRect(0, 0, w, h); g.fillStyle = '#00c'; g.fillRect(0, 0, w / 2, h);
      return new Uint8Array(await (await c.convertToBlob({ type, quality: 0.9 })).arrayBuffer());
    };
    // a JPEG with `n` APP15 segments of 64 KiB between SOI and the rest (the SOF comes after all of them)
    const padJpeg = (jpg, n) => {
      const seg = new Uint8Array(65537);
      seg.set([0xff, 0xef, 0xff, 0xff]);
      return new File([jpg.subarray(0, 2), ...Array(n).fill(seg), jpg.subarray(2)], 'padded.jpg', { type: 'image/jpeg' });
    };
    const dims = (b) => (b ? [b.width, b.height] : null);
    const r = {};
    // 1. a valid 400x300 PNG under a lowered limit (100,000 px < 120,000 px): refused by decodeImage and renderThumb
    const png = new File([await canvasBlob(400, 300, 'image/png')], 'p.png', { type: 'image/png' });
    let x = client(100000);
    r.low = { size: await x.imageSize(png, {}), bmp: dims(await x.decodeImage(png, {}, 1024)),
      thumb: await x.renderThumb(png, { name: 'p.png' }, 256), spy: await spy(x) };
    x.close();
    // ... and the very same file decodes under the default limit (so it was the guard above, not the file)
    x = client(100000000);
    r.dflt = { bmp: dims(await x.decodeImage(png, {}, 1024)), spy: await spy(x) };
    x.close();
    // 2. a valid 300x200 JPEG whose SOF sits after 5 x 64 KiB APP15 segments (past the first 256 KiB)
    const jpg = await canvasBlob(300, 200, 'image/jpeg');
    const padded = padJpeg(jpg, 5);
    x = client(50000);
    r.late = { bytes: padded.size, size: await x.imageSize(padded, {}), bmp: dims(await x.decodeImage(padded, {}, 1024)), spy: await spy(x) };
    x.close();
    x = client(100000000);
    r.lateOk = { bmp: dims(await x.decodeImage(padded, {}, 1024)), spy: await spy(x) };
    // 3. SOF past the 16 MiB header scan: the size is unknown -> never decoded, even under the default limit
    const far = padJpeg(jpg, 260);
    r.far = { bytes: far.size, size: await x.imageSize(far, {}), bmp: dims(await x.decodeImage(far, {}, 1024)),
      thumb: await x.renderThumb(far, { name: 'far.jpg' }, 256), spy: await spy(x) };
    // 4. header-only over the limit: a PNG header claiming 12000 x 12000 (144 MP), default limit
    const huge = await __p08.file('local:huge.png');
    r.huge = { size: await x.imageSize(huge, {}), bmp: dims(await x.decodeImage(huge, {}, 1024)),
      thumb: await x.renderThumb(huge, { name: 'huge.png' }, 256), spy: await spy(x) };
    x.close();
    return r;
  });
  expect(out.low.size).toEqual({ width: 400, height: 300 });
  expect(out.low.bmp).toBeNull();
  expect(out.low.thumb).toBeNull();
  expect(out.low.spy).toEqual({ decodes: 0, maxPixels: 100000 });          // the client's limit reached the worker
  expect(out.dflt.bmp).toEqual([400, 300]);
  expect(out.dflt.spy).toEqual({ decodes: 1, maxPixels: 100000000 });
  expect(out.late.bytes).toBeGreaterThan(256 << 10);
  expect(out.late.size).toEqual({ width: 300, height: 200 });
  expect(out.late.bmp).toBeNull();
  expect(out.late.spy.decodes).toBe(0);
  expect(out.lateOk.bmp).toEqual([300, 200]);
  expect(out.lateOk.spy.decodes).toBe(1);
  expect(out.far.bytes).toBeGreaterThan(16 << 20);
  expect(out.far.size).toBeNull();
  expect(out.far.bmp).toBeNull();
  expect(out.far.thumb).toBeNull();
  expect(out.far.spy.decodes).toBe(1);                                      // still only the lateOk decode
  expect(out.huge.size).toEqual({ width: 12000, height: 12000 });
  expect(out.huge.bmp).toBeNull();
  expect(out.huge.thumb).toBeNull();
  expect(out.huge.spy.decodes).toBe(1);
});

test('imageSize finds headers that sit late: TIFF IFD past 256 KiB, HEIF meta after mdat, PNG inside an ICO', async ({ page }) => {
  await openHarness(page, srv);
  const out = await page.evaluate(async () => {
    const x = __p08.fresh();
    const le = (n, bytes) => Array.from({ length: bytes }, (_, i) => (n >>> (8 * i)) & 255);
    const be = (n, bytes) => le(n, bytes).reverse();
    const str = (s) => [...s].map((c) => c.charCodeAt(0));
    // TIFF (little-endian): IFD0 at 300 KiB with width 640, height 480 and orientation 6 (displayed 480 x 640)
    const off = 300 * 1024;
    const entry = (tag, type, val) => [...le(tag, 2), ...le(type, 2), ...le(1, 4), ...le(val, 4)];
    const tiff = new Uint8Array(off + 2 + 3 * 12 + 4);
    tiff.set([0x49, 0x49, 0x2a, 0, ...le(off, 4)]);
    tiff.set([...le(3, 2), ...entry(256, 4, 640), ...entry(257, 3, 480), ...entry(274, 3, 6), 0, 0, 0, 0], off);
    // HEIF: ftyp, a 1 MiB mdat, THEN meta/iprp/ipco/ispe 4032 x 3024
    const box = (type, body) => [...be(8 + body.length, 4), ...str(type), ...body];
    const ispe = box('ispe', [0, 0, 0, 0, ...be(4032, 4), ...be(3024, 4)]);
    const meta = box('meta', [0, 0, 0, 0, ...box('iprp', box('ipco', ispe))]);
    const ftyp = box('ftyp', [...str('heic'), 0, 0, 0, 0, ...str('mif1'), ...str('heic')]);
    const mdat = new Uint8Array(8 + (1 << 20));
    mdat.set([...be(mdat.length, 4), ...str('mdat')]);
    const heif = new File([new Uint8Array(ftyp), mdat, new Uint8Array(meta)], 'late.heic');
    // ICO whose only entry is a 300 x 260 PNG (the directory says 0 x 0, i.e. ">= 256")
    const c = new OffscreenCanvas(300, 260);
    c.getContext('2d').fillRect(0, 0, 10, 10);
    const png = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
    const ico = new File([new Uint8Array([0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0, ...le(png.length, 4), ...le(22, 4)]), png], 'big.ico');
    return { tiff: await x.imageSize(new File([tiff], 'late.tif'), {}), heif: await x.imageSize(heif, {}), ico: await x.imageSize(ico, {}) };
  });
  expect(out.tiff).toEqual({ width: 480, height: 640 });
  expect(out.heif).toEqual({ width: 4032, height: 3024 });
  expect(out.ico).toEqual({ width: 300, height: 260 });
});

test('PDF render cache: two different PDFs with the same name, size and mtime never share page renders', async ({ page }) => {
  await openHarness(page, srv);
  const out = await page.evaluate(async () => {
    // a one-page PDF filled with one colour; 'r g b' has the same length for both, so the files have equal sizes
    const pdf = (rgb) => {
      const content = `${rgb} rg 0 0 200 200 re f`;
      const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>',
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`];
      let s = '%PDF-1.4\n';
      const offs = [];
      objs.forEach((o, i) => { offs.push(s.length); s += `${i + 1} 0 obj\n${o}\nendobj\n`; });
      const xref = s.length;
      s += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
      s += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      return new File([s], 'report.pdf', { type: 'application/pdf', lastModified: 1700000000000 });
    };
    const red = pdf('1 0 0'), blue = pdf('0 0 1');
    const centre = async (r) => {
      const bmp = await createImageBitmap(new Blob([r.bytes], { type: r.mime }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext('2d');
      g.drawImage(bmp, 0, 0);
      return [...g.getImageData(bmp.width >> 1, bmp.height >> 1, 1, 1).data].slice(0, 3);
    };
    const x = __p08.fresh();
    const a = await centre(await x.renderPage(red, { name: 'report.pdf', id: 11 }, 1, 200));
    const b = await centre(await x.renderPage(blue, { name: 'report.pdf', id: 12 }, 1, 200));
    const c = await centre(await x.renderPage(red, { name: 'report.pdf', rootId: 1, rel: 'a/report.pdf' }, 1, 200));
    const d = await centre(await x.renderPage(blue, { name: 'report.pdf', rootId: 1, rel: 'b/report.pdf' }, 1, 200));
    const e = await centre(await x.renderPage(red, { name: 'report.pdf' }, 1, 200));          // no identity: never cached
    const f = await centre(await x.renderPage(blue, { name: 'report.pdf' }, 1, 200));
    return { sizes: [red.size, blue.size], a, b, c, d, e, f };
  });
  expect(out.sizes[0]).toBe(out.sizes[1]);
  const isRed = (p) => p[0] > 200 && p[2] < 60;
  const isBlue = (p) => p[2] > 200 && p[0] < 60;
  for (const k of ['a', 'c', 'e']) expect(isRed(out[k]), `${k}: ${out[k]}`).toBe(true);
  for (const k of ['b', 'd', 'f']) expect(isBlue(out[k]), `${k}: ${out[k]}`).toBe(true);
});

test('thumbnails and page renders: HEIC, TIFF, JPEG, PDF, office thumbnail; video/svg null', async ({ page }) => {
  const h = await openHarness(page, srv);
  const out = await page.evaluate(async () => {
    const x = __p08.fresh();
    const dims = async (r) => {
      if (!r) return null;
      const b = await createImageBitmap(new Blob([r.bytes], { type: r.mime }));
      const c = new OffscreenCanvas(b.width, b.height);
      const g = c.getContext('2d');
      g.drawImage(b, 0, 0);
      const px = (fx, fy) => [...g.getImageData(Math.floor(b.width * fx), Math.floor(b.height * fy), 1, 1).data];
      return { mime: r.mime, w: b.width, h: b.height, bytes: r.bytes.byteLength, left: px(0.2, 0.5), right: px(0.8, 0.5), mid: px(0.5, 0.5) };
    };
    const f = (p) => __p08.file(p);
    const lease = await f('docs/Lease agreement - Draft 2.pdf');
    return {
      heic: await dims(await x.renderThumb(await f('photos/IMG_5520.heic'), { name: 'IMG_5520.heic', kind: 'image' }, 256)),
      tif: await dims(await x.renderThumb(await f('local:tiny.tif'), { name: 'tiny.tif' }, 96)),
      jpg: await dims(await x.renderThumb(await f('photos/IMG_4821.jpg'), { name: 'IMG_4821.jpg' }, 256)),
      pdf: await dims(await x.renderThumb(lease, { name: lease.name }, 256)),
      page2: await dims(await x.renderPage(lease, { name: lease.name }, 2, 800)),
      page9: await x.renderPage(lease, { name: lease.name }, 9, 800),
      scan: await dims(await x.renderPage(await f('scans/scan0007.pdf'), { name: 'scan0007.pdf' }, 1, 1200)),
      big: await dims(await x.renderThumb(await f('Screenshots/Screenshot 2024-05-01 at 10.00.00.png'), {}, 1024)),
      video: await x.renderThumb(await f('video/clip.webm'), { name: 'clip.webm' }, 256),
      svg: await x.renderThumb(await f('net/remote.svg'), { name: 'remote.svg' }, 256),
    };
  });
  expect(out.heic.mime).toMatch(/^image\/(webp|jpeg)$/);
  expect(Math.max(out.heic.w, out.heic.h)).toBe(256);
  expect([out.tif.w, out.tif.h]).toEqual([64, 48]);                        // never upscaled
  expect(out.tif.left[0]).toBeGreaterThan(200);
  expect(out.tif.right[2]).toBeGreaterThan(200);
  expect(Math.max(out.jpg.w, out.jpg.h)).toBe(256);
  expect(Math.max(out.pdf.w, out.pdf.h)).toBeLessThanOrEqual(256);
  expect(Math.max(out.pdf.w, out.pdf.h)).toBeGreaterThanOrEqual(255);
  expect(out.page2.w).toBe(800);
  expect(out.page2.h).toBeGreaterThan(800);
  expect(out.page9).toBeNull();
  expect(out.scan.w).toBe(1200);
  expect(out.big.w).toBe(1024);
  expect(out.video).toBeNull();
  expect(out.svg).toBeNull();
  expect(h.errors).toEqual([]);
});

test('text stage: StageResult shape (code points, pages, symbols, OCR enqueue, skip, errors)', async ({ page }) => {
  await openHarness(page, srv);
  const r = await page.evaluate(async () => ({
    code: await __p08.runStage('text', 'code/kestrel.ts', { kind: 'code', lang: 'typescript' }),
    pdf: await __p08.runStage('text', 'docs/Lease agreement - Draft 2.pdf', { kind: 'pdf' }),
    scan: await __p08.runStage('text', 'scans/scan0007.pdf', { kind: 'pdf' }),
    zip: await __p08.runStage('text', 'archives/bundle.zip', { kind: 'archive' }),
    docx: await __p08.runStage('text', 'docs/Untitled 3.docx', { kind: 'document' }),
    srt: await __p08.runStage('text', 'subs/movie.srt', { kind: 'text' }),
    applies: [
      __p08.textStage.applies({ kind: 'pdf', sensitivity: 0, status: 'ok' }), __p08.textStage.applies({ kind: 'image', sensitivity: 0, status: 'ok' }),
      __p08.textStage.applies({ kind: 'code', sensitivity: 1, status: 'ok' }), __p08.textStage.applies({ kind: 'code', sensitivity: 0, status: 'missing' }),
      __p08.metaStage.applies({ kind: 'image', sensitivity: 0, status: 'ok' }), __p08.metaStage.applies({ kind: 'image', sensitivity: 1, status: 'ok' }),
    ],
    unsupported: __p08.toResult ? await (async () => {
      const ctx = { getFile: async () => new File([new Uint8Array(100).fill(1)], 'x.dat'), extract: __p08.x(), signal: new AbortController().signal };
      return __p08.textStage.run({ name: 'x.dat', ext: 'dat', kind: 'data', size: 100, sensitivity: 0, status: 'ok' }, ctx, null);
    })() : null,
    encrypted: await (async () => {
      const ctx = { getFile: async () => new File(['%PDF-1.4\n1 0 obj\n<< /Encrypt 2 0 R >>\nendobj\ntrailer\n<< /Root 3 0 R /Encrypt 2 0 R >>\n%%EOF'], 'locked.pdf'),
        extract: __p08.x(), signal: new AbortController().signal };
      return __p08.textStage.run({ name: 'locked.pdf', ext: 'pdf', kind: 'pdf', size: 100, sensitivity: 0, status: 'ok' }, ctx, null);
    })(),
    ioError: await __p08.textStage.run({ name: 'gone.txt', ext: 'txt', kind: 'text', size: 1, sensitivity: 0, status: 'ok' },
      { getFile: async () => { const e = new Error('gone'); e.code = 'E_IO'; throw e; }, extract: __p08.x(), signal: new AbortController().signal }, null),
  }));
  // code
  expect(r.code.offsets).toBe('cp');
  expect(Object.keys(r.code.doc).sort()).toEqual(['content', 'meta', 'symbols']);
  expect(r.code.segments.symbol).toContainEqual({ char_start: expect.any(Number), char_end: expect.any(Number), line: 3, symbol: 'render_kestrel' });
  const s = r.code.segments.symbol.find((x) => x.symbol === 'render_kestrel');
  expect([...r.code.doc.content].slice(s.char_start, s.char_end).join('')).toBe('render_kestrel');
  expect(r.code.doc.symbols).toContain('render_kestrel');
  expect(r.code.files).toEqual({ embedded_title: null });
  expect(r.code.enqueue).toBeUndefined();
  // pdf: page segments, pages field, title
  expect(r.pdf.segments.content.map((x) => x.page)).toEqual([1, 2, 3]);
  expect(r.pdf.files.pages).toBe(3);
  expect(r.pdf.files.embedded_title).toBe('Lease agreement - Draft 2');
  const p2 = r.pdf.segments.content[1];
  expect([...r.pdf.doc.content].slice(p2.char_start, p2.char_end).join('').toLowerCase()).toContain('security deposit');
  // scanned pdf: OCR pages enqueued with args
  expect(r.scan.enqueue).toEqual({ ocr: 2 });
  expect(r.scan.enqueue_args).toEqual({ ocr: { pages: [1] } });
  // archive member names -> doc.meta, no content
  expect(r.zip.doc.content).toBe('');
  expect(r.zip.doc.meta.toLowerCase()).toContain('kestrel');
  expect(r.docx.doc.content.toLowerCase()).toContain('canary docx');
  // srt: cues -> transcript + t segments + subtitles flag
  expect(r.srt.files.subtitles).toBe(1);
  expect(r.srt.doc.transcript.toLowerCase()).toContain('observatory');
  expect(r.srt.segments.transcript[0]).toEqual({ char_start: 0, char_end: expect.any(Number), t_start: expect.any(Number), t_end: expect.any(Number) });
  expect(r.srt.segments.transcript[0].t_end).toBeGreaterThan(r.srt.segments.transcript[0].t_start);
  expect(r.applies).toEqual([true, false, false, false, true, false]);
  expect(r.unsupported).toEqual({ skip: 'E_UNSUPPORTED_FORMAT', producer: 'sift-web-text' });
  expect(r.encrypted.error && r.encrypted.error.code).toMatch(/^E_(ENCRYPTED|CORRUPT)$/);
  expect(r.encrypted.error.retry).toBe(false);
  expect(r.ioError.error).toEqual({ code: 'E_IO', message: 'gone', retry: true });
});

test('meta stage: image EXIF, audio tags, video facts + embedded subtitles, audio-only webm, archive', async ({ page }) => {
  await openHarness(page, srv);
  const r = await page.evaluate(async () => ({
    jpg: await __p08.runStage('meta', 'photos/IMG_4821.jpg', { kind: 'image' }),
    localTaken: new Date(2024, 2, 3, 10, 11, 12).getTime() / 1000,
    rot: await __p08.runStage('meta', 'local:rot6.jpg', { name: 'rot6.jpg', kind: 'image' }),
    heic: await __p08.runStage('meta', 'photos/IMG_5520.heic', { kind: 'image' }),
    song: await __p08.runStage('meta', 'audio/song.mp3', { kind: 'audio' }),
    voice: await __p08.runStage('meta', 'audio/voice note.webm', { kind: 'video' }),
    mov: await __p08.runStage('meta', 'video/Screen Recording 2024-06-02.mov', { kind: 'video' }),
    mkv: await __p08.runStage('meta', 'subs/movie.mkv', { kind: 'video' }),
    zip: await __p08.runStage('meta', 'archives/bundle.zip', { kind: 'archive' }),
    code: await __p08.runStage('meta', 'code/run-backup', { kind: 'other' }),
    svg: await __p08.runStage('meta', 'net/remote.svg', { kind: 'image' }),
  }));
  expect(r.jpg.offsets).toBe('cp');
  expect(r.jpg.files).toMatchObject({ kind: 'image', mime: 'image/jpeg', lang: null, width: 1600, height: 1000, camera: 'Apple iPhone 13', gps: 0 });
  expect(r.jpg.files.taken_at).toBe(r.localTaken);                            // no offset tag: local wall-clock time
  expect(r.jpg.doc.meta).toContain('Apple iPhone 13');
  expect(r.rot.files).toMatchObject({ width: 40, height: 80, camera: 'Canon EOS R5', gps: 1 });
  expect(r.rot.files.taken_at).toBe(Date.UTC(2023, 6, 14, 16, 30, 0) / 1000);  // OffsetTimeOriginal +02:00
  expect(r.heic.files.kind).toBe('image');
  expect(r.heic.files.width).toBeGreaterThan(0);
  expect(r.song.files.kind).toBe('audio');
  expect(r.song.files.duration).toBeGreaterThan(0);
  expect(r.song.files.audio_tags).toBe(1);
  expect(r.song.doc.meta.toLowerCase()).toContain('pelican brass');
  expect(r.voice.files.kind).toBe('audio');
  expect(r.voice.files.mime).toBe('audio/webm');
  expect(r.voice.files.width).toBeUndefined();
  expect(r.mov.files.kind).toBe('video');
  expect(r.mov.files.duration).toBeGreaterThan(5);
  expect(r.mov.files.width).toBeGreaterThan(0);
  expect(r.mov.files.subtitles).toBe(0);
  expect(r.mkv.files).toMatchObject({ kind: 'video', subtitles: 1 });
  expect(r.mkv.doc.transcript.toLowerCase()).toContain('observatory');
  const seg = r.mkv.segments.transcript.find((x) => r.mkv.doc.transcript.slice(x.char_start, x.char_end).toLowerCase().includes('observatory'));
  expect(seg.t_start).toBeCloseTo(1.0, 1);
  expect(seg.t_end).toBeGreaterThan(seg.t_start);
  expect(r.zip.files.kind).toBe('archive');
  expect(r.zip.doc).toBeUndefined();                                         // doc.meta belongs to the text stage
  expect(r.code.files).toMatchObject({ kind: 'code', lang: 'python' });
  expect(r.svg.files.kind).toBe('image');
});

test('stage constants mirror shared/constants.json', async () => {
  const C = JSON.parse(readFileSync(path.join(ROOT, 'site/app/shared/constants.json'), 'utf8'));
  const meta = await import(path.join(ROOT, 'site/app/engine/web/stages/meta.js'));
  const text = await import(path.join(ROOT, 'site/app/engine/web/stages/text.js'));
  expect(meta.K.textSec).toBe(C.timeouts.textSec);
  expect(meta.K.maxChars).toBe(C.limits.maxChars);
  expect(meta.K.priorityMetaText).toBe(C.priorities.metaText);
  expect(meta.stage.priority).toBe(C.priorities.metaText);
  expect(meta.stage.version).toBe(C.stageVersions.meta);
  expect(text.K.textSec).toBe(C.timeouts.textSec);
  expect(text.K.maxChars).toBe(C.limits.maxChars);
  expect(text.K.ocrMaxPagesPerPdf).toBe(C.limits.ocrMaxPagesPerPdf);
  expect(text.K.priorityOcrScreens).toBe(C.priorities.ocrScreens);
  expect(text.stage.version).toBe(C.stageVersions.text);
  expect(text.stage.timeoutMs({})).toBe(C.timeouts.textSec * 1000);
  expect(meta.stage.timeoutMs({ kind: 'video' })).toBe(2 * C.timeouts.textSec * 1000);
  expect(C.limits.webImageMaxPixels).toBe(100000000);
});
