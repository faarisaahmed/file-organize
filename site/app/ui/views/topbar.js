// View 'topbar': Search field, pills, back/forward. (docs/SPEC.md §3).
// stub->P11: created by P00; mount(ctx) renders a visible placeholder and registers this view's keys once
// (§3.10 owner column). ctx = {engine, store, keys, dom, fmt, actions}. Ownership transfers to P11 in wave 1.

export const KEYS = [{"combo": "Mod+K", "scope": "global", "label": "Focus search"}, {"combo": "/", "scope": "global", "label": "Focus search"}, {"combo": "Mod+[", "scope": "global", "label": "Back"}, {"combo": "Mod+]", "scope": "global", "label": "Forward"}];

export function mount(ctx) {
  const { dom, keys } = ctx;
  const root = dom.slot('topbar');
  if (root) {
    dom.clear(root);
    root.appendChild(dom.h('section', { class: 'placeholder', 'data-owner': 'P11', 'aria-label': "Search" },
      dom.h('h2', { class: 'placeholder-title' }, "Search"),
      dom.h('p', { class: 'placeholder-text' }, "Search field, pills, back/forward. Coming in wave 1 (P11).")));
  }
  const off = KEYS.map((k) => keys.register(k.combo, () => {}, { scope: k.scope, label: k.label, owner: 'P11' }));
  return () => { off.forEach((f) => f()); if (root) dom.clear(root); };
}
