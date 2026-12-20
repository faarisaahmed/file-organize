// tools/build-site.mjs lazy rules (docs/SPEC.md §10.6): the ML runtime is not part of the eager shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isLazy } from '../../../tools/build-site.mjs';

test('vendor/transformers/* (wasm, .mjs loader, transformers.min.js) is lazy; the shell stays eager', () => {
  for (const rel of ['vendor/transformers/transformers.min.js', 'vendor/transformers/ort-wasm-simd-threaded.mjs',
    'vendor/transformers/ort-wasm-simd-threaded.wasm', 'vendor/pdfjs/pdf.min.mjs', 'lib/hljs/languages/rust.min.js']) {
    assert.equal(isLazy(rel), true, rel);
  }
  for (const rel of ['index.html', 'sw.js', 'boot.js', 'engine/web/ml/tf.js', 'vendor/manifest.json',
    'vendor/sqlite/sqlite3.wasm', 'vendor/transformers-extra/x.js', 'vendor/transformers/sub/x.js']) {
    assert.equal(isLazy(rel), false, rel);
  }
});
