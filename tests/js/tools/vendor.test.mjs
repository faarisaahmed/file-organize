// tools/vendor.mjs licence entries (docs/SPEC.md §13.2): node_modules file, repo-relative override, inline text.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { licenceText, loadManifests } from '../../../tools/vendor.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('licenceText: repoFile override, inline text, and failures instead of a placeholder', () => {
  const mit = licenceText({ package: 'onnxruntime-web', repoFile: 'LICENSES/onnxruntime-web-MIT.txt' });
  assert.match(mit, /^MIT License/);
  assert.match(mit, /Copyright \(c\) Microsoft Corporation/);
  assert.equal(licenceText({ package: 'x', text: '  Some licence\n' }), 'Some licence');
  assert.throws(() => licenceText({ package: 'x', text: ' ' }), /empty/);
  assert.throws(() => licenceText({ package: 'x', repoFile: '../outside.txt' }), /inside the repo/);
  assert.throws(() => licenceText({ package: 'x', repoFile: '/etc/hosts' }), /inside the repo/);
  assert.throws(() => licenceText({ package: 'x', repoFile: 'LICENSES/nope.txt' }), /not found/);
  assert.throws(() => licenceText({ package: 'no-such-package-sift', file: 'LICENSE' }), /not found/);
});

test('every vendored package has its licence text in LICENSES/THIRD_PARTY.md', () => {
  const md = fs.readFileSync(path.join(ROOT, 'LICENSES/THIRD_PARTY.md'), 'utf8');
  assert.doesNotMatch(md, /not found\)/);
  const ort = loadManifests().flatMap((m) => m.licenses || []).find((l) => l.package === 'onnxruntime-web');
  assert.equal(ort.repoFile, 'LICENSES/onnxruntime-web-MIT.txt');
  const at = md.indexOf('### onnxruntime-web');
  assert.ok(at > 0 && md.slice(at, at + 600).includes('Copyright (c) Microsoft Corporation'));
});
