// Helpers for the P12 sheet specs (tests/web/ui/sheets-*.spec.mjs). Owner: P12.
// Not a spec (playwright only runs *.spec.mjs).
import { startServer, openApp } from '../lib.mjs';

export { startServer };

/**
 * Open the app on the FakeEngine and teach the fake the §11.6 request shapes it does not know yet
 * (SPEC-GAP recorded in docs/progress/P12.md): rename {items:[{id,newName}]}, move {dest:{path}|{rootId,rel}, template},
 * dedupe {keepId}|{strategy}, undo {batchId}. Also exposes `__p12.actions` (the real ui/actions.js module).
 */
export async function open(page, srv, fake = {}, opts = {}) {
  const app = await openApp(page, srv, { fake, ...opts });
  await page.evaluate(async () => {
    const e = globalThis.__siftFake;
    const orig = e.planOrganize.bind(e);
    const specReqs = [];
    e.planOrganize = async (req = {}) => {
      specReqs.push(JSON.parse(JSON.stringify(req)));
      if (req.op === 'rename' && Array.isArray(req.items)) {
        const names = Object.fromEntries(req.items.map((i) => [i.id, i.newName]));
        const plan = await orig({ op: 'rename', ids: req.items.map((i) => i.id), names });
        // the fake renames to the suggestion when the name is empty; §11.6 says empty → skip
        for (const it of plan.items) {
          if (it.id != null && !String(names[it.id] || '').trim()) { it.status = 'skip'; it.reason = 'empty name'; it.dst = null; it.displayDst = null; }
          if (it.id != null && /\(2\)/.test(names[it.id] || '')) it.status = 'renamed';
        }
        plan.totals.count = plan.items.filter((i) => i.status !== 'skip').length;
        plan.totals.skipped = plan.items.length - plan.totals.count;
        e.state.plans.set(plan.planId, plan);
        return JSON.parse(JSON.stringify(plan));
      }
      if (req.op === 'move' && req.dest && typeof req.dest === 'object') {
        let dest = req.dest.path || req.dest.rel || 'Sorted';
        if (req.template) dest += '/2026/12';
        const plan = await orig({ op: 'move', ids: req.ids, dest });
        return plan;
      }
      if (req.op === 'undo') {
        const b = e.state.batches.find((x) => x.id === req.batchId);
        if (!b) throw e._err('E_NOT_FOUND', 'no such batch', { batchId: req.batchId });
        const planId = 'P' + String(++e.seq).padStart(25, '0');
        const n = b.counts.done || 1;
        const items = Array.from({ length: n }, (_, i) => ({ seq: i + 1, id: 100 + i, kind: 'move', src: `/x/new-${i}`, dst: `/x/old-${i}`, displaySrc: `new-${i}`, displayDst: `old-${i}`, status: 'ok' }));
        if (n > 1) Object.assign(items[n - 1], { status: 'skip', reason: 'changed since', note: 'changed since, will not be undone', dst: null, displayDst: null });
        const skipped = items.filter((i) => i.status === 'skip').length;
        const plan = { planId, planHash: 'fakehash' + e.seq, op: 'undo', title: `Undo: ${b.title}`, items, totals: { count: n - skipped, bytes: 0, skipped }, warnings: [], expiresAt: e.opts.now + 900 };
        e.state.plans.set(planId, plan);
        return JSON.parse(JSON.stringify(plan));
      }
      if (req.op === 'dedupe') {
        const plan = await orig({ op: 'dedupe' });
        return plan;
      }
      return orig(req);
    };
    globalThis.__p12 = { specReqs, actions: await import(new URL('ui/actions.js', document.baseURI).href) };
  });
  return app;
}

/** planOrganize requests exactly as the UI sent them (§11.6 shapes). */
export async function planReqs(page) {
  return page.evaluate(() => globalThis.__p12.specReqs);
}

/** Calls made to the fake engine, optionally filtered by method. */
export async function calls(page, method) {
  return page.evaluate((m) => globalThis.__siftFake.calls.filter((c) => !m || c.method === m), method);
}

/** A Root object. */
export function root(over = {}) {
  return { id: 1, kind: 'path', name: 'Documents', path: '/Users/u/Documents', state: 'ok', fileCount: 120, lastScanAt: 1797690000,
    snapshotAt: null, removable: false, volumeName: 'Macintosh HD', attention: null, settings: { exclude: [], namesOnly: [] }, ...over };
}

/** Replace the fake's roots (its state and the store, through a `roots` event). */
export async function setRoots(page, roots) {
  await page.evaluate((rs) => { __siftFake.state.roots = rs; __sift.engine.emit('roots', JSON.parse(JSON.stringify(rs))); }, roots);
}
