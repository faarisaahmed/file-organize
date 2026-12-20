// Locating hits inside segmented columns (docs/SPEC.md §8.6, §6.8). Owner: P01.
// Port of mac/sift/core/segments.py (vectors: tests/vectors/segments.json). All offsets are Unicode code points.
import { casefold } from './identifiers.js';

export { cpLength, cpSlice, utf16ToCp, cpToUtf16 } from './cp.js';

export const OPEN = '\x02';
export const CLOSE = '\x03';

/** [[code point offset in the UNMARKED text, marked token], …] for every \x02. */
export function markerOffsets(marked) {
  const s = Array.from(marked || '');
  const out = [];
  let pos = 0;
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (ch === OPEN) {
      let j = s.indexOf(CLOSE, i + 1);
      if (j < 0) j = n;
      const tok = s.slice(i + 1, j).filter((c) => c !== OPEN);
      out.push([pos, tok.join('')]);
      pos += tok.length;
      i = j + 1;
      continue;
    }
    if (ch !== CLOSE) pos += 1;
    i += 1;
  }
  return out;
}

/** A segment box: a JSON string or an array -> array, else null. */
export function box(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  return Array.isArray(v) ? [...v] : null;
}

const num = (v, d = 0) => (v === null || v === undefined || v === 0 ? d : v);

function bisectRight(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (x < arr[mid]) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/** -> [{charStart, t?, page?, line?, box?, symbol?}] per marker, in order. */
export function locate(markedFullText, col, segs, kind) {
  const hits = markerOffsets(markedFullText);
  const out = [];
  if (col === 'symbols') {
    const symRows = (segs || []).filter((s) => s.symbol)
      .map((s, k) => [s, k])
      .sort((a, b) => (num(a[0].line) - num(b[0].line)) || (num(a[0].char_start) - num(b[0].char_start)) || (a[1] - b[1]))
      .map((x) => x[0]);
    for (const [off, tok] of hits) {
      const h = { charStart: off, symbol: tok };
      for (const s of symRows) {
        if (casefold(String(s.symbol)) === casefold(tok)) {
          h.symbol = s.symbol;
          if (s.line !== null && s.line !== undefined) h.line = Math.trunc(Number(s.line));
          break;
        }
      }
      out.push(h);
    }
    return out;
  }
  if (col === 'content' && kind === 'code') {
    const text = Array.from((markedFullText || '').replace(/[\x02\x03]/g, ''));
    // prefix newline counts in code points
    const nl = new Array(text.length + 1);
    nl[0] = 0;
    for (let i = 0; i < text.length; i++) nl[i + 1] = nl[i] + (text[i] === '\n' ? 1 : 0);
    for (const [off] of hits) out.push({ charStart: off, line: 1 + nl[Math.min(off, text.length)] });
    return out;
  }
  let use = (segs || []).filter((s) => s.symbol === null || s.symbol === undefined);
  if (col === 'content') use = use.filter((s) => s.page !== null && s.page !== undefined);
  use = use.map((s, k) => [s, k]).sort((a, b) => (a[0].char_start - b[0].char_start) || (a[1] - b[1])).map((x) => x[0]);
  const starts = use.map((s) => s.char_start);
  for (const [off] of hits) {
    const h = { charStart: off };
    const k = bisectRight(starts, off) - 1;
    if (k >= 0) {
      const s = use[k];
      if (s.t_start !== null && s.t_start !== undefined) h.t = Number(s.t_start);
      if (s.page !== null && s.page !== undefined) h.page = Math.trunc(Number(s.page));
      const b = box(s.box);
      if (b !== null) h.box = b;
    }
    out.push(h);
  }
  return out;
}
