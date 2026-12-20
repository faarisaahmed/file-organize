// The browser model catalogue: site/app/shared/models-web.json (docs/SPEC.md §6.10.5, docs/V2-PLAN.md §7.7). Owner: P09;
// v2: W1-ENGINE.
// `base` (+ `src`) is where CI fetches a file at build time; at runtime every file is served by this site under
// models/<id>/<name>. Entries with "publish": false (MobileCLIP until §16.3 Q1 is answered) are hidden unless the
// model is installed or this server actually serves it (a local build).
// v2 fields: `feature` (the user-facing feature: speech | speech-multi | photos | ocr | meaning), `auto` (installed in
// the background after the first folder, like Tesseract's language data), optional `role` (primary | optional |
// legacy; a stage's or provider's declaration wins, models-web.json only sets the default), `licenceFile`,
// `upstream`. Build-only files (`"serve": false`: the sources of derived files) are not part of the runtime model.
import { ERR, SiftError } from '../../contract.js';

export const FEATURES = Object.freeze(['speech', 'speech-multi', 'photos', 'ocr', 'meaning']);
export const ROLES = Object.freeze(['primary', 'optional', 'legacy']);

/**
 * Normalise models-web.json -> [{id, label, purpose, licence, bundle, publish, host, feature, auto, role, files:[{name,
 * bytes, sha256}], bytes, complete, needsRuntime}].
 * needsRuntime: the model runs on the lazy ML runtime (ORT + transformers.js), i.e. it has an .onnx file; a model
 * without one (the potion table) downloads without the runtime.
 */
export function parseCatalog(doc) {
  if (!doc || doc.schema !== 1 || !Array.isArray(doc.models)) throw new SiftError(ERR.INTERNAL, 'models-web.json: bad schema');
  const out = [];
  for (const m of doc.models) {
    if (!m || typeof m.id !== 'string' || !Array.isArray(m.files)) continue;
    const files = m.files.filter((f) => f && f.serve !== false)
      .map((f) => ({ name: String(f.name), bytes: Number(f.bytes) || 0, sha256: f.sha256 || null }));
    if (!files.length) continue;
    out.push({
      id: m.id, label: String(m.label || m.id), purpose: String(m.purpose || ''), licence: String(m.licence || ''),
      bundle: Boolean(m.bundle), publish: m.publish !== false, host: String(m.host || 'this site'),
      feature: FEATURES.includes(m.feature) ? m.feature : null,
      auto: m.auto === true,
      role: ROLES.includes(m.role) ? m.role : null,
      files, bytes: files.reduce((n, f) => n + f.bytes, 0),
      // a file without a pinned hash can never be verified, so the model can never be installed
      complete: files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256 || '') && f.bytes > 0),
      needsRuntime: files.some((f) => /\.onnx$/i.test(f.name)),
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
