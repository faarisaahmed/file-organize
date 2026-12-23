// engine/web/search.js: the warm-up after the first Home, and the counts of waiting tasks kept for 2 s.
// Owner: SEARCH-SPEED.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSearch, adapter } from '../../../site/app/engine/web/search.js';
import { planPending } from '../../../site/app/engine/core/plan.js';

const nap = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (n) => JSON.parse(readFileSync(new URL(`../../../site/app/shared/${n}`, import.meta.url), 'utf8'));
const shared = { constants: json('constants.json'), filetypes: json('filetypes.json') };

function service() {
  const sql = [];
  const db = { all(s) { sql.push(s); return []; } };
  const flow = { runHome: () => ({ shelves: [] }), runSearch: () => ({ hits: [] }) };
  return { sql, s: createSearch({ db, flow, shared, now: () => 1797700000 }) };
}

test('the first Home reads the word lists once, in the background', async () => {
  const { s, sql } = service();
  await s.home();
  assert.equal(sql.length, 0, 'Home does not wait for it');
  for (let i = 0; i < 800 && sql.length < 4; i++) await nap(10);       // the machine may be busy
  assert.equal(sql.length, 4, sql.join('\n'));
  assert.equal(sql.filter((x) => x.includes('MATCH')).length, 4);
  await s.home();
  await nap(400);
  assert.equal(sql.length, 4);
});

test('a search that comes first ends the warm-up', async () => {
  const { s, sql } = service();
  await s.home();
  const db0 = sql.length;
  while (sql.length === db0) await nap(0);
  await s.search('rep', { mode: 'typing' });
  await nap(50);
  assert.ok(sql.length < 4, `${sql.length} statements`);
});

test('waiting tasks are counted at most every 2 s', () => {
  let n = 0;
  const db = { all: () => [{ stage: 'ocr', n: ++n }] };
  const cache = { at: 0, rows: null };
  const ask = () => adapter(db, null, cache).all(planPending()[0], [])[0].n;
  assert.deepEqual([ask(), ask()], [1, 1]);
  cache.at -= 2000;
  assert.equal(ask(), 2);
  assert.equal(adapter(db).all(planPending()[0], [])[0].n, 3, 'without a cache every call counts');
});
