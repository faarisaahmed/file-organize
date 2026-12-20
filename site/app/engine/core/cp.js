// Code-point helpers (docs/SPEC.md §6.9). Owner: P00. Every stored offset is a Unicode code point; JS strings are
// UTF-16, so never use .length / .slice for stored offsets. Lone surrogates count as one code point each.

/** Number of code points in s. */
export function cpLength(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/** UTF-16 index of code point `cp` (clamped to [0, s.length]). */
export function cpToUtf16(s, cp) {
  if (cp <= 0) return 0;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (n === cp) return i;
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return s.length;
}

/** Code-point offset of UTF-16 index `i` (an index inside a surrogate pair maps to that pair). */
export function utf16ToCp(s, i) {
  const end = Math.max(0, Math.min(i, s.length));
  let n = 0;
  for (let k = 0; k < end; k++) {
    const c = s.charCodeAt(k);
    if (c >= 0xd800 && c <= 0xdbff && k + 1 < s.length) {
      const d = s.charCodeAt(k + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        if (k + 1 >= end) { n++; return n - 1; }
        k++;
      }
    }
    n++;
  }
  return n;
}

/** Python-style s[start:end] in code points (negative indexes count from the end; end defaults to the end). */
export function cpSlice(s, start = 0, end = undefined) {
  const len = start < 0 || (end !== undefined && end < 0) ? cpLength(s) : null;
  let a = start < 0 ? Math.max(0, len + start) : start;
  let b = end === undefined ? Infinity : end < 0 ? Math.max(0, len + end) : end;
  if (b <= a) return '';
  const i = cpToUtf16(s, a);
  const j = b === Infinity ? s.length : cpToUtf16(s, b);
  return s.slice(i, j);
}
