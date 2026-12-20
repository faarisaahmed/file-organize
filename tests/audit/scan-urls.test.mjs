// tools/scan_external_urls.mjs (docs/SPEC.md §12 G1/G2, §13.6). Owner: P15. node --test tests/audit/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanDir, ALLOW } from '../../tools/scan_external_urls.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCANNER = path.join(ROOT, 'tools/scan_external_urls.mjs');

function tree(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-scan-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.writeFileSync(path.join(d, rel), text);
  }
  return d;
}

test('a third-party URL anywhere fails, with file and context', () => {
  const d = tree({ 'app/ui/x.js': 'fetch("https://cdn.example.org/lib.js")', 'index.html': '<img src="//ok-relative.png">' });
  const r = scanDir(d);
  assert.equal(r.ok, false);
  assert.deepEqual(r.hits.map((h) => [h.file, h.host]), [['app/ui/x.js', 'cdn.example.org']]);
  assert.match(r.hits[0].context, /fetch/);
  const cli = spawnSync(process.execPath, [SCANNER, d], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /cdn\.example\.org/);
});

test('an allowed host is allowed only in its listed files', () => {
  const ok = tree({ 'app/vendor/tesseract/worker.min.js': 'x="https://cdn.jsdelivr.net/npm/tesseract.js-core@v"' });
  assert.equal(scanDir(ok).ok, true);
  const bad = tree({ 'app/ui/views/home.js': 'x="https://cdn.jsdelivr.net/npm/whatever"' });
  assert.deepEqual(scanDir(bad).hits.map((h) => h.host), ['cdn.jsdelivr.net']);
});

test('own site and own repository are fine; other github.com paths are not', () => {
  const d = tree({
    'index.html': '<a href="https://github.com/faarisaahmed/file-organize">s</a> https://faarisaahmed.github.io/file-organize/install.sh',
    'privacy.html': '<a href="https://github.com/someone-else/tracker">x</a>',
  });
  assert.deepEqual(scanDir(d).hits.map((h) => [h.file, h.host]), [['privacy.html', 'github.com']]);
});

test('ws:// and wss:// are URLs too; binaries are not scanned', () => {
  const d = tree({ 'app/a.js': 'new WebSocket("wss://socket.example.net/x")', 'app/b.wasm': 'https://evil.example.com' });
  assert.deepEqual(scanDir(d).hits.map((h) => h.host), ['socket.example.net']);
});

test('every allow entry has a reason and file patterns', () => {
  for (const a of ALLOW) {
    assert.ok(a.host && a.why && a.why.length > 10, a.host);
    assert.ok(Array.isArray(a.files) && a.files.length && a.files.every((re) => re instanceof RegExp), a.host);
  }
});

test('the real site (site/ without vendor) is clean', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-scan-site-'));
  fs.cpSync(path.join(ROOT, 'site'), d, { recursive: true, filter: (src) => !/[/\\](vendor|models)([/\\]|$)/.test(path.relative(path.join(ROOT, 'site'), src)) });
  const r = scanDir(d);
  assert.deepEqual(r.hits, []);
  execFileSync(process.execPath, [SCANNER, d], { stdio: 'pipe' });
});
