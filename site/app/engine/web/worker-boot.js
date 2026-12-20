// spawnWorker: blob-bootstrapped module workers (docs/SPEC.md §10.1, §10.2). Owner: P00.
// A worker loaded straight from a URL does NOT inherit the page's <meta> CSP on a header-less host (measured in
// Chromium, Firefox and WebKit by the web-deploy spike), so it could fetch any origin. A blob: worker DOES inherit
// it. The worker is therefore started from a one-line blob that imports the real module; import.meta.url inside the
// real module is unchanged (only self.location is a blob: URL - never resolve against it). Works in the page and
// inside workers (nested workers), where the blob inherits the parent worker's policy.

const APP_ROOT = new URL('../../', import.meta.url).href;

/**
 * @param {string|URL} url module URL (resolve it against import.meta.url of the caller, never a bare path)
 * @param {{name?:string, type?:'module'}} [opts]
 * @returns {Worker}
 */
export function spawnWorker(url, opts = {}) {
  // relative URLs resolve against the page (as in './engine/web/leader.js'); inside a blob-booted worker, where
  // self.location is a blob: URL, against the app root instead
  const loc = globalThis.location && String(globalThis.location.href);
  const base = loc && !loc.startsWith('blob:') ? loc : APP_ROOT;
  const entry = new URL(String(url), base).href;
  const src = `import ${JSON.stringify(entry)};`;
  const boot = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  const w = new Worker(boot, { type: 'module', name: opts.name || 'sift-worker' });
  // revoke once the worker had the chance to fetch it (revoking immediately races the fetch in WebKit)
  setTimeout(() => URL.revokeObjectURL(boot), 30000);
  return w;
}
