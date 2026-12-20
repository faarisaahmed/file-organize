// View 'preview': Preview pane for the selected file. (docs/SPEC.md §3).
// stub->P11: created by P00; mount(ctx) renders a visible placeholder and registers this view's keys once
// (§3.10 owner column). ctx = {engine, store, keys, dom, fmt, actions}. Ownership transfers to P11 in wave 1.

export const KEYS = [{"combo": "Space", "scope": "list", "label": "Quick Look"}, {"combo": "ArrowRight", "scope": "list", "label": "Open preview"}, {"combo": "ArrowLeft", "scope": "list", "label": "Close preview"}, {"combo": "[", "scope": "list", "label": "Previous match"}, {"combo": "]", "scope": "list", "label": "Next match"}, {"combo": "K", "scope": "list", "label": "Play / pause"}, {"combo": "Alt+Space", "scope": "list", "label": "Play / pause"}, {"combo": "J", "scope": "list", "label": "Back 5 s"}, {"combo": "L", "scope": "list", "label": "Forward 5 s"}];

export function mount(ctx) {
  const { dom, keys } = ctx;
  const root = dom.slot('preview');
  if (root) {
    dom.clear(root);
    root.appendChild(dom.h('section', { class: 'placeholder', 'data-owner': 'P11', 'aria-label': "Preview" },
      dom.h('h2', { class: 'placeholder-title' }, "Preview"),
      dom.h('p', { class: 'placeholder-text' }, "Preview pane for the selected file. Coming in wave 1 (P11).")));
  }
  const off = KEYS.map((k) => keys.register(k.combo, () => {}, { scope: k.scope, label: k.label, owner: 'P11' }));
  return () => { off.forEach((f) => f()); if (root) dom.clear(root); };
}
