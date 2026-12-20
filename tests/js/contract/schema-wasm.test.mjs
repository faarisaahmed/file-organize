// Migrations on an empty DB in BOTH engines (§5.4, §14.1 P00): the byte-identical site/app/shared/schema.sql and
// journal.sql apply on sqlite-wasm 3.55.0 (the exact build the browser engine ships), including FTS5 (porter,
// unicode61, trigram), fts5vocab, the external-content triggers, cascades and journal ON DELETE SET NULL, and the
// resulting sqlite_master matches what the stdlib sqlite3 engine (mac/sift/db/migrate.py) produces.
//
// The vendored module (site/app/vendor/sqlite/, gitignored, written by `node tools/vendor.mjs`) is used when
// present; otherwise the identical file from node_modules. In Node there is no OPFS, so the database is :memory:
// (the opfs VFS installers log and give up; that noise is silenced).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from './_util.mjs';

const SHARED = path.join(ROOT, 'site/app/shared');
const SCHEMA = readFileSync(path.join(SHARED, 'schema.sql'), 'utf8');
const JOURNAL = readFileSync(path.join(SHARED, 'journal.sql'), 'utf8');
const SCHEMA_VERSION = 1;

function locateSqlite() {
  const vend = path.join(ROOT, 'site/app/vendor/sqlite');
  if (existsSync(path.join(vend, 'sqlite3.mjs')) && existsSync(path.join(vend, 'sqlite3.wasm'))) {
    return { mjs: path.join(vend, 'sqlite3.mjs'), wasm: path.join(vend, 'sqlite3.wasm'), from: 'vendor' };
  }
  const dist = path.join(ROOT, 'node_modules/@sqlite.org/sqlite-wasm/dist');
  const bf = readdirSync(dist).find((f) => /^sqlite3-bundler-friendly.*\.mjs$/.test(f));
  return { mjs: path.join(dist, bf), wasm: path.join(dist, 'sqlite3.wasm'), from: 'node_modules' };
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
    const s = await init({
      // Node's fetch() cannot read file: URLs, so hand the module the wasm bytes directly.
      instantiateWasm(imports, onSuccess) {
        WebAssembly.instantiate(wasm, imports).then((r) => onSuccess(r.instance, r.module));
        return {};
      },
      print: () => {},
      printErr: () => {},
    }).finally(() => { console.warn = warn; console.error = error; });
    s.__from = loc.from;
    return s;
  })();
  return sqlite3P;
}

/** Same algorithm as mac/sift/db/migrate.py: schema.sql in one transaction ending with PRAGMA user_version = 1. */
function migrate(db, sql, { fts = false } = {}) {
  const v = db.selectValue('PRAGMA user_version');
  if (v > SCHEMA_VERSION) throw new Error('E_READONLY_INDEX');
  if (v === 0) {
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    if (fts) db.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('schema.fts_tokenizer_version', '1')");
  }
  return db.selectValue('PRAGMA user_version');
}

const master = (db) =>
  db.selectArrays("SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .map((r) => r.join('|'));

test('sqlite-wasm is the pinned 3.55.0 build with FTS5', async () => {
  const s = await loadSqlite();
  assert.equal(s.version.libVersion, '3.55.0');
  const db = new s.oo1.DB(':memory:', 'c');
  const opts = db.selectValues('PRAGMA compile_options');
  assert.ok(opts.includes('ENABLE_FTS5'), 'FTS5 compiled in');
  db.close();
});

test('index schema migrates an empty DB on sqlite-wasm (tables, FTS5, trigram, vocab, triggers)', async () => {
  const s = await loadSqlite();
  const db = new s.oo1.DB(':memory:', 'c');
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(db.selectValue('PRAGMA user_version'), 0);
  assert.equal(migrate(db, SCHEMA, { fts: true }), SCHEMA_VERSION);
  assert.equal(migrate(db, SCHEMA, { fts: true }), SCHEMA_VERSION, 'idempotent');
  const names = new Set(db.selectValues('SELECT name FROM sqlite_master'));
  for (const t of ['roots', 'files', 'doc_text', 'fts_docs', 'fts_names', 'fts_docs_vocab', 'segments', 'vocab',
    'vocab_tri', 'tasks', 'tags', 'file_tags', 'file_labels', 'saved_searches', 'settings', 'activity', 'embeddings',
    'doc_text_ai', 'doc_text_ad', 'doc_text_au']) assert.ok(names.has(t), t);
  assert.equal(db.selectValue("SELECT value FROM settings WHERE key = 'schema.fts_tokenizer_version'"), '1');

  db.exec("INSERT INTO roots(id, kind, name, added_at) VALUES (1, 'handle', 'Docs', 0)");
  db.exec(`INSERT INTO files(id, root_id, rel_path, path, folder, name, name_key, ext, kind, size, mtime, best_date,
           first_seen) VALUES (1, 1, 'Taxes/Invoices.txt', '/Docs/Taxes/Invoices.txt', '/Docs/Taxes', 'Invoices.txt',
           'invoices.txt', 'txt', 'text', 3, 0, 0, 0)`);
  db.exec(`INSERT INTO doc_text(file_id, name, path, content) VALUES (1, 'Invoices.txt Invoices txt', 'Taxes',
           'the zebracorn sails past the café invoices')`);
  const m = (q) => db.selectValues('SELECT rowid FROM fts_docs WHERE fts_docs MATCH ?', [q]);
  const n = (q) => db.selectValues('SELECT rowid FROM fts_names WHERE fts_names MATCH ?', [q]);
  assert.deepEqual(m('zebracorn'), [1]);
  assert.deepEqual(m('invoice'), [1], 'porter stemming');
  assert.deepEqual(m('cafe'), [1], 'remove_diacritics 2');
  assert.deepEqual(n('"voic"'), [1], 'trigram substring on names');
  db.exec("INSERT INTO fts_docs(fts_docs) VALUES ('integrity-check')");
  db.exec("INSERT INTO fts_names(fts_names) VALUES ('integrity-check')");

  // fts5vocab + trigram over the external-content vocab table (spell correction, §8.3)
  db.exec('INSERT INTO vocab(term, docs) SELECT term, doc FROM fts_docs_vocab ORDER BY doc DESC, term');
  db.exec("INSERT INTO vocab_tri(vocab_tri) VALUES ('rebuild')");
  assert.ok(db.selectValues('SELECT term FROM vocab').includes('invoic'), 'vocab holds porter stems');
  assert.ok(db.selectValue("SELECT count(*) FROM vocab_tri WHERE vocab_tri MATCH '\"ebrac\"'") >= 1);

  db.exec("UPDATE doc_text SET content = 'the narwhal sails' WHERE file_id = 1");
  assert.deepEqual(m('zebracorn'), []);
  assert.deepEqual(m('narwhal'), [1]);
  db.exec("INSERT INTO fts_docs(fts_docs) VALUES ('integrity-check')");
  db.exec("INSERT INTO fts_names(fts_names) VALUES ('integrity-check')");
  // bm25 with the 10 column weights and snippet() work on this build
  const w = '10,6,5,2,2,3,1.5,1,0.8,0.6';
  assert.equal(typeof db.selectValue(`SELECT bm25(fts_docs, ${w}) FROM fts_docs WHERE fts_docs MATCH 'narwhal'`), 'number');
  assert.match(db.selectValue("SELECT snippet(fts_docs, 7, '[', ']', '…', 8) FROM fts_docs WHERE fts_docs MATCH 'narwhal'"), /\[narwhal\]/);

  // cascades: deleting the file removes doc_text (and through the trigger its FTS rows), tags and tasks
  db.exec("INSERT INTO tags(id, name, created_at) VALUES (1, 'tax', 0)");
  db.exec('INSERT INTO file_tags(file_id, tag_id, added_at) VALUES (1, 1, 0)');
  db.exec("INSERT INTO tasks(file_id, stage, priority, updated_at) VALUES (1, 'text', 2, 0)");
  db.exec('DELETE FROM files WHERE id = 1');
  for (const t of ['doc_text', 'file_tags', 'tasks']) assert.equal(db.selectValue(`SELECT count(*) FROM ${t}`), 0, t);
  assert.deepEqual(m('narwhal'), []);
  db.exec("INSERT INTO fts_docs(fts_docs) VALUES ('integrity-check')");
  db.close();
});

test('journal schema migrates on sqlite-wasm; pruning a batch referenced by undo_of succeeds', async () => {
  const s = await loadSqlite();
  const db = new s.oo1.DB(':memory:', 'c');
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, JOURNAL), SCHEMA_VERSION);
  db.exec("INSERT INTO batches(id, op, state, plan_hash, title, created_at) VALUES ('A', 'rename', 'done', 'h', 't', 1)");
  db.exec("INSERT INTO batches(id, op, state, plan_hash, title, undo_of, created_at) VALUES ('B', 'undo', 'done', 'h', 't', 'A', 2)");
  db.exec("INSERT INTO ops(batch_id, seq, kind, src, pre_json) VALUES ('A', 1, 'rename', 'x', '{}')");
  db.exec("DELETE FROM batches WHERE id = 'A'");
  assert.equal(db.selectValue("SELECT undo_of FROM batches WHERE id = 'B'"), null);
  assert.equal(db.selectValue('SELECT count(*) FROM ops'), 0);
  db.close();
});

test('a failed schema leaves user_version 0 (one transaction)', async () => {
  const s = await loadSqlite();
  const db = new s.oo1.DB(':memory:', 'c');
  assert.throws(() => migrate(db, SCHEMA + '\nTHIS IS NOT SQL;'));
  assert.equal(db.selectValue('PRAGMA user_version'), 0);
  assert.equal(db.selectValue("SELECT count(*) FROM sqlite_master WHERE name = 'files'"), 0);
  db.close();
});

const PY = path.join(ROOT, '.venv/bin/python');
test('sqlite-wasm and stdlib sqlite3 produce the same sqlite_master for both schemas', { skip: !existsSync(PY) && 'no .venv' }, async () => {
  const s = await loadSqlite();
  const code = `
import sqlite3, sys, json
sys.path.insert(0, 'mac')
from pathlib import Path
from sift.db import migrate
out = {}
for name in ('schema.sql', 'journal.sql'):
    c = sqlite3.connect(':memory:')
    v = migrate.migrate(c, Path('site/app/shared') / name, Path('site/app/shared/migrations'))
    rows = c.execute("SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").fetchall()
    out[name] = {'v': v, 'master': ['|'.join(r) for r in rows]}
print(json.dumps(out))
`;
  const r = spawnSync(PY, ['-c', code], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const py = JSON.parse(r.stdout);
  for (const [name, sql] of [['schema.sql', SCHEMA], ['journal.sql', JOURNAL]]) {
    const db = new s.oo1.DB(':memory:', 'c');
    assert.equal(migrate(db, sql), py[name].v, name);
    assert.deepEqual(master(db), py[name].master, name);
    db.close();
  }
});
