// View 'organize': Organize preview sheet and undo. (docs/SPEC.md §3).
// stub->P12: created by P00; mount(ctx) renders a visible placeholder and registers this view's keys once
// (§3.10 owner column). ctx = {engine, store, keys, dom, fmt, actions}. Ownership transfers to P12 in wave 1.

export const KEYS = [{"combo": "Mod+Z", "scope": "global", "label": "Undo last organize"}];

export function mount(ctx) {
  const { dom, keys } = ctx;
  const root = dom.slot('organize');
  if (root) {
    dom.clear(root);
    root.appendChild(dom.h('section', { class: 'placeholder', 'data-owner': 'P12', 'aria-label': "Organize" },
      dom.h('h2', { class: 'placeholder-title' }, "Organize"),
      dom.h('p', { class: 'placeholder-text' }, "Organize preview sheet and undo. Coming in wave 1 (P12).")));
  }
  const off = KEYS.map((k) => keys.register(k.combo, () => {}, { scope: k.scope, label: k.label, owner: 'P12' }));
  return () => { off.forEach((f) => f()); if (root) dom.clear(root); };
}
