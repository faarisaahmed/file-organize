// Browser stage 'hash': full SHA-256 content_hash for files whose size collides with another file
// (docs/SPEC.md §6.7, §7.1, §11.4). Owner: P07.
// Enqueued by the writer (repo.enqueueHashes after an upsert that sets size), never by applies(): applies() is false
// so the generic rule (§6.7 rule 2) never picks it. Files up to constants limits.hashMaxBytesWeb (256 MiB) are hashed
// with crypto.subtle (core/sha256.js where subtle is missing); larger files are skipped with E_TOO_LARGE (they keep
// size + quick_hash for duplicate hints). Budget: 10 s per GB (§7.5), min 10 s.
import { sha256Blob, toHex } from '../../core/sha256.js';

/** Fallback only; the leader passes constants limits.hashMaxBytesWeb as ctx.limits (tests check they match). */
export const HASH_MAX_BYTES = 268435456;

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
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (subtle) {
      const hex = toHex(new Uint8Array(await subtle.digest('SHA-256', await blob.arrayBuffer())));
      return { files: { content_hash: hex }, producer: 'subtle-sha256' };
    }
    return { files: { content_hash: await sha256Blob(blob, { signal: ctx.signal }) }, producer: 'js-sha256' };
  },
};
