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

// W1-INFRA (docs/V2-PLAN.md §5.1, §7.7): the generated "Models" section lists published catalogue entries only.
test('modelsMarkdown: published models only (bundle flags do not matter), licence text, derived-file notes', async () => {
  const { modelsMarkdown } = await import('../../../tools/vendor.mjs');
  const catalog = { schema: 1, models: [
    { id: 'm-auto', label: 'Auto', licence: 'MIT', auto: true, bundle: false, upstream: 'https://example.invalid/card',
      licenceFile: 'LICENSES/onnxruntime-web-MIT.txt', base: 'https://example.invalid/rev/',
      files: [
        { name: 'model.safetensors', bytes: 10, sha256: 'a'.repeat(64), serve: false },
        { name: 'table.bin', bytes: 5, sha256: 'b'.repeat(64), derive: { op: 'static-int8', from: 'model.safetensors' } },
        { name: 'det.onnx', src: 'deep/path/det_v5.onnx', bytes: 7, sha256: 'c'.repeat(64) },
      ] },
    { id: 'm-bundle', licence: 'Apache-2.0', bundle: true, licenceFile: 'LICENSES/silero-MIT.txt',
      files: [{ name: 'v.onnx', bytes: 3, sha256: 'd'.repeat(64), derive: { op: 'onnx-extract', from: 'all.onnx' } }] },
    { id: 'm-hidden', licence: 'Research only', publish: false, files: [] },
  ] };
  const md = modelsMarkdown(catalog).join('\n');
  assert.match(md, /^## Models/);
  assert.match(md, /### m-auto \(Auto\)\n\nLicense: MIT\n\nUpstream: https:\/\/example\.invalid\/card/);
  assert.match(md, /### m-bundle\n\nLicense: Apache-2.0/);
  assert.doesNotMatch(md, /m-hidden|Research only/);
  assert.doesNotMatch(md, /model\.safetensors`,/);                    // serve:false sources are not listed as served
  assert.match(md, /`table\.bin`, 5 bytes - derived from `model\.safetensors`: int8 table quantised from the published fp32 table/);
  assert.match(md, /`v\.onnx`, 3 bytes - derived from `all\.onnx`: graph split of the published ONNX model, weights unchanged/);
  assert.match(md, /`det\.onnx` \(from `deep\/path\/det_v5\.onnx`\)/);
  assert.match(md, /Copyright \(c\) Microsoft Corporation/);           // licence text from licenceFile
  assert.match(md, /Copyright \(c\) 2020-present Silero Team/);
  assert.throws(() => modelsMarkdown({ models: [{ id: 'x', files: [] }] }), /no "licenceFile"/);
  assert.throws(() => modelsMarkdown({ models: [{ id: 'x', licenceFile: 'LICENSES/models/nope.txt', files: [] }] }), /not found/);
});

test('LICENSES/THIRD_PARTY.md lists every published model of models-web.json with its licence and licence file', () => {
  const md = fs.readFileSync(path.join(ROOT, 'LICENSES/THIRD_PARTY.md'), 'utf8');
  const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'site/app/shared/models-web.json'), 'utf8'));
  const section = md.slice(md.indexOf('## Models'));
  assert.ok(section.length > 100, 'Models section present');
  for (const m of cat.models) {
    const at = section.indexOf(`### ${m.id}`);
    if (m.publish === false) { assert.equal(at, -1, `${m.id} is not published`); continue; }
    assert.ok(at >= 0, `${m.id} listed`);
    assert.ok(section.slice(at, at + 400).includes(`License: ${m.licence}`), `${m.id} licence`);
    assert.match(m.licenceFile, /^LICENSES\/models\/[\w.-]+\.txt$/);
    assert.ok(fs.existsSync(path.join(ROOT, m.licenceFile)), m.licenceFile);
    assert.match(m.upstream, /^https:\/\//);
    assert.match(m.licence, /^(MIT|Apache-2\.0|BSD|CC-BY)/, `${m.id}: redistributable licence`);
  }
});

test('stripSourceMappingURL drops only a trailing sourceMappingURL comment', async () => {
  const { stripSourceMappingURL } = await import('../../../tools/vendor.mjs');
  assert.equal(String(stripSourceMappingURL(Buffer.from('a();\n//# sourceMappingURL=x.mjs.map\n'))), 'a();\n');
  assert.equal(String(stripSourceMappingURL(Buffer.from('a();\n//# sourceMappingURL=x.mjs.map'))), 'a();\n');
  assert.equal(String(stripSourceMappingURL(Buffer.from('a("//# sourceMappingURL=");\nb();\n'))), 'a("//# sourceMappingURL=");\nb();\n');
});
