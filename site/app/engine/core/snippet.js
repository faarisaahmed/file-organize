// Safe snippets and reasons (docs/SPEC.md §8.6, §6.8). Owner: P01.
// Port of mac/sift/core/snippet.py (vectors: tests/vectors/snippet.json).
// Markers: \x02 opens and \x03 closes a match (FTS5 highlight()/snippet() with char(2)/char(3)).
// Output HTML only ever contains <mark>…</mark>; everything else is escaped.
import { locate } from './segments.js';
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
  const out = [];
  const marks = [];
  let pos = 0;
  let start = null;
  for (const ch of marked || '') {
    if (ch === OPEN) {
      if (start === null) start = pos;
    } else if (ch === CLOSE) {
      if (start !== null) {
        if (pos > start) marks.push([start, pos]);
        start = null;
      }
    } else {
      out.push(ch);
      pos += 1;
    }
  }
  if (start !== null && pos > start) marks.push([start, pos]);
  return [out.join(''), marks];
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
  const a = Array.from(full);
  const i = a.indexOf(OPEN);
  if (i < 0) return a.slice(0, maxCp).join('');
  return windowFrom(a, i, maxCp);
}

/** The window of `a` (code points) starting max_cp/3 before raw index `i` (search_flow._window_at). */
export function windowFrom(a, i, maxCp) {
  const start = Math.max(0, i - Math.floor(maxCp / 3));
  const end = Math.min(a.length, start + maxCp + 40);
  let piece = a.slice(start, end).join('');
  const before = a.slice(0, start);
  if (before.lastIndexOf(OPEN) > before.lastIndexOf(CLOSE)) piece = OPEN + piece;
  return (start > 0 ? '…' : '') + piece;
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
