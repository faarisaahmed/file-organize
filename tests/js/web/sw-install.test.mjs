// The service worker's install while a CDN still serves files of the previous version (GitHub Pages: up to 10 minutes
// after a deploy). sw.js runs as it is, in a vm with stand-ins for the worker globals. No browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../../../site/app/sw.js', import.meta.url), 'utf8');
const BASE = 'https://example.test/file-organize/app/';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const NEW = { 'app.js': 'new app', 'ui/a.css': 'new css' };

/** @param {(path:string, fresh:boolean)=>string|null} serve  body for a file; `fresh`: asked for by version */
async function install(serve) {
  const handlers = {}; const asked = []; const store = new Map();
  const cache = {
    keys: async () => [...store.keys()].map((url) => ({ url })),
    match: async (k) => store.get(String(k.url || k)),
    put: async (k, r) => { store.set(String(k.url || k), r); },
    delete: async (k) => store.delete(String(k.url || k)),
  };
  const self = {
    location: { href: `${BASE}sw.js`, origin: 'https://example.test' }, addEventListener: (t, f) => { handlers[t] = f; },
    registration: { scope: BASE }, clients: { claim: async () => {} }, skipWaiting() {},
  };
  const manifest = { version: 'v2-abc', files: Object.entries(NEW).map(([url, body]) => ({ url: `./${url}`, sha256: sha(body), bytes: body.length })) };
  const ctx = {
    self, URL, Headers, Response, Request, Uint8Array, crypto: webcrypto, console, setTimeout, clearTimeout,
    caches: { open: async () => cache, keys: async () => [], delete: async () => true, match: async () => undefined },
    importScripts: () => { for (const k of new Set(SRC.match(/self\.[A-Z_]{4,}/g) || [])) self[k.slice(5)] = manifest; },
    fetch: async (u) => {
      const url = new URL(u); asked.push(url.pathname.slice(new URL(BASE).pathname.length) + url.search);
      const body = serve(url.pathname.slice(new URL(BASE).pathname.length), url.searchParams.get('v') === 'v2-abc');
      return body === null ? new Response('gone', { status: 404 }) : new Response(body);
    },
  };
  vm.runInNewContext(SRC, ctx);
  let done;
  handlers.install({ waitUntil: (p) => { done = p; } });
  await done;
  return { asked, stored: Object.fromEntries(await Promise.all([...store].map(async ([k, r]) => [k.slice(BASE.length), await r.text()]))) };
}

test('files that match are asked for once', async () => {
  const r = await install((p) => NEW[p]);
  assert.deepEqual(r.asked.sort(), ['app.js', 'ui/a.css']);
  assert.deepEqual(r.stored, NEW);
});

test('an old or missing copy at the CDN: asked for again by version, stored under the plain address', async () => {
  const r = await install((p, fresh) => (fresh ? NEW[p] : p === 'app.js' ? 'old app' : null));
  assert.deepEqual(r.asked.sort(), ['app.js', 'app.js?v=v2-abc', 'ui/a.css', 'ui/a.css?v=v2-abc']);
  assert.deepEqual(r.stored, NEW);
});

test('a file that never matches still fails the whole install and stores nothing', async () => {
  await assert.rejects(install((p) => (p === 'app.js' ? 'tampered' : NEW[p])), /app\.js: hash mismatch/);
});
