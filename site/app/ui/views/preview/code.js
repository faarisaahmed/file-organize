// Preview: code (docs/SPEC.md §3.6, docs/V2-PLAN.md §3.5.8). Owner: W2-PREVIEW.
// highlight.js view (committed lib/hljs, same origin; colours are the --syn-* tokens, preview.css) in a sunk well: a
// header with the language, the line count and Copy, line numbers, and a collapsible symbol outline (file.symbols). Matches from getText marks are <mark>ed; jumping scrolls to reason.line and flashes it.
// hljs output is never inserted as HTML: it is parsed in an inert document and rebuilt from text nodes plus
// <span class="hljs-…"> elements we create ourselves (§3.12: nothing but setMarkedHtml uses innerHTML).

import { effectiveMarks, stepper, reveal } from './doc.js';
import { cpToUtf16, copyText, toast } from './_common.js';
import { cpLength } from '../../../engine/core/cp.js';

const MAX_HIGHLIGHT = 300000;          // characters; larger files are shown plain
const MAX_LINES = 20000;
let hljsP = null;
let langsP = null;
const grammarP = new Map();

function libUrl(p) { return new URL(`../../../lib/hljs/${p}`, import.meta.url).href; }

function loadHljs() {
  if (!hljsP) hljsP = import(libUrl('core.min.js')).then((m) => m.default).catch(() => null);
  return hljsP;
}

/** languages.json (Linguist) → Map(lang id → {name, hl}). Fetched once, same origin. */
export function languages() {
  if (!langsP) {
    langsP = fetch(new URL('../../../shared/languages.json', import.meta.url).href, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const m = new Map();
        if (d && d.languages) for (const [name, info] of Object.entries(d.languages)) if (info.id && !m.has(info.id)) m.set(info.id, { name, hl: info.hl || 'plaintext' });
        return m;
      }).catch(() => new Map());
  }
  return langsP;
}

async function grammar(hljs, hl) {
  if (!hl || hl === 'plaintext' || !/^[a-z0-9-]+$/.test(hl)) return false;
  if (hljs.getLanguage(hl)) return true;
  if (!grammarP.has(hl)) {
    grammarP.set(hl, import(libUrl(`languages/${hl}.min.js`)).then((m) => { hljs.registerLanguage(hl, m.default); return true; }).catch(() => false));
  }
  return grammarP.get(hl);
}

const CLASS_OK = /^[A-Za-z0-9_-]+$/;

/**
 * hljs HTML → flat token list [{text, cls}] (cls = space-joined hljs classes of the enclosing spans). The HTML is
 * parsed with DOMParser (inert, scripts never run) and only text and class names are kept.
 */
export function tokensFromHtml(html) {
  const doc = new DOMParser().parseFromString(`<pre>${html}</pre>`, 'text/html');
  const out = [];
  const walk = (node, stack) => {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) { if (c.data) out.push({ text: c.data, cls: stack.join(' ') }); }
      else if (c.nodeType === 1) {
        const cls = c.tagName === 'SPAN' ? String(c.getAttribute('class') || '').split(/\s+/).filter((x) => CLASS_OK.test(x)) : [];
        walk(c, cls.length ? [...stack, ...cls] : stack);
      }
    }
  };
  walk(doc.body.firstChild || doc.body, []);
  return out;
}

/**
 * Split tokens into lines and cut them at mark boundaries. marks: UTF-16 [start, end) ranges, sorted.
 * Returns lines: [{pieces:[{text, cls, mark:number|-1}]}].
 */
export function toLines(tokens, marksU) {
  const lines = [[]];
  let pos = 0;
  let mi = 0;
  for (const t of tokens) {
    let s = t.text;
    while (s.length) {
      while (mi < marksU.length && marksU[mi][1] <= pos) mi++;
      const m = marksU[mi];
      let cut = s.length;
      let inMark = -1;
      if (m) {
        if (pos < m[0]) cut = Math.min(cut, m[0] - pos);
        else { inMark = mi; cut = Math.min(cut, m[1] - pos); }
      }
      const nl = s.indexOf('\n');
      if (nl >= 0 && nl < cut) cut = nl;
      if (cut > 0) { lines[lines.length - 1].push({ text: s.slice(0, cut), cls: t.cls, mark: inMark }); pos += cut; s = s.slice(cut); }
      if (s[0] === '\n') { lines.push([]); pos += 1; s = s.slice(1); }
    }
  }
  return lines;
}

export async function render(api) {
  const { h, engine, file, fmt, icon } = api;
  const slice = await engine.getText(file.id, { col: 'content', ...(api.q ? { q: api.q } : {}) });
  const text = slice.text || '';
  const langs = await languages();
  const info = (file.lang && langs.get(file.lang)) || null;
  const badge = h('span', { class: 'pv-lang' }, info ? info.name : (file.lang || (file.ext ? file.ext.toUpperCase() : 'Text')));
  let tokens = [{ text, cls: '' }];
  if (text.length <= MAX_HIGHLIGHT && info && info.hl !== 'plaintext') {
    const hljs = await loadHljs();
    if (hljs && await grammar(hljs, info.hl)) {
      try { tokens = tokensFromHtml(hljs.highlight(text, { language: info.hl, ignoreIllegals: true }).value); } catch { tokens = [{ text, cls: '' }]; }
      if (tokens.map((x) => x.text).join('') !== text) tokens = [{ text, cls: '' }];      // never show altered text
    }
  }
  const eff = effectiveMarks(slice.marks || []);
  const marksU = eff.map(([a, b]) => [cpToUtf16(text, a), cpToUtf16(text, b)]);
  const lines = toLines(tokens, marksU).slice(0, MAX_LINES);
  if (lines.length > 1 && text.endsWith('\n') && !lines[lines.length - 1].length) lines.pop();      // no empty last line
  const code = h('div', { class: 'pv-code pv-scrollbox', tabindex: '0', role: 'region', 'aria-label': `Code${info ? ', ' + info.name : ''}` });
  const lineEls = [];
  const markEls = new Array(eff.length);
  lines.forEach((pieces, i) => {
    const lc = h('span', { class: 'lc' });
    for (const p of pieces) {
      const span = p.cls ? h('span', { class: p.cls.split(' ').map((c) => (c.startsWith('hljs-') || c.endsWith('_') ? c : `hljs-${c}`)).join(' ') }, p.text) : document.createTextNode(p.text);
      if (p.mark >= 0) {
        const m = document.createElement('mark');
        m.appendChild(span);
        if (!markEls[p.mark]) markEls[p.mark] = m;
        lc.appendChild(m);
      } else lc.appendChild(span);
    }
    if (!pieces.length) lc.appendChild(document.createTextNode('\u200b'));
    const row = h('div', { class: 'pv-line', 'data-line': String(i + 1) }, h('span', { class: 'ln', 'aria-hidden': 'true' }, String(i + 1)), lc);
    lineEls.push(row);
    code.appendChild(row);
  });
  const marks = markEls.filter(Boolean);
  const st = stepper(marks, eff.filter((_, i) => markEls[i]).map((r) => r[0]));

  /** quiet: scroll only the code, never the pane (when the preview opens, "Why it matched" stays in view). */
  function flashLine(n, quiet) {
    const row = lineEls[Math.max(0, Math.min(lineEls.length - 1, (n | 0) - 1))];
    if (!row) return false;
    row.classList.remove('flash');
    void row.offsetWidth;
    row.classList.add('flash');
    reveal(row, { quiet });
    return true;
  }

  const copy = h('button', { type: 'button', class: 'icon-btn sm pv-copy', 'aria-label': 'Copy the code', title: 'Copy' }, icon('copy'));
  copy.addEventListener('click', async () => {
    if (!await copyText(text)) return;
    copy.replaceChildren(icon('check'));
    toast(api.ctx, slice.truncated ? 'The part shown is copied' : 'Code copied');
    setTimeout(() => copy.replaceChildren(icon('copy')), 1500);
  });
  const head = h('div', { class: 'pv-codehead' }, badge, h('span', { class: 'pv-linecount' }, fmt.plural(lines.length, 'line')), copy);
  const parts = [h('div', { class: 'pv-codewell' }, head, code)];
  if (slice.truncated) parts.push(h('p', { class: 'muted pv-trunc' }, `Showing the first ${fmt.count(cpLength(text))} characters of ${fmt.count(slice.total)}.`));
  const syms = file.symbols || [];
  if (syms.length) {
    const list = h('ul', { class: 'pv-symlist' }, syms.slice(0, 300).map((s) =>
      h('li', null, h('button', { type: 'button', class: 'pv-sym', 'data-line': String(s.line), onclick: () => flashLine(s.line) },
        h('span', { class: 'pv-symname' }, s.name), h('span', { class: 'pv-symline' }, String(s.line))))));
    parts.push(h('details', { class: 'pv-symbols' }, h('summary', null, icon('chevron-right'), `Outline`, h('span', { class: 'pv-count' }, fmt.count(syms.length))), list));
  }
  const el = h('div', { class: 'pv-kind-code' }, parts);
  const reasonLine = file.reason && file.reason.line;
  requestAnimationFrame(() => {
    if (api.dead()) return;
    const m0 = (api.matches || []).find((m) => m.line != null);
    if (m0) flashLine(m0.line, true);
    else if (reasonLine) flashLine(reasonLine, true);
    else if (marks.length) st.first({ quiet: true });
  });
  return {
    el,
    step: (dir) => st.step(dir),
    jump(m) {
      if (m && m.line != null) return flashLine(m.line);
      if (m && m.charStart != null) return st.jumpTo(m.charStart);
      return false;
    },
    flashLine,
    /** Source line n (1-based) for the "Why it matched" list; '' past the end. */
    lineText: (n) => (lines[n - 1] ? lines[n - 1].map((p) => p.text).join('') : ''),
  };
}
