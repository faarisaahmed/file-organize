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

// ------------------------------------------------------------------ v2 (docs/V2-PLAN.md §7.3, W1-CORE)
import { rrf } from '../../../site/app/engine/core/fuse.js';
import { planFiles, planPending } from '../../../site/app/engine/core/plan.js';
import { norm } from '../../web/core/corpus.mjs';

const strip = (r) => { const o = { ...r }; delete o.tookMs; return o; };

test('fuse.json: rrf(), runSearch(..., extra), v2 Home and noClosest, byte-for-byte', async () => {
  const es = vectors('fuse.json');
  assert.ok(es.length >= 25);
  const db = await corpusDb();
  try {
    const a = adapter(db);
    let searches = 0;
    for (const [i, e] of es.entries()) {
      if (e.fn === 'rrf') {
        assert.deepEqual(norm(rrf(e.lists, e.k)), e.out, `fuse.json#${i}`);
      } else if (e.fn === 'home') {
        assert.deepEqual(norm(sf.runHome(a, NOW, SH, e.settings)), e.out, `fuse.json#${i} ${JSON.stringify(e.settings)}`);
      } else {
        assert.equal(e.fn, 'search');
        searches++;
        assert.deepEqual(norm(strip(sf.runSearch(a, e.q, e.opts, NOW, SH, e.extra))), e.out, `fuse.json#${i} ${JSON.stringify(e.q)}`);
      }
    }
    assert.ok(searches >= 15);
  } finally {
    db.close();
  }
});

test('fusion: deterministic, keyword top hit kept, filters applied, extra-only reasons', async () => {
  const db = await corpusDb();
  try {
    const a = adapter(db);
    const plain = sf.runSearch(a, 'invoice', { limit: 200 }, NOW, SH);
    assert.equal(plain.hits.length, plain.total);
    const lexIds = new Set(plain.hits.map((h) => h.id));
    const others = db.selectObjects("SELECT id FROM files WHERE status = 'ok' ORDER BY id").map((r) => r.id).filter((i) => !lexIds.has(i));
    // a meaning list that puts other files first and the lexical #2 at its top
    const items = [plain.hits[1].id, ...others.slice(0, 30)].map((id, n) => ({ id, score: 0.9 - n * 0.01, col: 'content', charStart: 0, charEnd: 60 }));
    const extra = { lists: [{ kind: 'meaning', items }] };
    const r1 = sf.runSearch(a, 'invoice', { limit: 200 }, NOW, SH, extra);
    const r2 = sf.runSearch(a, 'invoice', { limit: 200 }, NOW, SH, structuredClone(extra));
    assert.deepEqual(strip(r1), strip(r2), 'deterministic');
    assert.equal(r1.hits[0].id, plain.hits[0].id, 'the keyword top hit stays first');
    const both = r1.hits.find((h) => h.id === plain.hits[1].id);
    assert.equal(both.reason.kind, plain.hits[1].reason.kind, 'a hit in both lists keeps its keyword reason');
    assert.equal(both.moreReasons, plain.hits[1].moreReasons + 1);
    const only = r1.hits.filter((h) => !lexIds.has(h.id));
    assert.ok(only.length > 0 && only.every((h) => h.reason.kind === 'meaning' && h.reason.col === 'content'));
    assert.ok(only.every((h) => !h.reason.snippetHtml.replace(/<\/?mark>/g, '').includes('<')));
    assert.equal(r1.total, plain.total + others.slice(0, 30).length);
    // filters: a pdf-only query never gets a non-pdf meaning hit
    const pdf = sf.runSearch(a, 'type:pdf invoice', { limit: 50 }, NOW, SH, extra);
    assert.ok(pdf.hits.every((h) => h.kind === 'pdf'));
    // newest sort and typing names tier ignore the lists
    assert.deepEqual(strip(sf.runSearch(a, 'invoice', { sort: 'newest' }, NOW, SH, extra)), strip(sf.runSearch(a, 'invoice', { sort: 'newest' }, NOW, SH)));
  } finally {
    db.close();
  }
});

test('zero results: correction, closest tier and missing words; prefix hits carry reasons', async () => {
  const db = await corpusDb();
  try {
    const a = adapter(db);
    const r = sf.runSearch(a, 'harbor ferry timetabel', { limit: 50 }, NOW, SH);
    assert.equal(r.corrected, 'harbour ferry timetable');
    assert.ok(r.total > 0 && r.hits.some((h) => /timetable/i.test(h.reason.snippetHtml)));
    assert.deepEqual(r.missing, []);
    const c = sf.runSearch(a, 'harbour ferry zebraquux', { limit: 50 }, NOW, SH);
    assert.equal(c.tier, 'closest');
    assert.deepEqual(c.missing, ['zebraquux']);
    assert.ok(c.total > 0 && c.total <= SH.constants.search.closestMax);
    const n = sf.runSearch(a, 'zebraquux quokkaflux', {}, NOW, SH);
    assert.equal(n.total, 0);
    assert.deepEqual(n.missing, ['zebraquux', 'quokkaflux']);
    for (const q of ['harb', 'lighth', 'kestr']) {
      const h = sf.runSearch(a, q, { limit: 50 }, NOW, SH);
      assert.ok(h.total > 0 && h.hits.every((x) => x.reason !== null), q);
    }
    assert.ok(sf.runSearch(a, 'invoice', {}, NOW, SH).missing.length === 0);
  } finally {
    db.close();
  }
});

test('home(): kinds, langs, added and saved counts', async () => {
  const db = await corpusDb();
  try {
    const h = sf.runHome(adapter(db), NOW, SH, { 'saved.seenAt': { 1: 1790000000 } });
    assert.ok(h.kinds.length > 0 && h.kinds.every((k) => k.count > 0 && k.raw === `type:${k.value}`));
    assert.ok(h.langs.length > 0 && h.langs.length <= 12 && h.langs.every((l) => l.raw === `lang:${l.value}`));
    assert.ok(h.added.length > 0 && h.added.length <= 12);
    assert.ok(h.saved.every((s) => typeof s.count === 'number' && typeof s.newCount === 'number' && s.newCount <= s.count));
    const s1 = h.saved.find((s) => s.id === 1);
    if (s1.count) assert.equal(s1.newCount, s1.count);
  } finally {
    db.close();
  }
});

test('home(): saved `in:~/…` counts keep the folder filter when the home folder is given (Python twin: test_home_saved…)', async () => {
  const db = await corpusDb();
  try {
    const a = adapter(db);
    const top = a.all("SELECT folder FROM files WHERE status = 'ok' ORDER BY folder LIMIT 1", [])[0].folder;
    const home = top.slice(0, top.lastIndexOf('/'));
    const q = `in:"~/${top.slice(home.length + 1)}"`;
    db.exec({ sql: "INSERT INTO saved_searches(id, name, query, pinned, created_at) VALUES (900, 'Tilde', ?, 1, 0)", bind: [q] });
    const found = sf.runSearch(a, q, { home }, NOW, SH).total;
    const live = a.all("SELECT count(*) AS n FROM files WHERE status IN ('ok', 'offline')", [])[0].n;
    assert.ok(found > 0 && found < live);
    assert.equal(sf.runHome(a, NOW, SH, {}, home).saved.find((s) => s.id === 900).count, found);
  } finally {
    db.close();
  }
});

test("pendingDeep: a row blocked 'unavailable:<stage>' waits for nothing; needs_model still counts", async () => {
  const db = await corpusDb();
  try {
    const a = adapter(db);
    const id = a.all("SELECT id FROM files WHERE status = 'ok' ORDER BY id LIMIT 1", [])[0].id;
    db.exec({ sql: 'DELETE FROM tasks WHERE file_id = ?', bind: [id] });
    const pending = () => Boolean(a.all(...planFiles([id]))[0].pending_deep);
    const speech = () => (a.all(...planPending()).find((r) => r.stage === 'speech') || { n: 0 }).n;
    const n0 = speech();
    const put = (stage, state, error) => db.exec({ sql: 'INSERT OR REPLACE INTO tasks(file_id, stage, state, priority, error, updated_at) VALUES (?, ?, ?, 3, ?, 0)', bind: [id, stage, state, error] });
    assert.equal(pending(), false);
    put('labels', 5, 'unavailable:labels');
    put('speech', 5, 'unavailable:speech');
    assert.equal(pending(), false);
    assert.equal(speech(), n0);
    put('speech', 5, 'needs_model:whisper-tiny.en');
    assert.equal(pending(), true);
    assert.equal(speech(), n0 + 1);
    put('speech', 5, null);
    assert.equal(pending(), true);
    put('speech', 0, null);
    assert.equal(pending(), true);
  } finally {
    db.close();
  }
});
