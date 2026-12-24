// DOM helpers (docs/SPEC.md §3.12, §3.14). Owner: W3-SHEETS (was W1-SHELL, P00). The ONLY place that uses innerHTML is setMarkedHtml, and only
// for strings whose markup is exactly <mark>…</mark>. Long text goes through markedNodes (text nodes only).
import { cpToUtf16 } from '../engine/core/cp.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS_URL = new URL('./icons.svg', import.meta.url).href;
/** Every symbol in ui/icons.svg (docs/V2-PLAN.md §3.3): the v2 glyphs plus the v1 name 'wave' (= waveform). */
export const ICON_NAMES = Object.freeze(['search', 'filter', 'sliders', 'home', 'clock', 'photo', 'video', 'audio',
  'waveform', 'wave', 'doc', 'pdf', 'code', 'archive', 'email', 'sheet', 'slides', 'star', 'star-fill', 'tag', 'folder',
  'folder-plus', 'stack', 'bookmark', 'sparkle', 'eye', 'text', 'title', 'pencil', 'volume', 'volume-off', 'fullscreen', 'trash', 'reveal', 'open', 'copy', 'undo', 'lock',
  'gear', 'sidebar', 'plus', 'x', 'check', 'chevron-left', 'chevron-right', 'chevron-down', 'chevron-up', 'more',
  'list', 'grid', 'play', 'pause', 'warning', 'offline', 'info', 'download', 'arrow-right',
  'desktop', 'documents', 'downloads', 'pictures', 'movies', 'music', 'drive']);

/**
 * h('button', {class:'btn', onclick: fn, 'aria-label': 'Close', dataset:{id:3}, style:{width:'20px'}}, 'text', child)
 * Attribute values null/undefined/false are skipped; true sets an empty attribute. No innerHTML, ever.
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class' || k === 'className') el.className = Array.isArray(v) ? v.filter(Boolean).join(' ') : String(v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'style' && typeof v === 'object') for (const [sk, sv] of Object.entries(v)) el.style[sk] = sv;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'innerHTML' || k === 'outerHTML') throw new Error('h(): innerHTML is not allowed');
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (typeof c === 'object' && c.nodeType) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

/** True when `html` contains no markup other than exactly <mark> and </mark>. */
export function isMarkedHtml(html) {
  return !String(html).replaceAll('<mark>', '').replaceAll('</mark>', '').includes('<');
}

/** Render a Reason/Match snippetHtml; anything else than <mark>/</mark> markup falls back to textContent. */
export function setMarkedHtml(el, html) {
  const s = String(html ?? '');
  if (isMarkedHtml(s)) el.innerHTML = s;
  else el.textContent = s;
  return el;
}

/** Raw text + [[start, end]] code-point marks -> DocumentFragment of text nodes and <mark> elements. */
export function markedNodes(text, marks) {
  const frag = document.createDocumentFragment();
  const t = String(text ?? '');
  const ranges = (marks || [])
    .map(([a, b]) => [Math.max(0, a | 0), Math.max(0, b | 0)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let pos = 0;          // utf-16 index
  let lastCp = 0;
  for (const [a, b] of ranges) {
    const s = Math.max(a, lastCp);
    if (b <= s) continue;
    const i = cpToUtf16(t, s), j = cpToUtf16(t, b);
    if (i > pos) frag.appendChild(document.createTextNode(t.slice(pos, i)));
    const m = document.createElement('mark');
    m.textContent = t.slice(i, j);
    frag.appendChild(m);
    pos = j; lastCp = b;
  }
  if (pos < t.length) frag.appendChild(document.createTextNode(t.slice(pos)));
  return frag;
}

/** <svg class="icon"><use href="#i-name"/></svg> referencing the sprite loaded by loadIcons(). */
export function icon(name, opts = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon' + (opts.class ? ' ' + opts.class : ''));
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  if (opts.label) { svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', opts.label); }
  else svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.appendChild(use);
  return svg;
}

let iconsLoaded = null;
/** Fetch ui/icons.svg once and insert it (hidden) into the document so <use href="#i-…"> resolves locally. */
export function loadIcons(doc = document) {
  if (iconsLoaded) return iconsLoaded;
  iconsLoaded = (async () => {
    const res = await fetch(ICONS_URL, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('icons.svg ' + res.status);
    const parsed = new DOMParser().parseFromString(await res.text(), 'image/svg+xml');
    const root = parsed.documentElement;
    if (!root || root.nodeName !== 'svg' || root.querySelector('script, foreignObject')) throw new Error('bad icon sprite');
    const node = doc.importNode(root, true);
    node.setAttribute('aria-hidden', 'true');
    node.setAttribute('class', 'icon-sprite');
    doc.body.prepend(node);
    return true;
  })();
  return iconsLoaded;
}

/** The container a view renders into: <div id="view-<name>">. */
export function slot(name) {
  return document.getElementById('view-' + name);
}

/** Remove all children. */
export function clear(el) {
  while (el && el.firstChild) el.removeChild(el.firstChild);
  return el;
}
