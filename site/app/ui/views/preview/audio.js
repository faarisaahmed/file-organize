// Preview: audio (docs/SPEC.md §3.6). Owner: P11.
// <audio src=mediaUrl(id)> cued at the first hit − 2 s; transcript list "[2:05] text…" with one row per segment of
// getText(id, {col:'transcript', q}), rows overlapping a mark highlighted, "▶ Play from here". When canPlayType is
// empty the player is not mounted: the transcript stays, plus "This file can't play here. [Open in your player]".

import { canPlay, segmentRows, cantPlay, timeline, seek, firstHitT } from './_media.js';
import { act } from './_common.js';
import { cpLength } from '../../../engine/core/cp.js';

/** Plain-language state of a missing transcript (§3.9 "Model needed"). null when nothing to say. */
export function transcriptState(file, caps) {
  const st = (file.stages || {}).speech;
  if (caps && caps.transcribeAudio === false) return { text: 'Speech needs ffmpeg: brew install ffmpeg', action: null };
  if (st === 'blocked') return { text: 'Transcript not available.', action: 'model' };
  if (st === 'queued' || st === 'running') return { text: 'Sift is still listening to this recording.', action: null };
  if (st === 'failed') return { text: "Sift couldn't turn the speech into text.", action: null };
  return null;
}

export async function render(api) {
  const { h, engine, file, caps } = api;
  const parts = [];
  let audio = null;
  const playable = canPlay('audio', file.mime);
  let url = null;
  if (playable) {
    try { url = await engine.mediaUrl(file.id); } catch { url = null; }
    if (api.dead()) return { el: h('div') };
  }
  const box = h('div', { class: 'pv-media pv-audio' });
  if (playable && url) {
    audio = h('audio', { controls: true, preload: 'metadata', class: 'pv-player' });
    audio.src = api.track(url);
    audio.addEventListener('error', () => { audio.replaceWith(cantPlay(api, 'file')); audio = null; });
    box.appendChild(audio);
  } else if (!playable) {
    box.appendChild(cantPlay(api, 'file'));
  } else {
    box.classList.add('no-media');
  }
  parts.push(box);

  let tl = null;
  let rows = [];
  if (file.textStats && file.textStats.transcript > 0) {
    const slice = await engine.getText(file.id, { col: 'transcript', ...(api.q ? { q: api.q } : {}) });
    rows = segmentRows(slice);
    if (!rows.length && slice.text) rows = [{ t: 0, text: slice.text, charStart: 0, charEnd: cpLength(slice.text), hit: (slice.marks || []).length > 0, marks: slice.marks || [] }];
    tl = timeline(api, rows, {
      label: 'Transcript', play: Boolean(audio),
      onPick: (r) => { if (audio) seek(audio, Math.max(0, (r.t || 0)), true); tl.jumpT(r.t || 0); },
    });
    parts.push(h('div', { class: 'pv-subhead' }, 'Transcript'), tl.el);
    if (audio) audio.addEventListener('timeupdate', () => tl.playing(audio.currentTime));
  } else {
    const s = transcriptState(file, caps);
    if (s) {
      parts.push(h('p', { class: 'pv-note' }, s.text, ' ', s.action === 'model'
        ? h('button', { type: 'button', class: 'link', onclick: () => act(api.ctx, 'openSheet', 'helpers') }, 'Get speech model') : null));
    }
  }
  // music / tags: a short details block from the content column (artist, album…)
  if (file.textStats && file.textStats.content > 0 && !(file.textStats.transcript > 0)) {
    const slice = await engine.getText(file.id, { col: 'content', limit: 2000 });
    const lines = (slice.text || '').split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 6);
    if (lines.length) parts.push(h('ul', { class: 'pv-details' }, lines.map((l) => h('li', null, l))));
  }

  const t0 = firstHitT(api.matches, rows, file.reason);
  if (audio && t0 != null) seek(audio, Math.max(0, t0 - 2), false);

  return {
    el: h('div', { class: 'pv-kind-audio' }, parts),
    media: () => audio,
    step: (dir) => (tl ? tl.step(dir) : false),
    jump(m) {
      if (!m || m.t == null) return false;
      if (audio) seek(audio, Math.max(0, m.t - 2), true);
      if (tl) tl.jumpT(m.t);
      return true;
    },
  };
}
