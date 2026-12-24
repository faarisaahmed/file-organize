// A small synth for MIDI files (docs/SPEC.md §3.6): Web Audio oscillators and noise, made here. No sound font, no download, no
// request. Nothing is created before the first play().
//
//   new MidiPlayer({notes, duration, AudioContext?})   notes: engine/core/midi.js notesOf(), sorted by time
//
// MidiPlayer has the part of HTMLMediaElement the preview uses (play, pause, paused, ended, currentTime, duration, readyState and
// the events play, pause, ended, timeupdate, seeked), so the player bar and the K/J/L keys treat it like any sound. The notes are
// handed to the audio clock AHEAD seconds before they sound: a busy page or a hidden tab (timers once a second) does not stutter.
//
//   playNotes(ctx, out, notes, from, at, until, state)   schedules what starts before `until`; also used by the tests with an
//                                                        OfflineAudioContext

const AHEAD = 1.5;
const EVERY_MS = 100;
const START_IN = 0.06;
const FADE = 0.015;
const MAX_VOICES = 72;                    // a hostile file can start 100,000 notes at once; the rest are left out

// One voice per General MIDI family (program >> 3). wave/wave2: the oscillators, ratio2/mix2: pitch and loudness of the second;
// a: attack, d: decay, s: what is left while the key is down, r: release (seconds); cut: low-pass at so many times the pitch.
const V = (wave, wave2, ratio2, mix2, a, d, s, r, cut, gain) => ({ wave, wave2, ratio2, mix2, a, d, s, r, cut, gain });
const VOICES = [
  V('triangle', 'sine', 2, 0.3, 0.004, 1.1, 0, 0.25, 7, 1),               // piano
  V('sine', 'sine', 4, 0.22, 0.002, 0.8, 0, 0.5, 12, 0.95),               // glockenspiel, vibraphone ...
  V('sine', 'sine', 2, 0.5, 0.012, 0.1, 0.9, 0.08, 12, 0.6),              // organ
  V('sawtooth', 'triangle', 1, 0.6, 0.004, 0.7, 0, 0.15, 4, 0.55),        // guitar
  V('triangle', 'sawtooth', 1, 0.2, 0.006, 0.6, 0.35, 0.1, 5, 0.95),      // bass
  V('sawtooth', 'sawtooth', 1.004, 0.8, 0.07, 0.3, 0.8, 0.25, 4, 0.34),   // solo strings
  V('sawtooth', 'triangle', 0.997, 0.9, 0.11, 0.4, 0.85, 0.4, 3, 0.36),   // ensemble, choir
  V('sawtooth', 'square', 1, 0.3, 0.03, 0.2, 0.75, 0.12, 5, 0.38),        // brass
  V('square', 'triangle', 1, 0.8, 0.03, 0.2, 0.8, 0.1, 4, 0.34),          // reed
  V('sine', 'triangle', 1, 0.3, 0.05, 0.2, 0.9, 0.12, 6, 0.5),            // flute, pipe
  V('square', 'sawtooth', 1.003, 0.5, 0.01, 0.2, 0.7, 0.1, 5, 0.28),      // lead
  V('triangle', 'sawtooth', 1.005, 0.35, 0.25, 0.5, 0.85, 0.7, 3, 0.5),   // pad
  V('sine', 'triangle', 1.5, 0.3, 0.1, 0.8, 0.5, 0.6, 5, 0.5),            // effects
  V('sawtooth', 'triangle', 2, 0.4, 0.003, 0.5, 0, 0.12, 5, 0.95),        // sitar, banjo, koto
  V('sine', 'triangle', 1.5, 0.3, 0.002, 0.3, 0, 0.12, 8, 0.9),           // steel drums, woodblock
  V('sine', 'sine', 1.01, 0.5, 0.05, 0.6, 0.3, 0.3, 3, 0.35),             // sound effects
];

// Drums (channel 10). tone: [from Hz, to Hz, seconds, gain]; noise: [filter, Hz, seconds, gain]
const D = (tone, noise) => ({ tone, noise });
const HAT = (sec, gain = 0.22) => D(null, ['highpass', 7500, sec, gain]);
const TOM = (hz) => D([hz * 1.5, hz, 0.28, 0.7], null);
const DRUMS = {
  35: D([130, 42, 0.26, 1], null), 36: D([150, 48, 0.24, 1], null),
  37: D([1700, 1500, 0.03, 0.4], null), 38: D([220, 170, 0.1, 0.4], ['highpass', 1500, 0.16, 0.45]), 39: D(null, ['bandpass', 1400, 0.14, 0.7]),
  40: D([250, 190, 0.1, 0.4], ['highpass', 1800, 0.14, 0.45]),
  41: TOM(80), 43: TOM(95), 45: TOM(115), 47: TOM(140), 48: TOM(165), 50: TOM(195),
  42: HAT(0.05), 44: HAT(0.05), 46: HAT(0.32), 49: HAT(1.1, 0.3), 57: HAT(1.1, 0.3), 52: HAT(0.9, 0.28), 55: HAT(0.6, 0.28),
  51: HAT(0.4, 0.16), 53: D([2600, 2600, 0.4, 0.16], null), 59: HAT(0.4, 0.16), 54: HAT(0.12), 69: HAT(0.06, 0.15), 70: HAT(0.05, 0.15), 82: HAT(0.06, 0.15),
  56: D([800, 790, 0.18, 0.35], null),
};
const drumOf = (key) => DRUMS[key] || D([200 + key * 9, 180 + key * 9, 0.09, 0.4], null);

const noises = new WeakMap();
/** One second of noise, always the same. */
function noiseOf(ctx) {
  let b = noises.get(ctx);
  if (!b) {
    b = ctx.createBuffer(1, Math.floor(ctx.sampleRate), ctx.sampleRate);
    const d = b.getChannelData(0);
    let x = 20261223;
    for (let i = 0; i < d.length; i++) { x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; d[i] = (x / 0x3fffffff) - 1; }
    noises.set(ctx, b);
  }
  return b;
}

function osc(ctx, type, hz, to) {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.value = Math.min(hz, ctx.sampleRate / 2.1);
  o.connect(to);
  return o;
}

/** @returns {{end:number, sources:AudioScheduledSourceNode[]}} the time the voice is over, and what makes its sound */
function drum(ctx, out, n, at, level) {
  const { tone, noise } = drumOf(n.key);
  const sources = [];
  let end = at;
  const hit = (node, sec, gain) => {
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain * level * 1.5, at);
    g.gain.setTargetAtTime(0, at, sec / 5);
    node.connect(g).connect(out);
    end = Math.max(end, at + sec * 1.3);
  };
  if (tone) {
    const [from, to, sec, gain] = tone;
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(from, at);
    o.frequency.exponentialRampToValueAtTime(to, at + Math.min(sec, 0.12));
    hit(o, sec, gain);
    sources.push(o);
  }
  if (noise) {
    const [type, hz, sec, gain] = noise;
    const s = ctx.createBufferSource();
    s.buffer = noiseOf(ctx);
    s.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = Math.min(hz, ctx.sampleRate / 2.1);
    s.connect(f);
    hit(f, sec, gain);
    sources.push(s);
  }
  for (const s of sources) { s.start(at); s.stop(end + 0.01); }
  return { end: end + 0.01, sources };
}

function tone(ctx, out, n, at, length, level) {
  const v = VOICES[n.prog >> 3];
  const hz = 440 * 2 ** ((n.key - 69) / 12);
  const g = ctx.createGain();
  const f = ctx.createBiquadFilter();
  f.type = 'lowpass';
  f.frequency.value = Math.min(Math.max(hz * v.cut, 500), 9000);
  f.Q.value = 0.4;
  f.connect(g).connect(out);
  const second = ctx.createGain();
  second.gain.value = v.mix2;
  second.connect(f);
  const sources = [osc(ctx, v.wave, hz, f), osc(ctx, v.wave2, hz * v.ratio2, second)];
  // low notes ring longer, high ones less, as on real strings and bars
  const decay = v.d * Math.min(2, Math.max(0.4, 2 ** ((60 - n.key) / 24)));
  const peak = level * v.gain;
  const top = at + v.a;
  let off = Math.max(at + length, top);
  if (!v.s) off = Math.min(off, top + decay * 3);
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(peak, top);
  g.gain.setTargetAtTime(peak * v.s, top, decay / 2);
  g.gain.setTargetAtTime(0, off, v.r / 4);
  const end = off + v.r * 1.5;
  for (const s of sources) { s.start(at); s.stop(end); }
  return { end, sources };
}

/**
 * Schedule the notes that start before `until` seconds of the piece; second `from` of the piece sounds at ctx time `at`.
 * state: {i: next note, voices: Set} (kept by the caller between calls).
 */
export function playNotes(ctx, out, notes, from, at, until, state) {
  for (; state.i < notes.length && notes[state.i].t < until; state.i++) {
    const n = notes[state.i];
    const level = n.vel ** 1.4 * n.vol;
    if (level < 0.002 || n.prog > 127) continue;
    const when = at + Math.max(0, n.t - from);
    if (state.voices.size >= MAX_VOICES) {
      for (const v of state.voices) if (v.end <= when) state.voices.delete(v);
      if (state.voices.size >= MAX_VOICES) continue;
    }
    let to = out;
    if (n.pan && ctx.createStereoPanner) {
      to = ctx.createStereoPanner();
      to.pan.value = n.pan * 0.8;
      to.connect(out);
    }
    state.voices.add(n.ch === 9 ? drum(ctx, to, n, when, level) : tone(ctx, to, n, when, n.end - Math.max(n.t, from), level));
  }
}

/** The way out: one level for everything, a compressor so many notes at once stay clean, and a soft edge just below full level. */
export function createBus(ctx) {
  const bus = ctx.createGain();
  bus.gain.value = 0.45;
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.ratio.value = 6;
  comp.attack.value = 0.004;
  comp.release.value = 0.2;
  const room = ctx.createGain();                 // the curve covers -1 to 1: a quarter of the level gives room for peaks up to 4
  room.gain.value = 0.25;
  const last = ctx.createWaveShaper();
  last.curve = edge();
  bus.connect(comp).connect(room).connect(last).connect(ctx.destination);
  return { bus, last };
}

/** Four times the input: unchanged up to 0.8, then bent so it never reaches 1. */
function edge() {
  const c = new Float32Array(4097);
  for (let i = 0; i < c.length; i++) {
    const x = (i / 2048 - 1) * 4;
    const a = Math.abs(x);
    c[i] = a <= 0.8 ? x : Math.sign(x) * (0.8 + 0.19 * Math.tanh((a - 0.8) / 0.19));
  }
  return c;
}

export class MidiPlayer extends EventTarget {
  constructor({ notes, duration, AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext }) {
    super();
    this.notes = notes;
    this.duration = duration;
    this.readyState = 4;
    this.paused = true;
    this.ended = false;
    this._Context = AudioContext;
    this._ctx = null;
    this._pos = 0;                       // where the piece stands while it is quiet
    this._at = null;                     // the ctx time of second _pos while it sounds
    this._out = null;
    this._state = null;
    this._timer = 0;
    this._told = 0;
    this._dead = false;
  }

  _emit(type) { this.dispatchEvent(new Event(type)); }

  get currentTime() {
    if (this._at == null) return this._pos;
    return Math.min(this.duration, this._pos + Math.max(0, this._ctx.currentTime - this._at));
  }

  set currentTime(t) {
    this._quiet();
    this._pos = Math.max(0, Math.min(this.duration, Number(t) || 0));
    this.ended = false;
    this._emit('seeked');
    this._emit('timeupdate');
    if (!this.paused && this._at == null && this._ctx && this._ctx.state === 'running') this._sound();
  }

  async play() {
    if (this._dead || !this.paused) return;
    if (this.ended || this._pos >= this.duration) this._pos = 0;
    this.ended = false;
    this.paused = false;
    this._emit('play');
    try {
      this._ctx ||= new this._Context();
      await this._ctx.resume();          // always: a suspend() of the last pause may still be under way
    } catch (e) {
      if (!this._dead) this.pause();
      throw e;
    }
    if (!this.paused && !this._dead && this._at == null) this._sound();
  }

  pause() {
    if (this.paused) return;
    this._quiet();
    this.paused = true;
    this._emit('pause');
    this._rest(300);
  }

  /** Let the audio device sleep when nothing has started again in the meantime. */
  _rest(ms) {
    setTimeout(() => { if (this.paused && this._ctx && this._ctx.state === 'running') this._ctx.suspend().catch(() => {}); }, ms);
  }

  /** Start sounding from _pos. */
  _sound() {
    const ctx = this._ctx;
    this._at = ctx.currentTime + START_IN;
    this._out = createBus(ctx);
    this._state = { i: 0, voices: new Set() };
    // notes already down at this point sound on, if their voice holds a note at all
    const held = [];
    while (this._state.i < this.notes.length && this.notes[this._state.i].t < this._pos) {
      const n = this.notes[this._state.i++];
      if (n.end > this._pos + 0.05 && n.ch !== 9 && VOICES[n.prog >> 3].s) held.push(n);
    }
    playNotes(ctx, this._out.bus, held.slice(-MAX_VOICES), this._pos, this._at, Infinity, { i: 0, voices: this._state.voices });
    this._timer = setInterval(() => this._tick(), EVERY_MS);
    this._tick();
  }

  _tick() {
    const now = this.currentTime;
    if (now >= this.duration) {
      const out = this._out;
      this._out = null;                  // the last notes ring out
      this._quiet();
      setTimeout(() => out.last.disconnect(), 2000);
      this._rest(2100);
      this._pos = this.duration;
      this.paused = true;
      this.ended = true;
      this._emit('timeupdate');
      this._emit('pause');
      this._emit('ended');
      return;
    }
    for (const v of this._state.voices) if (v.end < this._ctx.currentTime) this._state.voices.delete(v);
    playNotes(this._ctx, this._out.bus, this.notes, this._pos, this._at, now + AHEAD, this._state);
    if (++this._told % 2 === 0) this._emit('timeupdate');
  }

  /** Stop sounding, with a fade too short to hear; _pos keeps the place. */
  _quiet() {
    if (this._at == null) return;
    this._pos = this.currentTime;
    this._at = null;
    clearInterval(this._timer);
    const { voices } = this._state;
    this._state = null;
    const out = this._out;
    this._out = null;
    if (!out) return;
    const t = this._ctx.currentTime;
    out.bus.gain.setTargetAtTime(0, t, FADE);
    for (const v of voices) for (const s of v.sources) { try { s.stop(t + FADE * 6); } catch { /* over already */ } }
    setTimeout(() => out.last.disconnect(), 200);
  }

  destroy() {
    if (this._dead) return;
    this.pause();
    this._dead = true;
    if (this._ctx) this._ctx.close().catch(() => {});
  }
}
