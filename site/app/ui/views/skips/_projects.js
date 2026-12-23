// The projects of the user's code folders, for searching code across repositories (docs/progress/V2-W4-SKIPS-UI.md).
// Owner: W4-SKIPS-UI. There is no project column in the index: a project is searched by its folder, in:<root>/<folder>.
// The list comes from store `skips` (rootSkipSummary of every folder, kept by ../skips.js). views/chips.js shows
// projectMenu() behind its "Project" button, views/suggest.js offers projects while typing.
import { composeQ } from '../preview/_query.js';
import { shownPath } from '../../words.js';

const COUNTED = 24;                // projects a search is counted in, biggest first
const AT_ONCE = 6;
const FIND_FROM = 9;               // this many projects get a "Find a project" field
const ROWS = 60;

/** Project kinds (core/projects.js) in words; the others show as "Code project". */
const KIND_TEXT = { node: 'JavaScript', deno: 'Deno', python: 'Python', rust: 'Rust', go: 'Go', maven: 'Java', eclipse: 'Java', gradle: 'Gradle', sbt: 'Scala',
  clojure: 'Clojure', xcode: 'Xcode', cocoapods: 'Xcode', carthage: 'Xcode', swift: 'Swift', unity: 'Unity', unreal: 'Unreal', godot: 'Godot', ruby: 'Ruby',
  php: 'PHP', elixir: 'Elixir', erlang: 'Erlang', cmake: 'CMake', meson: 'Meson', make: 'Make', dart: 'Dart', haskell: 'Haskell', zig: 'Zig',
  terraform: 'Terraform', elm: 'Elm', hugo: 'Hugo', dotnet: '.NET', julia: 'Julia', r: 'R', bazel: 'Bazel', nix: 'Nix', git: 'Git' };
export const kindText = (k) => KIND_TEXT[k] || 'Code project';

/** The filter for one project: its folder in this root ('' = the root itself). */
export function projectQuery(rootName, rel) {
  const p = (rel ? `${rootName}/${rel}` : rootName).replace(/"/g, '');
  return /^[\p{L}\p{N}._\-/]+$/u.test(p) ? `in:${p}` : `in:"${p}"`;
}

const norm = (raw) => String(raw || '').replace(/"/g, '').toLowerCase();
const fold = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * Every project with files, biggest first: [{raw, name, where, kind, branch, files, nested}]. `where` = its folder, to tell
 * two of the same name apart; `nested` = a package inside another project (offered only when looked for by name).
 * @param {object[]} roots  @param {Object<number, object>} skips rootId -> SkipSummary
 */
export function projectsOf(roots, skips) {
  const list = (roots || []).filter((r) => r && r.state !== 'removed');
  const out = new Map();
  for (const r of list) {
    const s = skips && skips[r.id];
    const twin = r.path && list.some((x) => x !== r && x.name === r.name);        // two added folders of one name: by path
    for (const p of (s && s.projects) || []) {
      if (!p.files) continue;
      const raw = projectQuery(twin ? shownPath(r.path) : r.name, p.root);
      if (!out.has(norm(raw))) out.set(norm(raw), { raw, name: p.name || p.root || r.name, where: p.root ? `${r.name}/${p.root}` : r.name, kind: p.kind, branch: p.branch || null, files: p.files, nested: p.parent != null });
    }
  }
  return [...out.values()].sort((a, b) => b.files - a.files || (a.name < b.name ? -1 : 1));
}

/** True when a pill of the search field is the filter of one of these projects. */
export function isProjectPill(pill, projects) {
  const raw = norm(pill && pill.raw);
  return raw.startsWith('in:') && projects.some((p) => norm(p.raw) === raw);
}

/** The projects a typed name means: all top-level ones without a name, else every match, whole names and beginnings first. */
export function findProjects(projects, text) {
  const want = fold(text).trim();
  if (!want) return projects.filter((p) => !p.nested);
  const rank = (p) => { const n = fold(p.name); return n === want ? 0 : n.startsWith(want) ? 1 : n.includes(want) ? 2 : fold(p.where).includes(want) ? 3 : -1; };
  return projects.map((p) => [rank(p), p]).filter(([k]) => k >= 0).sort((a, b) => a[0] - b[0]).map(([, p]) => p);
}

/**
 * The menu behind "Project". With a search it says how many matches each project has and leaves out those without one.
 * @param {object} ctx
 * @param {{projects:object[], pills:object[], text:string, isOn:(raw:string)=>boolean, choose:(o:{raw,label}, on:boolean)=>void,
 *   moved:()=>void}} o  pills = the filters besides the project; moved() places the menu again after its size changed
 */
export function projectMenu(ctx, { projects, pills, text, isOn, choose, moved }) {
  const { dom, engine, fmt } = ctx;
  const { h, icon } = dom;
  const q = composeQ(pills, text).trim();
  const counts = new Map();
  let counting = Boolean(q);
  const list = h('div', { class: 'pm-list', role: 'group' });
  const find = projects.length >= FIND_FROM ? h('input', { type: 'text', class: 'field pm-find', placeholder: 'Find a project', 'aria-label': 'Find a project', spellcheck: 'false', autocomplete: 'off' }) : null;
  const el = h('div', { class: 'menu p11-pop fb-menu pm', role: 'menu', 'aria-label': 'Project' }, find, list);

  const item = (p) => {
    const on = isOn(p.raw);
    const twin = projects.some((x) => x !== p && x.name === p.name);
    const n = q ? counts.get(p.raw) : p.files;
    return h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(on), tabindex: '-1', class: ['menu-item', 'fb-item', on && 'on'], 'data-raw': p.raw, title: p.where,
      onclick: () => choose({ raw: p.raw, label: p.name }, on) },
    h('span', { class: 'fb-check', 'aria-hidden': 'true' }, on ? icon('check') : null), h('span', { class: 'fb-name' }, p.name),
    h('span', { class: 'pm-kind' }, twin ? p.where : kindText(p.kind)), n === undefined ? null : h('span', { class: 'menu-key' }, fmt.count(n)));
  };
  const draw = () => {
    const at = list.contains(document.activeElement) ? document.activeElement.dataset.raw : null;
    const typed = find ? find.value : '';
    let rows = findProjects(projects, typed);
    if (q) {
      rows = rows.filter((p) => isOn(p.raw) || counts.get(p.raw) !== 0);
      if (!counting) rows = rows.filter((p) => isOn(p.raw) || typed.trim() || counts.has(p.raw)).sort((a, b) => (counts.get(b.raw) || 0) - (counts.get(a.raw) || 0));
    }
    dom.clear(list);
    list.append(...(rows.length ? rows.slice(0, ROWS).map(item) : [h('p', { class: 'muted fb-none' }, typed.trim() ? 'No project with that name.' : 'No project has a match.')]));
    if (at) ([...list.children].find((b) => b.dataset.raw === at) || list.querySelector('.fb-item') || el).focus({ preventScroll: true });
    if (el.isConnected) moved();
  };
  if (find) {
    find.addEventListener('input', draw);
    find.addEventListener('keydown', (ev) => {
      const first = list.querySelector('.fb-item');
      if (!first || (ev.key !== 'ArrowDown' && ev.key !== 'Enter')) return;
      ev.preventDefault(); ev.stopPropagation();
      if (ev.key === 'Enter') first.click(); else first.focus();
    });
  }
  draw();
  if (q) {
    // one short search for each project: which repositories have this?
    const todo = projects.filter((p) => !p.nested || isOn(p.raw)).slice(0, COUNTED);
    const worker = async (lane) => {
      for (let p = todo.shift(); p; p = todo.shift()) {
        try {
          const r = await engine.search(`${p.raw} ${q}`, { mode: 'submit', sort: 'newest', offset: 0, limit: 1, noCorrect: true, channel: `filterbar-project-${lane}` });
          counts.set(p.raw, r.tier === 'closest' ? 0 : r.total);
        } catch { /* listed without a number */ }
      }
    };
    setTimeout(() => {
      if (!el.isConnected) return;
      Promise.all(Array.from({ length: AT_ONCE }, (_, i) => worker(i))).then(() => { counting = false; if (el.isConnected) draw(); });
    }, 0);
  }
  return el;
}
