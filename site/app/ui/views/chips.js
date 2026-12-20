// View 'chips': Facet chips and More filters. (docs/SPEC.md §3).
// stub->P11: created by P00; mount(ctx) renders a visible placeholder and registers this view's keys once
// (§3.10 owner column). ctx = {engine, store, keys, dom, fmt, actions}. Ownership transfers to P11 in wave 1.

export const KEYS = [{"combo": "F", "scope": "list", "label": "More filters"}];

export function mount(ctx) {
  const { dom, keys } = ctx;
  const root = dom.slot('chips');
  if (root) {
    dom.clear(root);
    root.appendChild(dom.h('section', { class: 'placeholder', 'data-owner': 'P11', 'aria-label': "Suggestion chips" },
      dom.h('h2', { class: 'placeholder-title' }, "Suggestion chips"),
      dom.h('p', { class: 'placeholder-text' }, "Facet chips and More filters. Coming in wave 1 (P11).")));
  }
  const off = KEYS.map((k) => keys.register(k.combo, () => {}, { scope: k.scope, label: k.label, owner: 'P11' }));
  return () => { off.forEach((f) => f()); if (root) dom.clear(root); };
}
