// View 'welcome': First run: choose folders. (docs/SPEC.md §3).
// stub->P12: created by P00; mount(ctx) renders a visible placeholder and registers this view's keys once
// (§3.10 owner column). ctx = {engine, store, keys, dom, fmt, actions}. Ownership transfers to P12 in wave 1.

export const KEYS = [];

export function mount(ctx) {
  const { dom, keys } = ctx;
  const root = dom.slot('welcome');
  if (root) {
    dom.clear(root);
    root.appendChild(dom.h('section', { class: 'placeholder', 'data-owner': 'P12', 'aria-label': "Welcome" },
      dom.h('h2', { class: 'placeholder-title' }, "Welcome"),
      dom.h('p', { class: 'placeholder-text' }, "First run: choose folders. Coming in wave 1 (P12).")));
  }
  const off = KEYS.map((k) => keys.register(k.combo, () => {}, { scope: k.scope, label: k.label, owner: 'P12' }));
  return () => { off.forEach((f) => f()); if (root) dom.clear(root); };
}
