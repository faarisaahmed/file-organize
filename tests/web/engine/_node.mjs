// Node-side helpers for the P07 engine specs: sqlite-wasm 3.55.0 (the vendored build) on an in-memory database with
// the real schema, the shared JSON files, the real core modules (P01) as deps, and tiny fakes. Owner: P07.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const APP = path.join(ROOT, 'site/app');
export const mod = (rel) => import(pathToFileURL(path.join(APP, rel)).href);

let sqlite3P;
export function loadSqlite() {
  sqlite3P ??= (async () => {
    const vend = path.join(APP, 'vendor/sqlite');
    let mjs; let wasm;
    if (existsSync(path.join(vend, 'sqlite3.mjs'))) { mjs = path.join(vend, 'sqlite3.mjs'); wasm = path.join(vend, 'sqlite3.wasm'); }
    else {
      const dist = path.join(ROOT, 'node_modules/@sqlite.org/sqlite-wasm/dist');
      mjs = path.join(dist, readdirSync(dist).find((f) => /^sqlite3-bundler-friendly.*\.mjs$/.test(f)));
      wasm = path.join(dist, 'sqlite3.wasm');
    }
    const m = await import(pathToFileURL(mjs).href);
    const init = m.default ?? m.t;
    const bytes = readFileSync(wasm);
    const { warn, error } = console;
    console.warn = console.error = () => {};
    try {
      return await init({
        instantiateWasm(imports, ok) { WebAssembly.instantiate(bytes, imports).then((r) => ok(r.instance, r.module)); return {}; },
        print: () => {}, printErr: () => {},
      });
    } finally { console.warn = warn; console.error = error; }
  })();
  return sqlite3P;
}

export function sharedData() {
  const d = path.join(APP, 'shared');
  const j = (n) => JSON.parse(readFileSync(path.join(d, `${n}.json`), 'utf8'));
  return { constants: j('constants'), filetypes: j('filetypes'), languages: j('languages'), labels: j('labels') };
}

export const SQL = () => ({
  schema: readFileSync(path.join(APP, 'shared/schema.sql'), 'utf8'),
  journal: readFileSync(path.join(APP, 'shared/journal.sql'), 'utf8'),
});

/** Fresh in-memory index + journal + thumbs Db wrappers (db.js). */
export async function memoryDbs() {
  const sqlite3 = await loadSqlite();
  const { Db, migrate, THUMBS_SQL } = await mod('engine/web/db.js');
  const sql = SQL();
  const mk = (name, schema, fts) => {
    const raw = new sqlite3.oo1.DB(':memory:', 'c');
    raw.exec('PRAGMA foreign_keys=ON');
    if (schema) migrate(raw, schema, { fts });
    return new Db(raw, { name, sqlite3 });
  };
  const index = mk('index', sql.schema, true);
  const journal = mk('journal', sql.journal, false);
  const thumbs = mk('thumbs', null, false);
  thumbs.exec(THUMBS_SQL);
  return { sqlite3, index, journal, thumbs, close() { index.close(); journal.close(); thumbs.close(); } };
}

export async function coreDeps() {
  const [{ derive, bestDate }, { nameText, pathText }, { nameKey }, { classify, isBundle }] = await Promise.all([
    mod('engine/core/derive.js'), mod('engine/core/identifiers.js'), mod('engine/core/naming.js'), mod('engine/core/exclusions.js')]);
  return { derive, bestDate, nameText, pathText, nameKey, classify, isBundle };
}

/** A fake browser stage. */
export function fakeStage(name, o = {}) {
  return {
    name, lane: o.lane || 'io', version: o.version || 1, priority: o.priority ?? 1, requires: o.requires || [],
    needsModel: o.needsModel || null,
    applies: o.applies || (() => true),
    priorityFor(f) { return o.priorityFor ? o.priorityFor(f) : this.priority; },
    cost: () => 1, timeoutMs: () => o.timeoutMs || 5000,
    run: o.run || (async () => ({})),
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, ms = 5000, step = 10) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('until: timed out');
    await sleep(step);
  }
}

/** Insert a root row; returns its id. */
export function addRoot(db, name = 'Docs', kind = 'handle') {
  return db.run("INSERT INTO roots(kind, path, name, state, added_at) VALUES (?, NULL, ?, 'ok', 0)", [kind, name]).lastId;
}
