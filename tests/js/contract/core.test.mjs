// engine/core/{cp,sha256,lang,filetypes}.js against the cross-engine vectors (§6.10.6, §7.6; §14.1 P00).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpLength, cpToUtf16, utf16ToCp, cpSlice } from '../../../site/app/engine/core/cp.js';
import { sha256Hex, createSha256, quickHashBytes, quickHash } from '../../../site/app/engine/core/sha256.js';
import { createDetector, langId, resolveAlias, displayName } from '../../../site/app/engine/core/lang.js';
import { classify } from '../../../site/app/engine/core/filetypes.js';
import { vectors, shared, b64 } from './_util.mjs';

const SH = shared();

function lcg(seed, size) {
  const out = new Uint8Array(size);
  let x = seed & 0x7fffffff;
  for (let i = 0; i < size; i++) { x = Number((BigInt(x) * 1103515245n + 12345n) & 0x7fffffffn); out[i] = (x >> 16) & 0xff; }
  return out;
}

test('code point helpers', () => {
  const s = 'a😀b𠀀c';
  assert.equal(cpLength(s), 5);
  assert.equal(cpToUtf16(s, 2), 3);
  assert.equal(utf16ToCp(s, 3), 2);
  assert.equal(cpSlice(s, 1, 4), '😀b𠀀');
  assert.equal(cpSlice(s, -2), '𠀀c');
  assert.equal(cpLength(''), 0);
});

test('sha256 matches node:crypto across block boundaries', () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 1000, 200003]) {
    const u = lcg(n + 1, n);
    assert.equal(sha256Hex(u), createHash('sha256').update(u).digest('hex'), String(n));
    const h = createSha256();
    for (let i = 0; i < n; i += 37) h.update(u.subarray(i, i + 37));
    assert.equal(h.hex(), createHash('sha256').update(u).digest('hex'));
  }
});

test('quickHash vectors (bytes and Blob)', async () => {
  for (const e of vectors('quickhash.json')) {
    const data = e.bytesB64 != null ? b64(e.bytesB64) : lcg(e.gen.lcg, e.gen.size);
    assert.equal(data.length, e.size);
    assert.equal(quickHashBytes(data), e.out, String(e.size));
    assert.equal(await quickHash(new Blob([data])), e.out);
  }
});

test('lang vectors', () => {
  const det = createDetector(SH.languages);
  let n = 0;
  for (const e of vectors('lang.json')) {
    if (e.fn === 'resolve_alias') { assert.equal(resolveAlias(SH.languages, e.in), e.out, e.in); continue; }
    if (e.fn === 'display_name') { assert.equal(displayName(SH.languages, e.in), e.out, String(e.in)); continue; }
    const raw = b64(e.headB64);
    const text = raw ? new TextDecoder('utf-8', { fatal: false }).decode(raw) : null;
    const d = det.detect(e.name, text);
    const syms = d && text ? det.symbols(d.language, text) : [];
    const got = { detect: d, symbols: syms, id: d ? langId(SH.languages, d.language) : null };
    assert.deepEqual(JSON.parse(JSON.stringify(got)), e.out, e.name);
    n++;
  }
  assert.ok(n > 50);
});

test('filetypes vectors', () => {
  for (const e of vectors('filetypes.json')) assert.deepEqual(classify(e.name, b64(e.headB64), SH), e.out, e.name);
});
