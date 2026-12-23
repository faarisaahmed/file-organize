// Wave-0 stubs keep the exact shapes later packages fill in (§4): stages registry, worker handler coverage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RPC_METHODS, WEB_UNSUPPORTED } from '../../../site/app/engine/contract.js';
import { STAGE_NAMES, STAGES, stagesByName } from '../../../site/app/engine/web/stages/index.js';

test('stage registry: names, lanes and the fixed shape', () => {
  assert.deepEqual(STAGES.map((s) => s.name), [...STAGE_NAMES]);
  for (const s of STAGES) {
    assert.equal(stagesByName[s.name], s);
    for (const k of ['lane', 'version', 'priority', 'requires', 'applies', 'run']) assert.ok(k in s, `${s.name}.${k}`);
    assert.equal(typeof s.applies, 'function');
    assert.equal(typeof s.run, 'function');
  }
});

test('worker handlers cover RPC_METHODS minus WEB_UNSUPPORTED exactly once', async () => {
  const mods = await Promise.all(['core', 'organize', 'folders', 'models'].map((m) => import(`../../../site/app/engine/web/handlers/${m}.js`)));
  const names = mods.flatMap((m) => Object.keys(m.handlers));
  assert.equal(new Set(names).size, names.length, 'duplicate handler');
  const want = RPC_METHODS.filter((m) => !WEB_UNSUPPORTED.includes(m));
  assert.deepEqual(new Set(names), new Set(want));
});
