// The int8 embedding table: tools/derive_model.py `static-int8` (the build, numpy) and mac/sift/core/embed.py (the Mac:
// quantises the downloaded float table in memory, with and without numpy) write identical bytes for the same
// model.safetensors, and engine/core/embed.js reads them (docs/V2-PLAN.md §7.4). Owner: W2-MEANING.
// Needs a Python with numpy (the repo's .venv, else python3); skipped without one. CI's web job repeats the check on the
// real model: tests/web/ml/semantic.spec.mjs makes the published table with core/embed.py when it is not cached.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTable, writeTable } from '../../../site/app/engine/core/embed.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function pythonWithNumpy() {
  for (const py of [path.join(ROOT, '.venv/bin/python'), path.join(ROOT, 'node_modules/.cache/sift-derive-venv/bin/python'), 'python3']) {
    if (py.includes('/') && !existsSync(py)) continue;
    try { execFileSync(py, ['-c', 'import numpy'], { stdio: 'pipe' }); return py; } catch { /* next */ }
  }
  return null;
}
const PY = pythonWithNumpy();

/** A safetensors file: one F32 tensor `embeddings`, plus another tensor before it and __metadata__ (offsets matter). */
function safetensors(rows, dims, values) {
  const other = new Float32Array([9, 8, 7]);
  const data = Float32Array.from(values);
  const header = Buffer.from(JSON.stringify({
    __metadata__: { format: 'pt' },
    other: { dtype: 'F32', shape: [3], data_offsets: [0, other.byteLength] },
    embeddings: { dtype: 'F32', shape: [rows, dims], data_offsets: [other.byteLength, other.byteLength + data.byteLength] },
  }));
  const pad = Buffer.alloc((8 - (header.length % 8)) % 8, 0x20);
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(header.length + pad.length));
  return Buffer.concat([len, header, pad, Buffer.from(other.buffer), Buffer.from(data.buffer)]);
}

/** Rows that reach every branch of the rule: zero, one-hot, exact halves, both signs, tiny and huge values, noise. */
function sample(dims) {
  const rows = [];
  rows.push(new Array(dims).fill(0));
  rows.push(Array.from({ length: dims }, (_, d) => (d === 3 ? -2.5 : 0)));
  rows.push(Array.from({ length: dims }, (_, d) => (d === 0 ? 127 : (d % 2 ? 1 : -1) * (d + 0.5))));    // halves: away from zero
  rows.push(Array.from({ length: dims }, (_, d) => (d === 0 ? -1 : (d - 8) / 127 / 2)));
  rows.push(Array.from({ length: dims }, (_, d) => (d % 3 ? 1e-38 : -3e-39) * (d + 1)));                // subnormal floats
  rows.push(Array.from({ length: dims }, (_, d) => (d % 2 ? 3e38 : -1e37)));
  let s = 7;
  const rnd = () => { s = (s * 48271) % 2147483647; return s / 2147483647; };
  for (let r = 0; r < 60; r++) rows.push(Array.from({ length: dims }, () => (rnd() - 0.5) * 10 ** (r % 7 - 3)));
  return rows;
}

const EMBED_PY = `
import sys
sys.path.insert(0, sys.argv[1])
from sift.core import embed
if sys.argv[4] == 'pure':
    sys.modules['numpy'] = None        # the pure-Python path
t = embed.quantize_safetensors(open(sys.argv[2], 'rb').read())
open(sys.argv[3], 'wb').write(embed.write_table(t.scale, t.q, t.rows, t.dims))
`;

test('derive_model.py static-int8 and core/embed.py give identical bytes', { skip: PY ? false : 'no Python with numpy here' }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sift-derive-'));
  try {
    const dims = 16;
    const rows = sample(dims);
    const src = path.join(dir, 'model.safetensors');
    writeFileSync(src, safetensors(rows.length, dims, rows.flat()));
    const derived = path.join(dir, 'derived.bin');
    execFileSync(PY, [path.join(ROOT, 'tools/derive_model.py'), 'static-int8', '--in', src, '--out', derived,
      '--args', '{"tensor": "embeddings"}'], { stdio: 'pipe' });
    const want = readFileSync(derived);
    for (const mode of ['numpy', 'pure']) {
      const out = path.join(dir, `${mode}.bin`);
      execFileSync(PY, ['-c', EMBED_PY, path.join(ROOT, 'mac'), src, out, mode], { stdio: 'pipe' });
      assert.equal(readFileSync(out).toString('hex'), want.toString('hex'), mode);
    }

    // the browser reads the same table: header, scales and rounding (half away from zero)
    const t = readTable(want);
    assert.deepEqual([t.rows, t.dims], [rows.length, dims]);
    assert.equal(Buffer.from(writeTable(t)).toString('hex'), want.toString('hex'));
    assert.equal(t.scale[0], 1);
    assert.ok(t.q.subarray(0, dims).every((x) => x === 0));
    assert.equal(t.q[dims + 3], -127);
    assert.deepEqual([...t.q.subarray(2 * dims, 2 * dims + 4)], [127, 2, -3, 4]);
    for (let r = 0; r < rows.length; r++) {
      const m = Math.max(...rows[r].map((x) => Math.abs(Math.fround(x))));
      assert.equal(t.scale[r], m === 0 ? 1 : Math.fround(m / 127), `scale of row ${r}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
