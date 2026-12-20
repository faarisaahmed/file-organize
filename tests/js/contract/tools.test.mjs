// tools/build-site.mjs pieces that later packages rely on (Owner: P00).
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderInstallSh } from '../../../tools/build-site.mjs';

const SHA = 'ab'.repeat(32);

test('install.sh template: @TAG@ and @SHA256@ are substituted (§4)', () => {
  const tmpl = '#!/bin/bash\nTAG="@TAG@"\nSHA256="@SHA256@"\necho "Sift @TAG@"\n';
  const out = renderInstallSh(tmpl, 'v1.2.3', SHA);
  assert.equal(out, `#!/bin/bash\nTAG="v1.2.3"\nSHA256="${SHA}"\necho "Sift v1.2.3"\n`);
  assert.ok(!out.includes('@'));
});

test('install.sh template: missing placeholders, leftovers and bad inputs are refused', () => {
  assert.throws(() => renderInstallSh('TAG="{{TAG}}" SHA="{{SHA256}}"', 'v1.0.0', SHA), /no @TAG@/);
  assert.throws(() => renderInstallSh('TAG="@TAG@"', 'v1.0.0', SHA), /no @SHA256@/);
  assert.throws(() => renderInstallSh('@TAG@ @SHA256@ @URL@', 'v1.0.0', SHA), /@URL@/);
  assert.throws(() => renderInstallSh('@TAG@ @SHA256@ {{X}}', 'v1.0.0', SHA), /\{\{X\}\}/);
  assert.throws(() => renderInstallSh('@TAG@ @SHA256@', '1.0', SHA), /bad --tag/);
  assert.throws(() => renderInstallSh('@TAG@ @SHA256@', 'v1.0.0; rm -rf /', SHA), /bad --tag/);
  assert.throws(() => renderInstallSh('@TAG@ @SHA256@', 'v1.0.0', 'ABC'), /64 lower-case hex/);
});
