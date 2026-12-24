// Preview: MIDI files (docs/SPEC.md §3.6). They hold notes, not sound, so no <audio> element plays them: the file is read here
// (engine/core/midi.js) and played by a small synth (_synth.js) behind the same player bar as any sound. Below it: tempo, key,
// tracks and instruments, then the lyrics as a timeline. audio.js hands MIDI files over; nothing is ever fetched from elsewhere.

import { MAX_BYTES, notesOf, parse } from '../../../engine/core/midi.js';
import { MidiPlayer } from './_synth.js';
import { PRE_ROLL, cantPlay, firstHitT, hitTimes, player, seek, timeline } from './_media.js';
import { wordRanges } from './_inspector.js';
import { plainWords } from './_query.js';

const SHOWN = 8;
const listed = (list, fmt) => list.slice(0, SHOWN).join(', ') + (list.length > SHOWN ? ` and ${fmt.count(list.length - SHOWN)} more` : '');

/** [name, value] pairs of a parsed file, in display order (the length is with the file's other facts). */
export function midiFacts(info, fmt) {
  const out = [];
  if (info.title) out.push(['Title', info.title]);
  if (info.tempo) {
    const [now, lo, hi] = info.tempo;
    out.push(['Tempo', lo === hi ? `${now} BPM` : `${now} BPM (${lo} to ${hi})`]);
  }
  if (info.timeSignature) out.push(['Time', info.timeSignature]);
  if (info.key) out.push(['Key', info.key.replace('#', '♯').replace(/^([A-G])b/, '$1♭')]);
  const names = info.trackNames.filter((x) => x !== info.title);
  out.push(['Tracks', fmt.count(info.tracks) + (names.length ? `: ${listed(names, fmt)}` : '')]);
  if (info.instruments.length) out.push(['Instruments', listed(info.instruments, fmt)]);
  if (info.copyright.length) out.push(['Copyright', listed(info.copyright, fmt)]);
  return out;
}

export async function render(api) {
  const { h, engine, file, fmt } = api;
  let bytes = null;
  try { bytes = await engine.mediaBytes(file.id, MAX_BYTES + 1); } catch { bytes = null; }
  if (api.dead()) return { el: h('div') };
  const box = h('div', { class: 'pv-media pv-audio pv-midi' });
  const el = h('div', { class: 'pv-kind-audio' }, box);
  if (!bytes) { box.classList.add('no-media'); return { el }; }             // the original is not at hand; the pane says why
  const sink = {};
  const info = parse(bytes, false, sink);
  if (!info) { box.append(cantPlay(api, 'file')); return { el }; }
  const notes = notesOf(sink);
  const words = plainWords(api.q).map((w) => w.toLowerCase());
  const rows = info.lyrics.map(([ms, text]) => { const marks = wordRanges(text, words); return { t: ms / 1000, text, marks, hit: marks.length > 0 }; })
    .sort((a, b) => a.t - b.t);

  let media = null;
  let ctl = null;
  let tl = null;
  if (notes.length) {
    media = new MidiPlayer({ notes, duration: info.durationMs ? info.durationMs / 1000 : notes.reduce((t, n) => Math.max(t, n.end), 0.1) });
    ctl = player(api, media, { ticks: hitTimes([], rows) });
    box.append(ctl.el);
  } else box.append(h('p', { class: 'pv-note' }, 'This file has no notes to play.'));
  if (info.limited) el.append(h('p', { class: 'pv-note' }, 'This file is very large: only the first part is read and played.'));
  el.append(h('section', { class: 'pv-sec pv-kindsec' }, h('dl', { class: 'pv-facts pv-midifacts' },
    midiFacts(info, fmt).map(([k, v]) => h('div', { class: 'pv-fact' }, h('dt', null, k), h('dd', null, v))))));
  if (rows.length) {
    tl = timeline(api, rows, {
      label: 'Lyrics', play: Boolean(media),
      onPick: (r) => { if (media) seek(media, r.t, true); tl.jumpT(r.t); },
    });
    el.append(h('section', { class: 'pv-sec pv-kindsec' }, h('h3', { class: 'pv-h pv-subhead' }, 'Lyrics'), tl.el));
    if (media) media.addEventListener('timeupdate', () => tl.playing(media.currentTime));
  }
  const t0 = firstHitT([], rows);
  if (media && t0 != null) seek(media, Math.max(0, t0 - PRE_ROLL), false);

  return {
    el,
    media: () => media,
    step: (dir) => (tl ? tl.step(dir) : false),
    jump() {
      if (!tl || t0 == null) return false;
      tl.jumpT(t0);
      return true;
    },
    destroy() { if (ctl) ctl.destroy(); if (media) media.destroy(); },
  };
}
