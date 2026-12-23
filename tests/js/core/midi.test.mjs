// engine/core/midi.js: the same answer as mac/sift/core/midi.py for every file of tests/vectors/midi.json (broken and hostile
// ones included), and the notes the preview's player gets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { vectorFile } from './_util.mjs';
import * as midi from '../../../site/app/engine/core/midi.js';

const entries = vectorFile('midi.json').entries;
const bytes = (parts) => new Uint8Array(Buffer.concat(parts.flatMap(([b64, n]) => {
  const b = Buffer.from(b64, 'base64');
  return n === 1 ? [b] : [Buffer.alloc(b.length * n, b)];
})));
const file = (name) => bytes(entries.find((e) => e.name === name).parts);

test('midi.json: every file gives the same facts and the same searchable text as the Mac', () => {
  assert.ok(entries.length > 200);
  for (const e of entries) {
    const info = midi.parse(bytes(e.parts));
    assert.deepEqual(info, e.out, e.name);
    if (info) assert.equal(midi.metaText(info), e.text, e.name);
  }
});

test('hostile files are read in a moment, with their notes', () => {
  for (const e of entries.filter((x) => x.parts.length > 1)) {
    const t0 = performance.now();
    const sink = {};
    midi.parse(bytes(e.parts), false, sink);
    const notes = midi.notesOf(sink);
    assert.ok(notes.length <= midi.MAX_EVENTS);
    assert.ok(performance.now() - t0 < 8000, `${e.name}: ${Math.round(performance.now() - t0)} ms`);
  }
});

test('notesOf: times follow the tempo changes, every note ends, broken files too', () => {
  const sink = {};
  const info = midi.parse(file('waltz'), false, sink);
  const notes = midi.notesOf(sink);
  assert.equal(notes.length, info.notes);
  assert.ok(notes.every((n, i) => n.end >= n.t && (!i || n.t >= notes[i - 1].t)));
  const lead = notes.filter((n) => n.ch === 0);
  assert.deepEqual([lead[0].key, lead[0].prog], [72, 9]);
  assert.ok(Math.abs(lead[1].t - lead[0].t - 0.5) < 1e-9 && Math.abs(lead[9].t - lead[8].t - 0.4) < 1e-9, 'a beat is 0.5 s, then 0.4 s');
  assert.ok(notes.every((n) => n.end * 1000 <= info.durationMs + 1));
  for (const e of entries.filter((x) => x.out && x.name.startsWith('changed'))) {
    const s = {};
    midi.parse(bytes(e.parts), false, s);
    for (const n of midi.notesOf(s)) assert.ok(n.end >= n.t && n.vel > 0 && n.vel <= 1 && n.vol >= 0 && n.vol <= 1 && Math.abs(n.pan) <= 1, e.name);
  }
});

const smf = (...ev) => {
  const b = [...ev.flat(), 0, 0xff, 0x2f, 0];
  return Uint8Array.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 100, 0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, b.length, ...b]);
};
const played = (...ev) => { const s = {}; midi.parse(smf(...ev), false, s); return midi.notesOf(s).map((n) => [n.key, n.t, n.end]); };

test('notesOf: pedal, a key struck twice, all notes off, volume and pan', () => {
  assert.deepEqual(played([0, 0x90, 60, 90], [100, 0x80, 60, 0], [100, 0x90, 62, 90], [100, 0x90, 62, 0]), [[60, 0, 0.5], [62, 1, 1.5]]);
  assert.deepEqual(played([0, 0xb0, 64, 127], [0, 0x90, 60, 90], [100, 0x80, 60, 0], [100, 0xb0, 64, 0], [100, 0x90, 1, 1]), [[60, 0, 1], [1, 1.5, 1.5]]);
  assert.deepEqual(played([0, 0x90, 60, 90], [100, 0x90, 60, 90], [100, 0x80, 60, 0]), [[60, 0, 0.5], [60, 0.5, 1]]);
  assert.deepEqual(played([0, 0x90, 60, 90], [100, 0xb0, 123, 0], [100, 0x90, 61, 9]), [[60, 0, 0.5], [61, 1, 1]]);
  const s = {};
  midi.parse(smf([0, 0xb0, 7, 127], [0, 0xb0, 10, 0], [0, 0x90, 60, 127]), false, s);
  assert.deepEqual(midi.notesOf(s).map((n) => [n.vol, n.pan, n.vel]), [[1, -1, 1]]);
});

test('isMidi: by type, by extension only while the type is unknown', () => {
  assert.equal(midi.isMidi({ mime: 'audio/midi', ext: 'x' }), true);
  assert.equal(midi.isMidi({ mime: 'audio/mpeg', ext: 'mid' }), false);
  assert.equal(midi.isMidi({ mime: null, ext: 'MID' }), true);
  assert.equal(midi.isMidi({ ext: 'mp3' }), false);
});
