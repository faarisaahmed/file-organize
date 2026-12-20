// Safe snippets and reasons (docs/SPEC.md §8.6, §6.8). Owner: P01.
// Port of mac/sift/core/snippet.py (vectors: tests/vectors/snippet.json).
// Markers: \x02 opens and \x03 closes a match (FTS5 highlight()/snippet() with char(2)/char(3)).
// Output HTML only ever contains <mark>…</mark>; everything else is escaped.
import { locate, cpNext, cpPrev } from './segments.js';
import { cpLength, cpSlice } from './cp.js';
import { casefold } from './identifiers.js';

export const OPEN = '\x02';
export const CLOSE = '\x03';
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const FULL_COLS = ['content', 'ocr', 'transcript'];
const DEFAULT_PRIORITY = ['symbols', 'content', 'ocr', 'transcript', 'labels', 'tags', 'title', 'meta', 'path', 'name'];

export function stripMarkers(s) {
  return (s || '').replace(/[\x02\x03]/g, '');
}

/** HTML-escape & < > " ' and turn markers into <mark>/</mark>; stray closers are dropped, an unclosed <mark> is
 * closed at the end; nested openers are ignored. */
export function escapeMarked(s) {
  const out = [];
  let open = false;
  for (const ch of s || '') {
    if (ch === OPEN) {
      if (!open) { out.push('<mark>'); open = true; }
    } else if (ch === CLOSE) {
      if (open) { out.push('</mark>'); open = false; }
    } else {
      out.push(ESC[ch] ?? ch);
    }
  }
  if (open) out.push('</mark>');
  return out.join('');
}

const TOKEN = /<mark>|<\/mark>|&(?:amp|lt|gt|quot|#39);|./gsu;

/** Cut escaped+marked HTML to at most `maxCp` code points of TEXT (entities count as one), centred on the first
 * <mark>; adds '…' at cut ends (not counted) and keeps <mark> balanced. */
export function trimSnippet(html, maxCp = 240) {
  const toks = (html || '').match(TOKEN) || [];
  const textIdx = [];
  toks.forEach((t, i) => { if (t !== '<mark>' && t !== '</mark>') textIdx.push(i); });
  if (textIdx.length <= maxCp) return html || '';
  const first = toks.indexOf('<mark>');
  const center = first < 0 ? 0 : textIdx.filter((i) => i < first).length;
  let start = Math.max(0, center - Math.floor(maxCp / 3));
  if (start + maxCp > textIdx.length) start = textIdx.length - maxCp;
  const end = start + maxCp;
  const lo = textIdx[start], hi = textIdx[end - 1];
  let inside = false;
  for (let i = 0; i < lo; i++) {
    if (toks[i] === '<mark>') inside = true;
    else if (toks[i] === '</mark>') inside = false;
  }
  const out = [];
  if (start > 0) out.push('…');
  if (inside) out.push('<mark>');
  for (let i = lo; i <= hi; i++) {
    const t = toks[i];
    if (t === '<mark>') inside = true;
    else if (t === '</mark>') inside = false;
    out.push(t);
  }
  if (inside) out.push('</mark>');
  if (end < textIdx.length) out.push('…');
  return out.join('');
}

/** Strip markers; return [text, [[start, end], …]] in code points of the stripped text. */
export function marksOf(marked) {
  const s = marked || '';
  const parts = [];
  const marks = [];
  let pos = 0;
  let start = null;
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 2 && c !== 3) continue;
    const piece = s.slice(last, i);
    parts.push(piece);
    pos += cpLength(piece);
    last = i + 1;
    if (c === 2) {
      if (start === null) start = pos;
    } else if (start !== null) {
      if (pos > start) marks.push([start, pos]);
      start = null;
    }
  }
  const tail = s.slice(last);
  parts.push(tail);
  pos += cpLength(tail);
  if (start !== null && pos > start) marks.push([start, pos]);
  return [parts.join(''), marks];
}

const ALNUM = /^[\p{L}\p{N}]$/u;   // Python str.isalnum()

/** Grow every marked range to whole tokens (letters and digits): a trigram highlight marks 'harb' inside 'Harbour';
 * the reason then shows the token that starts with it (docs/V2-PLAN.md §7.3). Overlapping ranges merge. */
export function extendMarks(marked) {
  const [text, marks] = marksOf(marked);
  if (!marks.length) return marked;
  const t = Array.from(text);
  const n = t.length;
  const spans = [];
  for (let [a, b] of marks) {
    while (a > 0 && ALNUM.test(t[a - 1])) a--;
    while (b < n && ALNUM.test(t[b])) b++;
    if (spans.length && a <= spans[spans.length - 1][1]) spans[spans.length - 1][1] = Math.max(spans[spans.length - 1][1], b);
    else spans.push([a, b]);
  }
  const out = [];
  let pos = 0;
  for (const [a, b] of spans) {
    out.push(t.slice(pos, a).join('') + OPEN + t.slice(a, b).join('') + CLOSE);
    pos = b;
  }
  out.push(t.slice(pos).join(''));
  return out.join('');
}

export function firstMarkedToken(s) {
  const i = s.indexOf(OPEN);
  if (i < 0) return null;
  const j = s.indexOf(CLOSE, i + 1);
  return s.slice(i + 1, j >= 0 ? j : s.length);
}

/** The Reason.kind for a hit in column `col` of `row` located at `loc`. */
export function reasonKind(col, row, loc) {
  const kind = row.kind;
  if (col === 'ocr') {
    if (kind === 'video') return 'video_text';
    if (kind === 'image') return (Math.trunc(Number(row.cats || 0)) & 1) ? 'screenshot_text' : 'photo_text';
    if ((loc.page !== null && loc.page !== undefined) || kind === 'pdf') return 'scan_page';
    return 'photo_text';
  }
  if (col === 'transcript') return 'speech';
  if (col === 'content') {
    if (kind === 'code') return 'code';
    if (loc.page !== null && loc.page !== undefined) return 'page';
    return 'text';
  }
  if (col === 'symbols') return 'code';
  return { tags: 'tag', labels: 'label', path: 'folder', title: 'title', meta: 'meta', name: 'filename' }[col] ?? 'text';
}

function priority(shared) {
  const p = shared?.constants?.search?.reasonPriority;
  return [...(p ?? DEFAULT_PRIORITY)];
}

function maxChars(shared) {
  const v = shared?.constants?.search?.snippetMaxChars;
  return Math.trunc(Number(v ?? 240));
}

export function markedCols(row, shared) {
  const hl = row.hl || {};
  return priority(shared).filter((c) => (hl[c] || '').includes(OPEN));
}

/** For a full highlight(): a ~maxCp window of raw text around the first marker (keeps markers). Code points. */
export function windowAround(full, maxCp) {
  const u = full.indexOf(OPEN);
  if (u < 0) return cpSlice(full, 0, maxCp);
  return windowAt(full, u, maxCp);
}

/** The window of `s` starting maxCp/3 code points before the marker at UTF-16 index `u` and running maxCp + 40
 * code points (search_flow._window_at / snippet._window_around), with an opener re-added when the window starts
 * inside a marked span. Walks the string instead of copying it into a code-point array. */
export function windowAt(s, u, maxCp) {
  let a = u;
  for (let k = Math.floor(maxCp / 3); k > 0 && a > 0; k--) a = cpPrev(s, a);
  let b = a;
  for (let k = maxCp + 40; k > 0 && b < s.length; k--) b = cpNext(s, b);
  let piece = s.slice(a, b);
  const before = s.slice(0, a);
  if (before.lastIndexOf(OPEN) > before.lastIndexOf(CLOSE)) piece = OPEN + piece;
  return (a > 0 ? '…' : '') + piece;
}

/** First column in reasonPriority with a marker -> Reason; null if no column has one. */
export function makeReason(row, cq = null, shared = null) {
  const cols = markedCols(row, shared);
  if (!cols.length) return null;
  const col = cols[0];
  const hl = row.hl[col];
  const maxCp = maxChars(shared);
  const full = new Set(row.full || []);
  let loc = {};
  const segsAll = row.segments || {};
  let text;
  if (FULL_COLS.includes(col) && full.has(col)) {
    const hits = locate(hl, col, segsAll[col] || [], row.kind ?? null);
    if (hits.length) loc = hits[0];
    text = windowAround(hl, maxCp);
  } else if (col === 'symbols') {
    const sym = firstMarkedToken(hl);
    if (sym) {
      const hits = locate(hl, 'symbols', segsAll.symbol || [], row.kind ?? null);
      loc = hits.length ? hits[0] : { symbol: sym };
    }
    text = hl;
  } else {
    text = hl;
  }
  const html = trimSnippet(escapeMarked(text), maxCp);
  const reason = { kind: reasonKind(col, row, loc), snippetHtml: html, col };
  for (const k of ['t', 'page', 'line', 'box', 'symbol']) {
    if (loc[k] !== null && loc[k] !== undefined) reason[k] = loc[k];
  }
  if (col === 'tags') {
    const tok = firstMarkedToken(hl);
    const tags = row.tags || [];
    const match = tags.find((t) => tok && casefold(t).includes(casefold(tok)));
    reason.tag = match || (tok || '');
  } else if (col === 'labels') {
    reason.label = firstMarkedToken(hl) || '';
  } else if (col === 'path') {
    reason.folder = row.folder || '';
  }
  return reason;
}

export function moreReasons(row, shared = null) {
  return Math.max(0, markedCols(row, shared).length - 1);
}
