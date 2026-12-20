// search_flow.js vectors (search/facets/home/matches/gettext.json over corpus.json) in Node on the same
// sqlite-wasm 3.55.0 build the browser ships (docs/SPEC.md §6.8, §14.1 P01). The required browser run is
// tests/web/core/search_flow.spec.mjs (Chromium); this one is the fast loop and also covers the adapter contract.
import { ROOT, vectors, readJson, shared, NOW } from './_util.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as sf from '../../../site/app/engine/core/search_flow.js';
import { SiftError } from '../../../site/app/engine/contract.js';
import { openCorpus, adapter, runFamily } from '../../web/core/corpus.mjs';

const SH = shared();

function locateSqlite() {
  const vend = path.join(ROOT, 'site/app/vendor/sqlite');
  if (existsSync(path.join(vend, 'sqlite3.mjs')) && existsSync(path.join(vend, 'sqlite3.wasm'))) {
    return { mjs: path.join(vend, 'sqlite3.mjs'), wasm: path.join(vend, 'sqlite3.wasm') };
  }
  const dist = path.join(ROOT, 'node_modules/@sqlite.org/sqlite-wasm/dist');
  const bf = readdirSync(dist).find((f) => /^sqlite3-bundler-friendly.*\.mjs$/.test(f));
  return { mjs: path.join(dist, bf), wasm: path.join(dist, 'sqlite3.wasm') };
}

let sqlite3P;
function loadSqlite() {
  sqlite3P ??= (async () => {
    const loc = locateSqlite();
    const mod = await import(pathToFileURL(loc.mjs).href);
    const init = mod.default ?? mod.t;
    const wasm = readFileSync(loc.wasm);
    const { warn, error } = console;
    console.warn = console.error = () => {}; // the opfs VFS installers complain about the missing OPFS in Node
    try {
      return await init({
        instantiateWasm(imports, onSuccess) {
          WebAssembly.instantiate(wasm, imports).then((r) => onSuccess(r.instance, r.module));
          return {};
        },
        print: () => {},
        printErr: () => {},
      });
    } finally {
      console.warn = warn;
      console.error = error;
    }
  })();
  return sqlite3P;
}

async function corpusDb() {
  const sqlite3 = await loadSqlite();
  const schema = readFileSync(path.join(ROOT, 'site/app/shared/schema.sql'), 'utf8');
  return openCorpus(sqlite3, schema, readJson('tests/vectors/corpus.json'));
}

test('search family vectors over corpus.json (sqlite-wasm in Node)', async () => {
  const db = await corpusDb();
  try {
    const vec = {
      search: vectors('search.json'), facets: vectors('facets.json'), home: vectors('home.json'),
      matches: vectors('matches.json'), gettext: vectors('gettext.json'),
    };
    const { counts, failures } = runFamily(sf, adapter(db), vec, { now: NOW, shared: SH });
    for (const f of failures.slice(0, 5)) {
      assert.deepEqual(f.got, f.want, `${f.file}#${f.index} ${JSON.stringify(f.input)}`);
    }
    assert.equal(failures.length, 0);
    assert.ok(counts['search.json'] >= 120 && counts['facets.json'] >= 40 && counts['home.json'] >= 4 &&
      counts['matches.json'] >= 40 && counts['gettext.json'] >= 30, JSON.stringify(counts));
  } finally {
    db.close();
  }
});

test('adapter contract: check() runs between statements and E_SUPERSEDED propagates; getText errors', async () => {
  const db = await corpusDb();
  try {
    const base = adapter(db);
    let checks = 0;
    const counting = { all: (s, p) => base.all(s, p), check() { checks++; } };
    const r = sf.runSearch(counting, 'invoice', { limit: 5 }, NOW, SH);
    assert.ok(r.hits.length > 0);
    assert.equal(typeof r.tookMs, 'number');
    assert.ok(checks >= 3, `check() called ${checks} times`);
    // a newer call on the channel: the first check() after the count throws, and nothing else runs
    let n = 0;
    const superseding = {
      all: (s, p) => { n++; return base.all(s, p); },
      check() { throw new SiftError('E_SUPERSEDED', 'superseded'); },
    };
    assert.throws(() => sf.runSearch(superseding, 'invoice', {}, NOW, SH), (e) => e instanceof SiftError && e.code === 'E_SUPERSEDED');
    assert.equal(n, 1, 'only the count ran before the check');
    assert.throws(() => sf.runFacets(superseding, 'invoice', NOW, SH), (e) => e.code === 'E_SUPERSEDED');
    assert.throws(() => sf.runGetText(base, 1, 'name', 0, 10, null, NOW, SH), (e) => e.code === 'E_BAD_REQUEST');
    assert.throws(() => sf.runGetText(base, 999999, 'content', 0, 10, null, NOW, SH), (e) => e.code === 'E_NOT_FOUND');
  } finally {
    db.close();
  }
});

test('markName re-marks plain names in code points (astral characters)', () => {
  assert.equal(sf.markName('😀 Invoice march.pdf', 'x \x02invoice\x03 y'), '😀 \x02Invoice\x03 march.pdf');
  assert.equal(sf.markName('a𠀀b report', '\x02report\x03 \x02a\x03'), '\x02a\x03𠀀b \x02report\x03');
  assert.equal(sf.markName('plain.txt', 'no markers'), null);
  assert.equal(sf.markName('plain.txt', '\x02zzz\x03'), null);
});

test('safety: random hostile queries never throw and always yield SQL/MATCH that SQLite accepts', async () => {
  const db = await corpusDb();
  const { build } = await import('../../../site/app/engine/core/query.js');
  const plan = await import('../../../site/app/engine/core/plan.js');
  try {
    let seed = 7;
    const r = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; };
    const alphabet = ['a', 'b', 'Z', '0', '9', ' ', ' ', '"', "'", '(', ')', '-', '*', ':', ',', '.', '/', '\\', '%', '_',
      '~', '|', '&', ';', '\x00', '\u00a0', '😀', '𠀀', 'é', '\u0301', 'ß', '٣', 'NEAR', 'NOT', 'OR', 'AND', 'tag:', 'type:',
      'in:', 'date:', 'size:', 'is:', 'has:', 'name:', 'said:', 'lang:', 'ext:', 'label:', 'kind:', '{', '}', '^', '$', '+'];
    const ad = adapter(db);
    for (let i = 0; i < 300; i++) {
      let q = '';
      const n = Math.floor(r() * 30);
      for (let k = 0; k < n; k++) q += alphabet[Math.floor(r() * alphabet.length)];
      for (const prefixLast of [false, true]) {
        const cq = build(q, { now: NOW, home: '/Users/u', prefixLast, shared: SH });
        const stmts = [plan.planCount(cq), plan.planPage(cq, 10, { limit: 5 }, SH), plan.planNames(cq, { limit: 5 }),
          ...plan.planFacets(cq, NOW, SH).map(([, s, p]) => [s, p])].filter(Boolean);
        for (const [sql, params] of stmts) {
          assert.doesNotThrow(() => ad.all(sql, params), `${JSON.stringify(q)} -> ${sql.slice(0, 120)}`);
        }
        // user text reaches SQL only as bound parameters: the SQL text never contains the user's quotes/semicolons
        assert.ok(!/;/.test(cq.where), q);
        const res = sf.runSearch(ad, q, { mode: prefixLast ? 'typing' : 'submit', limit: 5 }, NOW, SH);
        assert.ok(Array.isArray(res.hits));
      }
    }
  } finally {
    db.close();
  }
});

test('tier: total <= rankCap is ranked for filter-only and empty queries too; above it recent (§6.1, §8.2)', async () => {
  const db = await corpusDb();
  try {
    const a = adapter(db);
    for (const q of ['type:pdf', 'is:screenshot', '', 'invoice']) {
      for (const limit of [50, 0]) {
        const r = sf.runSearch(a, q, { limit }, NOW, SH);
        assert.ok(r.total > 0 && r.total <= SH.constants.search.rankCap, `${q}: ${r.total}`);
        assert.equal(r.tier, 'ranked', `${JSON.stringify(q)} limit ${limit}`);
        const small = { ...SH, constants: { ...SH.constants, search: { ...SH.constants.search, rankCap: r.total - 1 } } };
        const s = sf.runSearch(a, q, { limit }, NOW, small);
        assert.equal(s.tier, 'recent', `${JSON.stringify(q)} limit ${limit} over a lowered rankCap`);
        assert.equal(s.total, r.total);
      }
    }
    // filter-only rows stay newest first whatever the label
    const r = sf.runSearch(a, '', { limit: 20 }, NOW, SH);
    const dates = r.hits.map((h) => h.date);
    assert.deepEqual(dates, [...dates].sort((x, y) => y - x));
  } finally {
    db.close();
  }
});
