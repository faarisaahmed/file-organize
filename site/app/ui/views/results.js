// View 'results': List and grid of hits with reasons. (docs/SPEC.md §3).
// stub->P11: created by P00; mount(ctx) renders a visible placeholder and registers this view's keys once
// (§3.10 owner column). ctx = {engine, store, keys, dom, fmt, actions}. Ownership transfers to P11 in wave 1.

export const KEYS = [{"combo": "ArrowDown", "scope": "list", "label": "Next result"}, {"combo": "ArrowUp", "scope": "list", "label": "Previous result"}, {"combo": "Enter", "scope": "list", "label": "Open"}, {"combo": "Mod+Enter", "scope": "list", "label": "Reveal in Finder"}, {"combo": "S", "scope": "list", "label": "Star"}, {"combo": "G", "scope": "list", "label": "List / grid"}];

export function mount(ctx) {
  const { dom, keys } = ctx;
  const root = dom.slot('results');
  if (root) {
    dom.clear(root);
    root.appendChild(dom.h('section', { class: 'placeholder', 'data-owner': 'P11', 'aria-label': "Results" },
      dom.h('h2', { class: 'placeholder-title' }, "Results"),
      dom.h('p', { class: 'placeholder-text' }, "List and grid of hits with reasons. Coming in wave 1 (P11).")));
  }
  const off = KEYS.map((k) => keys.register(k.combo, () => {}, { scope: k.scope, label: k.label, owner: 'P11' }));
  return () => { off.forEach((f) => f()); if (root) dom.clear(root); };
}
