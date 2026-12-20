// Landing, privacy and 404 pages (docs/SPEC.md §3.15). Owner: P15. node --test tests/audit/*.test.mjs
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

test('landing: the three actions and the sections of §3.15', () => {
  const h = read('index.html');
  assert.match(h, /<a class="button primary" id="open-web" href="\.\/app\/">Open the web app<\/a>/);
  assert.match(h, /<a class="button" id="try-demo" href="\.\/app\/\?demo">Try the sample library<\/a>/);
  assert.match(h, /<a class="button" id="get-mac" href="#mac">Get the Mac app<\/a>/);
  assert.match(h, /<section id="mac"/);
  assert.match(h, /href="\.\/privacy\.html"/);
  for (const s of ['How it finds things', 'Browser or Mac?', 'Private by design', 'Get the Mac app']) assert.ok(h.includes(s), s);
  assert.match(h, /src="\.\/screenshot\.png" width="1200" height="707" alt="[^"]{20,}"/);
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
});

test('screenshot and favicon are small', () => {
  assert.ok(fs.statSync(path.join(SITE, 'screenshot.png')).size < 200 * 1024);
  assert.ok(fs.statSync(path.join(SITE, 'favicon.svg')).size < 4 * 1024);
  const png = fs.readFileSync(path.join(SITE, 'screenshot.png'));
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 707);
});
