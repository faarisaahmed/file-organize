// Preview: archives (docs/SPEC.md §3.6). Owner: P11.
// Member list from the extracted member names (one per line), matches first, at most 500 shown; a match click
// highlights its member.

import { stepper } from './doc.js';

const MAX_MEMBERS = 500;

/** Members [{name, start, end, hit, marks}] with matching members first (code-point offsets into the text). */
export function members(text, marks) {
  const out = [];
  let pos = 0;
  for (const line of String(text || '').split('\n')) {
    const len = Array.from(line).length;
    const start = pos;
    pos += len + 1;
    if (!line.trim()) continue;
    const rel = (marks || []).filter(([a, b]) => b > start && a < start + len).map(([a, b]) => [Math.max(a, start) - start, Math.min(b, start + len) - start]);
    out.push({ name: line, start, end: start + len, hit: rel.length > 0, marks: rel });
  }
  return [...out.filter((m) => m.hit), ...out.filter((m) => !m.hit)];
}

export async function render(api) {
  const { h, engine, file, fmt, dom, icon } = api;
  const slice = await engine.getText(file.id, { col: 'content', ...(api.q ? { q: api.q } : {}) });
  const all = members(slice.text, slice.marks);
  const el = h('div', { class: 'pv-kind-archive' });
  if (!all.length) { el.appendChild(h('p', { class: 'muted' }, 'Sift could not list what is inside this archive.')); return { el }; }
  const shown = all.slice(0, MAX_MEMBERS);
  const list = h('ul', { class: 'pv-members pv-scrollbox', 'aria-label': 'Files in this archive' });
  const els = shown.map((m) => {
    const name = h('span', { class: 'pv-member-name' });
    name.appendChild(dom.markedNodes(m.name, m.marks));
    const li = h('li', { class: ['pv-member', m.hit && 'hit'], 'data-start': String(m.start) }, icon(m.name.endsWith('/') ? 'folder' : 'doc'), name);
    list.appendChild(li);
    return li;
  });
  const hits = shown.filter((m) => m.hit).length;
  el.append(h('div', { class: 'pv-subhead' }, `${fmt.count(all.length)} ${all.length === 1 ? 'file' : 'files'} inside${hits ? ` · ${fmt.count(hits)} matching` : ''}`), list);
  if (all.length > MAX_MEMBERS) el.appendChild(h('p', { class: 'muted' }, `Showing ${fmt.count(MAX_MEMBERS)} of ${fmt.count(all.length)}.`));
  const hitEls = els.filter((_, i) => shown[i].hit);
  const st = stepper(hitEls, shown.filter((m) => m.hit).map((m) => m.start));
  return {
    el,
    step: (dir) => st.step(dir),
    jump(m) {
      const c = m.charStart ?? 0;
      const i = shown.findIndex((x) => c >= x.start && c <= x.end);
      if (i < 0) return false;
      els.forEach((x) => x.classList.remove('current'));
      els[i].classList.add('current');
      els[i].scrollIntoView({ block: 'nearest' });
      return true;
    },
  };
}
