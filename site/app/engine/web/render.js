// Thumbnails, PDF page renders and video frames for the browser engine (docs/SPEC.md §6.2, §6.7, §10.2). Owner: P07.
//
// render(fileId, variant) -> {mime, bytes:Uint8Array} | null
//   variant: 's96' | 's256' | 's512' | 's1024' (thumbnail), 'p<n>w<width>' (PDF page), 'f<ms>' (video frame, §6.6 name; 640 px
//   wide; 'f<ms>w<width>' is also accepted)
// Cache: thumbs.db (file_id, variant) — keyed by file id; invalidated when the file's content changes
// (invalidate(ids)), when files are deleted, emptied when the index is rebuilt (ids start over, db.js
// forgetIndexIds), and capped at MAX_BYTES (oldest first). The file row is checked before every cache hit. Concurrent requests for the
// same (file, variant) share one render. A caller waits at most render.waitSec; on timeout or any failure the result
// is null (the UI shows the kind icon). A timed-out render still finishes and is cached for the next request. Names-only files are never rendered.
import { THUMB_KINDS } from './search.js';

export const THUMB_SIZES = Object.freeze([96, 256, 512, 1024]);
const MAX_BYTES = 256 * 1024 * 1024;
const VARIANT = /^(?:s(96|256|512|1024)|p(\d{1,5})w(\d{2,4})|f(\d{1,9})(?:w(\d{2,4}))?)$/;
const FRAME_WIDTH = 640;

/** Parse a variant string; null when invalid. */
export function parseVariant(v) {
  const m = VARIANT.exec(String(v || ''));
  if (!m) return null;
  if (m[1]) return { type: 'thumb', size: Number(m[1]) };
  if (m[2]) return { type: 'page', page: Math.max(1, Number(m[2])), width: Math.min(2400, Math.max(64, Number(m[3]))) };
  return { type: 'frame', ms: Number(m[4]), width: m[5] ? Math.min(2400, Math.max(64, Number(m[5]))) : FRAME_WIDTH };
}

/** The variant for a requested size: the smallest one that is at least as big (never blurry), else the largest; 256 when
 * no size is asked for. */
export function thumbVariant(size) {
  const want = Number(size);
  const s = want > 0 ? THUMB_SIZES.find((x) => x >= want) || THUMB_SIZES[THUMB_SIZES.length - 1] : 256;
  return `s${s}`;
}

/**
 * @param {{thumbs:object, db:object, fs:object, extract?:object, ml?:object, waitSec?:number, now?:()=>number}} o
 */
export function createRender(o) {
  const now = o.now || (() => Date.now() / 1000);
  const inflight = new Map();
  let bytesSinceTrim = 0;

  function cached(fileId, variant) {
    try {
      const r = o.thumbs.get('SELECT mime, bytes FROM thumbs WHERE file_id = ? AND variant = ?', [fileId, variant]);
      if (!r) return null;
      return { mime: r.mime, bytes: r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes) };
    } catch { return null; }
  }

  function store(fileId, variant, out) {
    try {
      o.thumbs.run('INSERT OR REPLACE INTO thumbs(file_id, variant, mime, bytes, at) VALUES (?, ?, ?, ?, ?)',
        [fileId, variant, out.mime, out.bytes, now()]);
      bytesSinceTrim += out.bytes.byteLength;
      if (bytesSinceTrim > 8 * 1024 * 1024) { bytesSinceTrim = 0; trim(); }
    } catch { /* cache full or closed: still return the render */ }
  }

  function trim(max = MAX_BYTES) {
    const total = o.thumbs.value('SELECT coalesce(sum(length(bytes)), 0) FROM thumbs') || 0;
    if (total <= max) return 0;
    let excess = total - max * 0.9;
    let removed = 0;
    for (const r of o.thumbs.all('SELECT file_id, variant, length(bytes) AS n FROM thumbs ORDER BY at LIMIT 5000')) {
      if (excess <= 0) break;
      o.thumbs.run('DELETE FROM thumbs WHERE file_id = ? AND variant = ?', [r.file_id, r.variant]);
      excess -= r.n;
      removed++;
    }
    return removed;
  }

  async function produce(row, spec) {
    const file = await o.fs.getFile(row);
    const info = { id: row.id, name: row.name, ext: row.ext, kind: row.kind, size: row.size, mime: row.mime, duration: row.duration };
    if (spec.type === 'thumb') {
      // video: the first frame that is not blank (a plain lead-in makes a blank tile), ml/frames.js posterTimes
      if (row.kind === 'video' && o.ml && o.ml.posterFrame) return o.ml.posterFrame(file, info, spec.size);
      if (row.kind === 'video' && o.ml && o.ml.frameAt) {
        const t = Math.min(Math.max(0, Number(row.duration || 0) * 0.1), 10);
        return o.ml.frameAt(file, info, t, spec.size);
      }
      return o.extract ? o.extract.renderThumb(file, info, spec.size) : null;
    }
    if (spec.type === 'page') return o.extract ? o.extract.renderPage(file, info, spec.page, spec.width) : null;
    if (spec.type === 'frame') return o.ml && o.ml.frameAt ? o.ml.frameAt(file, info, spec.ms / 1000, spec.width) : null;
    return null;
  }

  /** Render (or fetch from cache) one variant. Never rejects. */
  async function render(fileId, variant) {
    const id = Number(fileId);
    const spec = parseVariant(variant);
    if (!spec || !Number.isInteger(id)) return null;
    // the file row is checked BEFORE the cache: a cached render must never outlive the rules (names-only, gone,
    // wrong kind), and the cache key is only a file id
    let row;
    try {
      row = o.db.get('SELECT f.*, r.kind AS root_kind FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ?', [id]);
    } catch { return null; }
    if (!row || row.sensitivity === 1 || row.status !== 'ok') return null;
    if (spec.type === 'thumb' && !THUMB_KINDS.includes(row.kind)) return null;
    if (spec.type === 'page' && !['pdf', 'presentation'].includes(row.kind)) return null;
    if (spec.type === 'frame' && row.kind !== 'video') return null;
    const hit = cached(id, variant);
    if (hit) return hit;
    const key = `${id}:${variant}`;
    const waitMs = Math.max(1, Number(o.waitSec ?? 10)) * 1000;
    let job = inflight.get(key);
    if (!job) {
      // The render runs to the end even when the caller stopped waiting (like the Mac's render queue): a slow first
      // render (a video poster while the video worker starts) is cached and the next request gets it at once.
      job = (async () => {
        try {
          const out = await produce(row, spec);
          if (!out || !out.bytes || !out.mime) return null;
          const bytes = out.bytes instanceof Uint8Array ? out.bytes : new Uint8Array(out.bytes);
          // the file may have changed while rendering
          const still = o.db.get('SELECT mtime, size FROM files WHERE id = ?', [id]);
          if (still && still.mtime === row.mtime && still.size === row.size) store(id, variant, { mime: out.mime, bytes });
          return { mime: out.mime, bytes };
        } catch { return null; }
      })();
      const mine = job;
      inflight.set(key, mine);
      const forget = () => { if (inflight.get(key) === mine) inflight.delete(key); };
      const stale = setTimeout(forget, Math.max(60000, waitMs * 6));    // a render that never ends is not shared forever
      mine.then(() => { clearTimeout(stale); forget(); });
    }
    let to;
    try {
      return await Promise.race([job, new Promise((r) => { to = setTimeout(() => r(null), waitMs); })]);
    } finally { clearTimeout(to); }
  }

  /** Drop cached renders of these files (content changed, deleted). */
  function invalidate(ids) {
    const list = [...ids].map(Number);
    for (let i = 0; i < list.length; i += 500) {
      const part = list.slice(i, i + 500);
      try { o.thumbs.run(`DELETE FROM thumbs WHERE file_id IN (${part.map(() => '?').join(', ')})`, part); } catch { /* closed */ }
    }
  }

  function stats() {
    return o.thumbs.get('SELECT count(*) AS n, coalesce(sum(length(bytes)), 0) AS bytes FROM thumbs');
  }

  return { render, invalidate, trim, stats, cached };
}
