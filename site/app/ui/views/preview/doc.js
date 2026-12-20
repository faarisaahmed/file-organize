// Preview: documents, text, ebooks, email (docs/SPEC.md §3.6). Owner: P11.
// Reading view (max 70ch) from getText(id, {col, q}): RAW text + code-point marks, built with text nodes and <mark>
// elements only (ui/dom.js markedNodes, never innerHTML). Scrolled to the first mark; [ / ] step through marks.

import { cpLength } from '../../../engine/core/cp.js';

/** Sorted, non-overlapping mark ranges exactly as dom.markedNodes renders them (one <mark> per entry). */
export function effectiveMarks(marks) {
  const ranges = (marks || []).map(([a, b]) => [Math.max(0, a | 0), Math.max(0, b | 0)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  let last = 0;
  for (const [a, b] of ranges) {
    const s = Math.max(a, last);
    if (b <= s) continue;
    out.push([s, b]);
    last = b;
  }
  return out;
}

/** Centre `el` inside its .pv-scrollbox (if any), then bring it into the pane's view without jumping. */
export function reveal(el, reduce) {
  if (!el || !el.isConnected) return;
  const box = el.closest('.pv-scrollbox');
  if (box && box.scrollHeight > box.clientHeight) {
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    box.scrollTop += (r.top - b.top) - (b.height / 2 - r.height / 2);
  }
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
}

/** Steps through a list of elements (marks, rows): current one gets class 'current' and is scrolled into view. */
export function stepper(els, starts) {
  let i = -1;
  const reduce = globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function show(j) {
    if (!els.length) return false;
    if (els[i]) els[i].classList.remove('current');
    i = (j + els.length) % els.length;
    const el = els[i];
    el.classList.add('current');
    reveal(el, reduce);
    return true;
  }
  return {
    get index() { return i; },
    get size() { return els.length; },
    first() { return show(0); },
    step(dir) { if (!els.length) return false; return show(i < 0 ? (dir > 0 ? 0 : els.length - 1) : i + dir); },
    /** Show the first element whose start ≥ charStart (code points). */
    jumpTo(charStart) {
      if (!els.length) return false;
      let j = (starts || []).findIndex((s) => s >= charStart);
      if (j < 0) j = els.length - 1;
      return show(j);
    },
  };
}

/** The column a reading view shows for a file: content, else ocr, else transcript. */
export function pickCol(file) {
  const s = (file && file.textStats) || {};
  if (s.content > 0) return 'content';
  if (s.ocr > 0) return 'ocr';
  if (s.transcript > 0) return 'transcript';
  return 'content';
}

/**
 * Reading view of one text column.
 * @returns {Promise<{el:HTMLElement, step(dir):boolean, jump(m):boolean, empty:boolean, first():boolean}>}
 */
export async function readingView(api, col, opts = {}) {
  const { h, dom, engine, file, fmt } = api;
  const slice = await engine.getText(file.id, { col, ...(api.q ? { q: api.q } : {}) });
  const text = slice.text || '';
  const el = h('div', { class: ['pv-read', opts.compact && 'compact'], 'data-col': col });
  if (!text.trim()) {
    el.appendChild(h('p', { class: 'muted' }, opts.emptyText || 'No text was found inside this file.'));
    return { el, step: () => false, jump: () => false, empty: true, first: () => false };
  }
  const body = h('div', { class: 'pv-read-text pv-scrollbox', tabindex: '0', 'aria-label': opts.label || 'Text' });
  body.appendChild(dom.markedNodes(text, slice.marks || []));
  el.appendChild(body);
  // slice.total and marks count code points (§6.9); so does this line
  if (slice.truncated) el.appendChild(h('p', { class: 'muted pv-trunc' }, `Showing the first ${fmt.count(cpLength(text))} characters of ${fmt.count(slice.total)}.`));
  const marks = [...body.querySelectorAll('mark')];
  const starts = effectiveMarks(slice.marks).map((r) => r[0] + (slice.offset || 0));
  const st = stepper(marks, starts);
  return {
    el,
    empty: false,
    marks: marks.length,
    first: () => st.first(),
    step: (dir) => st.step(dir),
    jump: (m) => (m && (m.col === col || (col === 'content' && (m.col === 'symbols'))) ? st.jumpTo(m.charStart ?? 0) : false),
  };
}

export async function render(api) {
  const col = pickCol(api.file);
  const view = await readingView(api, col);
  if (!view.empty) requestAnimationFrame(() => { if (view.marks) view.first(); });
  return view;
}
