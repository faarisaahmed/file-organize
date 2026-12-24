// View 'settings' (docs/V2-PLAN.md §3.5.1, §4.1 D3, §4.2, §5.2; docs/SPEC.md §3.8, §3.13, §5.5, §5.6, §10.8, §10.9).
// Owner: W3-SHEETS (was P12). A macOS-preferences sheet: the sections on the left, one panel of grouped cards on the
// right. Sources · Search · Tags · Helpers · Reading · Opening (Mac app) · Privacy · History · About. ⌘, opens it.
import { applyCapabilities } from '../../engine/contract.js';
import { forget } from './preview/_openwith.js';
import { questionOf, skipText, GIT_SWITCH } from './skips.js';
import { put, bind, bindSheet, fx, plural, pushToast, errorText, quiet, toggle, copyText, downloadBlob, isoDay, uid, trapFocus, runQuery } from './toasts.js';
import { renderModelList, onStarting, kitSheet, featureOf, liveCaps } from './helpers.js';
import { model as sidebarModel, normQ, tagQuery } from './sidebar.js';
import { controller } from './preview/_search.js';
import { refreshHome } from '../homedata.js';
import { rootStateText } from './activity.js';
import { previewUndo } from './organize.js';
import { sourcesFromInput, WINDOWS_TIP } from './welcome.js';
import { isWindows } from '../keys.js';
import * as install from '../install.js';
import { isWindowsApp, shownPath } from '../words.js';

export const KEYS = [{ combo: 'Mod+,', scope: 'global', label: 'Settings' }];

/** [id, label, icon, capability it needs] in nav order. */
export const SECTIONS = [
  ['sources', 'Sources', 'folder'], ['search', 'Search', 'search'], ['tags', 'Tags', 'tag'], ['helpers', 'Helpers', 'download'],
  ['reading', 'Reading', 'text'], ['opening', 'Opening', 'open', 'openWithList'], ['privacy', 'Privacy', 'lock'], ['history', 'History', 'clock'], ['about', 'About', 'info'],
];
const MARK_URL = new URL('../../icons/icon.svg', import.meta.url).href;
const TAG_FILTER_FROM = 12;        // a "Find a tag" field from this many tags
export const INSTALL_CMD = 'curl -fsSL https://faarisaahmed.github.io/file-organize/install.sh | bash';
const OCR_EXTRA = [['zh-Hans', 'Chinese'], ['ja-JP', 'Japanese'], ['ko-KR', 'Korean']];
const LANG_NAMES = { 'en-US': 'English', 'en-GB': 'English', 'fr-FR': 'French', 'it-IT': 'Italian', 'de-DE': 'German',
  'es-ES': 'Spanish', 'pt-BR': 'Portuguese', 'zh-Hans': 'Chinese (Simplified)', 'zh-Hant': 'Chinese (Traditional)',
  'yue-Hans': 'Cantonese', 'yue-Hant': 'Cantonese', 'ko-KR': 'Korean', 'ja-JP': 'Japanese', 'ru-RU': 'Russian', 'uk-UA': 'Ukrainian' };
const BATCH_STATE = { done: 'Done', partial: 'Partly done', undone: 'Undone', failed: 'Failed', applying: 'In progress', abandoned: 'Left as is', planned: 'Planned' };
const THIRD_PARTY = [
  ['SQLite', 'public domain'], ['highlight.js', 'BSD-3-Clause'], ['GitHub Linguist language data (v9.8.2)', 'MIT'],
  ['pdf.js', 'Apache-2.0'], ['tesseract.js', 'Apache-2.0'], ['transformers.js / ONNX Runtime', 'Apache-2.0 / MIT'],
  ['potion-base-8M (meaning search)', 'MIT'], ['TinyCLIP (photo search)', 'MIT'],
  ['PP-OCRv5 (text in photos)', 'Apache-2.0'], ['Moonshine (speech)', 'MIT'], ['hash-wasm', 'MIT'],
  ['whisper.cpp and Whisper models', 'MIT'], ['Silero VAD', 'MIT'], ['mediabunny', 'MPL-2.0'], ['fflate', 'MIT'],
];

/** What renaming tag `old` to `name` does: 'same' | 'rename' | 'merge' (the name is another tag's, in any case). Pure. */
export function renameEffect(tags, old, name) {
  const n = String(name || '').trim().replace(/\s+/g, ' ');
  if (!n || n === old) return 'same';
  const k = n.toLowerCase();
  return k !== String(old).toLowerCase() && (tags || []).some((t) => String(t.name).toLowerCase() === k) ? 'merge' : 'rename';
}

/**
 * privacyReport().locations as rows: the label without the technical note the path repeats. A browser only knows the
 * size of everything together, which is on the first row; the others then say so (bytes null) instead of "0 bytes". Pure.
 */
export function locationRows(list, isMac) {
  const all = list || [];
  const total = !isMac && all.length > 1 && all[0].bytes > 0 && all.slice(1).every((l) => !l.bytes);
  return all.map((l, i) => ({ label: String(l.label).replace(/\s*\([^)]*\)$/, ''), path: l.path, bytes: total && i ? null : l.bytes }));
}

/** New OCR language list after ticking/unticking a CJK language: ticking puts it first (§3.8 Reading). */
export function ocrLanguagesWith(list, code, on) {
  const rest = (list || []).filter((c) => c !== code);
  const next = on ? [code, ...rest] : rest;
  return next.length ? next : ['en-US'];
}

export function mount(ctx) {
  bind(ctx);
  const { dom, keys, store, engine } = ctx;
  const h = dom.h;
  const root = dom.slot('settings');
  if (!root) return () => {};
  dom.clear(root);
  const F = fx(ctx.fmt);

  const offSheet = bindSheet(ctx, 'settings', root, (args) => {
    let caps = liveCaps(ctx);        // replaced when the engine's flags change while the sheet is open
    const isMac = (engine.info && engine.info.engine) === 'mac';
    const winApp = isWindowsApp(engine.info);
    const sections = SECTIONS.filter(([, , , cap]) => !cap || caps[cap]);
    let section = sections.some(([k]) => k === args.section) ? args.section : 'sources';
    const frame = kitSheet(ctx, { name: 'settings', title: 'Settings', size: 'lg', className: 'settings-sheet', keepFocus: true });
    let alive = true;
    const cleanups = [];
    const nav = h('nav', { class: 'settings-nav', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': 'Settings sections' });
    const panel = h('div', { class: 'settings-panel', role: 'tabpanel', tabindex: '-1', 'data-autofocus': '' });
    frame.body.classList.add('settings-body');
    put(frame.body, nav, panel);
    frame.foot.remove();

    const flash = (text, kind) => {
      let s = panel.querySelector('.settings-flash');
      if (!s) { s = h('p', { class: 'settings-flash sheet-status', role: 'status' }); put(panel, s); }
      s.textContent = text || '';
      s.className = 'settings-flash sheet-status' + (kind ? ` is-${kind}` : '');
    };
    const setSetting = async (patch) => {
      try { await engine.setSettings(patch); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
    };
    const settings = () => store.get('settings') || {};
    /** Rows on one card, split by hairlines (the grouped look of macOS settings). */
    const card = (...kids) => h('div', { class: 'card cont set-card' }, ...kids);
    const group = (title, ...kids) => h('section', { class: 'settings-group' }, title ? h('h2', { class: 'section-title' }, title) : null, ...kids);

    // ----------------------------------------------------------- confirm dialog (typed confirmation)
    const confirmDialog = ({ title, body, typed, confirmLabel, danger = true }) => new Promise((resolve) => {
      const iid = uid('confirm');
      const input = typed ? h('input', { type: 'text', id: iid, class: 'field confirm-input', autocomplete: 'off', spellcheck: 'false', 'aria-label': `Type ${typed} to confirm` }) : null;
      const ok = h('button', { type: 'button', class: ['btn', danger ? 'danger' : 'primary'], disabled: Boolean(typed) }, confirmLabel);
      const cancel = h('button', { type: 'button', class: 'btn' }, 'Cancel');
      const box = h('div', { class: 'confirm-box cont', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', { class: 'confirm-title' }, title), ...[].concat(body).map((p) => (typeof p === 'string' ? h('p', null, p) : p)),
        typed ? h('label', { for: iid, class: 'confirm-label' }, 'Type ', h('strong', null, typed), ' to confirm') : null, input,
        h('div', { class: 'sheet-actions' }, cancel, ok));
      const layer = h('div', { class: 'confirm-layer' }, box);
      const untrap = trapFocus(box);
      const done = (v) => { untrap(); layer.remove(); resolve(v); frame.box.dispatchEvent(new CustomEvent('p12-confirm-closed')); };
      if (input) input.addEventListener('input', () => { ok.disabled = input.value.trim() !== typed; });
      if (input) input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ok.disabled) { ev.preventDefault(); done(true); } });
      ok.addEventListener('click', () => done(true));
      cancel.addEventListener('click', () => done(false));
      // Esc cancels this dialog only, not the whole Settings sheet
      box.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); done(false); } });
      frame.box.append(layer);
      (input || cancel).focus();
    });

    const emptyState = (icon, title, text) => h('div', { class: 'empty set-empty' }, h('span', { class: 'empty-icon', 'aria-hidden': 'true' }, dom.icon(icon)),
      h('p', { class: 'empty-title' }, title), text ? h('p', { class: 'empty-text' }, text) : null);

    // ----------------------------------------------------------- Sources
    const renderSources = () => {
      const roots = store.get('roots') || [];
      const list = h('ul', { class: 'root-list' });
      for (const r of roots) put(list, rootCard(r));
      const dirInput = h('input', { type: 'file', class: 'p12-offscreen', webkitdirectory: '', multiple: '', tabindex: '-1', 'aria-hidden': 'true' });
      const addBtn = h('button', { type: 'button', class: 'btn primary' }, dom.icon('folder-plus'), h('span', null, 'Add folder'));
      const add = async (p) => {
        try {
          const sources = await p;
          for (const s of sources || []) {
            try { await engine.addRoot(s); } catch (e) {
              if (quiet(e)) continue;
              flash(errorText(e), 'error');
            }
          }
        } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
      };
      addBtn.addEventListener('click', () => {
        if (!caps.nativeFolderDialog && !caps.directoryPicker) { dirInput.click(); return; }
        add(engine.pickFolders());              // inside the click (user activation)
      });
      dirInput.addEventListener('change', () => { const f = dirInput.files; add(Promise.resolve(sourcesFromInput(f))); dirInput.value = ''; });
      const snap = roots.some((r) => r.kind === 'snapshot') || caps.snapshotRoots;
      return [
        group(null, h('p', { class: 'section-lede' }, 'The folders Sift searches. Removing a folder only removes it from Sift’s index; your files are never touched.'),
          roots.length ? list : emptyState('folder', 'No folders yet', 'Add one to start searching.'), h('div', { class: 'row-actions' }, addBtn, dirInput),
          snap ? h('p', { class: 'muted' }, isWindows ? 'Live folders and file changes need Chrome or Edge.' : 'Live folders and file changes need Chrome, Edge or the Mac app.')
            : isWindows && caps.directoryPicker ? h('p', { class: 'muted' }, WINDOWS_TIP, ' Names only (in a folder’s options) keeps Sift from reading them.') : null),
      ];
    };

    const rootCard = (r) => {
      const st = rootStateText(r, caps);
      const facts = [plural(r.fileCount || 0, 'file')];
      if (r.lastScanAt && r.state !== 'scanning') facts.push(`checked ${F.relDate(r.lastScanAt, Date.now() / 1000)}`);
      if (r.volumeName && r.removable) facts.push(r.volumeName);
      const actions = h('div', { class: 'root-actions' });
      if (r.state === 'needs_permission') put(actions, h('button', { type: 'button', class: 'btn primary', onclick: async () => { try { await engine.reconnectRoot(r.id); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); } } }, isMac ? 'Open Privacy Settings' : 'Reconnect'));
      const review = (cls) => h('button', { type: 'button', class: cls, 'aria-label': `Review ${r.name}`, onclick: () => store.set({ sheet: 'skips', sheetArgs: { rootId: r.id, back: { sheet: 'settings', args: { section: 'sources' } } } }) }, 'Review');
      if (questionOf(r)) put(actions, review('btn primary'));
      else if (r.state === 'needs_attention') put(actions, h('button', { type: 'button', class: 'btn', onclick: async () => { try { await engine.rescan(r.id); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); } } }, 'Check again'));
      put(actions, h('button', { type: 'button', class: 'btn ghost', onclick: async () => {
        const yes = await confirmDialog({ title: `Remove ${r.name} from Sift?`, body: [`Sift forgets the ${plural(r.fileCount || 0, 'file')} it found there: their text, tags and stars. The files themselves stay exactly where they are.`], confirmLabel: 'Remove from Sift' });
        if (!yes) return;
        try { await engine.removeRoot(r.id); pushToast(store, `Removed ${r.name} from Sift. Your files were not touched.`); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
      } }, 'Remove'));
      const rules = h('details', { class: 'root-rules', 'data-focus-key': `rules-${r.id}` }, h('summary', null, dom.icon('chevron-right', { class: 'disc' }), 'Skip folders and private files'),
        globList(r, 'exclude', 'Skip these folders', 'Sift does not look inside them at all.', 'e.g. Archive/old or *.iso'),
        globList(r, 'namesOnly', 'Names only', 'Sift finds these by name but never reads inside them.', 'e.g. Clients/** or *.kdbx'),
        globList(r, 'include', 'Always include', 'Found even if .gitignore lists it or it looks like build output. A name alone means every folder of that name; /name only the one at the top.', 'e.g. /data or web/dist'),
        toggle(h, { id: `root-git-${r.id}`, ...GIT_SWITCH,
          checked: (r.settings || {}).respectGitignore !== false, onchange: async (on) => { try { await engine.setRootSettings(r.id, { respectGitignore: on }); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); } } }));
      const skipped = skipText(r.skipped, (store.get('skips') || {})[r.id]);
      return h('li', { class: ['root-card', 'card', 'cont', `is-${r.state}`], 'data-root': String(r.id) },
        h('div', { class: 'root-head' }, h('span', { class: 'root-icon kind-tile s32 k-doc', 'aria-hidden': 'true' }, dom.icon('folder')),
          h('div', { class: 'root-main' }, h('p', { class: 'root-name' }, h('bdi', null, r.name), h('span', { class: ['state-chip', `is-${r.state}`, r.kind === 'snapshot' && 'is-snapshot'] }, st)),
            h('p', { class: 'root-facts' }, r.path ? h('bdi', { class: 'root-path' }, shownPath(r.path)) : null, r.path ? ' · ' : null, facts.join(' · '))),
          actions),
        skipped ? h('p', { class: 'root-skips' }, h('span', null, skipped), questionOf(r) ? null : review('link-btn')) : null,
        rules);
    };

    const globList = (r, key, title, hint, placeholder) => {
      const vals = [...((r.settings && r.settings[key]) || [])];
      const ul = h('ul', { class: 'glob-list' });
      const save = async (next) => {
        try { await engine.setRootSettings(r.id, { [key]: next }); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
      };
      for (const v of vals) put(ul, h('li', { class: 'glob-chip' }, h('code', null, v), h('button', { type: 'button', class: 'tag-chip-x', 'aria-label': `Remove ${v}`, title: 'Remove', onclick: () => save(vals.filter((x) => x !== v)) }, dom.icon('x'))));
      const iid = uid('glob');
      const input = h('input', { type: 'text', id: iid, class: 'field glob-input', placeholder, spellcheck: 'false', autocomplete: 'off', 'data-focus-key': `glob-${r.id}-${key}` });
      const addIt = () => { const v = input.value.trim(); if (v && !vals.includes(v)) save([...vals, v]); input.value = ''; };
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); addIt(); } });
      return h('div', { class: 'glob-group' }, h('label', { for: iid, class: 'glob-title' }, title, h('span', { class: 'setting-hint' }, hint)), ul,
        h('div', { class: 'glob-add' }, input, h('button', { type: 'button', class: 'btn btn-sm', onclick: addIt }, 'Add')));
    };

    // ----------------------------------------------------------- Search
    const renderSearch = () => {
      const ctl = controller(ctx);
      const meaningState = h('p', { class: 'set-note', role: 'status', hidden: true });
      const meaning = toggle(h, {
        id: 'set-meaning', cap: 'semanticSearch', label: 'Also find files with a similar meaning',
        hint: 'Searching for “rental contract” also finds your lease. It all happens on this device.', checked: settings()['search.meaning'] !== false,
        onchange: async (on, ev) => {
          try {
            await engine.setSettings({ 'search.meaning': on });
            if (String(store.get('q') || '').trim()) ctl.submit({ push: false });      // the open results follow at once
          } catch (e) { if (!quiet(e)) { flash(errorText(e), 'error'); ev.target.checked = !on; } }
        },
      });
      const remember = toggle(h, {
        id: 'set-recent', label: 'Remember recent searches',
        hint: 'Kept on this device and left out of exports. Turning this off deletes the list.', checked: settings()['search.rememberRecent'] !== false,
        onchange: async (on, ev) => {
          try { await engine.setSettings({ 'search.rememberRecent': on }); } catch (e) { if (!quiet(e)) { flash(errorText(e), 'error'); ev.target.checked = !on; } }
        },
      });
      const count = h('span', { class: 'setting-name', role: 'status' });
      const clear = h('button', { type: 'button', class: 'btn', 'data-act': 'clear-recent', 'data-focus-key': 'clear-recent', 'aria-label': 'Clear recent searches', onclick: async () => {
        clear.disabled = true;
        try {
          await engine.setSettings({ 'search.recent': [] });
          ctl.clearRecent();                                // this session's list and the palette
          sync();
          panel.focus();
        } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); sync(); }
      } }, 'Clear');
      const sync = () => {
        const s = settings();
        const a = meaning.querySelector('input'), b = remember.querySelector('input');
        a.checked = s['search.meaning'] !== false;
        b.checked = s['search.rememberRecent'] !== false;
        const n = ctl.recent().length;
        count.textContent = !b.checked ? 'Recent searches are off' : n ? plural(n, 'recent search', 'recent searches') : 'No recent searches';
        clear.disabled = !n;
        const m = (store.get('models') || []).find((x) => x && featureOf(x) === 'meaning');
        const text = !caps.semanticSearch || !m || !a.checked || m.state === 'ready' ? '' : ['downloading', 'verifying', 'preparing'].includes(m.state)
          ? 'Getting the word table for this…' : m.auto && m.state !== 'failed' ? 'The word table for this arrives after you add a folder.' : 'This needs a small download.';
        meaningState.hidden = !text;
        dom.clear(meaningState);
        if (text) put(meaningState, text, ' ', h('button', { type: 'button', class: 'link-btn', onclick: () => show('helpers') }, 'Show helpers'));
      };
      sync();
      cleanups.push(store.on('settings', sync), store.on('models', sync), ctl.on((type) => { if (type === 'recent') sync(); }));
      return [
        caps.semanticSearch ? group('Meaning', card(meaning), meaningState) : null,
        group('Recent searches', card(remember, h('div', { class: 'setting-row' }, count, clear))),
        group(null, h('button', { type: 'button', class: 'link-btn', onclick: () => store.set({ sheet: 'shortcuts', sheetArgs: {} }) }, 'Search tips and shortcuts')),
      ];
    };

    // ----------------------------------------------------------- Tags
    const renderTags = () => {
      const list = h('ul', { class: 'card cont set-card tag-rows', 'aria-label': 'Tags' });
      const box = h('div', { class: 'tag-box' }, h('p', { class: 'muted' }, 'Loading…'));
      const find = h('input', { type: 'text', class: 'field tag-find', placeholder: 'Find a tag', 'aria-label': 'Find a tag', spellcheck: 'false', autocomplete: 'off' });
      let tags = null;
      let editing = null;                    // the tag whose name field is open
      let busy = false;
      let run = 0;
      const load = async () => {
        const mine = ++run;
        let all = null;
        try { all = await engine.listTags(); } catch (e) { if (!quiet(e) && !(store.get('home') || {}).tags) flash(errorText(e), 'error'); }
        if (!alive || section !== 'tags' || mine !== run) return;
        tags = sidebarModel(store.get('home'), all).tags;      // the sidebar's order and counts
        if (!editing) draw();
      };
      const changed = async () => { await refreshHome({ now: true }); await load(); };
      const draw = (focus) => {
        const top = panel.scrollTop;
        dom.clear(list);
        const want = find.value.trim().toLowerCase();
        const shown = tags.filter((t) => !want || t.name.toLowerCase().includes(want));
        for (const t of shown) put(list, editing === t.name ? editRow(t) : tagRow(t));
        find.hidden = tags.length < TAG_FILTER_FROM;
        if (list.parentNode !== box || !tags.length) {
          dom.clear(box);
          put(box, tags.length ? list : emptyState('tag', 'No tags yet', 'Select files and press T to give them one.'));
        }
        if (tags.length && !shown.length) put(list, h('li', { class: 'tag-none muted' }, 'No tag has that in its name.'));
        panel.scrollTop = top;
        if (focus) { const b = list.querySelector(`[data-tag="${CSS.escape(focus)}"] [data-act="rename"]`); (b || panel).focus({ preventScroll: true }); }
      };
      const tagRow = (t) => h('li', { class: 'tag-row', 'data-tag': t.name }, dom.icon('tag'),
        h('button', { type: 'button', class: 'tag-open', title: 'Show these files', onclick: () => runQuery(store, t.query) }, h('bdi', null, t.name)),
        h('span', { class: 'tag-count' }, plural(t.count || 0, 'file')),
        h('button', { type: 'button', class: 'btn btn-sm ghost', 'data-act': 'rename', 'aria-label': `Rename ${t.name}`, onclick: () => {
          if (busy) return;
          editing = t.name; draw();
          const i = list.querySelector('.tag-edit input'); if (i) { i.focus(); i.select(); }
        } }, 'Rename'),
        h('button', { type: 'button', class: 'icon-btn sm', 'data-act': 'delete', 'aria-label': `Delete ${t.name}`, title: 'Delete', onclick: () => remove(t) }, dom.icon('trash')));
      const editRow = (t) => {
        const iid = uid('tag');
        const input = h('input', { type: 'text', id: iid, class: 'field', maxlength: '40', spellcheck: 'false', autocomplete: 'off', 'aria-label': `New name for ${t.name}`, 'aria-describedby': `${iid}-n` });
        input.value = t.name;
        const ok = h('button', { type: 'submit', class: 'btn btn-sm primary' }, 'Rename');
        const hint = h('p', { class: 'tag-hint', id: `${iid}-n`, role: 'status' });
        const say = () => {
          const merge = renameEffect(tags, t.name, input.value) === 'merge';
          ok.textContent = merge ? 'Merge' : 'Rename';
          ok.disabled = !input.value.trim();
          hint.className = 'tag-hint';
          hint.textContent = merge ? `“${input.value.trim()}” exists already. Its files and these become one tag.` : '';
        };
        const cancel = () => { editing = null; draw(t.name); };
        input.addEventListener('input', say);
        const form = h('form', { class: 'tag-edit' }, dom.icon('tag'), input, h('button', { type: 'button', class: 'btn btn-sm', onclick: cancel }, 'Cancel'), ok);
        form.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel(); } });
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          if (busy) return;
          const name = input.value.trim().replace(/\s+/g, ' ');
          const effect = renameEffect(tags, t.name, name);
          if (effect === 'same') { cancel(); return; }
          // the tag it joins keeps its own spelling
          const to = effect === 'merge' ? tags.find((x) => x.name.toLowerCase() === name.toLowerCase()).name : name;
          busy = true; input.disabled = true; ok.disabled = true;
          try {
            await engine.renameTag(t.name, to);
            if (normQ(store.get('q')) === normQ(t.query)) controller(ctx).setQuery(tagQuery(to));     // the results behind follow
            editing = null;
            pushToast(store, effect === 'merge' ? `Merged ${t.name} into ${to}.` : `Renamed ${t.name} to ${to}.`);
            await changed();
            if (alive && section === 'tags') draw(to);
          } catch (e) {
            input.disabled = false; ok.disabled = false;
            if (!quiet(e)) { hint.textContent = errorText(e); hint.className = 'tag-hint is-error'; }
            input.focus();
          } finally { busy = false; }
        });
        say();
        return h('li', { class: 'tag-row is-editing', 'data-tag': t.name }, form, hint);
      };
      const remove = async (t) => {
        if (busy) return;
        const yes = await confirmDialog({ title: `Delete the tag ${t.name}?`, body: [`${t.count ? `It is removed from ${plural(t.count, 'file')}. ` : ''}The files themselves stay where they are.`], confirmLabel: 'Delete tag' });
        if (!yes) { const b = list.querySelector(`[data-tag="${CSS.escape(t.name)}"] [data-act="delete"]`); if (b) b.focus({ preventScroll: true }); return; }
        busy = true;
        try {
          await engine.deleteTag(t.name);
          if (normQ(store.get('q')) === normQ(t.query)) controller(ctx).goHome();
          pushToast(store, `Deleted the tag ${t.name}. Your files were not touched.`);
          await changed();
          panel.focus({ preventScroll: true });
        } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); } finally { busy = false; }
      };
      find.addEventListener('input', () => { if (tags) draw(); });
      find.hidden = true;
      load();
      cleanups.push(store.on('home', load));
      return [group(null, h('p', { class: 'section-lede' }, 'Rename a tag, or give it the name of another one to merge them.'), find, box)];
    };

    // ----------------------------------------------------------- Helpers
    const renderHelpers = () => {
      const ul = h('ul', { class: 'model-list' });
      const draw = () => renderModelList(ctx, ul, store.get('models') || []);
      draw();
      cleanups.push(store.on('models', () => { if (section === 'helpers') draw(); }), onStarting(() => { if (section === 'helpers') draw(); }));
      return [group(null, h('p', { class: 'section-lede' }, 'They let Sift find more, and they all run on this device. Each one is a fixed version, checked before use.'),
        ul, (store.get('models') || []).length ? null : emptyState('download', 'No helpers here', 'This version of Sift needs none.'))];
    };

    // ----------------------------------------------------------- Reading
    const renderReading = () => {
      const s = settings();
      const out = [];
      if (isMac) {
        const langs = s['reading.ocrLanguages'] || ['en-US'];
        const names = [...new Set(langs.map((c) => LANG_NAMES[c] || c))];
        out.push(group('Text in photos',
          h('p', { class: 'section-lede' }, winApp ? 'Sift reads text in languages with Latin letters, such as English, German, French, Spanish, Polish and Turkish.' : `Sift reads text in ${names.join(', ')}.`),
          winApp ? null : card(...OCR_EXTRA.map(([code, name]) => toggle(h, {
            id: `set-ocr-${code}`, label: `Also read ${name}`, hint: 'Reads it first; other languages still work.', checked: langs.includes(code),
            onchange: (on) => setSetting({ 'reading.ocrLanguages': ocrLanguagesWith(settings()['reading.ocrLanguages'] || langs, code, on) }),
          })))));
        out.push(group('Battery', card(toggle(h, {
          id: 'set-battery', label: 'Pause reading photos and recordings on battery',
          hint: winApp ? 'Off: Sift reads more slowly on battery and pauses while Battery saver is on or below 20%.' : 'Off: Sift reads more slowly on battery and pauses in Low Power Mode, below 20% or when the Mac is hot.',
          checked: s['reading.pauseOnBattery'], onchange: (on) => setSetting({ 'reading.pauseOnBattery': on }),
        }))));
      } else {
        out.push(group('Text in photos', h('p', { class: 'section-lede' }, `In the browser, Sift reads text in English only.${isWindows ? '' : ' The Mac app reads 14 languages.'}`)));
      }
      out.push(group('Videos', card(toggle(h, {
        id: 'set-videotext', label: 'Read on-screen text in videos automatically',
        hint: isMac ? 'Needs ffmpeg. Off: only when you ask in the preview.' : 'For videos up to 20 minutes. Longer ones with one click in the preview.',
        checked: s['reading.videoTextAuto'] !== false, onchange: (on) => setSetting({ 'reading.videoTextAuto': on }),
      }))));
      return out;
    };

    // ----------------------------------------------------------- Opening (the Mac app: another app for a type of file)
    const renderOpening = () => {
      const box = h('div', { class: 'open-rules' });
      const load = async () => {
        let list;
        try { list = await engine.openWithRules(); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); return; }
        if (!alive || section !== 'opening') return;
        dom.clear(box);
        if (!list.length) { put(box, emptyState('open', 'No apps chosen', 'Right-click a file, choose “Open with”, and tick “Always use” to pick an app for its type.')); return; }
        put(box, h('ul', { class: 'card cont set-card', 'aria-label': 'Apps chosen for a type of file' }, list.map((r) => h('li', { class: 'setting-row open-rule', 'data-ext': r.ext },
          h('span', { class: 'ow-icon', 'aria-hidden': 'true' }, r.icon ? h('img', { src: r.icon, alt: '', width: '16', height: '16' }) : dom.icon('open')),
          h('span', { class: 'setting-name' }, `.${r.ext} files open in `, h('bdi', null, r.app), r.missing ? h('span', { class: 'setting-hint' }, 'This app is gone; the default app is used.') : null),
          h('button', { type: 'button', class: 'btn btn-sm', 'aria-label': `Use the default app for .${r.ext} files`, onclick: async () => { if (await forget(ctx, r.ext)) { await load(); panel.focus({ preventScroll: true }); } } }, 'Use default')))));
      };
      load();
      return [group(null, h('p', { class: 'section-lede' }, 'Sift opens a file in your Mac’s default app, unless you chose another one here. The choice counts only in Sift.'), box)];
    };

    // ----------------------------------------------------------- Privacy
    const renderPrivacy = () => {
      const s = settings();
      const locs = h('ul', { class: 'loc-list card cont set-card' }, h('li', { class: 'muted' }, 'Measuring…'));
      const tech = h('div', { class: 'tech-body' }, h('p', { class: 'muted' }, 'Loading…'));
      const st = store.get('storage');
      const usage = !isMac && st && st.quota ? h('p', { class: 'muted storage-usage' }) : null;
      const usageText = (bytes) => { if (usage) usage.textContent = `Using ${F.bytes(bytes || 0)} of ${F.bytes(st.quota)}.`; };
      usageText(st && st.usage);
      (async () => {
        try {
          const rep = await engine.privacyReport();
          if (!alive) return;
          dom.clear(locs);
          const rows = locationRows(rep.locations, isMac);
          if (rows.some((l) => l.bytes == null)) usageText(rows[0].bytes);     // one total on the panel, the newest
          for (const l of rows) put(locs, h('li', { class: 'loc-row' }, h('span', { class: 'loc-label' }, l.label), h('bdi', { class: 'loc-path' }, shownPath(l.path)), h('span', { class: 'loc-size' }, l.bytes == null ? 'Included above' : F.bytes(l.bytes))));
          renderTech(tech, rep);
        } catch (e) { if (alive && !quiet(e)) { dom.clear(locs); put(locs, h('li', { class: 'is-error' }, errorText(e))); } }
      })();
      const out = [group(null,
        h('div', { class: 'privacy-hero card cont' }, h('span', { class: 'hero-icon', 'aria-hidden': 'true' }, dom.icon('lock')),
          h('div', null, h('p', { class: 'hero-title' }, 'What leaves this device: nothing.'),
            h('p', { class: 'hero-text' }, isMac ? 'Sift makes no network connections except the helper downloads you start.' : 'Sift only talks to its own site: for the app itself, its small word table and the helpers you download.'))))];
      // §7.7 names-only defaults (privacy.sensitiveDefaults, both engines)
      out.push(group('Private files', card(toggle(h, {
        id: 'set-sensitive', label: 'Keep likely-secret files names-only (.env, keys, .ssh, …)',
        hint: 'Sift lists them by name but never reads what is inside. Changing this rescans your folders.',
        checked: s['privacy.sensitiveDefaults'] !== false, onchange: (on, ev) => {
          engine.setSettings({ 'privacy.sensitiveDefaults': on }).catch((e) => { if (!quiet(e)) { flash(errorText(e), 'error'); ev.target.checked = !on; } });
        },
      }))));
      out.push(group('Where Sift keeps its data', locs));
      if (!isMac) {
        const chip = !st ? null : st.persisted ? ['Saved', 'ok', 'The browser keeps Sift’s data until you delete it.']
          : st.quota ? ['May be cleared by the browser', 'warn', 'Your tags would be lost if the browser clears its storage. Export them now.'] : ['Not saved', 'warn', 'This window forgets everything when it closes.'];
        out.push(group('Browser storage',
          chip ? h('p', { class: 'storage-line' }, h('span', { class: ['state-chip', `is-${chip[1]}`] }, chip[0]), ' ', chip[2]) : null,
          usage,
          h('p', { class: 'muted' }, `This site’s address is shared with other projects by the same author. If you don’t trust those pages, use ${isWindows ? '' : 'the Mac app or '}a Sift build on its own address. `, h('a', { class: 'link', href: '../privacy.html' }, 'How Sift protects your data'))));
      }
      const exportBtn = h('button', { type: 'button', class: 'btn', onclick: () => doExport() }, 'Export tags & saved searches');
      const importInput = h('input', { type: 'file', class: 'p12-offscreen', accept: '.json,application/json', tabindex: '-1', 'aria-hidden': 'true' });
      importInput.addEventListener('change', async () => {
        const f = importInput.files && importInput.files[0];
        importInput.value = '';
        if (!f) return;
        try {
          const r = await engine.importUserData(JSON.parse(await f.text()));
          flash(r.pending ? `Imported tags for ${plural(r.matched, 'file')}; ${plural(r.pending, 'more file')} will get theirs when their folder is added.` : `Imported tags for ${plural(r.matched, 'file')}.`, 'ok');
        } catch (e) { flash(e instanceof SyntaxError ? 'This is not a Sift backup file.' : errorText(e), 'error'); }
      });
      const importBtn = h('button', { type: 'button', class: 'btn', onclick: () => importInput.click() }, 'Import…');
      const wipeBtn = h('button', { type: 'button', class: 'btn danger-ghost', onclick: () => doWipe() }, 'Delete all Sift data…');
      out.push(group('Your tags and saved searches',
        h('p', { class: 'section-lede' }, isMac ? 'Sift also keeps a daily copy of your tags in its data folder.' : isWindows ? 'Export them to keep them safe, or to move them to another browser.' : 'Export them to keep them safe, or to move them to the Mac app.'),
        h('div', { class: 'auto-backup card cont set-card', 'data-cap': 'autoBackupFile' }, toggle(h, {
          id: 'set-autobackup', label: 'Keep a backup of my tags in a file…', hint: 'Sift rewrites a file you choose a minute after your tags change.',
          checked: s['backup.autoExport'], onchange: (on, ev) => {
            // SPEC-GAP: the WebEngine shows showSaveFilePicker for this setting; the call stays inside the click.
            engine.setSettings({ 'backup.autoExport': on }).catch((e) => { if (!quiet(e)) { flash(errorText(e), 'error'); ev.target.checked = !on; } });
          },
        })),
        h('div', { class: 'row-actions' }, exportBtn, importBtn, importInput, h('span', { class: 'fill' }), wipeBtn)));
      out.push(h('details', { class: 'tech-details' }, h('summary', null, dom.icon('chevron-right', { class: 'disc' }), 'Technical details'), tech));
      return out;
    };

    const renderTech = (box, rep) => {
      dom.clear(box);
      const g = rep.guard || {};
      const kv = (k, v, ok) => h('li', { class: 'kv' }, h('span', { class: 'kv-k' }, k), h('span', { class: ['kv-v', ok === true && 'is-ok', ok === false && 'is-warn'] }, v));
      if (g.engine === 'mac') {
        const lanes = Object.entries(g.sandbox || {});
        put(box, h('ul', { class: 'kv-list card cont set-card' },
          kv('Network guard in Sift’s own code', g.socketGuard ? 'On' : 'Off', Boolean(g.socketGuard)),
          kv('Blocked connection attempts', F.count(g.blocked || 0)),
          kv('ffmpeg limited to local files', g.ffmpegWhitelist ? 'Yes' : 'No', Boolean(g.ffmpegWhitelist)),
          ...lanes.map(([lane, v]) => kv(`Sandbox: ${lane} workers`, v === 'on' ? 'On (no network)' : 'Off', v === 'on'))));
        const log = (rep.network && rep.network.log) || [];
        put(box, h('div', { 'data-cap': 'privacyNetLog' }, h('h3', { class: 'sub-title' }, 'Python network attempts'),
          log.length ? h('ul', { class: 'net-log card cont set-card' }, log.slice(-50).reverse().map((e) => h('li', { class: ['net-row', e.allowed ? 'is-ok' : 'is-blocked'] },
            h('span', { class: 'net-time' }, F.relDate(e.at, Date.now() / 1000)), h('bdi', { class: 'net-host' }, e.host), h('span', { class: 'net-purpose' }, e.purpose), h('span', { class: 'net-verdict' }, e.allowed ? 'allowed' : 'blocked'))))
            : h('p', { class: 'muted' }, 'None.'),
          h('p', { class: 'muted' }, `Allowed hosts: ${((rep.network && rep.network.allowedHosts) || []).join(', ') || 'none'}`)));
      } else {
        put(box, h('ul', { class: 'kv-list card cont set-card' },
          kv('Content Security Policy', g.csp ? 'On' : 'Off', Boolean(g.csp)),
          kv('Service worker (offline, checked files)', g.sw ? 'Active' : 'Not active', Boolean(g.sw)),
          kv('Cross-origin isolation', g.crossOriginIsolated ? 'On' : 'Off', Boolean(g.crossOriginIsolated)),
          kv('Requests to other sites this session', g.violations ? `${F.count(g.violations)} blocked` : 'None', !g.violations)));
      }
      const exp = h('button', { type: 'button', class: 'btn', 'data-cap': 'exportIndex', onclick: async (ev) => {
        ev.currentTarget.disabled = true;
        try {
          const r = await engine.exportIndex();
          if (r && r.path) pushToast(store, `Saved the index to ${shownPath(r.path)}`);
          else if (r && r.blobUrl) {
            const a = h('a', { href: r.blobUrl, download: r.name || 'sift-index.sqlite3', class: 'p12-offscreen' });
            put(document.body, a); a.click(); a.remove();
            setTimeout(() => { engine.releaseUrl(r.blobUrl).catch(() => {}); }, 15000);
          }
        } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
        ev.target.disabled = false;
      } }, 'Export full index');
      put(box, h('div', { class: 'row-actions' }, exp));
      applyCapabilities(box, caps);
    };

    const doExport = async () => {
      try {
        if (isMac) {
          const r = await engine.exportUserData({ save: true });
          pushToast(store, r && r.path ? `Saved to ${shownPath(r.path)}` : 'Exported.');
        } else {
          const doc = await engine.exportUserData();
          downloadBlob(doc, `Sift tags ${isoDay()}.sift.json`);
          try { localStorage.setItem('sift.lastExportAt', String(Math.round(Date.now() / 1000))); } catch { /* storage blocked */ }
          flash('Exported. Keep the file somewhere safe.', 'ok');
        }
      } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
    };

    const doWipe = async () => {
      const body = isMac
        ? ['This deletes Sift’s index, thumbnails, logs, tags, saved searches, undo history and downloaded helpers. Your files are not touched. Sift quits when it is done.',
          winApp ? 'To remove the program as well, use Windows Settings, Apps, Installed apps.' : 'macOS keeps its own Quick Look thumbnail cache, which Sift does not clear.']
        : ['This deletes everything Sift stored in this browser: the index, thumbnails, tags, saved searches, undo history and downloaded helpers. Your folders and their _Sift Trash are not touched. Sift reloads when it is done.',
          caps.siftTrash ? h('p', null, 'To delete files waiting in Sift Trash first, use ', h('button', { type: 'button', class: 'link-btn', onclick: () => { frame.box.querySelector('.confirm-layer') && frame.box.querySelector('.confirm-layer').remove(); show('history'); } }, 'History → Empty Sift Trash'), '.') : null];
      const yes = await confirmDialog({ title: 'Delete all Sift data?', body: body.filter(Boolean), typed: 'DELETE', confirmLabel: 'Delete everything' });
      if (!yes) return;
      try { await engine.wipeAll('DELETE'); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
    };

    // ----------------------------------------------------------- History
    const renderHistory = () => {
      const list = h('ul', { class: 'batch-list card cont set-card' }, h('li', { class: 'muted' }, 'Loading…'));
      const load = async () => {
        try {
          const batches = await engine.listBatches({ limit: 50 });
          if (!alive) return;
          dom.clear(list);
          if (!batches.length) put(list, h('li', { class: 'muted' }, `No changes yet. Renames, moves and trash show up here for ${settings()['history.keepDays'] || 90} days.`));
          for (const b of batches) {
            const c = b.counts || {};
            put(list, h('li', { class: ['batch-row', `is-${b.state}`] },
              h('div', { class: 'batch-main' }, h('p', { class: 'batch-title' }, b.title || b.op),
                h('p', { class: 'batch-facts' }, [F.relDate(b.appliedAt || b.createdAt, Date.now() / 1000), BATCH_STATE[b.state] || b.state,
                  c.total != null ? plural(c.total, 'file') : null, c.skipped ? `${c.skipped} left alone` : null, c.failed ? `${c.failed} failed` : null, b.undoneBy ? 'undone' : null].filter(Boolean).join(' · '))),
              b.canUndo ? h('button', { type: 'button', class: 'btn', 'data-cap': 'organize', onclick: () => previewUndo(ctx, b.id) }, b.op === 'undo' ? 'Redo' : 'Undo') : null));
          }
          applyCapabilities(list, caps);
        } catch (e) { if (alive && !quiet(e)) { dom.clear(list); put(list, h('li', { class: 'is-error' }, errorText(e))); } }
      };
      load();
      cleanups.push(store.on('batch', (b) => { if (section === 'history' && b && ['done', 'partial', 'failed', 'undone'].includes(b.state)) load(); }));
      const out = [group(null, h('p', { class: 'section-lede' }, `Renames, moves and trash from the last ${settings()['history.keepDays'] || 90} days. Undo shows a preview first.`), list)];
      if (caps.siftTrash) {
        const roots = (store.get('roots') || []).filter((r) => r.kind === 'handle');
        out.push(group('Sift Trash', h('p', { class: 'section-lede' }, 'In the browser, trashed files go to a “_Sift Trash” folder inside the folder you added. Emptying it deletes them for good.'),
          h('ul', { class: 'trash-roots card cont set-card' }, roots.length ? roots.map((r) => h('li', { class: 'trash-root' }, h('bdi', null, r.name),
            h('button', { type: 'button', class: 'btn danger-ghost', onclick: async () => {
              const yes = await confirmDialog({ title: `Empty Sift Trash in ${r.name}?`, body: ['The files in its _Sift Trash folder are deleted for good. Undo is no longer possible for those changes.'], typed: 'EMPTY', confirmLabel: 'Empty Sift Trash' });
              if (!yes) return;
              try { const res = await engine.emptySiftTrash(r.id); pushToast(store, `Deleted ${plural(res.removed || 0, 'file')} (${F.bytes(res.bytes || 0)}) from Sift Trash.`); load(); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
            } }, 'Empty Sift Trash'))) : h('li', { class: 'muted' }, 'No folders with Sift Trash.'))));
      }
      return out;
    };

    // ----------------------------------------------------------- About
    /** "Install app": only while the browser offers it, or a word that Sift runs as an app already. */
    const fillInstall = (slot) => {
      const paint = () => {
        dom.clear(slot);
        if (install.installed()) { put(slot, group('Installed app', h('p', { class: 'section-lede' }, `Sift runs in its own window. Remove it like any other app${isWindows ? ' in Windows Settings' : ''}; your files stay where they are.`))); return; }
        if (!install.available()) return;
        put(slot, group('Install app', h('p', { class: 'section-lede' }, `Gives Sift its own window${isWindows ? ' and a place in the Start menu' : ''}. It is the same app, with the same folders and tags.`),
          h('div', { class: 'row-actions' }, h('button', { type: 'button', class: 'btn', 'data-act': 'install', onclick: () => install.install() }, 'Install Sift'))));
      };
      paint();
      cleanups.push(install.onChange(paint));
    };
    const renderAbout = () => {
      const info = engine.info || {};
      const out = [group(null, h('div', { class: 'about-hero' }, h('img', { class: 'about-mark app-mark cont', src: MARK_URL, alt: '', width: '64', height: '64', draggable: 'false' }),
        h('div', null, h('p', { class: 'about-name' }, 'Sift'), h('p', { class: 'muted' }, `Version ${info.version || '?'}${info.commit ? ` · ${String(info.commit).slice(0, 12)}` : ''} · ${winApp ? 'Windows app' : isMac ? 'Mac app' : 'browser app'}`))))];
      if (winApp) {
        out.push(group('Updates', h('p', { class: 'section-lede' }, 'Sift never updates itself. To update, run the installer of a newer version; your folders and tags stay.')));
      } else if (isMac) {
        const copy = h('button', { type: 'button', class: 'btn btn-sm', onclick: async (ev) => { ev.currentTarget.textContent = (await copyText(INSTALL_CMD)) ? 'Copied' : 'Copy'; } }, 'Copy');
        out.push(group('Updates', h('p', { class: 'section-lede' }, 'Sift never updates itself. To update, run the install command again in Terminal:'),
          h('div', { class: 'cmd-box' }, h('code', null, INSTALL_CMD), copy)));
      } else {
        out.push(h('div', { class: 'install-slot' }));
        fillInstall(out[out.length - 1]);
        if (!isWindows) out.push(group('The Mac app', h('p', { class: 'section-lede' }, 'For whole-Mac search, live folders, 14 OCR languages and 200k+ files. ', h('a', { class: 'link', href: '../#mac' }, 'Get the Mac app →'))));
      }
      out.push(group('Licences', h('p', { class: 'section-lede' }, 'Sift is open source under the MIT licence. It is built on:'),
        h('ul', { class: 'licence-list card cont set-card' }, THIRD_PARTY.map(([n, l]) => h('li', null, h('span', null, n), h('span', { class: 'muted' }, l)))),
        h('p', { class: 'muted' }, 'Full licence texts are in the LICENSES folder of the source.')));
      out.push(group(null, h('button', { type: 'button', class: 'link-btn', onclick: () => store.set({ sheet: 'shortcuts', sheetArgs: {} }) }, 'Keyboard shortcuts')));
      return out;
    };

    const RENDER = { sources: renderSources, search: renderSearch, tags: renderTags, helpers: renderHelpers, reading: renderReading, opening: renderOpening, privacy: renderPrivacy, history: renderHistory, about: renderAbout };
    const tabs = {};
    for (const [key, label, icon] of sections) {
      const t = h('button', { type: 'button', role: 'tab', class: 'settings-tab', id: `settings-tab-${key}`, 'aria-selected': 'false', 'data-section': key, tabindex: '-1' }, dom.icon(icon), h('span', null, label));
      t.addEventListener('click', () => show(key));
      t.addEventListener('keydown', (ev) => {
        const i = sections.findIndex(([k]) => k === key);
        const n = sections.length;
        const next = { ArrowDown: sections[(i + 1) % n][0], ArrowRight: sections[(i + 1) % n][0], ArrowUp: sections[(i + n - 1) % n][0], ArrowLeft: sections[(i + n - 1) % n][0], Home: sections[0][0], End: sections[n - 1][0] }[ev.key];
        if (next) { ev.preventDefault(); show(next); tabs[next].focus(); }
      });
      tabs[key] = t;
      nav.append(t);
    }
    let sectionCleanups = [];
    function show(key, { keep = false } = {}) {
      section = key;
      for (const [k, t] of Object.entries(tabs)) { const on = k === key; t.setAttribute('aria-selected', String(on)); t.tabIndex = on ? 0 : -1; }
      panel.setAttribute('aria-labelledby', `settings-tab-${key}`);
      // re-rendering a live section keeps scroll position, open disclosures and the focused control
      const top = panel.scrollTop;
      const a = document.activeElement;
      const focusKey = keep && a && panel.contains(a) && a.dataset ? a.dataset.focusKey : null;
      const open = keep ? [...panel.querySelectorAll('details[open][data-focus-key]')].map((d) => d.dataset.focusKey) : [];
      sectionCleanups.forEach((f) => f());
      sectionCleanups = [];
      cleanups.length = 0;
      dom.clear(panel);
      put(panel, h('h2', { class: 'panel-title' }, SECTIONS.find(([k]) => k === key)[1]), ...RENDER[key]().filter(Boolean));
      applyCapabilities(panel, caps);
      sectionCleanups.push(...cleanups.splice(0));
      if (!keep) return;
      for (const k of open) { const d = panel.querySelector(`details[data-focus-key="${CSS.escape(k)}"]`); if (d) d.open = true; }
      panel.scrollTop = top;
      if (focusKey) { const el = panel.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`); if (el) el.focus({ preventScroll: true }); }
    }
    show(section);
    if (tabs[section].scrollIntoView) requestAnimationFrame(() => tabs[section].scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    // live sections (a re-render waits while a confirmation is open)
    let pending = null;
    const refresh = (key) => {
      if (section !== key) return;
      if (frame.box.querySelector('.confirm-layer')) { pending = key; return; }
      show(key, { keep: true });
    };
    const onConfirmClosed = () => { if (pending) { const k = pending; pending = null; refresh(k); } };
    frame.box.addEventListener('p12-confirm-closed', onConfirmClosed);
    const offRoots = store.on('roots', () => refresh('sources'));
    const offSettings = store.on('settings', () => refresh('reading'));
    const offStorage = store.on('storage', () => refresh('privacy'));
    const offInfo = store.on('info', () => {
      const had = Boolean(caps.semanticSearch);
      caps = liveCaps(ctx);
      applyCapabilities(panel, caps);
      if (Boolean(caps.semanticSearch) !== had) refresh('search');      // the meaning helper was installed or removed
    });
    return { frame, cleanup: () => { alive = false; sectionCleanups.forEach((f) => f()); offRoots(); offSettings(); offStorage(); offInfo(); } };
  });

  const offKey = keys.register('Mod+,', () => { store.set({ popover: null }); store.set({ sheet: 'settings', sheetArgs: {} }); return true; }, { scope: 'global', label: 'Settings', owner: 'P12' });
  return () => { offSheet(); offKey(); dom.clear(root); };
}
