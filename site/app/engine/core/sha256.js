// Streaming SHA-256 and quickHash (docs/SPEC.md §7.6). Owner: P00. Pure JS (no crypto.subtle: it has no streaming
// API and is unavailable on http:// origins other than localhost), usable in workers and Node.
//
//   const h = createSha256(); h.update(u8); h.update(u8); h.hex()
//   await sha256Blob(fileOrBlob, {signal, chunk})  -> hex
//   await quickHash(fileOrBlob)  -> 32 hex chars of sha256(size as 8 bytes LE || first 64 KiB ||
//                                    middle 64 KiB from size//2 (only if size > 192 KiB) || last 64 KiB (only if size > 64 KiB))
//   quickHashBytes(u8)  -> same over an in-memory buffer (tests, vectors)

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function createSha256() {
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64);
  const buf = new Uint8Array(64);
  let bufLen = 0;
  let total = 0;          // bytes (safe up to 2^53)
  let done = false;

  function block(b, off) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      W[i] = (b[j] << 24) | (b[j + 1] << 16) | (b[j + 2] << 8) | b[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15], y = W[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    let a = H[0], b2 = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b2) ^ (a & c) ^ (b2 & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b2; b2 = a; a = (t1 + t2) | 0;
    }
    H[0] += a; H[1] += b2; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }

  return {
    update(data) {
      if (done) throw new Error('sha256: update after digest');
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      let i = 0;
      total += u8.length;
      if (bufLen) {
        const take = Math.min(64 - bufLen, u8.length);
        buf.set(u8.subarray(0, take), bufLen);
        bufLen += take; i = take;
        if (bufLen === 64) { block(buf, 0); bufLen = 0; }
      }
      for (; i + 64 <= u8.length; i += 64) block(u8, i);
      if (i < u8.length) { buf.set(u8.subarray(i), 0); bufLen = u8.length - i; }
      return this;
    },
    digest() {
      if (!done) {
        const bits = total * 8;
        const pad = new Uint8Array(((bufLen < 56 ? 56 : 120) - bufLen) + 8);
        pad[0] = 0x80;
        const hi = Math.floor(bits / 0x100000000), lo = bits >>> 0;
        const n = pad.length;
        pad[n - 8] = hi >>> 24; pad[n - 7] = hi >>> 16; pad[n - 6] = hi >>> 8; pad[n - 5] = hi;
        pad[n - 4] = lo >>> 24; pad[n - 3] = lo >>> 16; pad[n - 2] = lo >>> 8; pad[n - 1] = lo;
        this.update(pad);
        done = true;
      }
      const out = new Uint8Array(32);
      for (let i = 0; i < 8; i++) {
        out[i * 4] = H[i] >>> 24; out[i * 4 + 1] = H[i] >>> 16; out[i * 4 + 2] = H[i] >>> 8; out[i * 4 + 3] = H[i];
      }
      return out;
    },
    hex() { return toHex(this.digest()); },
  };
}

export function toHex(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, '0');
  return s;
}

export function sha256Hex(data) { return createSha256().update(data).hex(); }

async function readSlice(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

/** Full SHA-256 of a Blob/File, streamed in `chunk` bytes. */
export async function sha256Blob(blob, { signal, chunk = 4 * 1024 * 1024 } = {}) {
  const h = createSha256();
  for (let off = 0; off < blob.size; off += chunk) {
    if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'E_CANCELLED' });
    h.update(await readSlice(blob, off, Math.min(blob.size, off + chunk)));
  }
  return h.hex();
}

const K64 = 64 * 1024;

function sizeLE(size) {
  const b = new Uint8Array(8);
  let v = size;
  for (let i = 0; i < 8; i++) { b[i] = v % 256; v = Math.floor(v / 256); }
  return b;
}

/** quickHash over in-memory bytes. */
export function quickHashBytes(u8) {
  const size = u8.length;
  const h = createSha256().update(sizeLE(size)).update(u8.subarray(0, Math.min(K64, size)));
  if (size > 3 * K64) { const m = Math.floor(size / 2); h.update(u8.subarray(m, Math.min(size, m + K64))); }
  if (size > K64) h.update(u8.subarray(size - K64, size));
  return h.hex().slice(0, 32);
}

/** quickHash of a Blob/File (reads at most 192 KiB). */
export async function quickHash(blob) {
  const size = blob.size;
  const h = createSha256().update(sizeLE(size)).update(await readSlice(blob, 0, Math.min(K64, size)));
  if (size > 3 * K64) { const m = Math.floor(size / 2); h.update(await readSlice(blob, m, Math.min(size, m + K64))); }
  if (size > K64) h.update(await readSlice(blob, size - K64, size));
  return h.hex().slice(0, 32);
}
