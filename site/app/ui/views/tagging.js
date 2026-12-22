// View 'tagging' (docs/SPEC.md §3.7, §11.1): the Tag popover. Autocompleting input over listTags(); Enter adds the tag
// to every target file; the selection's existing tags show as chips (dashed when only some files have the tag;
// clicking a dashed chip gives it to all). No colours, no hierarchy. Owner: W3-ACTIONS (was P12).
import { put, bind, popoverFrame, showLayer, placePopover, plural, errorText, quiet, uid } from './toasts.js';

export const KEYS = [];

const MAX_DETAIL = 200;          // files whose tags are read to show chips (bigger selections show the input only)
const fold = (s) => String(s || '').normalize('NFKC').toLowerCase();

export function mount(ctx) {
  bind(ctx);
  const { dom, store, engine } = ctx;
  const h = dom.h;
  const root = dom.slot('tagging');
  if (!root) return () => {};
  dom.clear(root);
  const host = h('div', { class: 'p12-host' });
  put(root, host);
  let close = null;

  const open = (p) => {
    const ids = (p.args && p.args.ids) || [];
    const frame = popoverFrame(ctx, { kind: 'tag', label: `Tag ${plural(ids.length, 'file')}`, className: 'pop-tag' });
    let alive = true;
    let all = [];                                    // [{name, count}] from listTags
    const have = new Map();                          // fold(name) -> {name, n}
    const detailOk = ids.length <= MAX_DETAIL;
    let active = -1;
    const listId = uid('tag-list');
    const input = h('input', {
      type: 'text', class: 'pop-input', placeholder: 'Add a tag…', 'aria-label': 'Tag name', 'data-autofocus': '',
      role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': listId, maxlength: '40',
      spellcheck: 'false', autocomplete: 'off',
    });
    const chips = h('div', { class: 'tag-chips', role: 'list', 'aria-label': 'Tags on these files' });
    const sugg = h('ul', { class: 'tag-suggest', id: listId, role: 'listbox', hidden: true });
    const status = h('p', { class: 'pop-status', role: 'status' });
    put(frame.body, 
      h('h2', { class: 'pop-title' }, ids.length === 1 ? 'Tag this file' : `Tag ${plural(ids.length, 'file')}`),
      chips, h('div', { class: 'tag-input-wrap' }, input, sugg), status,
      h('p', { class: 'pop-foot' }, 'Tags are kept by Sift and never written into your files.'));

    const setStatus = (t, err) => { status.textContent = t || ''; status.className = 'pop-status' + (err ? ' is-error' : ''); };

    const renderChips = () => {
      dom.clear(chips);
      const list = [...have.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
      chips.hidden = !list.length;
      for (const t of list) {
        const partial = t.n < ids.length;
        const label = partial ? `${t.name} (${t.n} of ${ids.length})` : t.name;
        const chip = h('span', { class: ['chip', 'tag-chip', partial && 'dashed is-partial'], role: 'listitem', title: partial ? `Only ${t.n} of ${ids.length} files ${t.n === 1 ? 'has' : 'have'} this tag. Click to tag them all.` : t.name },
          h('button', { type: 'button', class: 'tag-chip-name', 'aria-label': partial ? `Give ${t.name} to all ${ids.length} files` : `Tag ${t.name}`, disabled: !partial, onclick: () => add(t.name) }, dom.icon(partial ? 'plus' : 'tag'), h('span', null, label)),
          h('button', { type: 'button', class: 'tag-chip-x', 'aria-label': `Remove ${t.name}`, title: 'Remove', onclick: () => remove(t.name) }, dom.icon('x')));
        put(chips, chip);
      }
    };

    const matches = () => {
      const q = fold(input.value.trim());
      const pool = all.filter((t) => !(have.get(fold(t.name)) && have.get(fold(t.name)).n === ids.length));
      let out = q ? pool.filter((t) => fold(t.name).includes(q)).sort((a, b) => (fold(b.name).startsWith(q) - fold(a.name).startsWith(q)) || b.count - a.count) : pool.slice(0, 6);
      out = out.slice(0, 6);
      const exact = q && all.some((t) => fold(t.name) === q);
      return { out, create: q && !exact ? input.value.trim() : null };
    };

    const renderSuggest = () => {
      const { out, create } = matches();
      dom.clear(sugg);
      const opts = out.map((t) => ({ name: t.name, label: t.name, count: t.count }));
      if (create) opts.push({ name: create, label: `Create “${create}”`, count: null, create: true });
      if (active >= opts.length) active = opts.length - 1;
      opts.forEach((o, i) => {
        const li = h('li', { role: 'option', id: `${listId}-${i}`, class: ['tag-opt', i === active && 'is-active', o.create && 'is-create'], 'aria-selected': String(i === active), 'data-name': o.name },
          dom.icon(o.create ? 'plus' : 'tag'), h('span', { class: 'tag-opt-name' }, o.label), o.count != null ? h('span', { class: 'tag-opt-n' }, String(o.count)) : null);
        li.addEventListener('mousedown', (ev) => { ev.preventDefault(); add(o.name); });
        put(sugg, li);
      });
      const show = opts.length > 0 && document.activeElement === input;
      sugg.hidden = !show;
      input.setAttribute('aria-expanded', String(show));
      if (active >= 0 && opts[active]) input.setAttribute('aria-activedescendant', `${listId}-${active}`);
      else input.removeAttribute('aria-activedescendant');
      sugg.opts = opts;
      if (frame.box.isConnected) placePopover(frame.box, p.anchor);        // the list made it taller or shorter
    };

    async function add(name) {
      const n = String(name || '').trim();
      if (!n) return;
      setStatus('');
      try {
        await engine.tagFiles(ids, [n]);
        if (!alive) return;
        const key = fold(n);
        have.set(key, { name: (have.get(key) && have.get(key).name) || n, n: ids.length });
        if (!all.some((t) => fold(t.name) === key)) all.push({ name: n, count: ids.length });
        input.value = '';
        active = -1;
        renderChips(); renderSuggest();
        placePopover(frame.box, p.anchor);
        input.focus();
      } catch (e) {
        if (!alive) return;
        if (!quiet(e)) setStatus(e && e.code === 'E_BAD_REQUEST' ? 'Tag names are 1–40 characters, without quotes or a leading #.' : errorText(e), true);
      }
    }
    async function remove(name) {
      setStatus('');
      try {
        await engine.untagFiles(ids, [name]);
        if (!alive) return;
        have.delete(fold(name));
        renderChips(); renderSuggest();
        input.focus();
      } catch (e) { if (alive && !quiet(e)) setStatus(errorText(e), true); }
    }

    input.addEventListener('input', () => { active = input.value.trim() ? 0 : -1; renderSuggest(); });
    input.addEventListener('focus', renderSuggest);
    input.addEventListener('blur', () => { sugg.hidden = true; input.setAttribute('aria-expanded', 'false'); });
    // pressing a chip leaves the focus in the field: losing it hides the list, and the chip would move away under the press
    chips.addEventListener('mousedown', (ev) => ev.preventDefault());
    // the pointer and the arrow keys share one highlight, as in a menu
    sugg.addEventListener('mousemove', (ev) => {
      const li = ev.target.closest('.tag-opt');
      const i = li ? [...sugg.children].indexOf(li) : -1;
      if (i < 0 || i === active) return;
      active = i;
      [...sugg.children].forEach((x, k) => { x.classList.toggle('is-active', k === i); x.setAttribute('aria-selected', String(k === i)); });
      input.setAttribute('aria-activedescendant', li.id);
    });
    input.addEventListener('keydown', (ev) => {
      const opts = sugg.opts || [];
      if (ev.key === 'ArrowDown') { ev.preventDefault(); active = Math.min(opts.length - 1, active + 1); renderSuggest(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); active = Math.max(-1, active - 1); renderSuggest(); }
      else if (ev.key === 'Enter') {
        ev.preventDefault();
        const pick = active >= 0 && opts[active] ? opts[active].name : input.value;
        add(pick);
      } else if (ev.key === 'Backspace' && !input.value && have.size) {
        const last = [...have.values()].pop();
        const chip = [...chips.querySelectorAll('.tag-chip-x')].find((b) => b.getAttribute('aria-label') === `Remove ${last.name}`);
        if (chip) chip.focus();
      }
    });

    (async () => {
      try {
        const [tags, details] = await Promise.all([
          engine.listTags(),
          detailOk ? Promise.all(ids.map((id) => engine.getFile(id).catch(() => null))) : Promise.resolve([]),
        ]);
        if (!alive) return;
        all = (tags || []).map((t) => ({ name: t.name, count: t.count }));
        for (const d of details) {
          if (!d) continue;
          for (const t of d.tags || []) {
            const k = fold(t);
            const cur = have.get(k) || { name: t, n: 0 };
            cur.n += 1;
            have.set(k, cur);
          }
        }
        if (!detailOk) put(chips, h('p', { class: 'pop-hint' }, `Tags you add go to all ${ids.length.toLocaleString('en-US')} files.`));
        renderChips(); renderSuggest();
        placePopover(frame.box, p.anchor);
      } catch (e) { if (alive && !quiet(e)) setStatus(errorText(e), true); }
    })();

    const unmount = showLayer(host, frame, { anchor: p.anchor, popover: true });
    renderChips();
    return () => { alive = false; unmount(); };
  };

  const sync = () => {
    if (close) { const c = close; close = null; c(); }
    const p = store.get('popover');
    if (p && p.kind === 'tag') close = open(p);
  };
  const off = store.on('popover', sync);
  sync();
  return () => { off(); if (close) close(); dom.clear(root); };
}
