// tests/e2e/rows.mjs: a manifest row's perEngine override (tools/make_fixtures.py) as each engine runs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forEngine } from '../../e2e/rows.mjs';

const lecture = {
  file: 'audio/Lecture part 2.m4a', kind: 'audio', query: 'coastal erosion', engines: ['mac'], needs: 'speech',
  expect: { reasonKind: 'speech', t: 0 },
  perEngine: { web: { query: 'coastal lecture', why: 'whisper-tiny.en mishears erosion' } },
};

test('perEngine.web replaces the query for the browser, keeps the expectation and says why', () => {
  const r = forEngine(lecture, 'web');
  assert.equal(r.query, 'coastal lecture');
  assert.equal(r.manifestQuery, 'coastal erosion');
  assert.deepEqual(r.expect, { reasonKind: 'speech', t: 0 });
  assert.match(r.perEngineWhy, /whisper-tiny/);
  assert.equal(r.file, lecture.file);
});

test('other engines and rows without an override are unchanged', () => {
  assert.equal(forEngine(lecture, 'mac'), lecture);
  const plain = { file: 'a.txt', query: 'x', expect: { reasonKind: 'text' } };
  assert.equal(forEngine(plain, 'web'), plain);
});

test('an override may replace the expectation; one without a reason is refused', () => {
  const row = { ...lecture, perEngine: { web: { query: 'q', why: 'w', expect: { reasonKind: 'speech', t: 3 } } } };
  assert.deepEqual(forEngine(row, 'web').expect, { reasonKind: 'speech', t: 3 });
  assert.throws(() => forEngine({ ...lecture, perEngine: { web: { query: 'q' } } }, 'web'), /why/);
});
