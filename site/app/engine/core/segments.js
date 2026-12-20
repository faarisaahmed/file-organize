// Locating hits inside segmented columns (docs/SPEC.md §8.6, §6.8). Owner: P01.
// Port of mac/sift/core/segments.py (vectors: tests/vectors/segments.json). All offsets are Unicode code points.
import { casefold } from './identifiers.js';

import { cpLength } from './cp.js';

export { cpLength, cpSlice, utf16ToCp, cpToUtf16 } from './cp.js';

export const OPEN = '\x02';
export const CLOSE = '\x03';
// word separators in the symbols column (same set as segments.py _WS)
const WS = new Set([' ', '\t', '\n', '\r', '\f', '\v']);

// UTF-16 step helpers: a surrogate pair is one code point; a lone surrogate is one code point (like Array.from).
const isHi = (c) => c >= 0xd800 && c <= 0xdbff;
const isLo = (c) => c >= 0xdc00 && c <= 0xdfff;
/** UTF-16 index after the code point starting at u. */
export function cpNext(s, u) {
  return isHi(s.charCodeAt(u)) && u + 1 < s.length && isLo(s.charCodeAt(u + 1)) ? u + 2 : u + 1;
}
/** UTF-16 index of the code point ending at u. */
export function cpPrev(s, u) {
  return u >= 2 && isLo(s.charCodeAt(u - 1)) && isHi(s.charCodeAt(u - 2)) ? u - 2 : u - 1;
}

/** [[code point offset in the UNMARKED text, marked token], …] for every \x02. */
export function markerOffsets(marked) {
  const s = marked || '';
  const out = [];
  let pos = 0;
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (ch === OPEN) {
      let j = s.indexOf(CLOSE, i + 1);
      if (j < 0) j = n;
      const tok = s.slice(i + 1, j).replace(/\x02/g, '');
      out.push([pos, tok]);
      pos += cpLength(tok);
      i = j + 1;
      continue;
    }
    if (ch !== CLOSE) pos += 1;
    i = cpNext(s, i);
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
    // code points of the unmarked column (hit offsets are code points)
    const cps = Array.from((markedFullText || '').replace(/[\x02\x03]/g, ''));
    for (const [off, tok] of hits) {
      const h = { charStart: off, symbol: tok };
      // The column holds each name followed by its split words ("parse_invoice parse invoice"), and FTS tokenizes
      // "parse_invoice" as two words: a plain-word query marks only "parse". The whitespace-delimited word around
      // the marker is the symbol name the hit belongs to (Python twin: segments.locate).
      let a = off;
      while (a > 0 && !WS.has(cps[a - 1])) a--;
      let b = off + Array.from(tok).length;
      while (b < cps.length && !WS.has(cps[b])) b++;
      const word = cps.slice(a, b).join('');
      for (const want of [...new Set([casefold(tok), casefold(word)])]) {
        const s = symRows.find((x) => casefold(String(x.symbol)) === want);
        if (s) {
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
    // line = 1 + newlines before the marker (in the unmarked text); one pass, hits are in increasing order
    const text = (markedFullText || '').replace(/[\x02\x03]/g, '');
    let u = 0, cp = 0, nl = 0;
    for (const [off] of hits) {
      while (cp < off && u < text.length) {
        if (text.charCodeAt(u) === 10) nl++;
        u = cpNext(text, u);
        cp++;
      }
      out.push({ charStart: off, line: 1 + nl });
    }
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
