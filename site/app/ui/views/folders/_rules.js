// The auto-sort sheet (store.sheet 'rules'): rules that sort files into folders, saved in the setting organize.rules.
// Owner: W4-FOLDERS-UI. A rule never runs by itself: "Preview" plans them all (planOrganize {op:'sort'}) and the Organize
// sheet shows every move before anything happens; the result is one undoable change. sheetArgs: {edit?: rule draft}.
import { ruleProblem, MAX_RULES, KIND_GROUPS } from '../../../engine/core/folders.js';
import { h, icon, clear } from '../../dom.js';
import { menu } from '../preview/_common.js';
import { bindSheet, errorText, put, quiet, sheetFrame, uid } from '../toasts.js';
import { AGES, ageWords, KIND_WORDS, matchWords, newRuleId, placeWords, shownRoots } from './_model.js';
import { folderPicker } from './_pick.js';

const TAGS_SHOWN = 12;
const DATED = [[null, 'No subfolders'], ['{yyyy}', 'By year'], ['{yyyy}/{mm}', 'By month']];
const STARTERS = [
  { name: 'Photos by month', icon: 'photo', text: 'Photos into folders like 2026/08', home: /^(pictures|photos|images)$/i, match: { kinds: ['photos'] }, template: '{yyyy}/{mm}' },
  { name: 'Old files away', icon: 'archive', text: 'Everything older than a year into one folder', home: /^archives?$/i, match: { olderThanDays: 365 } },
  { name: 'Documents in one place', icon: 'doc', text: 'All documents into a folder you choose', home: /^documents?$/i, match: { kinds: ['documents'] } },
];

export function bindRules(ctx, host) {
  const { engine, store } = ctx;
  return bindSheet(ctx, 'rules', host, (args) => {
    const frame = sheetFrame(ctx, { name: 'rules', title: 'Auto-sort', size: 'md', className: 'rules-sheet' });
    const status = h('p', { class: 'sheet-status', role: 'status', 'aria-live': 'polite' });
    let alive = true;
    let busy = false;
    let rules = [...((store.get('settings') || {})['organize.rules'] || [])];
    let picks = [];                    // open folder pickers, to end them with the page they are on
    const roots = () => shownRoots(store.get('roots'));
    const across = Boolean((engine.capabilities || {}).nativeFolderDialog);
    /** The browser cannot move files from one added folder to another. */
    const elsewhere = (from, dest) => Boolean(!across && from && dest && from.rootId !== dest.rootId);
    const say = (text, kind) => { status.textContent = text || ''; status.className = ['sheet-status', kind && `is-${kind}`].filter(Boolean).join(' '); };
    const page = () => { for (const p of picks) p.destroy(); picks = []; clear(frame.body); clear(frame.foot); say(''); };

    /** Resolves null, or what went wrong (then the rules are as before). */
    async function save(next) {
      const old = rules;
      rules = next;
      try { await engine.setSettings({ 'organize.rules': next }); return null; } catch (e) { rules = old; return e || new Error('failed'); }
    }
    const tell = (e) => { if (e && alive && !quiet(e)) say(errorText(e), 'error'); };
    /** Save from the list and draw it again; what went wrong is said below the new list. */
    async function change(next, focus) {
      const e = await save(next);
      if (!alive) return;
      showList(focus);
      tell(e);
    }

    // -------------------------------------------------------------- the list
    function showList(focus) {
      page();
      frame.setTitle('Auto-sort');
      put(frame.body, h('p', { class: 'sheet-lede' }, 'Rules sort files into folders when you ask. You see every move before it happens, and can undo it.'));
      if (rules.length) {
        put(frame.body, h('ol', { class: 'rule-list', 'aria-label': 'Rules, the first that fits a file counts' }, rules.map(ruleRow)),
          rules.length > 1 ? h('p', { class: 'rule-note' }, 'The first rule that fits a file counts.') : null);
      } else {
        put(frame.body, h('div', { class: 'rule-starters' }, STARTERS.map((s) => {
          const b = h('button', { type: 'button', class: 'rule-starter' }, icon(s.icon), h('span', { class: 'rule-text' }, h('span', { class: 'rule-name' }, s.name), h('span', { class: 'rule-what' }, s.text)), icon('chevron-right'));
          b.addEventListener('click', () => start(s));
          return b;
        })));
      }
      put(frame.body, status);
      const on = rules.filter((r) => r.enabled).length;
      put(frame.foot,
        h('button', { type: 'button', class: 'btn', 'data-act': 'new-rule', disabled: rules.length >= MAX_RULES || !roots().length, onclick: () => edit({}) }, icon('plus'), 'New rule'),
        h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn primary', 'data-primary': '', disabled: !on, onclick: preview }, 'Preview')));
      const at = focus && frame.box.querySelector(focus);
      if (at) at.focus({ preventScroll: true });
    }

    /** A starter opens with the folder such files usually live in, when the only added folder has one. */
    async function start(s) {
      if (busy) return;
      busy = true;
      const only = roots().length === 1 ? roots()[0].id : null;
      let dest = null;
      try {
        const f = only && (await engine.browseFolder(only, '')).folders.find((x) => s.home.test(x.name));
        if (f) dest = { rootId: only, rel: f.rel };
      } catch { /* the user picks the folder */ } finally { busy = false; }
      if (alive) edit({ name: s.name, match: s.match, template: s.template || null, dest });
    }

    function ruleRow(r, i) {
      const to = placeWords(r.dest, roots());
      const from = r.from ? placeWords(r.from, roots()) : null;
      const cb = h('input', { type: 'checkbox', class: 'switch', role: 'switch', 'aria-label': `Use the rule ${r.name || matchWords(r.match)}` });
      cb.checked = r.enabled;
      cb.addEventListener('change', () => change(rules.map((x) => (x.id === r.id ? { ...x, enabled: cb.checked } : x)), `[data-rule="${r.id}"] .switch`));
      const more = h('button', { type: 'button', class: 'icon-btn sm', 'aria-label': `More for ${r.name || 'this rule'}`, title: 'More', 'aria-haspopup': 'menu' }, icon('more'));
      const move = (d) => { const l = [...rules]; l.splice(i, 1); l.splice(i + d, 0, r); change(l, `[data-rule="${r.id}"] .rule-open`); };
      more.addEventListener('click', () => menu(more, [
        { label: 'Edit…', icon: 'sliders', run: () => edit(r) },
        { label: 'Move up', icon: 'chevron-up', hidden: rules.length < 2, disabled: i === 0, run: () => move(-1) },
        { label: 'Move down', icon: 'chevron-down', hidden: rules.length < 2, disabled: i === rules.length - 1, run: () => move(1) },
        'sep',
        { label: 'Delete', icon: 'trash', danger: true, run: () => change(rules.filter((x) => x.id !== r.id), '[data-act="new-rule"]') },
      ], { label: r.name || 'Rule', alignRight: true }));
      const dated = r.template === '{yyyy}' ? ', by year' : r.template ? ', by month' : '';
      return h('li', { class: ['rule', !r.enabled && 'is-off'], 'data-rule': r.id }, cb,
        h('button', { type: 'button', class: 'rule-open rule-text', onclick: () => edit(r) },
          h('span', { class: 'rule-name' }, r.name || matchWords(r.match)),
          h('span', { class: 'rule-what' }, `${matchWords(r.match)}${from ? ` in ${from}` : ''}`),
          h('span', { class: ['rule-to', !to && 'is-gone'] }, icon(to ? 'arrow-right' : 'warning'), to ? `${to}${dated}` : 'This folder is not in Sift any more')),
        more);
    }

    async function preview() {
      if (busy) return;
      busy = true;
      const b = frame.foot.querySelector('[data-primary]');
      if (b) b.disabled = true;
      say('Looking for files to sort…');
      const req = { op: 'sort' };
      try {
        const plan = await engine.planOrganize(req);
        if (!alive) return;
        if (plan.totals && plan.totals.count) { store.set({ popover: null, sheet: 'organize', sheetArgs: { plan, req } }); return; }
        const why = (plan.warnings || []).filter((w) => w.code !== 'demo').map((w) => w.message).filter(Boolean);
        say(['Nothing to sort: the files that fit are in their folders already.', ...why].join(' '), why.length ? 'warn' : 'ok');
      } catch (e) { if (alive && !quiet(e)) say(errorText(e), 'error'); } finally {
        busy = false;
        if (alive && b) b.disabled = false;
      }
    }

    // -------------------------------------------------------------- one rule
    function edit(rule) {
      page();
      const isNew = !rules.some((r) => r.id === rule.id);
      frame.setTitle(isNew ? 'New rule' : 'Edit rule');
      const only = roots().length === 1 ? roots()[0].id : null;
      const d = { kinds: [...((rule.match || {}).kinds || [])], tags: [...((rule.match || {}).tags || [])], age: (rule.match || {}).olderThanDays || 0,
        project: (rule.match || {}).project || null, from: rule.from || null, dest: rule.dest || (only ? { rootId: only, rel: '' } : null), template: rule.template || null };

      const name = h('input', { type: 'text', class: 'field', maxlength: '80', id: uid('rule-name'), autocomplete: 'off', spellcheck: 'false' });
      name.value = rule.name || '';
      const chips = (values, words, list) => values.map((v) => {
        const b = h('button', { type: 'button', class: 'chip rule-chip', 'aria-pressed': String(list.includes(v)), 'data-value': v }, words(v));
        b.addEventListener('click', () => { const i = list.indexOf(v); if (i >= 0) list.splice(i, 1); else list.push(v); b.setAttribute('aria-pressed', String(i < 0)); check(); });
        return b;
      });
      const field = (label, ...kids) => h('div', { class: 'rule-field', role: 'group', 'aria-label': label }, h('span', { class: 'rule-label', 'aria-hidden': 'true' }, label), h('div', { class: 'rule-control' }, ...kids));
      const tagRow = field('Tagged');
      tagRow.hidden = true;
      Promise.resolve(typeof engine.listTags === 'function' ? engine.listTags() : []).then((l) => {
        const names = [...new Set([...d.tags, ...(l || []).sort((a, b) => (b.count || 0) - (a.count || 0)).map((t) => t.name)])].slice(0, Math.max(TAGS_SHOWN, d.tags.length));
        if (!alive || !names.length) return;
        tagRow.lastChild.append(h('div', { class: 'rule-chips' }, chips(names, (v) => v, d.tags)));
        tagRow.hidden = false;
      }).catch(() => {});
      const age = h('select', { class: 'field select rule-age', id: uid('rule-age'), 'aria-label': 'Older than' }, h('option', { value: '0' }, 'Any age'),
        [...AGES, ...(d.age && !AGES.some(([n]) => n === d.age) ? [[d.age, ageWords(d.age)]] : [])].map(([n, label]) => h('option', { value: String(n) }, `Older than ${label}`)));
      age.value = String(d.age);
      age.addEventListener('change', () => { d.age = Number(age.value); check(); });

      const dest = folderPicker(ctx, { value: d.dest, onChange: (p) => { d.dest = p; if (elsewhere(d.from, p)) d.from = null; if (fromPick && fromRoot !== rootFor()) openFrom(); showFrom(); check(); } });
      picks.push(dest);
      const destText = h('p', { class: 'move-dest' });
      const seg = h('div', { class: 'seg rule-dated', role: 'group', 'aria-label': 'Subfolders by date' }, DATED.map(([v, label]) => {
        const b = h('button', { type: 'button', class: 'seg-btn', 'aria-pressed': String(d.template === v) }, label);
        b.addEventListener('click', () => { d.template = v; for (const x of seg.children) x.setAttribute('aria-pressed', String(x === b)); check(); });
        return b;
      }));

      // where to look: the whole added folder, or only a folder of it
      const fromText = h('span', { class: 'rule-from' });
      const fromBtn = h('button', { type: 'button', class: 'btn sm', 'aria-expanded': 'false' }, 'Choose a folder');
      const fromBox = h('div', { class: 'rule-frombox', hidden: true });
      let fromPick = null;
      let fromRoot = null;               // the added folder the open picker is limited to
      const rootFor = () => (across || !d.dest ? null : d.dest.rootId);
      const showFrom = () => {
        const root = d.dest && roots().find((r) => r.id === d.dest.rootId);
        fromText.textContent = d.from ? placeWords(d.from, roots()) || 'A folder that is gone' : root ? `Everywhere in ${root.name}` : 'Everywhere in that folder';
        fromBtn.textContent = d.from ? 'Look everywhere' : 'Choose a folder';
      };
      function closeFrom() {
        if (fromPick) { fromPick.destroy(); picks = picks.filter((p) => p !== fromPick); }
        fromPick = null;
        clear(fromBox);
        fromBox.hidden = true;
        fromBtn.setAttribute('aria-expanded', 'false');
      }
      function openFrom() {
        closeFrom();
        fromRoot = rootFor();
        fromPick = folderPicker(ctx, { value: d.from, allowNew: false, rootIds: fromRoot === null ? null : [fromRoot], onChange: (p) => { d.from = p; showFrom(); check(); } });
        picks.push(fromPick);
        fromBox.append(fromPick.el);
        fromBox.hidden = false;
        fromBtn.setAttribute('aria-expanded', 'true');
      }
      fromBtn.addEventListener('click', () => {
        if (d.from || !fromBox.hidden) { d.from = null; closeFrom(); showFrom(); check(); return; }
        openFrom();
      });

      const saveBtn = h('button', { type: 'button', class: 'btn primary', 'data-primary': '' }, isNew ? 'Add rule' : 'Save');
      const draft = () => {
        const match = { ...(d.kinds.length ? { kinds: KIND_GROUPS.filter((k) => d.kinds.includes(k)) } : {}), ...(d.tags.length ? { tags: d.tags } : {}),
          ...(d.age ? { olderThanDays: d.age } : {}), ...(d.project ? { project: d.project } : {}) };
        return { id: rule.id || newRuleId(rules.map((r) => r.id)), name: name.value.trim() || (Object.keys(match).length ? matchWords(match).slice(0, 80) : ''), enabled: rule.enabled !== false, match, from: d.from, dest: d.dest, template: d.template };
      };
      function check() {
        const r = draft();
        destText.textContent = d.dest ? `To: ${placeWords(d.dest, roots()) || 'a folder that is gone'}${d.template ? ` / ${d.template === '{yyyy}' ? '2026' : '2026 / 08'}` : ''}` : '';
        name.placeholder = Object.keys(r.match).length ? matchWords(r.match) : 'Name (optional)';
        const missing = !Object.keys(r.match).length ? 'Choose which files: a type, a tag or an age.' : !r.dest ? 'Choose where the files go.'
          : elsewhere(r.from, r.dest) ? 'Files can only be sorted within the same added folder.'
          : !r.dest.rel && !r.template ? 'Choose a folder inside, or subfolders by date.' : ruleProblem(r) ? `This rule can’t be saved: ${ruleProblem(r)}.` : '';
        saveBtn.disabled = Boolean(missing);
        // what is in a folder below the destination stays there (core/folders.js pickMoves): with the added folder itself that is nearly all
        say(missing || (!r.dest.rel && !r.from ? `Sorts only files that lie loose in “${placeWords(r.dest, roots())}”. What is in a folder stays there.` : ''));
      }
      name.addEventListener('input', check);
      saveBtn.addEventListener('click', async () => {
        const r = draft();
        saveBtn.disabled = true;
        const next = isNew ? [...rules, r] : rules.map((x) => (x.id === r.id ? r : x));
        const e = await save(next);
        if (!e) { if (alive) showList(`[data-rule="${r.id}"] .rule-open`); } else { tell(e); saveBtn.disabled = false; }
      });

      put(frame.body,
        field('Files', h('div', { class: 'rule-chips' }, chips(KIND_GROUPS, (k) => KIND_WORDS[k], d.kinds))),
        tagRow, field('Age', age),
        field('Look in', h('div', { class: 'rule-fromline' }, fromText, fromBtn), fromBox),
        field('Move to', dest.el, destText), field('Subfolders', seg),
        h('div', { class: 'rule-field' }, h('label', { class: 'rule-label', for: name.id }, 'Name'), h('div', { class: 'rule-control' }, name)), status);
      put(frame.foot, h('p', { class: 'sheet-footnote' }), h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn', onclick: () => showList('[data-act="new-rule"]') }, 'Back'), saveBtn));
      showFrom();
      check();
      const first = frame.body.querySelector('.rule-chip');
      if (first && frame.box.isConnected) first.focus({ preventScroll: true });
    }

    if (args.edit) edit(args.edit); else showList();
    return { frame, cleanup: () => { alive = false; for (const p of picks) p.destroy(); } };
  });
}
