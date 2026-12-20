// bplist.js (P08; lifted from docs/spikes/web-formats) - Apple binary property list ("bplist00") reader, enough for .webarchive (Safari "Web Archive") and for
// making binary .plist files searchable.  Depth, object-count and string-size caps keep hostile files harmless.
export function parseBplist(u8, { maxObjects = 200000, maxDepth = 64 } = {}) {
  if (u8.length < 40 || String.fromCharCode(...u8.subarray(0, 6)) !== 'bplist') throw new Error('not a binary plist');
  const d = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), t = u8.length - 32;
  const offSize = u8[t + 6], refSize = u8[t + 7], num = Number(d.getBigUint64(t + 8)), top = Number(d.getBigUint64(t + 16)), table = Number(d.getBigUint64(t + 24));
  if (num > maxObjects || table + num * offSize > u8.length) throw new Error('binary plist is too large or corrupt');
  const uint = (o, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + u8[o + i]; return v; };
  const utf16 = new TextDecoder('utf-16be'), ascii = new TextDecoder('latin1');
  const seen = new Set();
  function obj(ref, depth) {
    if (depth > maxDepth || ref >= num) return null;
    let o = uint(table + ref * offSize, offSize);
    const marker = u8[o++], type = marker >> 4; let n = marker & 15;
    const len = () => { if (n === 15) { const p = 1 << (u8[o] & 15); n = uint(o + 1, p); o += 1 + p; } return n; };
    switch (type) {
      case 0: return n === 8 ? false : n === 9 ? true : null;
      case 1: return n === 3 ? Number(d.getBigInt64(o)) : uint(o, 1 << n);
      case 2: return n === 2 ? d.getFloat32(o) : d.getFloat64(o);
      case 3: return new Date(978307200000 + d.getFloat64(o) * 1000);                         // seconds since 2001-01-01
      case 4: { const l = len(); return u8.subarray(o, o + l); }
      case 5: { const l = len(); return ascii.decode(u8.subarray(o, o + l)); }
      case 6: { const l = len(); return utf16.decode(u8.subarray(o, o + l * 2)); }
      case 8: return uint(o, n + 1);
      case 10: case 12: { const l = len(); if (seen.has(ref)) return null; seen.add(ref); const a = []; for (let i = 0; i < l; i++) a.push(obj(uint(o + i * refSize, refSize), depth + 1)); seen.delete(ref); return a; }
      case 13: { const l = len(); if (seen.has(ref)) return null; seen.add(ref); const r = {}; for (let i = 0; i < l; i++) { const k = obj(uint(o + i * refSize, refSize), depth + 1); r[String(k)] = obj(uint(o + (l + i) * refSize, refSize), depth + 1); } seen.delete(ref); return r; }
      default: return null;
    }
  }
  return obj(top, 0);
}

/** all strings of a plist, keys included: "key: value" lines for search */
export function plistToText(v, out = [], key = '', budget = { n: 1 << 20 }) {
  if (budget.n <= 0 || v == null) return out;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v instanceof Date) { const line = (key ? key + ': ' : '') + (v instanceof Date ? v.toISOString() : v); budget.n -= line.length; out.push(line); }
  else if (Array.isArray(v)) for (const x of v) plistToText(x, out, key, budget);
  else if (!(v instanceof Uint8Array) && typeof v === 'object') for (const [k, x] of Object.entries(v)) plistToText(x, out, k, budget);
  return out;
}
