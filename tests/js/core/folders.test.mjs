// engine/core/folders.js against tests/vectors/folders.json (the Python core is the source of truth:
// tools/gen_vectors_folders.py). Owner: W4-FOLDERS-ENGINE.
import { vectors, norm, shared } from './_util.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as F from '../../../site/app/engine/core/folders.js';

const S = shared();
const PORT = {
  natural: (names) => [...names].sort(F.compareNatural),
  rule_problem: (r) => F.ruleProblem(r, S),
  valid_rules: (v) => F.validRules(v, S),
  plan_rule: (r, base, now) => F.planRule(r, base, now, S),
};
const camel = (s) => s.replace(/_(\w)/g, (_m, c) => c.toUpperCase());

vectors('folders.json').forEach((e, i) => {
  test(`folders ${i} ${e.fn}`, () => {
    const fn = PORT[e.fn] || F[camel(e.fn)];
    assert.ok(fn, `${e.fn} is not ported`);
    assert.deepEqual(norm(fn(...e.args)), e.out);
  });
});
