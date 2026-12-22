// Browser stage 'hash': full SHA-256 content_hash for files whose size collides with another file
// (docs/SPEC.md §6.7, §7.1, §11.4). Owner: P07.
// Enqueued by the writer (repo.enqueueHashes after an upsert that sets size), never by applies(): applies() is false
// so the generic rule (§6.7 rule 2) never picks it. Files up to constants limits.hashMaxBytesWeb (256 MiB) are hashed;
// larger files are skipped with E_TOO_LARGE (they keep size + quick_hash for duplicate hints). Budget: 10 s per GB
// (§7.5), min 10 s.
// Memory (§7.5): the io lane runs up to four of these at once in the tab's renderer process, so a file is never read
// whole: up to HASH_WHOLE_MAX bytes go through crypto.subtle in one read (fast, small, off this thread), anything larger
// is streamed in 4 MB slices by the hash worker (ctx.extract.sha256, WebAssembly; docs/V2-PLAN.md §6), so the leader,
// which also answers searches, never hashes a big file. hashBlob() is that same result in plain JS (core/sha256.js), for
// an extract client without the hash worker.
import { sha256Blob, toHex } from '../../core/sha256.js';

/** Fallback only; the leader passes constants limits.hashMaxBytesWeb as ctx.limits (tests check they match). */
export const HASH_MAX_BYTES = 268435456;
export const HASH_CHUNK = 4 * 1024 * 1024;
export const HASH_WHOLE_MAX = 8 * 1024 * 1024;

/**
 * Full SHA-256 of a Blob/File with bounded memory: at most max(wholeMax, chunk) bytes are held at once.
 * @returns {Promise<{hex:string, producer:'subtle-sha256'|'js-sha256'}>}
 */
export async function hashBlob(blob, { signal, chunk = HASH_CHUNK, wholeMax = HASH_WHOLE_MAX } = {}) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle && typeof subtle.digest === 'function' && blob.size <= wholeMax) {
    return { hex: toHex(new Uint8Array(await subtle.digest('SHA-256', await blob.arrayBuffer()))), producer: 'subtle-sha256' };
  }
  return { hex: await sha256Blob(blob, { signal, chunk }), producer: 'js-sha256' };
}

export const stage = {
  name: 'hash', lane: 'io', version: 1, priority: 3,
  requires: [], needsModel: null,
  applies(file) { return false; },
  priorityFor(file) { return this.priority; },
  cost(file) { return Math.max(1, Number(file.size || 0) / (64 * 1024 * 1024)); },
  timeoutMs(file) { return Math.max(10000, Math.ceil((Number(file.size || 0) / 1e9) * 10000)); },
  async run(file, ctx, args) {
    if (file.sensitivity === 1) return { skip: 'private' };
    // 'private' is the shared names-only reason code (mac stages/text.py, P08 meta/text); an empty file has nothing
    // to hash (the writer never enqueues hash for 0 bytes; this covers a file that shrank since)
    if (!(Number(file.size) > 0)) return { skip: 'E_UNSUPPORTED_FORMAT' };
    const max = Number(ctx.limits && ctx.limits.hashMaxBytesWeb) || HASH_MAX_BYTES;
    if (Number(file.size) > max) return { skip: 'E_TOO_LARGE' };
    const blob = await ctx.getFile();
    if (blob.size > max) return { skip: 'E_TOO_LARGE' };
    if (ctx.signal && ctx.signal.aborted) return { error: { code: 'E_CANCELLED', message: 'cancelled', retry: true } };
    let h;
    try {
      if (blob.size > HASH_WHOLE_MAX && ctx.extract && typeof ctx.extract.sha256 === 'function') {
        h = { hex: await ctx.extract.sha256(blob, { signal: ctx.signal, timeoutMs: this.timeoutMs(file) }), producer: 'wasm-sha256' };
      } else h = await hashBlob(blob, { signal: ctx.signal });
    } catch (e) {
      if (e && e.code === 'E_CANCELLED') return { error: { code: 'E_CANCELLED', message: 'cancelled', retry: true } };
      throw e;
    }
    return { files: { content_hash: h.hex }, producer: h.producer };
  },
};
