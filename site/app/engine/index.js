// Engine selection (docs/SPEC.md §6.2, §10.1). Owner: P00.
// The page asks its own origin who is serving it: GET ./engine.json. The Mac server answers {"engine":"mac", …};
// the static file (GitHub Pages, dev-server) says {"engine":"web"}. A missing or garbled answer means web.
import { SiftError, ERR } from './contract.js';

/** @returns {Promise<{engine:'mac'|'web', version?:string, api?:number, base:string}>} */
export async function detectEngine(opts = {}) {
  const base = opts.base || new URL('../', import.meta.url).href;          // the app root at any mount
  const fetchFn = opts.fetch || globalThis.fetch;
  const loc = opts.location || globalThis.location;   // ?demo / #demo: sample-files preview (docs/progress/PREVIEW.md)
  if (loc && (/[?&]demo(?:[=&]|$)/.test(loc.search || '') || /^#demo\b/.test(loc.hash || ''))) return { engine: 'demo', base };
  try {
    const res = await fetchFn(new URL('engine.json', base).href, { cache: 'no-store', credentials: 'same-origin' });
    if (res.ok) {
      const cfg = await res.json();
      if (cfg && (cfg.engine === 'mac' || cfg.engine === 'web')) return { ...cfg, base };
    }
  } catch { /* offline first visit, or blocked: fall through */ }
  return { engine: 'web', base };
}

/**
 * Create and connect the engine for `cfg` (from detectEngine). Sets engine.info = await engineInfo() and
 * engine.capabilities = engine.info.capabilities. The Mac app never downloads the worker code and the web app never
 * loads the HTTP client (dynamic imports).
 */
export async function createEngine(cfg, opts = {}) {
  const c = cfg || (await detectEngine(opts));
  let engine;
  if (c.engine === 'mac') {
    const { HttpEngine } = await import('./mac/http-engine.js');
    engine = new HttpEngine({ base: c.base, ...opts });
  } else if (c.engine === 'web') {
    const { WebEngine } = await import('./web/web-engine.js');
    engine = new WebEngine({ base: c.base, ...opts });
  } else if (c.engine === 'demo') {
    const { DemoEngine } = await import('./demo-engine.js');
    engine = new DemoEngine({ base: c.base, ...opts });
  } else {
    throw new SiftError(ERR.UNSUPPORTED, `unknown engine ${c.engine}`);
  }
  engine.info = await engine.engineInfo();
  engine.capabilities = Object.freeze({ ...(engine.info && engine.info.capabilities) });
  return engine;
}
