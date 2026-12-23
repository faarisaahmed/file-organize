// Standard MIDI Files (docs/SPEC.md §7.1): what a .mid/.midi/.kar/.rmi file says about itself, and its notes for the
// preview's player. Port of mac/sift/core/midi.py (vectors: tests/vectors/midi.json); the rules, limits and the
// reasons for them are described there. notesOf() exists only here: nothing plays on the Python side.
//
//   parse(u8, more = false, sink = null) -> info | null    sink {} receives what notesOf() needs
//   metaText(info) -> string                                the searchable words (doc_text.meta)
//   isMidi(file) -> boolean                                 a files row or a FileDetail
//   notesOf(sink, max) -> [{t, end, ch, key, vel, prog, vol, pan}]   seconds, sorted by t
import { cpLength, cpToUtf16 } from './cp.js';
import { isJunk } from './smarttitle.js';

export const MIME = 'audio/midi';
export const EXTS = Object.freeze(['mid', 'midi', 'kar', 'rmi']);
export const MAX_BYTES = 8 << 20;
export const MAX_EVENTS = 400000;
export const MAX_TRACKS = 1024;
const MAX_MS = 24 * 3600 * 1000;
const MAX_LIST = 128;
const MAX_NAME_CP = 300;
const RAW_TEXT_CP = 200000;
const LINE_CP = 400;
const LYRICS_CP = 20000;
const LYRICS_LINES = 1000;
const META_CP = 40000;
const DEFAULT_TEMPO = 500000;

export const GM = Object.freeze([
  'Acoustic Grand Piano', 'Bright Acoustic Piano', 'Electric Grand Piano', 'Honky-tonk Piano', 'Electric Piano 1',
  'Electric Piano 2', 'Harpsichord', 'Clavinet', 'Celesta', 'Glockenspiel', 'Music Box', 'Vibraphone', 'Marimba',
  'Xylophone', 'Tubular Bells', 'Dulcimer', 'Drawbar Organ', 'Percussive Organ', 'Rock Organ', 'Church Organ',
  'Reed Organ', 'Accordion', 'Harmonica', 'Tango Accordion', 'Acoustic Guitar (nylon)', 'Acoustic Guitar (steel)',
  'Electric Guitar (jazz)', 'Electric Guitar (clean)', 'Electric Guitar (muted)', 'Overdriven Guitar',
  'Distortion Guitar', 'Guitar Harmonics', 'Acoustic Bass', 'Electric Bass (finger)', 'Electric Bass (pick)',
  'Fretless Bass', 'Slap Bass 1', 'Slap Bass 2', 'Synth Bass 1', 'Synth Bass 2', 'Violin', 'Viola', 'Cello',
  'Contrabass', 'Tremolo Strings', 'Pizzicato Strings', 'Orchestral Harp', 'Timpani', 'String Ensemble 1',
  'String Ensemble 2', 'Synth Strings 1', 'Synth Strings 2', 'Choir Aahs', 'Voice Oohs', 'Synth Voice',
  'Orchestra Hit', 'Trumpet', 'Trombone', 'Tuba', 'Muted Trumpet', 'French Horn', 'Brass Section', 'Synth Brass 1',
  'Synth Brass 2', 'Soprano Sax', 'Alto Sax', 'Tenor Sax', 'Baritone Sax', 'Oboe', 'English Horn', 'Bassoon',
  'Clarinet', 'Piccolo', 'Flute', 'Recorder', 'Pan Flute', 'Blown Bottle', 'Shakuhachi', 'Whistle', 'Ocarina',
  'Lead 1 (square)', 'Lead 2 (sawtooth)', 'Lead 3 (calliope)', 'Lead 4 (chiff)', 'Lead 5 (charang)',
  'Lead 6 (voice)', 'Lead 7 (fifths)', 'Lead 8 (bass + lead)', 'Pad 1 (new age)', 'Pad 2 (warm)',
  'Pad 3 (polysynth)', 'Pad 4 (choir)', 'Pad 5 (bowed)', 'Pad 6 (metallic)', 'Pad 7 (halo)', 'Pad 8 (sweep)',
  'FX 1 (rain)', 'FX 2 (soundtrack)', 'FX 3 (crystal)', 'FX 4 (atmosphere)', 'FX 5 (brightness)', 'FX 6 (goblins)',
  'FX 7 (echoes)', 'FX 8 (sci-fi)', 'Sitar', 'Banjo', 'Shamisen', 'Koto', 'Kalimba', 'Bagpipe', 'Fiddle', 'Shanai',
  'Tinkle Bell', 'Agogo', 'Steel Drums', 'Woodblock', 'Taiko Drum', 'Melodic Tom', 'Synth Drum', 'Reverse Cymbal',
  'Guitar Fret Noise', 'Breath Noise', 'Seashore', 'Bird Tweet', 'Telephone Ring', 'Helicopter', 'Applause',
  'Gunshot',
]);
const MAJOR = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
const MINOR = ['Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#'];

// eslint-disable-next-line no-control-regex
const BLANK = /[\x00-\x20\x7f-\xa0\u2028\u2029\u3000\ufeff]+/g;
const BREAK = /\r\n|\r|\n/;
const SPACES = ' \t\xa0\u3000';
const JUNK = new RegExp('^(?:untitled.*|track ?[0-9]*|tempo(?: track| map)?|conductor(?: track)?|master(?: track)?|'
  + 'control(?: track)?|midi(?: out| file| track)?(?: ?[0-9]+)?|new song|no name|song|title|'
  + 'seq(?:uence)?[- ]?[0-9]*|[0-9]+|.*\\.(?:midi?|kar|rmi))$', 'i');

export function isMidi(file) {
  return file.mime ? file.mime === MIME : EXTS.includes(String(file.ext || '').toLowerCase());
}

const u32 = (d, p) => ((d[p] << 24) | (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3]) >>> 0;
const u32le = (d, p) => ((d[p + 3] << 24) | (d[p + 2] << 16) | (d[p + 1] << 8) | d[p]) >>> 0;
const is4 = (d, p, s) => p + 4 <= d.length && d[p] === s.charCodeAt(0) && d[p + 1] === s.charCodeAt(1)
  && d[p + 2] === s.charCodeAt(2) && d[p + 3] === s.charCodeAt(3);
const cpCut = (s, n) => (s.length <= n ? s : s.slice(0, cpToUtf16(s, n)));

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function decode(b) {
  try { return utf8.decode(b); } catch { /* Latin-1; TextDecoder('latin1') would be windows-1252 */ }
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return s;
}

const trim = (s) => s.replace(/^ +/, '').replace(/ $/, '');          // runs are one space already
const clean = (s, limit = MAX_NAME_CP) => trim(cpCut(trim(s.replace(BLANK, ' ')), limit));

function body(d) {
  if (is4(d, 0, 'MThd')) return [0, d.length];
  if (!is4(d, 0, 'RIFF') || !is4(d, 8, 'RMID')) return null;
  let p = 12;
  for (let i = 0; i < 64; i++) {
    if (p + 8 > d.length) return null;
    const n = u32le(d, p + 4);
    if (is4(d, p, 'data')) return is4(d, p + 8, 'MThd') ? [p + 8, Math.min(d.length, p + 8 + n)] : null;
    p += 8 + n + (n & 1);
  }
  return null;
}

function clock(division) {
  if (division < 0x8000) return division ? [DEFAULT_TEMPO, division * 1000, false] : null;
  const fps = 256 - (division >> 8);
  const perFrame = division & 0xff;
  if (!perFrame || ![24, 25, 29, 30].includes(fps)) return null;
  return fps === 29 ? [1001, 30 * perFrame, true] : [1000, fps * perFrame, true];
}

function lyricLines(events) {
  const sp = (c) => SPACES.includes(c);
  let spaced = false;
  for (const [, raw] of events) {
    const s = raw.replace(/^[\r\n]+/, '');
    let e = s.length;
    while (e && (s[e - 1] === '\r' || s[e - 1] === '\n')) e--;
    if (e && !(e === 1 && s[0] === '-') && (sp(s[0]) || sp(s[e - 1]))) { spaced = true; break; }
  }
  const out = [];
  let cur = '';
  let n = 0;
  let at = 0;
  const flush = () => {
    const t = clean(cur, LINE_CP);
    if (t) out.push([at, t]);
    cur = ''; n = 0;
  };
  for (const [tick, raw0] of events) {
    let raw = raw0;
    if (raw[0] === '/' || raw[0] === '\\') { flush(); raw = raw.slice(1); }
    const parts = raw.split(BREAK);
    for (let i = 0; i < parts.length; i++) {
      let p = parts[i];
      if (i || n >= LINE_CP) flush();
      if (!p || p === '_' || p === '-') continue;
      if (!cur) at = tick;
      else if (cur.endsWith('-') && cur.length > 1 && !sp(cur[cur.length - 2]) && !sp(p[0])) cur = cur.slice(0, -1);
      else if (!spaced) cur += ' ';
      p = cpCut(p, LINE_CP);
      cur += p;
      n += cpLength(p);
    }
  }
  flush();
  return out;
}

function unique(items) {
  const seen = new Set();
  for (const x of items) {
    const s = clean(x);
    if (s && seen.size < MAX_LIST) seen.add(s);
  }
  return [...seen];
}

const bpm = (tempo) => Math.floor((120000000 + tempo) / (2 * tempo));

/** The last index whose value is <= t (the first value is always 0). */
function lastAt(list, t) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (list[m] <= t) lo = m + 1; else hi = m; }
  return lo - 1;
}

/** @param {Uint8Array} data @param {boolean} more the file is longer than `data` */
export function parse(data, more = false, sink = null) {
  if (data.length > MAX_BYTES) { data = data.subarray(0, MAX_BYTES); more = true; }
  const span = body(data);
  if (!span) return null;
  const [start, stop] = span;
  if (start + 14 > stop) return null;
  const head = u32(data, start + 4);
  const format = (data[start + 8] << 8) | data[start + 9];
  const clk = clock((data[start + 12] << 8) | data[start + 13]);
  if (head < 6 || format > 2 || !clk) return null;
  const [rate, perMs, smpte] = clk;

  let limited = more;
  let damaged = false;
  let events = 0;
  let tracks = 0;
  let notes = 0;
  let textLeft = RAW_TEXT_CP;
  let lastTick = 0;
  let firstNote = -1;
  const tempos = [];
  let explicit = false;
  const played = [];
  const texts = [];
  const noted = new Set();
  const all = sink ? [] : null;                      // [tick, status, a, b] of every channel message
  let key = null;
  let signature = null;

  /** Reads a variable-length number at q; the next position is in `next` (-1: broken). */
  let next = 0;
  const vlq = (q, end) => {
    let v = 0;
    for (const to = Math.min(q + 4, end); q < to; q++) {
      const b = data[q];
      v = (v << 7) | (b & 0x7f);
      if (b < 0x80) { next = q + 1; return v; }
    }
    next = -1;
    return 0;
  };

  let p = start + 8 + head;
  while (p + 8 <= stop) {
    const size = u32(data, p + 4);
    const isTrack = is4(data, p, 'MTrk');
    p += 8;
    let end = p + size;
    const cut = end > stop;
    if (cut) end = stop;
    if (!isTrack) { p = end; continue; }
    if (tracks === MAX_TRACKS || events >= MAX_EVENTS) { limited = true; break; }
    const track = tracks++;
    const base = format === 2 ? lastTick : 0;
    let tick = base;
    if (base) tempos.push([base, rate]);
    let q = p;
    let running = 0;
    let reached = base;
    let bad = cut;
    while (q < end) {
      if (events >= MAX_EVENTS) { limited = true; break; }
      const delta = vlq(q, end);
      q = next;
      if (q < 0 || q >= end) { bad = true; break; }
      tick += delta;
      let s = data[q];
      if (s >= 0x80) { q++; if (s < 0xf0) running = s; } else if (running) s = running; else { bad = true; break; }
      events++;
      if (s < 0xf0) {
        const kind = s >> 4;
        const two = kind === 12 || kind === 13 ? 0 : 1;
        if (q + 1 + two > end) { bad = true; break; }
        const a = data[q];
        const b = two ? data[q + 1] : 0;
        if ((a | b) & 0x80) { bad = true; break; }
        q += 1 + two;
        if (kind === 9 && b) {
          notes++;
          noted.add(track);
          if (firstNote < 0 || tick < firstNote) firstNote = tick;
          played.push([tick, s & 15, -1]);
        } else if (kind === 12) played.push([tick, s & 15, a]);
        if (all) all.push([tick, s, a, b]);
      } else if (s === 0xff || s === 0xf0 || s === 0xf7) {
        let t = -1;
        if (s === 0xff) { t = q < end ? data[q] : -1; q++; }
        const n = vlq(q, end);
        q = next;
        if (q < 0 || q + n > end) { bad = true; break; }
        const at = q;
        q += n;
        if (t === 0x2f) { reached = tick; break; }
        if (t >= 1 && t <= 8) {
          if (n && textLeft > 0) {
            const w = cpCut(decode(data.subarray(at, q)), textLeft);
            textLeft -= cpLength(w);
            texts.push([t, track, tick, w]);
          }
        } else if (t === 0x51 && n >= 3 && !smpte) {
          const v = (data[at] << 16) | (data[at + 1] << 8) | data[at + 2];
          if (v) { tempos.push([tick, v]); explicit = true; }
        } else if (t === 0x58 && n >= 2 && signature === null && data[at] > 0 && data[at] < 100 && data[at + 1] <= 6) {
          signature = `${data[at]}/${1 << data[at + 1]}`;
        } else if (t === 0x59 && n >= 2 && key === null && data[at + 1] <= 1) {
          const sf = (data[at] << 24) >> 24;
          if (sf >= -7 && sf <= 7) key = data[at + 1] ? `${MINOR[sf + 7]} minor` : `${MAJOR[sf + 7]} major`;
        }
      } else { bad = true; break; }
      reached = tick;
    }
    if (bad && !(cut && more)) damaged = true;
    lastTick = Math.max(lastTick, reached);
    p = end;
  }
  if (!tracks) return null;

  // the clock; BigInt, because ticks × tempo can pass 2^53 in a hostile file and Python's integers are exact
  const ticks = [0];
  const units = [0n];
  const rates = [rate];
  for (const [t, r] of tempos.sort((x, y) => x[0] - y[0])) {
    const i = ticks.length - 1;
    if (t === ticks[i]) rates[i] = r;
    else { units.push(units[i] + BigInt(t - ticks[i]) * BigInt(rates[i])); ticks.push(t); rates.push(r); }
  }
  const unitsAt = (t) => { const i = lastAt(ticks, t); return units[i] + BigInt(t - ticks[i]) * BigInt(rates[i]); };
  const D = BigInt(perMs);
  const ms = (t) => Number((2n * unitsAt(t) + D) / (2n * D));

  const total = ms(lastTick);
  let tempo = null;
  if (explicit) {
    const from = Math.max(firstNote, 0);
    const now = bpm(rates[lastAt(ticks, from)]);
    let lo = Infinity;
    let hi = 0;
    for (let i = 0; i < rates.length; i++) {
      if (ticks[i] < lastTick && (i + 1 === ticks.length || ticks[i + 1] > from)) { const v = bpm(rates[i]); lo = Math.min(lo, v); hi = Math.max(hi, v); }
    }
    tempo = hi ? [now, lo, hi] : [now, now, now];
  }

  const program = new Array(16).fill(0);
  const instruments = new Set();
  for (const [, ch, prog] of played.sort((x, y) => x[0] - y[0])) {
    if (prog >= 0) program[ch] = prog; else instruments.add(ch === 9 ? 'Drums' : GM[program[ch]]);
  }

  const karaoke = texts.some(([t, , , w]) => t === 1 && ['@K', '@T', '@L'].includes(w.slice(0, 2)));
  const sung = texts.some(([t]) => t === 5) || !karaoke ? 5 : 1;
  const words = new Map();
  const said = [[], [], [], [], [], [], [], [], []];
  const song = [];
  let firstName = null;
  for (const [t, track, tick, w] of texts) {
    if (t === 1 && karaoke && w[0] === '@') {
      if (w[1] === 'T') song.push(w.slice(2));
      if (w[1] === 'T' || w[1] === 'I') said[1].push(w.slice(2));
    } else if (t === sung) {
      if (!words.has(track)) words.set(track, []);
      words.get(track).push([tick, w]);
    } else if (!(t === 1 && karaoke)) {
      said[t].push(w);
      if (t === 3 && track === 0 && firstName === null) firstName = w;
    }
  }
  const lyrics = [];
  let left = LYRICS_CP;
  const verses = new Set();
  for (const track of [...words.keys()].sort((a, b) => a - b)) {
    const lines = lyricLines(words.get(track));
    const verse = lines.map((x) => x[1]).join('\n');
    if (verses.has(verse)) continue;
    verses.add(verse);
    for (const [t, line] of lines) {
      const n = cpLength(line);
      if (n > left || lyrics.length === LYRICS_LINES) { left = 0; break; }
      left -= n;
      lyrics.push([ms(t), line]);
    }
  }

  let title = null;
  for (const w0 of song.length ? song.slice(0, 1) : firstName && format < 2 && (tracks === 1 || !noted.has(0)) ? [firstName] : []) {
    const w = clean(w0);
    if (cpLength(w) >= 2 && !JUNK.test(w) && !isJunk(w)) title = w;
  }
  if (sink) Object.assign(sink, { events: all, seconds: (t) => Number(unitsAt(t)) / perMs / 1000, lastTick });
  return {
    format, tracks, notes, durationMs: limited || !(total > 0 && total <= MAX_MS) ? null : total,
    title, trackNames: unique(said[3]), instrumentNames: unique(said[4].concat(said[8])),
    instruments: [...instruments], lyrics, texts: unique(said[1]), markers: unique(said[6].concat(said[7])),
    copyright: unique(said[2]), tempo, timeSignature: signature, key, limited, damaged,
  };
}

export function metaText(info) {
  const facts = ['MIDI', info.tempo && `${info.tempo[0]} BPM`, info.timeSignature, info.key].filter(Boolean);
  const lines = [info.title, ...info.trackNames, ...info.instrumentNames, ...info.lyrics.map((x) => x[1]), ...info.texts,
    ...info.markers, ...info.copyright, info.instruments.join(', '), facts.join(', ')];
  const seen = new Set();
  let left = META_CP;
  for (const s of lines) {
    if (!s || seen.has(s)) continue;
    const n = cpLength(s);
    if (n > left) continue;
    seen.add(s);
    left -= n;
  }
  return [...seen].join('\n');
}

/**
 * The notes of a parsed file for the player: seconds, with the channel's instrument, volume (0..1) and pan (-1..1) when the
 * note starts. The sustain pedal holds notes; a key struck again ends its earlier note.
 */
export function notesOf(sink) {
  const out = [];
  const ch = Array.from({ length: 16 }, () => ({ prog: 0, vol: 100, expr: 127, pan: 64, pedal: false, on: new Map(), held: [] }));
  const stop = (n, t) => { if (n.end < 0) n.end = Math.max(t, n.t); };
  let lastTick = -1;
  let t = 0;
  for (const [tick, s, a, b] of sink.events.sort((x, y) => x[0] - y[0])) {
    if (tick !== lastTick) { t = sink.seconds(tick); lastTick = tick; }
    const c = ch[s & 15];
    const kind = s >> 4;
    if (kind === 9 && b) {
      const before = c.on.get(a);
      if (before) stop(before, t);
      const n = { t, end: -1, ch: s & 15, key: a, vel: b / 127, prog: c.prog, vol: (c.vol / 127) * (c.expr / 127), pan: Math.max(-1, (c.pan - 64) / 63) };
      c.on.set(a, n);
      out.push(n);
    } else if (kind === 8 || kind === 9) {
      const n = c.on.get(a);
      if (n && c.pedal) c.held.push(n); else if (n) { stop(n, t); c.on.delete(a); }
    } else if (kind === 12) c.prog = a;
    else if (kind === 11) {
      if (a === 7) c.vol = b;
      else if (a === 11) c.expr = b;
      else if (a === 10) c.pan = b;
      else if (a === 64) {
        c.pedal = b >= 64;
        if (!c.pedal) { for (const n of c.held) { stop(n, t); if (c.on.get(n.key) === n) c.on.delete(n.key); } c.held = []; }
      } else if (a === 120 || a === 123) { for (const n of c.on.values()) stop(n, t); c.on.clear(); c.held = []; }
      else if (a === 121) { c.expr = 127; c.pedal = false; for (const n of c.held) stop(n, t); c.held = []; }
    }
  }
  const last = sink.seconds(sink.lastTick);
  for (const n of out) stop(n, last);
  return out;
}
