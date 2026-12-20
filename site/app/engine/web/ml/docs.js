// Pure helpers that turn ML outputs into StageResult doc text + segments (docs/SPEC.md §6.7, §6.9). Owner: P09.
// Offsets are Unicode code points (the stages set `offsets: 'cp'` on their StageResult). Runs in Node and workers.
import { cpLength } from '../../core/cp.js';

const r2 = (v) => Math.round(Number(v) * 100) / 100;
const r6 = (v) => Math.round(Number(v) * 1e6) / 1e6;
const clean = (s) => String(s == null ? '' : s).replace(/[\x00-\x08\x0b-\x1f\x7f\x02\x03]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * OCR lines -> doc.ocr + segments rows (same layout as the Mac stagekit.lines_to_doc): one line per OCR line joined
 * by '\n', a blank line between pages. groups = [{page: number|null, lines: [{text, box}]}].
 */
export function linesToDoc(groups) {
  const parts = [];
  const rows = [];
  let pos = 0;
  for (const g of groups || []) {
    const lines = (g.lines || []).map((l) => ({ ...l, text: clean(l.text) })).filter((l) => l.text);
    lines.forEach((l, j) => {
      if (parts.length) {
        const sep = j === 0 && g.page != null ? '\n\n' : '\n';
        parts.push(sep);
        pos += sep.length;
      }
      const n = cpLength(l.text);
      const row = { char_start: pos, char_end: pos + n };
      if (Array.isArray(l.box) && l.box.length === 4) row.box = l.box.map(r6);
      if (g.page != null) row.page = Number(g.page);
      rows.push(row);
      parts.push(l.text);
      pos += n;
    });
  }
  return { text: parts.join(''), rows };
}

/** Whisper segments [{start, end, text}] -> doc.transcript (one segment per line) + rows {char_start, char_end, t_start, t_end}. */
export function speechToDoc(segments) {
  const parts = [];
  const rows = [];
  let pos = 0;
  for (const s of segments || []) {
    const text = clean(s.text);
    if (!text || /^\[(blank_audio|music|silence|no speech)\]$/i.test(text) || /^\((music|silence)\)$/i.test(text)) continue;
    if (parts.length) { parts.push('\n'); pos += 1; }
    const n = cpLength(text);
    rows.push({ char_start: pos, char_end: pos + n, t_start: r2(s.start), t_end: r2(Math.max(Number(s.end) || 0, Number(s.start) || 0)) });
    parts.push(text);
    pos += n;
  }
  return { text: parts.join(''), rows };
}

// ------------------------------------------------------------------ video text timeline
// Lifted from docs/spikes/web-ocr/site/lib/video.js (TextTimeline): OCR lines seen at sampled times are merged
// into on-screen intervals [{t_start, t_end, text, box}]; OCR jitter is absorbed by a bigram Dice >= 0.8.
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function similar(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 0.3 * Math.max(a.length, b.length)) return false;
  const grams = (s) => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const A = grams(a);
  const B = grams(b);
  let inter = 0; let na = 0; let nb = 0;
  for (const [g, n] of A) { na += n; inter += Math.min(n, B.get(g) || 0); }
  for (const n of B.values()) nb += n;
  return na + nb > 0 && (2 * inter) / (na + nb) >= 0.8;
}

export class TextTimeline {
  constructor({ minConfidence = 0 } = {}) { this.open = []; this.done = []; this.minConfidence = minConfidence; }
  /** lines [{text, box?, conf?}] read from the frame at time t */
  add(t, lines) {
    const seen = new Set();
    for (const l of lines || []) {
      if ((l.conf ?? 100) < this.minConfidence) continue;
      const text = clean(l.text);
      const n = norm(text);
      if (n.length < 3) continue;
      let seg = this.open.find((s) => !seen.has(s) && similar(s.norm, n));
      if (seg) {
        if ((l.conf ?? 0) > seg.conf) { seg.text = text; seg.norm = n; seg.conf = l.conf ?? 0; seg.box = l.box || seg.box; }
      } else {
        seg = { t_start: t, t_end: t, text, norm: n, conf: l.conf ?? 0, box: l.box || null };
        this.open.push(seg);
      }
      seg.t_end = t;
      seen.add(seg);
    }
    // lines not seen in this frame ended between the previous OCR'd frame and now
    this.open = this.open.filter((s) => { if (seen.has(s)) return true; s.t_end = t; this.done.push(s); return false; });
  }
  /** time passed without a visual change: open lines are still on screen */
  extend(t) { for (const s of this.open) s.t_end = Math.max(s.t_end, t); }
  finish(t) {
    this.extend(t);
    this.done.push(...this.open);
    this.open = [];
    return this.done.sort((a, b) => a.t_start - b.t_start || a.t_end - b.t_end)
      .map((s) => ({ t_start: r2(s.t_start), t_end: r2(s.t_end), text: s.text, box: s.box }));
  }
}

/** videoText() frames -> intervals -> doc.ocr + rows {char_start, char_end, t_start, t_end, box}. */
export function videoToDoc(result, { minConfidence = 30 } = {}) {
  const tl = new TextTimeline({ minConfidence });
  const frames = [...((result && result.frames) || [])].sort((a, b) => a.t - b.t);
  for (const f of frames) tl.add(Number(f.t) || 0, f.lines);
  const end = Math.max(Number(result && result.duration) || 0, Number(result && result.lastT) || 0, frames.length ? Number(frames[frames.length - 1].t) : 0);
  const spans = tl.finish(end);
  const parts = [];
  const rows = [];
  let pos = 0;
  for (const s of spans) {
    if (parts.length) { parts.push('\n'); pos += 1; }
    const n = cpLength(s.text);
    const row = { char_start: pos, char_end: pos + n, t_start: s.t_start, t_end: s.t_end };
    if (Array.isArray(s.box) && s.box.length === 4) row.box = s.box.map(r6);
    rows.push(row);
    parts.push(s.text);
    pos += n;
  }
  return { text: parts.join(''), rows };
}
