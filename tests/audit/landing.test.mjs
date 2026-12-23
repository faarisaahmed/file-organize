// Landing, privacy and 404 pages (docs/SPEC.md §3.15). Owner: W3-SHOWCASE (was P15). node --test tests/audit/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../site');
const read = (f) => fs.readFileSync(path.join(SITE, f), 'utf8');
const PAGES = ['index.html', 'privacy.html', '404.html'];

test('static pages: no script, strict CSP, no referrer, no inline styles', () => {
  for (const f of PAGES) {
    const h = read(f);
    assert.doesNotMatch(h, /<script\b/i, f);
    assert.match(h, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'">/, f);
    assert.match(h, /<meta name="referrer" content="no-referrer">/, f);
    assert.doesNotMatch(h, /\sstyle=|<style\b|\son[a-z]+=/i, f);
  }
});

test('landing: the actions and the sections of §3.15 (v2)', () => {
  const h = read('index.html');
  assert.match(h, /<a class="button primary" id="try-demo" href="\.\/app\/\?demo">Try it with sample files<\/a>/);
  assert.match(h, /<a class="button" id="open-web" href="\.\/app\/">Use it on my folders<\/a>/);
  assert.match(h, /<a id="get-mac" href="#mac">Get the Mac app<\/a>/);
  // the primary button is on the right, as in Mac dialogs; network-audit.mjs reads the three links in this order
  assert.deepEqual([...h.matchAll(/id="(open-web|try-demo|get-mac)"/g)].map((m) => m[1]), ['open-web', 'try-demo', 'get-mac']);
  assert.match(h, /<section id="mac"/);
  assert.match(h, /href="\.\/privacy\.html"/);
  for (const s of ["Find any file by what's in it.", 'Text in photos', 'Said in recordings', 'On screen in videos', 'Code, by language', 'Never name a file again',
    'Search by meaning', 'Photo search', 'Private by design', 'Browser or Mac?', 'On Windows too.', 'Get the Mac app']) assert.ok(h.includes(s), s);
  assert.equal((h.match(/<h1\b/g) || []).length, 1);
  assert.match(h, /<details>\s*<summary>/);
});

test('landing: each Mac command is a box of its own that wraps', () => {
  const [, pre] = /<pre>([\s\S]*?)<\/pre>/.exec(read('index.html'));
  const cmds = [...pre.matchAll(/<code>([^<]+)<\/code>/g)].map((m) => m[1]);
  assert.equal(cmds.length, 4);
  assert.ok(cmds.every((c) => !c.includes('\n')));
  assert.match(read('landing.css'), /pre code \{[^}]*white-space: pre-wrap/);
});

/** Width and height of a WebP file (VP8, VP8L or VP8X). */
function webpSize(b) {
  assert.equal(b.toString('latin1', 0, 4) + b.toString('latin1', 8, 12), 'RIFFWEBP');
  const kind = b.toString('latin1', 12, 16);
  if (kind === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
  if (kind === 'VP8L') { const n = b.readUInt32LE(21); return [1 + (n & 0x3fff), 1 + ((n >> 14) & 0x3fff)]; }
  return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
}

test('landing pictures: light and dark, real width and height, alt text, within the size budget, none left over', () => {
  const h = read('index.html');
  const pics = [...h.matchAll(/<picture>([\s\S]*?)<\/picture>/g)].map((m) => m[1]);
  assert.equal(pics.length, 8);
  const used = new Set();
  for (const p of pics) {
    const [, dark] = /<source srcset="\.\/(assets\/landing\/[a-z-]+-dark\.webp)" media="\(prefers-color-scheme: dark\)">/.exec(p);
    const [, light, w, ht, alt] = /<img src="\.\/(assets\/landing\/[a-z-]+-light\.webp)" width="(\d+)" height="(\d+)" alt="([^"]*)"/.exec(p);
    assert.equal(dark, light.replace('-light', '-dark'));
    assert.ok(alt.length >= 40, light);
    for (const f of [light, dark]) {
      const b = fs.readFileSync(path.join(SITE, f));
      assert.deepEqual(webpSize(b), [Number(w), Number(ht)], f);
      assert.ok(b.length <= (f.includes('/hero-') ? 350_000 : 80_000), `${f} ${b.length}`);
      used.add(path.basename(f));
    }
  }
  assert.deepEqual(fs.readdirSync(path.join(SITE, 'assets/landing')).sort(), [...used].sort());
});

test('landing.css: nothing from elsewhere, no web font, still under reduced motion', () => {
  const css = read('landing.css');
  assert.doesNotMatch(css, /url\(|@import|@font-face/);
  const moving = css.indexOf('@media (prefers-reduced-motion: no-preference)');
  assert.ok(moving > 0);
  for (const m of css.matchAll(/animation:/g)) assert.ok(m.index > moving, 'every animation is inside the no-preference block');
});

test('landing and privacy links are relative (any --base), 404 links are absolute under /file-organize/', () => {
  for (const f of ['index.html', 'privacy.html']) {
    for (const m of read(f).matchAll(/(?:href|src)="([^"]+)"/g)) {
      const u = m[1];
      assert.ok(u.startsWith('./') || u.startsWith('#') || /^https:\/\/(github\.com\/faarisaahmed\/file-organize|www\.python\.org\/)/.test(u), `${f}: ${u}`);
    }
  }
  for (const m of read('404.html').matchAll(/(?:href|src)="([^"]+)"/g)) assert.ok(m[1].startsWith('/file-organize/'), m[1]);
});

test('external links never send a referrer', () => {
  for (const f of PAGES) {
    for (const m of read(f).matchAll(/<a\s[^>]*href="https:[^"]+"[^>]*>/g)) assert.match(m[0], /rel="noreferrer"/, `${f}: ${m[0]}`);
  }
});

test('privacy page states the shared-origin caveat (§10.9)', () => {
  const h = read('privacy.html');
  assert.match(h, /shared with other projects by the same author/);
  assert.match(h, /network-audit\.mjs/);
  assert.ok(h.includes('Sift also downloads its small built-in meaning-search table (8 MB) from its own site after you add a folder; other helpers download only when you switch them on.'));
});

test('privacy page: every helper of the browser app with its real size and licence', () => {
  const h = read('privacy.html');
  const models = JSON.parse(read('app/shared/models-web.json')).models.filter((m) => m.id !== 'whisper-tiny.en');
  const mb = (ids) => Math.round(models.filter((m) => ids.includes(m.id)).flatMap((m) => m.files).filter((f) => f.serve !== false).reduce((n, f) => n + f.bytes, 0) / 1e6);
  const rows = { 'potion-base-8M': ['potion-base-8M'], TinyCLIP: ['tinyclip-39m'], Moonshine: ['moonshine-base', 'silero-vad'], 'Whisper base': ['whisper-base'], 'PP-OCRv5': ['ppocr-v5'] };
  assert.deepEqual(Object.values(rows).flat().sort(), models.map((m) => m.id).sort());
  for (const [name, ids] of Object.entries(rows)) {
    const row = h.split('<tr>').find((r) => r.includes(name) && r.includes('<td>'));
    assert.ok(row.includes(`<td>${mb(ids)} MB</td>`), `${name} ${mb(ids)}`);
    assert.ok(row.includes(`<td>${models.find((m) => m.id === ids[0]).licence}</td>`), name);
  }
});

test('favicon is small', () => {
  assert.ok(fs.statSync(path.join(SITE, 'favicon.svg')).size < 4 * 1024);
});
