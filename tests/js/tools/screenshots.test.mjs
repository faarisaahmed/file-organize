// tests/e2e/screenshots.mjs runner (docs/V2-PLAN.md §10): argument parsing, set selection, set validation, file names
// and the shots modules' exports. No browser here (the runner itself runs only in CI).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  parseArgs, discoverSets, resolveSets, normalizeSet, loadSets, shotFile, slug, SHOTS_DIR, LEGACY_ORDER, NEEDS,
} from '../../e2e/screenshots.mjs';

test('parseArgs: out dir, --channel, --sets (two spellings), --final = legacy-final, unknown flags refused', () => {
  const root = '/r';
  assert.deepEqual(parseArgs([], root), { out: path.resolve('/r/test-results/screenshots'), channel: process.env.SIFT_PW_CHANNEL || undefined, sets: 'all' });
  const o = parseArgs(['out/x', '--channel', 'chrome', '--sets', 'legacy,search'], root);
  assert.equal(o.out, path.resolve('out/x'));
  assert.equal(o.channel, 'chrome');
  assert.equal(o.sets, 'legacy,search');
  assert.equal(parseArgs(['--sets=all'], root).sets, 'all');
  assert.equal(parseArgs(['--final'], root).sets, 'legacy-final');
  assert.throws(() => parseArgs(['--nope'], root), /unknown argument/);
  assert.throws(() => parseArgs(['a', 'b'], root), /unexpected argument/);
});

test('resolveSets: all = every non-legacy set, legacy = the v1 sets in v1 order, lists and mixes, unknown names throw', () => {
  const have = ['firstrun', 'legacy-audit', 'legacy-delight', 'legacy-final', 'legacy-ux', 'search'];
  assert.deepEqual(resolveSets('all', have), ['firstrun', 'search']);
  assert.deepEqual(resolveSets('', have), ['firstrun', 'search']);
  assert.deepEqual(resolveSets('legacy', have), ['legacy-final', 'legacy-audit', 'legacy-ux', 'legacy-delight']);
  assert.deepEqual(resolveSets('search, legacy-ux,search', have), ['search', 'legacy-ux']);
  assert.deepEqual(resolveSets('legacy,all', have), [...LEGACY_ORDER, 'firstrun', 'search']);
  assert.throws(() => resolveSets('nope', have), /unknown screenshot set "nope"/);
  assert.deepEqual(resolveSets('all', ['legacy-final']), []);
});

test('normalizeSet: defaults (fixtures, 1440x900, scale 1, light+dark), strict final sets, bad needs refused', () => {
  const s = normalizeSet('search', {});
  assert.deepEqual(s, { name: 'search', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1, themes: ['light', 'dark'], strict: false });
  assert.equal(normalizeSet('final', { needs: 'demo' }).strict, true);
  assert.equal(normalizeSet('legacy-final', {}).strict, true);
  assert.equal(normalizeSet('landing', { needs: 'landing', scale: 2, viewport: { width: 1200 } }).viewport.height, 900);
  assert.equal(normalizeSet('landing', { needs: 'landing', scale: 2 }).scale, 2);
  assert.throws(() => normalizeSet('x', { needs: 'browser' }), /needs must be one of/);
  assert.throws(() => normalizeSet('x', { name: 'y' }), /expected "x"/);
});

test('file names: <set>/<nn>-<name>-<theme>.png', () => {
  assert.equal(shotFile('search', 3, 'Text in photo!', 'dark'), 'search/03-text-in-photo-dark.png');
  assert.equal(shotFile('legacy-final', 12, 'final-1-web-text-in-photo', 'light'), 'legacy-final/12-final-1-web-text-in-photo-light.png');
  assert.equal(slug('  '), 'shot');
});

test('every shots module exports a valid set and run(t); the four v1 sets are there', async () => {
  const names = discoverSets();
  for (const n of LEGACY_ORDER) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('_lib'));
  for (const n of names) {
    const mod = await import(pathToFileURL(path.join(SHOTS_DIR, `${n}.mjs`)).href);
    assert.equal(typeof mod.run, 'function', `${n}: run`);
    const s = normalizeSet(n, mod.set);
    assert.ok(NEEDS.includes(s.needs), n);
    for (const hook of ['beforeIndex', 'whileIndexing']) {
      if (mod[hook]) assert.equal(s.needs, 'fixtures', `${n}: ${hook} only for fixture sets`);
    }
  }
  const final = await import(pathToFileURL(path.join(SHOTS_DIR, 'legacy-final.mjs')).href);
  assert.equal(normalizeSet('legacy-final', final.set).strict, true);
  assert.deepEqual(final.set.themes, ['light']);
});

test('loadSets: a module that cannot be imported, has no run() or an invalid set is reported, the others still load', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-shots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, src) => fs.writeFileSync(path.join(dir, `${name}.mjs`), src);
  put('good', "export const set = { needs: 'demo' }; export async function run() {}");
  put('syntax', 'export const set = {');
  put('missing', "import './nope.mjs'; export async function run() {}");
  put('norun', 'export const set = {};');
  put('badset', "export const set = { needs: 'browser' }; export async function run() {}");
  put('last', 'export async function run() {}');
  const { mods, broken } = await loadSets(discoverSets(dir), dir);
  assert.deepEqual(mods.map((m) => [m.name, m.set.needs]), [['good', 'demo'], ['last', 'fixtures']]);
  assert.deepEqual(broken.map((b) => b.name), ['badset', 'missing', 'norun', 'syntax']);
  assert.match(broken[0].error, /needs must be one of/);
  assert.match(broken[2].error, /exports no run\(t\)/);
  assert.ok(broken.every((b) => b.error));
});
