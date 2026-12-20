// The browser model catalogue: site/app/shared/models-web.json (docs/SPEC.md §6.10.5). Owner: P09.
// `base` (+ `src`) is where CI fetches a file at build time; at runtime every file is served by this site under
// models/<id>/<name>. Entries with "publish": false (MobileCLIP until §16.3 Q1 is answered) are hidden unless the
// model is installed or this server actually serves it (a local build).
import { ERR, SiftError } from '../../contract.js';

/** Normalise models-web.json -> [{id, label, purpose, licence, bundle, publish, host, files:[{name, bytes, sha256}], bytes}]. */
export function parseCatalog(doc) {
  if (!doc || doc.schema !== 1 || !Array.isArray(doc.models)) throw new SiftError(ERR.INTERNAL, 'models-web.json: bad schema');
  const out = [];
  for (const m of doc.models) {
    if (!m || typeof m.id !== 'string' || !Array.isArray(m.files)) continue;
    const files = m.files.map((f) => ({ name: String(f.name), bytes: Number(f.bytes) || 0, sha256: f.sha256 || null }));
    out.push({
      id: m.id, label: String(m.label || m.id), purpose: String(m.purpose || ''), licence: String(m.licence || ''),
      bundle: Boolean(m.bundle), publish: m.publish !== false, host: String(m.host || 'this site'),
      files, bytes: files.reduce((n, f) => n + f.bytes, 0),
      // a file without a pinned hash can never be verified, so the model can never be installed
      complete: files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256 || '') && f.bytes > 0),
    });
  }
  return out;
}

/** Fetch and parse the catalogue (same origin; the service worker serves it from the shell cache). */
export async function loadCatalog(url, fetchFn = globalThis.fetch) {
  const res = await fetchFn(url, { credentials: 'omit' });
  if (!res.ok) throw new SiftError(ERR.INTERNAL, `models-web.json: HTTP ${res.status}`);
  return parseCatalog(await res.json());
}
