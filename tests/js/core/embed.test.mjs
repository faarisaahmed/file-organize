// engine/core/embed.js against tests/vectors/embed.json (docs/V2-PLAN.md §7.4). Owner: W1-ENGINE.
// The Python core (mac/sift/core/embed.py) generated the vectors; every value must match exactly (float32 and
// float16 vectors compared as bytes, cosines as doubles).
import test from 'node:test';
import assert from 'node:assert/strict';
import { vectorFile } from './_util.mjs';
import * as E from '../../../site/app/engine/core/embed.js';

const V = vectorFile('embed.json');
const b64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const hex = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('hex');
const f32bytes = (v) => new Uint8Array(new Float32Array(v).buffer);
const vocab = new E.Vocab(V.vocab);
const table = E.readTable(b64(V.table));

test('table file: header, sizes, round trip, refusals', () => {
  assert.equal(table.rows, V.vocab.length);
  assert.equal(table.dims, V.dims);
  assert.equal(hex(E.writeTable(table)), hex(b64(V.table)));
  const bytes = b64(V.table);
  // a misaligned view is copied, not refused
  const shifted = new Uint8Array(bytes.length + 1);
  shifted.set(bytes, 1);
  assert.equal(E.readTable(shifted.subarray(1)).rows, table.rows);
  const bad = bytes.slice(); bad[0] = 0x58;
  assert.throws(() => E.readTable(bad), /magic/);
  const ver = bytes.slice(); ver[8] = 2;
  assert.throws(() => E.readTable(ver), /version/);
  assert.throws(() => E.readTable(bytes.slice(0, bytes.length - 1)), /bytes/);
  assert.throws(() => E.readTable(new Uint8Array(4)), /magic/);
});

test('vocab.txt parsing: line number = id, CRLF tolerated, trailing newline ignored', () => {
  const v = E.loadVocab('[PAD]\r\n[UNK]\nthe\n##s\n');
  assert.deepEqual(v.tokens, ['[PAD]', '[UNK]', 'the', '##s']);
  assert.equal(v.unkId, 1);
  assert.equal(E.loadVocab(new TextEncoder().encode('a\nb')).index.get('b'), 1);
  assert.equal(new E.Vocab(['a']).unkId, null);
});

test('tokenize.json: normalizer, basic tokenizer and ids (unk dropped, first 512)', () => {
  assert.ok(V.tokenize.length >= 30);
  for (const c of V.tokenize) {
    const label = JSON.stringify(c.text.slice(0, 40));
    assert.equal(E.normalize(c.text), c.normalized, `normalize ${label}`);
    assert.deepEqual(E.basicTokenize(c.text), c.basic, `basic ${label}`);
    assert.deepEqual(E.tokenize(c.text, vocab), c.ids, `ids ${label}`);
  }
  assert.ok(V.tokenize.some((c) => c.ids.length === 512));
});

test('wordpiece: greedy longest match, ## continuations, >100 chars and misses are null', () => {
  for (const c of V.wordpiece) assert.deepEqual(E.wordpiece(c.word, vocab), c.ids, c.word);
});

test('embed: mean of dequantised rows, L2-normalised float32, float16 bytes', () => {
  for (const c of V.embed) {
    const label = JSON.stringify((c.text ?? c.ids.join(',')).slice(0, 40));
    if (c.text !== undefined) assert.deepEqual(E.tokenize(c.text, vocab), c.ids, label);
    const v = c.text !== undefined ? E.embed(c.text, vocab, table) : E.embedIds(c.ids, table);
    if (c.f32 === null) { assert.equal(v, null, label); continue; }
    assert.ok(v instanceof Float32Array && v.length === V.dims, label);
    assert.equal(hex(f32bytes(v)), hex(b64(c.f32)), `f32 ${label}`);
    assert.equal(hex(E.toF16(v)), hex(b64(c.f16)), `f16 ${label}`);
    let ss = 0; for (const x of v) ss += x * x;
    assert.ok(Math.abs(ss - 1) < 1e-5, label);
  }
});

test('chunks: columns in order, breaks, 3-word minimum, maxChunks, code-point offsets', () => {
  for (const c of V.chunks) {
    const got = E.chunks(c.doc, c.opts);
    assert.deepEqual(got, c.out, JSON.stringify(c.doc).slice(0, 60));
    for (const ch of got) {
      const a = Array.from(c.doc[ch.col]);
      assert.equal(a.slice(ch.charStart, ch.charEnd).join(''), ch.text);
      assert.ok(ch.charEnd - ch.charStart <= c.opts.chunkChars);
    }
  }
  // defaults come from shared constants (embed.chunkChars / embed.maxChunks), else 1000 / 64
  const long = { content: 'word '.repeat(2000) };
  assert.equal(E.chunks(long).length, 10);
  assert.equal(E.chunks(long, { shared: { constants: { embed: { chunkChars: 1000, maxChunks: 3 } } } }).length, 3);
});

test('quantize vectors decode to the same table the reader sees', () => {
  for (const c of V.quantize) {
    const t = E.readTable(b64(c.table));
    assert.equal(t.rows, c.rows);
    assert.equal(t.dims, c.dims);
    const x = new Float32Array(b64(c.f32).buffer.slice(0));
    // every dequantised value is within half a step of the source value
    for (let r = 0; r < t.rows; r++) {
      for (let d = 0; d < t.dims; d++) {
        const v = x[r * t.dims + d];
        assert.ok(Math.abs(t.q[r * t.dims + d] * t.scale[r] - v) <= t.scale[r] / 2 + 1e-6 * Math.abs(v), `${r},${d}`);
      }
    }
  }
});

test('float16: round to nearest even, subnormals, overflow, NaN; decode', () => {
  for (const c of V.f16) {
    const x = new DataView(b64(c.f64).buffer).getFloat64(0, true);
    assert.equal(E.f16Bits(x), c.bits, String(x));
  }
  for (const c of V.f16Value) {
    assert.equal(hex(f32bytes([E.f16Value(c.bits)])), hex(b64(c.f32)), c.bits.toString(16));
  }
  const v = new Float32Array([0.5, -0.25, 1, 0]);
  assert.deepEqual([...E.fromF16(E.toF16(v))], [...v]);
  assert.throws(() => E.fromF16(new Uint8Array(3)), /even/);
  if (typeof Math.f16round === 'function') {
    for (let i = 0; i < 20000; i++) {
      const x = (Math.sin(i * 12.9898) * 43758.5453 % 1) * (i % 3 === 0 ? 70000 : i % 3 === 1 ? 1 : 1e-4);
      const want = Math.f16round(x);
      assert.equal(E.f16Value(E.f16Bits(x)), want, String(x));
    }
  }
});

test('cosine: double precision, sums in order', () => {
  for (const c of V.cosine) {
    const a = new Float32Array(b64(c.a).buffer.slice(0));
    const b = new Float32Array(b64(c.b).buffer.slice(0));
    assert.equal(E.cosine(a, b), c.out);
  }
});
