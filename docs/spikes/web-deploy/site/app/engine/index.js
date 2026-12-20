// Engine selection. The page asks its own origin "who is serving me?" by fetching ./engine.json:
//
//   * GitHub Pages / any static host: the static file  { "engine": "browser" }  (precached, so it
//     also answers offline).
//   * Mac app: the local Python server answers the same path dynamically with
//     { "engine": "http", "api": "./api/" }.
//
// Why not sniff location.hostname === '127.0.0.1'?  Local static dev servers are loopback too.
// Why not a global injected by the native webview?  It would tie the UI to one shell and breaks
// when the Mac UI is opened in a normal browser tab for debugging.
// A missing/garbled engine.json falls back to the browser engine, which needs nothing from a server.

/** @returns {Promise<{engine: 'http'|'browser', api?: string, base: URL}>} */
export async function detectEngine() {
  const url = new URL('../engine.json', import.meta.url);      // sibling of index.html at any mount
  try {
    const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
    if (res.ok) { const cfg = await res.json(); if (cfg.engine === 'http' || cfg.engine === 'browser') return { ...cfg, base: url }; }
  } catch { /* offline first visit, or blocked */ }
  return { engine: 'browser', base: url };
}

/** @returns {Promise<import('./contract.js').Engine>} */
export async function createEngine(cfg) {
  // Dynamic import: the Mac app never downloads the worker/WASM code, the web app never loads the HTTP client.
  if (cfg.engine === 'http') {
    const { HttpEngine } = await import('./http-engine.js');
    return HttpEngine.connect(new URL(cfg.api || './api/', cfg.base));
  }
  const { BrowserEngine } = await import('./browser-engine.js');
  return BrowserEngine.start();
}
