// Long documents in core/search_flow.js (firstMarks): only the start of a text of more than 100,000 characters is
// highlighted, up to its first match. The page and the snippet must be those of that match, wherever it is. Twin:
// tests/py/core/test_search_long.py; tools/bench_search.py compares both engines on whole libraries.
import { ROOT, readJson, shared, NOW } from './_util.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSearch } from '../../../site/app/engine/core/search_flow.js';
import { openCorpus, adapter } from '../../web/core/corpus.mjs';

const PAGE = 1500;
const PLACES = [0, 1, 80, 81, 4218, 4219, 5998, 6100, 62218, 62219, 64000, 89900];

async function db() {
  const dist = path.join(ROOT, 'node_modules/@sqlite.org/sqlite-wasm/dist');
  const mod = await import(pathToFileURL(path.join(dist, readdirSync(dist).find((f) => /^sqlite3-bundler-friendly.*\.mjs$/.test(f)))).href);
  const wasm = readFileSync(path.join(dist, 'sqlite3.wasm'));
  const { warn, error } = console;
  console.warn = console.error = () => {};
  try {
    const sqlite3 = await (mod.default ?? mod.t)({
      instantiateWasm(imports, ok) { WebAssembly.instantiate(wasm, imports).then((r) => ok(r.instance, r.module)); return {}; }, print() {}, printErr() {},
    });
    return openCorpus(sqlite3, readFileSync(path.join(ROOT, 'site/app/shared/schema.sql'), 'utf8'), readJson('tests/vectors/corpus.json'));
  } finally { console.warn = warn; console.error = error; }
}

test('the first match of a long text is found, shown and located, wherever it is', async () => {
  const d = await db();
  const root = d.selectValue('SELECT min(id) FROM roots');
  const id = (i) => 9000 + i;
  PLACES.forEach((at, i) => {
    const cp = Array.from('𝒙yz déjà gamma seawall wide '.repeat(4800)).slice(0, 120000);
    const word = `${at ? ' ' : ''}zebrafinch${i} colony `;
    cp.splice(Math.max(0, at - 1), word.length, ...word);
    const name = `long${i}.pdf`;
    d.exec({ sql: `INSERT INTO files(id, root_id, rel_path, path, name, folder, name_key, kind, ext, size, mtime, best_date, status, first_seen)
      VALUES (?, ?, ?, ?, ?, '', ?, 'pdf', 'pdf', 1, ?, ?, 'ok', 0)`, bind: [id(i), root, name, `/z/${name}`, name, name, NOW, NOW] });
    d.exec({ sql: 'INSERT INTO doc_text(file_id, name, content) VALUES (?, ?, ?)', bind: [id(i), `long${i}`, cp.join('')] });
    for (let a = 0; a < cp.length; a += PAGE) {
      d.exec({ sql: "INSERT INTO segments(file_id, col, char_start, char_end, page) VALUES (?, 'content', ?, ?, ?)", bind: [id(i), a, a + PAGE, a / PAGE + 1] });
    }
  });
  const base = adapter(d);
  let short = 0;
  const a = { all(sql, p) { if (sql.includes('temp.sift_first')) short++; return base.all(sql, p); }, check() {} };
  PLACES.forEach((at, i) => {
    const r = runSearch(a, `zebrafinch${i} colony type:pdf`, { mode: 'submit', noCorrect: true }, NOW, shared());
    const h = r.hits.find((x) => x.id === id(i));
    assert.equal(h.reason.page, Math.floor(at / PAGE) + 1, `at ${at}`);
    assert.match(h.reason.snippetHtml, new RegExp(`<mark>zebrafinch${i}</mark> <mark>colony</mark>`), `at ${at}`);
    assert.equal(h.reason.snippetHtml.startsWith('…'), at > 80, `at ${at}`);
  });
  assert.ok(short > 0);
  d.close();
});
