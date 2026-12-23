// Preview: audio (docs/SPEC.md §3.6, docs/V2-PLAN.md §3.5.8). Owner: W2-PREVIEW.
// A custom player over a hidden <audio> cued 2 s before the first hit, with a tick at every match, then the transcript
// as a timeline (one row per segment of getText(id, {col:'transcript', q})). The element is always mounted; when it
// reports an error the player gives way to "This file can't play here. [Open in your player]" and the transcript stays.
// MIDI files have a player of their own (midi.js).

import { segmentRows, cantPlay, timeline, seek, firstHitT, hitTimes, player, PRE_ROLL } from './_media.js';
import { act } from './_common.js';
import { cpLength } from '../../../engine/core/cp.js';
import { isMidi } from '../../../engine/core/midi.js';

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
  if (isMidi(api.file)) return (await import('./midi.js')).render(api);
  const { h, engine, file, caps } = api;
  const parts = [];
  let audio = null;
  let ctl = null;
  let tl = null;
  let rows = [];
  const canMedia = Promise.resolve().then(() => engine.mediaUrl(file.id)).catch(() => null);

  const hasTranscript = Boolean(file.textStats && file.textStats.transcript > 0);
  if (hasTranscript) {
    const slice = await engine.getText(file.id, { col: 'transcript', ...(api.q ? { q: api.q } : {}) });
    rows = segmentRows(slice);
    if (!rows.length && slice.text) rows = [{ t: 0, text: slice.text, charStart: 0, charEnd: cpLength(slice.text), hit: (slice.marks || []).length > 0, marks: slice.marks || [] }];
  }
  const url = await canMedia;
  if (api.dead()) { if (url) Promise.resolve(engine.releaseUrl(url)).catch(() => {}); return { el: h('div') }; }

  const box = h('div', { class: 'pv-media pv-audio' });
  if (url) {
    // in the page as the source only (visually hidden by preview.css; still scriptable and focusable)
    audio = h('audio', { controls: true, preload: 'metadata', class: 'pv-player pv-source', tabindex: '-1', 'aria-hidden': 'true' });
    ctl = player(api, audio, { duration: file.duration, ticks: hitTimes(api.matches, rows) });
    audio.addEventListener('error', () => {
      if (!audio) return;
      const gone = audio;
      audio = null;
      ctl.destroy();
      gone.remove();
      ctl.el.replaceWith(cantPlay(api, 'file'));
    });
    box.append(audio, ctl.el);
    audio.src = api.track(url);
  } else box.classList.add('no-media');
  parts.push(box);

  if (rows.length) {
    tl = timeline(api, rows, {
      label: 'Transcript', play: Boolean(audio),
      onPick: (r) => { if (audio) seek(audio, Math.max(0, (r.t || 0)), true); tl.jumpT(r.t || 0); },
    });
    parts.push(h('section', { class: 'pv-sec pv-kindsec' }, h('h3', { class: 'pv-h pv-subhead' }, 'Transcript'), tl.el));
    if (audio) audio.addEventListener('timeupdate', () => { if (audio) tl.playing(audio.currentTime); });
  } else if (!hasTranscript) {
    const s = transcriptState(file, caps);
    if (s) {
      parts.push(h('p', { class: 'pv-note' }, s.text, ' ', s.action === 'model'
        ? h('button', { type: 'button', class: 'link', onclick: () => act(api.ctx, 'openSheet', 'helpers') }, 'Get speech model') : null));
    }
  }
  // music / tags: a short details block from the content column (artist, album…)
  if (file.textStats && file.textStats.content > 0 && !hasTranscript) {
    const slice = await engine.getText(file.id, { col: 'content', limit: 2000 });
    const lines = (slice.text || '').split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 6);
    if (lines.length) parts.push(h('ul', { class: 'pv-details' }, lines.map((l) => h('li', null, l))));
  }

  const t0 = firstHitT(api.matches, rows, file.reason);
  if (audio && t0 != null) seek(audio, Math.max(0, t0 - PRE_ROLL), false);

  return {
    el: h('div', { class: 'pv-kind-audio' }, parts),
    media: () => audio,
    step: (dir) => (tl ? tl.step(dir) : false),
    jump(m) {
      if (!m || m.t == null) return false;
      if (audio) seek(audio, Math.max(0, m.t - PRE_ROLL), true);
      if (tl) tl.jumpT(m.t);
      return true;
    },
    destroy() { if (ctl) ctl.destroy(); },
  };
}
