// View 'folders' (docs/progress/CODEFOLDERS-UI.md): the sheet about one of the user's folders, opened from the banner,
// Settings and Activity with store.set({sheet:'folders', sheetArgs:{rootId, back?}}). It shows one of two things:
//   - the question before a very large folder is indexed (Root.attention 'large_folder'): what is in it, by top-level
//     folder, with a checkbox each; unticking one skips it. Nothing is read before the answer;
//   - what the last scan skipped and why, with Include / Skip next to each folder, the code projects in it (each opens a
//     search in that project), and, when ignore files would empty much of the index, that question ('many_ignored').
// The words about a folder's questions and its skipped files live here too: banners.js, settings.js and activity.js use them.
import { put, bind, sheetFrame, bindSheet, fx, plural, pushToast, errorText, quiet, runQuery, toggle } from './toasts.js';
import { THE_BIN } from '../words.js';

export const KEYS = [];

const ROWS_SHOWN = 200;            // of a long list; "Show all" for the rest
const COUNT_MS = 1000;             // one step of counting the files in skipped folders
const PAUSE_MS = 400;

/** Why something is skipped: [title, one line about it]. */
export const REASON_TEXT = Object.freeze({
  deps: ['Installed packages', 'node_modules, Pods, .m2 and the like'],
  venv: ['Python environments', 'folders made by venv, uv or conda'],
  build: ['Build output', 'made by a build tool'],
  'build-ambiguous': ['Build folders', 'named like build output, inside a code project'],
  gitignore: ['Listed in .gitignore', 'the project says these are not part of it'],
  'git-exclude': ['Listed in .git/info/exclude', 'left out of git on this computer'],
  ignorefile: ['Listed in .ignore', 'left out by an .ignore file'],
  siftignore: ['Listed in .siftignore', 'you told Sift to leave these out'],
  excluded: ['Folders you skip', 'chosen here or in Settings'],
  cache: ['Caches', 'can be made again at any time'],
  vcs: ['Version control data', '.git and similar'],
  get system() { return ['System folders', `${THE_BIN} and the system’s own files`]; },
  'bundle-inner': ['Inside apps and packages', 'shown as one item'],
  junk: ['Leftover files', '.DS_Store, compiled Python and the like'],
});
/** Project kinds (core/projects.js) in words; the others show as "Code project". */
const KIND_TEXT = { node: 'JavaScript', deno: 'Deno', python: 'Python', rust: 'Rust', go: 'Go', maven: 'Java', eclipse: 'Java', gradle: 'Gradle', sbt: 'Scala',
  clojure: 'Clojure', xcode: 'Xcode', cocoapods: 'Xcode', carthage: 'Xcode', swift: 'Swift', unity: 'Unity', unreal: 'Unreal', godot: 'Godot', ruby: 'Ruby',
  php: 'PHP', elixir: 'Elixir', erlang: 'Erlang', cmake: 'CMake', meson: 'Meson', make: 'Make', dart: 'Dart', haskell: 'Haskell', zig: 'Zig',
  terraform: 'Terraform', elm: 'Elm', hugo: 'Hugo', dotnet: '.NET', julia: 'Julia', r: 'R', bazel: 'Bazel', nix: 'Nix', git: 'Git' };
const kindText = (k) => KIND_TEXT[k] || 'Code project';

export function questionOf(r) {
  const why = r && r.state === 'needs_attention' && r.attention ? r.attention.reason : null;
  return why === 'large_folder' || why === 'many_ignored' ? why : null;
}

/** Root state wording while one of these questions is open, else null. */
export function questionStateText(r) {
  const q = questionOf(r);
  return q === 'large_folder' ? 'Large folder: waiting for your OK' : q ? 'Waiting for your answer' : null;
}

/** "Skipped 81,006 files in 412 folders" (null: nothing was skipped). s = Root.skipped (contract SkipCounts). */
export function skipText(s) {
  if (!s || !(s.files || s.folders)) return null;
  const folders = plural(s.folders, 'folder');
  if (!s.folders) return `Skipped ${plural(s.files, 'file')}`;
  if (!s.files) return `Skipped ${folders}`;
  return `Skipped ${s.uncounted ? 'at least ' : ''}${plural(s.files, 'file')} in ${folders}`;
}

/** The query for one project: its folder in this root. */
export function projectQuery(rootName, rel) {
  const p = (rel ? `${rootName}/${rel}` : rootName).replace(/"/g, '');
  return /^[\p{L}\p{N}._\-/]+$/u.test(p) ? `in:${p}` : `in:"${p}"`;
}

/** The banner for an open question. call(method, ...args) -> function to run. */
export function questionBanner(r, { store, call }) {
  const review = () => store.set({ popover: null, sheet: 'folders', sheetArgs: { rootId: r.id } });
  const n = (r.attention && r.attention.files) || 0;
  if (questionOf(r) === 'large_folder') {
    return { id: `large:${r.id}`, level: 'info', icon: 'folder', order: 9,
      text: [{ b: r.name }, ` is a large folder: ${plural(n, 'file')} to add. Nothing in it has been read yet.`],
      actions: [{ label: 'Review', primary: true, run: review }, { label: 'Index everything', run: call('rescan', r.id, { acceptLarge: true }) }] };
  }
  return { id: `ignored:${r.id}`, level: 'info', icon: 'folder', order: 9,
    text: [`Files that .gitignore lists are now left out of search. In `, { b: r.name }, `, that is ${plural(n, 'file')} you can find today. Nothing was removed yet, and your files stay where they are.`],
    actions: [{ label: 'Leave them out', primary: true, run: call('rescan', r.id, { acceptMissing: true }) },
      { label: 'Keep them', run: call('setRootSettings', r.id, { respectGitignore: false }) }] };
}

export function mount(ctx) {
  bind(ctx);
  const { dom, store, engine } = ctx;
  const h = dom.h;
  const root = dom.slot('folders');
  if (!root) return () => {};
  dom.clear(root);
  const F = fx(ctx.fmt);

  return bindSheet(ctx, 'folders', root, (args) => {
    const id = Number(args.rootId);
    const now = () => (store.get('roots') || []).find((r) => r.id === id) || null;
    const first = now();
    if (!first) { setTimeout(() => store.set({ sheet: null }), 0); return null; }
    let alive = true;
    const leave = () => { if (args.back) store.set({ sheet: args.back.sheet, sheetArgs: args.back.args || {} }); else store.set({ sheet: null }); };
    const frame = sheetFrame(ctx, { name: 'folders', title: first.name, size: 'lg', className: 'folders-sheet', onDismiss: leave });
    const box = h('div', { class: 'folders-body' });
    const status = h('p', { class: 'sheet-status', role: 'status' });
    put(frame.body, box, status);
    const say = (t, kind) => { status.textContent = t || ''; status.className = 'sheet-status' + (kind ? ` is-${kind}` : ''); };
    /** Run an engine call; -> true when it worked. */
    const act = async (method, ...a) => {
      try { await engine[method](...a); return true; } catch (e) { if (alive && !quiet(e)) say(errorText(e), 'error'); return false; }
    };
    /** Draw again without losing the place: scroll position and focus stay. */
    const redraw = (fn) => {
      const top = frame.body.scrollTop;
      const f = document.activeElement;
      const key = f && box.contains(f) ? f.dataset.focusKey : null;
      dom.clear(box);
      fn();
      frame.body.scrollTop = top;
      if (key) { const el = [...box.querySelectorAll('[data-focus-key]')].find((x) => x.dataset.focusKey === key && !x.disabled); (el || frame.box).focus({ preventScroll: true }); }
    };
    const more = (list, all, row, showAll) => [list.map(row),
      all > list.length ? h('li', { class: 'folders-more' }, h('button', { type: 'button', class: 'link-btn', 'data-focus-key': 'more', onclick: showAll }, `Show all ${F.count(all)}`)) : null];

    // ----------------------------------------------------------- the question before a large folder is indexed
    const off = new Set();                       // unticked top-level folders
    const drawLarge = (p) => {
      frame.setTitle(`${first.name} is a large folder`);
      let all = false;
      const total = () => p.files - p.folders.reduce((n, f) => n + (off.has(f.rel) ? f.files : 0), 0);
      const sum = h('p', { class: 'folders-total', role: 'status' });
      const go = h('button', { type: 'button', class: 'btn primary', 'data-autofocus': '' });
      const room = h('p', { class: 'folders-note is-warn' });
      const say2 = () => {
        const n = total();
        go.textContent = off.size ? `Index ${plural(n, 'file')}` : 'Index everything';
        go.disabled = n === 0;
        sum.textContent = off.size ? `${plural(n, 'file')} of ${F.count(p.files)}` : plural(n, 'file');
        room.hidden = !(p.maxFiles != null && n > p.maxFiles);
        room.textContent = room.hidden ? '' : `Sift in this browser has room for ${plural(p.maxFiles, 'more file')}. Untick some folders, or use the Mac app: what does not fit is left out.`;
      };
      go.addEventListener('click', async () => {
        go.disabled = true;
        const r = now();
        const old = (r && r.settings && r.settings.exclude) || [];
        const add = p.folders.filter((f) => off.has(f.rel)).map((f) => f.exclude);
        const ok = add.length ? await act('setRootSettings', id, { exclude: [...new Set([...old, ...add])], acceptLarge: true }) : await act('rescan', id, { acceptLarge: true });
        if (!ok) { say2(); return; }
        pushToast(store, `Sift is adding ${first.name}. You can search while it reads.`);
        if (alive) leave();
      });
      const draw = () => {
        const list = all ? p.folders : p.folders.slice(0, ROWS_SHOWN);
        const row = (f) => {
          const c = h('input', { type: 'checkbox', 'data-focus-key': `t:${f.rel}`, onchange: () => { if (c.checked) off.delete(f.rel); else off.add(f.rel); say2(); } });
          c.checked = !off.has(f.rel);
          return h('li', null, h('label', { class: 'folders-row is-check' }, c, h('span', { class: 'folders-name' }, h('bdi', null, f.name), f.kind ? h('span', { class: 'folders-kind' }, kindText(f.kind)) : null),
            h('span', { class: 'folders-why' }, f.skippedFolders ? `${plural(f.skippedFolders, 'folder')} inside skipped` : ''), h('span', { class: 'folders-count' }, plural(f.files, 'file'))));
        };
        const every = (on) => { off.clear(); if (!on) for (const f of p.folders) off.add(f.rel); redraw(draw); };
        const skipped = skipText(p.skipped);
        put(box, h('p', { class: 'sheet-lede' }, 'Nothing in it has been read yet. Untick what you never search for; you can change this later in Settings.'),
          room,
          h('div', { class: 'folders-head' }, sum, h('button', { type: 'button', class: 'link-btn', 'data-focus-key': 'all', onclick: () => every(true) }, 'Tick all'),
            h('button', { type: 'button', class: 'link-btn', 'data-focus-key': 'none', onclick: () => every(false) }, 'Untick all')),
          h('ul', { class: 'folders-list', 'aria-label': `Folders in ${first.name}` }, more(list, p.folders.length, row, () => { all = true; redraw(draw); }),
            p.looseFiles ? h('li', { class: 'folders-row' }, h('span', { class: 'folders-name muted' }, 'Files directly in this folder'), h('span'), h('span', { class: 'folders-count' }, plural(p.looseFiles, 'file'))) : null),
          skipped ? h('p', { class: 'folders-note' }, `${skipped} already: packages, build output and what .gitignore lists. `, h('button', { type: 'button', class: 'link-btn', 'data-focus-key': 'skipped', onclick: () => { mode = 'review'; load(); } }, 'See what is skipped')) : null);
        say2();
      };
      redraw(draw);
      dom.clear(frame.foot);
      put(frame.foot, h('p', { class: 'sheet-footnote' }, 'Reading happens in the background, a few files at a time.'),
        h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn', onclick: leave }, 'Not now'), go));
      if (!box.contains(document.activeElement)) go.focus({ preventScroll: true });
    };

    // ----------------------------------------------------------- what is skipped and why
    const done = new Map();                      // row key -> what the user just did with it (until the next scan ends)
    const openLists = new Set();
    const drawReview = (s) => {
      const r = now() || first;
      const cfg = r.settings || {};
      frame.setTitle(`What Sift skips in ${r.name}`);
      const counting = s.skipped.uncounted > 0 && s.canCount !== false;
      const section = (title, hint, ...kids) => h('section', { class: 'folders-section' }, h('h2', { class: 'section-title' }, title), hint ? h('p', { class: 'folders-hint' }, hint) : null, ...kids);
      const change = async (key, word, patch) => { if (await act('setRootSettings', id, patch)) { done.set(key, word); if (alive) redraw(() => drawReview(s)); } };
      const button = (key, label, name, patch) => (done.has(key) ? h('span', { class: 'folders-done' }, dom.icon('check'), done.get(key))
        : h('button', { type: 'button', class: 'btn btn-sm', 'data-focus-key': key, 'aria-label': `${label} ${name}`, onclick: () => change(key, label === 'Skip' ? 'Skipped' : 'Included', patch()) }, label));
      const lists = (key, all, row) => {
        const list = openLists.has(key) ? all : all.slice(0, 12);
        return h('ul', { class: 'folders-list' }, more(list, all.length, row, () => { openLists.add(key); redraw(() => drawReview(s)); }));
      };

      const line = skipText(s.skipped);
      put(box, h('p', { class: 'folders-lede', role: 'status' }, line ? `${line}.` : 'Nothing is skipped here.', ` ${plural(s.included.files, 'file')} can be found.`,
        counting ? h('span', { class: 'muted' }, ' Counting…') : null));
      if (questionOf(r) === 'many_ignored') {
        const b = questionBanner(r, { store, call: (...a) => () => act(...a) });
        put(box, h('div', { class: 'folders-ask', role: 'group' }, h('p', null, b.text.map((t) => (typeof t === 'string' ? t : h('strong', null, t.b)))),
          h('div', { class: 'sheet-actions' }, b.actions.map((a) => h('button', { type: 'button', class: ['btn', a.primary && 'primary'], 'data-focus-key': a.label, onclick: a.run }, a.label)))));
      }
      put(box, toggle(h, { id: `folders-git-${id}`, label: 'Leave out what .gitignore lists', hint: 'Off: only packages, build output and the folders you skip are left out. A .siftignore file always counts.',
        checked: cfg.respectGitignore !== false, onchange: (on) => act('setRootSettings', id, { respectGitignore: on }) }));

      if (s.byReason.length) {
        put(box, section('Why', null, h('ul', { class: 'folders-reasons' }, s.byReason.map((x) => {
          const [name, hint] = REASON_TEXT[x.reason] || [x.reason, ''];
          const n = x.files || !x.folders ? `${x.uncounted ? 'at least ' : ''}${plural(x.files, 'file')}` : plural(x.folders, 'folder');
          return h('li', { class: 'folders-reason' }, h('span', { class: 'folders-name' }, name, h('span', { class: 'folders-why' }, hint)), h('span', { class: 'folders-count' }, n));
        }))));
      }
      const skippedRow = (x) => {
        const key = `s:${x.rel}:${x.direct ? 1 : 0}:${x.reason}`;
        const name = x.rel || r.name;
        const mine = x.reason === 'excluded' && !x.direct ? (cfg.exclude || []).filter((g) => g === x.rel || g === `${x.rel}/**`) : [];
        const why = x.pattern ? `“${x.pattern}” in ${x.source}` : (REASON_TEXT[x.reason] || [x.reason])[0];
        return h('li', { class: 'folders-row', 'data-rel': x.rel }, h('span', { class: 'folders-name' }, h('bdi', null, name), x.direct ? h('span', { class: 'folders-kind' }, 'single files') : null, h('span', { class: 'folders-why' }, why)),
          h('span', { class: 'folders-count' }, x.files == null ? '' : plural(x.files, 'file')),
          x.include ? button(key, 'Include', name, () => ({ include: [...new Set([...((now() || r).settings.include || []), x.include])] }))
            : mine.length || done.has(key) ? button(key, 'Include', name, () => ({ exclude: ((now() || r).settings.exclude || []).filter((g) => !mine.includes(g)) })) : h('span'));
      };
      if (s.topSkipped.length) put(box, section('Skipped', 'Something you do search for? Include it.', lists('skipped', s.topSkipped, skippedRow)));
      if (s.topIncluded.length) {
        put(box, section('Biggest folders you can search', 'Never search in one? Skip it.', lists('kept', s.topIncluded, (x) => h('li', { class: 'folders-row', 'data-rel': x.rel },
          h('span', { class: 'folders-name' }, h('bdi', null, x.rel)), h('span', { class: 'folders-count' }, plural(x.files, 'file')),
          button(`k:${x.rel}`, 'Skip', x.rel, () => ({ exclude: [...new Set([...((now() || r).settings.exclude || []), x.exclude])] }))))));
      }
      if (s.projects.length) {
        put(box, section('Projects', 'Open one to search only in it.', lists('projects', s.projects, (p) => h('li', null, h('button', { type: 'button', class: 'folders-row folders-project', 'data-focus-key': `p:${p.root}`,
          onclick: () => runQuery(store, `${projectQuery(r.name, p.root)} `) },
        dom.icon('code'), h('span', { class: 'folders-name' }, h('bdi', null, p.name), p.branch ? h('span', { class: 'folders-kind' }, p.branch) : null, p.root && p.root !== p.name ? h('span', { class: 'folders-why' }, h('bdi', null, p.root)) : null),
        h('span', { class: 'folders-why' }, kindText(p.kind)), h('span', { class: 'folders-count' }, plural(p.files, 'file')))))));
      }
      if (!frame.foot.firstChild || frame.foot.dataset.mode !== 'review') {
        dom.clear(frame.foot);
        frame.foot.dataset.mode = 'review';
        put(frame.foot, h('p', { class: 'sheet-footnote' }, 'Skipping only leaves files out of search. Your files are never touched.'),
          h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn primary', onclick: () => { if (questionOf(now()) === 'large_folder') { mode = null; load(); } else leave(); } }, questionOf(r) === 'large_folder' ? 'Back' : 'Done')));
      }
    };

    // ----------------------------------------------------------- loading
    let mode = null;                             // 'review' = asked for while the large-folder question is open
    let run = 0;
    const signature = (r) => (r ? `${questionOf(r)}|${r.state === 'scanning' ? 'scanning' : r.lastScanAt}` : '');
    let seen = signature(first);
    const load = async () => {
      const mine = ++run;
      const live = () => alive && mine === run;
      try {
        if (questionOf(now()) === 'large_folder' && mode !== 'review') {
          const p = await engine.scanPreview(id);
          if (live()) { delete frame.foot.dataset.mode; drawLarge(p); }
          return;
        }
        for (let ms = 0; ; ms = COUNT_MS) {
          const s = await engine.rootSkipSummary(id, { countMs: ms });
          if (!live()) return;
          redraw(() => drawReview(s));
          if (!s.skipped.uncounted || s.canCount === false) return;
          await new Promise((res) => { setTimeout(res, PAUSE_MS); });
          if (!live()) return;
        }
      } catch (e) { if (live() && !quiet(e)) say(errorText(e), 'error'); }
    };
    put(box, h('p', { class: 'muted' }, 'Looking…'));
    queueMicrotask(() => { if (alive) load(); });   // opening sets sheet and sheetArgs: the sheet is built twice, asked once
    const offRoots = store.on('roots', () => {
      const r = now();
      if (!r) { leave(); return; }
      const sig = signature(r);
      if (sig === seen) return;
      seen = sig;
      if (r.state === 'scanning') return;        // what the scan finds is shown when it ends
      done.clear();
      load();
    });
    return { frame, cleanup: () => { alive = false; run += 1; offRoots(); } };
  });
}
