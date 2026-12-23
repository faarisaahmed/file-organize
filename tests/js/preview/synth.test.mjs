// ui/views/preview/_synth.js with a pretend audio clock: play, pause, seek, the end, and silence after destroy(). How it sounds
// through a real AudioContext: tests/web/ui/midi.spec.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MidiPlayer } from '../../../site/app/ui/views/preview/_synth.js';

class Param { constructor() { this.value = 0; } setValueAtTime() {} linearRampToValueAtTime() {} exponentialRampToValueAtTime() {} setTargetAtTime() {} }
function fakeAudio() {
  const made = [];
  class Ctx {
    constructor() { this.currentTime = 0; this.sampleRate = 8000; this.state = 'suspended'; this.destination = {}; this.sources = []; made.push(this); }
    _node(o = {}) { return { gain: new Param(), frequency: new Param(), Q: new Param(), pan: new Param(), threshold: new Param(), ratio: new Param(), attack: new Param(), release: new Param(), connect: (x) => x, disconnect() {}, ...o }; }
    _source() { const s = this._node({ start: (t) => { s.from = t; }, stop: (t) => { s.to = t; } }); this.sources.push(s); return s; }
    createGain() { return this._node(); }
    createBiquadFilter() { return this._node(); }
    createDynamicsCompressor() { return this._node(); }
    createWaveShaper() { return this._node(); }
    createStereoPanner() { return this._node(); }
    createOscillator() { return this._source(); }
    createBufferSource() { return this._source(); }
    createBuffer(_c, n) { const d = new Float32Array(n); return { getChannelData: () => d }; }
    async resume() { this.state = 'running'; }
    async suspend() { this.state = 'suspended'; }
    async close() { this.state = 'closed'; }
    /** Sounds that are on at time t. */
    on(t) { return this.sources.filter((s) => s.from <= t && s.to > t).length; }
  }
  return { Ctx, made };
}
const note = (t, end, more = {}) => ({ t, end, ch: 0, key: 60, vel: 0.8, prog: 48, vol: 0.8, pan: 0, ...more });

function setup(t, notes, duration) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { Ctx, made } = fakeAudio();
  const p = new MidiPlayer({ notes, duration, AudioContext: Ctx });
  const events = [];
  for (const e of ['play', 'pause', 'ended', 'seeked']) p.addEventListener(e, () => events.push(e));
  /** Let the audio clock and the timers run. */
  const run = (sec) => { for (let i = 0; i < Math.round(sec * 10); i++) { if (made[0].state === 'running') made[0].currentTime += 0.1; t.mock.timers.tick(100); } };
  return { p, made, events, run };
}
const near = (a, b, by = 0.11) => assert.ok(Math.abs(a - b) <= by, `${a} is not ${b}`);

test('nothing is made before play(); then the clock runs, pause holds the place, play goes on from there', async (t) => {
  const { p, made, events, run } = setup(t, [note(0, 1), note(1, 2), note(4, 5)], 6);
  assert.equal(made.length, 0);
  assert.deepEqual([p.paused, p.ended, p.duration, p.currentTime], [true, false, 6, 0]);
  await p.play();
  assert.equal(p.paused, false);
  run(1);
  near(p.currentTime, 1);
  assert.ok(made[0].on(made[0].currentTime) > 0);
  p.pause();
  const at = p.currentTime;
  run(2);
  assert.equal(p.currentTime, at);
  assert.equal(made[0].state, 'suspended', 'the audio device sleeps');
  assert.equal(made[0].on(made[0].currentTime + 0.1), 0, 'silent soon');
  await p.play();
  run(1);
  near(p.currentTime, at + 1);
  assert.equal(made.length, 1);
  assert.deepEqual(events, ['play', 'pause', 'play']);
});

test('seek: into a held note, past the end of the notes, while quiet; the end; play starts over', async (t) => {
  const { p, made, events, run } = setup(t, [note(0, 5), note(1, 1.2, { ch: 9, key: 38 }), note(5, 6)], 6);
  p.currentTime = 2;
  assert.equal(p.currentTime, 2);
  await p.play();
  run(0.3);
  assert.equal(made[0].on(made[0].currentTime), 2, 'the note that is down already (two oscillators), not the drum');
  p.currentTime = 99;
  assert.equal(p.currentTime, 6);
  run(0.2);
  assert.deepEqual([p.paused, p.ended, p.currentTime], [true, true, 6]);
  assert.deepEqual(events, ['seeked', 'play', 'seeked', 'pause', 'ended']);
  await p.play();
  run(0.5);
  assert.equal(p.ended, false);
  near(p.currentTime, 0.5);
  p.currentTime = -4;
  assert.equal(p.currentTime, 0);
  p.currentTime = NaN;
  assert.equal(p.currentTime, 0);
});

test('destroy() stops the sound and closes the device; nothing starts again', async (t) => {
  const { p, made, run } = setup(t, [note(0, 50)], 60);
  await p.play();
  run(1);
  p.destroy();
  assert.equal(made[0].state, 'closed');
  assert.equal(made[0].on(made[0].currentTime + 0.1), 0);
  const n = made[0].sources.length;
  await p.play();
  run(1);
  assert.equal(made[0].sources.length, n);
  assert.equal(p.paused, true);
  new MidiPlayer({ notes: [], duration: 1 }).destroy();                       // never played: no device, no error
});

test('100,000 notes at once: only as many voices as a machine can play', async (t) => {
  const { p, made, run } = setup(t, Array.from({ length: 100000 }, (_, i) => note(0, 30, { key: i % 128 })), 30);
  await p.play();
  run(1);
  assert.ok(made[0].sources.length <= 150, String(made[0].sources.length));
  p.destroy();
});

test('a browser that refuses sound: play() fails and the button goes back', async () => {
  const p = new MidiPlayer({ notes: [note(0, 1)], duration: 1, AudioContext: class { constructor() { throw new Error('no device'); } } });
  await assert.rejects(p.play());
  assert.equal(p.paused, true);
});
