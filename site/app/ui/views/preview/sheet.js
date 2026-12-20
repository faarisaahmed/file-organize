// Preview: spreadsheets (docs/SPEC.md §3.6). Owner: P11.
// Sheet names + matched rows as "Sheet1 · row text…" lines; clicking a row expands it with its neighbours.
// The extracted text is one line per row with tab-separated cells; a line without tabs that is followed by tabbed
// rows is read as a sheet name (SPEC-GAP: the extractors' sheet delimiter is not pinned; see docs/progress/P11.md).

import { reveal } from './doc.js';

/** Parse spreadsheet text into sheets [{name, rows:[{cells, line, start, end}]}] (code-point offsets). */
export function parseSheets(text) {
  const lines = String(text || '').split('\n');
  const sheets = [];
  let cur = null;
  let pos = 0;
  lines.forEach((line, i) => {
    const start = pos;
    const len = Array.from(line).length;
    pos += len + 1;
    const next = lines[i + 1] || '';
    if (!line.includes('\t') && line.trim() && (next.includes('\t') || !cur)) {
      cur = { name: line.trim(), rows: [] };
      sheets.push(cur);
      return;
    }
    if (!line.trim()) return;
    if (!cur) { cur = { name: 'Sheet1', rows: [] }; sheets.push(cur); }
    cur.rows.push({ cells: line.split('\t'), line: i + 1, start, end: start + len });
  });
  return sheets;
}

export async function render(api) {
  const { h, engine, file, fmt, dom } = api;
  const slice = await engine.getText(file.id, { col: 'content', ...(api.q ? { q: api.q } : {}) });
  const sheets = parseSheets(slice.text);
  const marks = slice.marks || [];
  const hitRow = (r) => marks.some(([a, b]) => b > r.start && a < r.end);
  const el = h('div', { class: 'pv-kind-sheet' });
  if (!sheets.length) {
    el.appendChild(h('p', { class: 'muted' }, 'No cells were found in this spreadsheet.'));
    return { el };
  }
  el.appendChild(h('div', { class: 'pv-sheets' }, sheets.map((s) => h('span', { class: 'chip static' }, s.name, h('span', { class: 'chip-count' }, fmt.count(s.rows.length))))));
  const matched = [];
  for (const s of sheets) for (const r of s.rows) if (hitRow(r)) matched.push({ s, r });
  const table = (rows) => h('table', { class: 'pv-table' }, h('tbody', null, rows.map((r) =>
    h('tr', { class: hitRow(r) ? 'hit' : null }, r.cells.slice(0, 12).map((c) => h('td', null, c))))));
  const rowEls = [];
  if (matched.length) {
    const list = h('div', { class: 'pv-sheetrows', role: 'list' });
    for (const { s, r } of matched.slice(0, 200)) {
      const rel = marks.filter(([a, b]) => b > r.start && a < r.end).map(([a, b]) => [Math.max(a, r.start) - r.start, Math.min(b, r.end) - r.start]);
      const txt = h('span', { class: 'pv-rowtext' });
      txt.appendChild(dom.markedNodes(r.cells.join('\t'), rel));
      const btn = h('button', { type: 'button', class: 'pv-sheetrow', role: 'listitem', 'aria-expanded': 'false', 'data-start': String(r.start) },
        h('span', { class: 'pv-sheetname' }, s.name), h('span', { class: 'sep', 'aria-hidden': 'true' }, '·'), txt);
      const more = h('div', { class: 'pv-rowmore', hidden: true });
      btn.addEventListener('click', () => {
        const open = btn.getAttribute('aria-expanded') !== 'true';
        btn.setAttribute('aria-expanded', String(open));
        if (open && !more.firstChild) {
          const i = s.rows.indexOf(r);
          more.appendChild(table(s.rows.slice(Math.max(0, i - 3), i + 4)));
        }
        more.hidden = !open;
      });
      rowEls.push(btn);
      list.append(btn, more);
    }
    el.append(h('div', { class: 'pv-subhead' }, `Matching rows (${fmt.count(matched.length)})`), list);
  }
  const first = sheets[0];
  el.append(h('div', { class: 'pv-subhead' }, `${first.name} · first rows`), h('div', { class: 'pv-tablewrap pv-scrollbox' }, table(first.rows.slice(0, 30))));
  let cur = -1;
  return {
    el,
    step(dir) {
      if (!rowEls.length) return false;
      if (rowEls[cur]) rowEls[cur].classList.remove('current');
      cur = (cur < 0 ? (dir > 0 ? 0 : rowEls.length - 1) : cur + dir + rowEls.length) % rowEls.length;
      rowEls[cur].classList.add('current');
      reveal(rowEls[cur]);
      return true;
    },
    jump(m) {
      const c = (m && m.charStart) ?? 0;
      let i = -1;
      rowEls.forEach((b, k) => { if (Number(b.dataset.start) <= c) i = k; });
      if (i < 0) return false;
      if (rowEls[i].getAttribute('aria-expanded') !== 'true') rowEls[i].click();
      reveal(rowEls[i]);
      return true;
    },
  };
}
