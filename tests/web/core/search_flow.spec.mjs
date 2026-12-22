// search_flow.js vectors against sqlite-wasm in Chromium (docs/SPEC.md §6.8, §14.1 P01): the exact build and
// module the browser engine ships (site/app/vendor/sqlite/), loaded by a page on the Pages-like dev server.
// search/facets/home/matches/gettext.json over tests/vectors/corpus.json must match byte-for-byte; the
// time-zone-sensitive pure vectors (query, naming, derive) are re-run in the page as well, so the ports are proven
// in the real browser runtime (regex /u features, Intl time zones, TextEncoder) and not only in Node.
import { test, expect } from 'playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, requestLog } from '../lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const NOW = 1797700000.0;

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.use({ timezoneId: 'Europe/Lisbon' });

async function openHarness(page) {
  const base = srv.appUrl + '__p01__/';
  // A blank same-origin page plus the harness module and the vectors, served from the repo by Playwright (the dev
  // server only serves site/). Everything else (engine/core/*.js, shared/*.json, vendor/sqlite) is the real site.
  await page.route(base + '**', (route) => {
    const rel = new URL(route.request().url()).pathname.split('/__p01__/')[1];
    if (rel === 'index.html') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>P01 core</title>' });
    if (rel === 'corpus.mjs') return route.fulfill({ contentType: 'text/javascript', path: path.join(ROOT, 'tests/web/core/corpus.mjs') });
    if (/^vectors\/[a-z0-9_-]+\.json$/.test(rel)) return route.fulfill({ contentType: 'application/json', path: path.join(ROOT, 'tests', rel) });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  const log = requestLog(page, srv.origin);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.message)));
  await page.goto(base + 'index.html');
  return { base, log, errors };
}

test('search family vectors over corpus.json on sqlite-wasm in Chromium', async ({ page }) => {
  test.setTimeout(120_000);
  const h = await openHarness(page);
  const res = await page.evaluate(async ({ base, now }) => {
    const app = new URL('../', base).href;
    const json = async (u) => (await fetch(u)).json();
    const [{ default: init }, sf, harness] = await Promise.all([
      import(app + 'vendor/sqlite/sqlite3.mjs'), import(app + 'engine/core/search_flow.js'), import(base + 'corpus.mjs'),
    ]);
    const sqlite3 = await init({ print: () => {}, printErr: () => {} });
    const shared = Object.fromEntries(await Promise.all(['constants', 'filetypes', 'languages', 'labels']
      .map(async (n) => [n, await json(app + `shared/${n}.json`)])));
    const schema = await (await fetch(app + 'shared/schema.sql')).text();
    const corpus = await json(base + 'vectors/corpus.json');
    const vec = {};
    for (const n of ['search', 'facets', 'home', 'matches', 'gettext']) vec[n] = (await json(base + `vectors/${n}.json`)).entries;
    const db = harness.openCorpus(sqlite3, schema, corpus);
    try {
      const t0 = performance.now();
      const out = harness.runFamily(sf, harness.adapter(db), vec, { now, shared });
      return { ...out, version: sqlite3.version.libVersion, ms: performance.now() - t0, tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
    } finally {
      db.close();
    }
  }, { base: h.base, now: NOW });
  expect(res.tz).toBe('Europe/Lisbon');
  expect(res.version).toBe('3.55.0');
  for (const f of res.failures.slice(0, 3)) expect(f.got, `${f.file}#${f.index} ${JSON.stringify(f.input)}`).toEqual(f.want);
  expect(res.failures).toEqual([]);
  expect(res.counts['search.json']).toBeGreaterThanOrEqual(120);
  expect(res.counts['facets.json']).toBeGreaterThanOrEqual(40);
  expect(res.counts['home.json']).toBeGreaterThanOrEqual(4);
  expect(res.counts['matches.json']).toBeGreaterThanOrEqual(40);
  expect(res.counts['gettext.json']).toBeGreaterThanOrEqual(30);
  expect(h.log.external()).toEqual([]);
  expect(h.errors).toEqual([]);
});

test('query, naming and derive vectors in Chromium (Intl time zones, regex /u)', async ({ page }) => {
  const h = await openHarness(page);
  const res = await page.evaluate(async ({ base, now }) => {
    const app = new URL('../', base).href;
    const json = async (u) => (await fetch(u)).json();
    const [query, naming, derive, harness] = await Promise.all([
      import(app + 'engine/core/query.js'), import(app + 'engine/core/naming.js'), import(app + 'engine/core/derive.js'),
      import(base + 'corpus.mjs'),
    ]);
    const shared = Object.fromEntries(await Promise.all(['constants', 'filetypes', 'languages', 'labels']
      .map(async (n) => [n, await json(app + `shared/${n}.json`)])));
    const bad = [];
    const same = (a, b) => JSON.stringify(sortKeys(harness.norm(a))) === JSON.stringify(sortKeys(b));
    let n = 0;
    for (const e of (await json(base + 'vectors/query.json')).entries) {
      n++;
      const o = e.opts;
      const cq = query.build(e.q, { now, home: o.home, naturalDates: o.naturalDates, prefixLast: o.prefixLast, shared });
      if (JSON.stringify(sortKeys(harness.norm(cq.toJSON()))) !== JSON.stringify(sortKeys(e.out))) bad.push(['query', e.q]);
    }
    for (const e of (await json(base + 'vectors/naming.json')).entries) {
      n++;
      let got;
      if (e.fn === 'sanitize') got = naming.sanitize(e.in);
      else if (e.fn === 'name_key') got = naming.nameKey(e.in);
      else if (e.fn === 'suggest_name') got = naming.suggestName(e.file, e.smartTitle, e.tz);
      else if (e.fn === 'resolve_conflict') got = naming.resolveConflict(e.in, new Set(e.taken));
      else if (e.fn === 'sanitize_windows') got = naming.sanitize(e.in, true);
      else if (e.fn === 'windows_name') got = naming.windowsName(e.in);
      else if (e.fn === 'windows_problems') got = naming.windowsProblems(e.in);
      else if (e.fn === 'windows_path') got = naming.windowsPath(e.in);
      else if (e.fn === 'shorten_name') got = naming.shortenName(e.in, e.max);
      else if (e.fn === 'suggest_name_windows') got = naming.suggestName(e.file, e.smartTitle, e.tz, true);
      else if (e.fn === 'expand_template_windows') got = naming.expandTemplate(e.tpl, e.file, e.tz, true);
      else if (e.fn === 'expand_template') got = naming.expandTemplate(e.tpl, e.file, e.tz);
      else got = `no check for ${e.fn}`;           // a new kind of vector needs its line here
      if (!same(got, e.out)) bad.push(['naming', e.fn, got, e.out]);
    }
    for (const e of (await json(base + 'vectors/derive.json')).entries) {
      n++;
      const got = derive.derive(structuredClone(e.file), e.doc, e.segments, e.labels, shared, e.tz);
      if (JSON.stringify(sortKeys(harness.norm(got))) !== JSON.stringify(sortKeys(e.out))) bad.push(['derive', e.file.name]);
    }
    return { n, bad };
    function sortKeys(v) {
      if (Array.isArray(v)) return v.map(sortKeys);
      if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
      return v;
    }
  }, { base: h.base, now: NOW });
  expect(res.bad).toEqual([]);
  expect(res.n).toBeGreaterThan(400);
  expect(h.errors).toEqual([]);
});
