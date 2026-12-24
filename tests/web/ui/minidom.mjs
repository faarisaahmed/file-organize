// A page small enough for node --test: elements, the selectors the UI uses, bubbling events, and focus that is lost with the
// element that had it (as in a browser). No layout, no styles. For tests of focus and of states; anything that is seen belongs in
// a *.spec.mjs. install() puts it into globalThis and returns the document.
class Node_ extends EventTarget {
  constructor(t) { super(); this.nodeType = t; this.childNodes = []; this.parentNode = null; }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === document; }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; } get lastChild() { return this.childNodes.at(-1) || null; }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  insertBefore(c, ref) { if (c.nodeType === 11) { for (const k of [...c.childNodes]) this.insertBefore(k, ref); return c; } if (c.parentNode) c._detach(); const i = ref ? this.childNodes.indexOf(ref) : -1; if (i < 0) this.childNodes.push(c); else this.childNodes.splice(i, 0, c); c.parentNode = this; return c; }
  appendChild(c) { return this.insertBefore(c, null); }
  append(...l) { for (const c of l) this.appendChild(c instanceof Node_ ? c : document.createTextNode(String(c))); }
  _detach() { const p = this.parentNode; if (!p) return; const had = this.contains(document.activeElement) && this.isConnected; p.childNodes.splice(p.childNodes.indexOf(this), 1); this.parentNode = null; if (had) document._active = null; }
  remove() { this._detach(); }
  removeChild(c) { c._detach(); return c; }
  replaceChildren(...l) { for (const c of [...this.childNodes]) c._detach(); this.append(...l); }
  replaceWith(...l) { const p = this.parentNode; for (const x of l) p.insertBefore(x, this); this._detach(); }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { if (this.nodeType === 3) { this.data = v; return; } this.replaceChildren(...(v === '' ? [] : [String(v)])); }
  dispatchEvent(ev) {
    const path = []; for (let n = this; n; n = n.parentNode) path.push(n);
    Object.defineProperty(ev, 'target', { value: this, configurable: true });
    let stop = false; const sp = ev.stopPropagation.bind(ev); ev.stopPropagation = () => { stop = true; sp(); };
    for (const n of path) { for (const { fn } of [...(n._ls?.[ev.type] || [])]) fn.call(n, ev); if (stop || !ev.bubbles) break; }
    return !ev.defaultPrevented;
  }
  addEventListener(t, fn) { ((this._ls ||= {})[t] ||= []).push({ fn }); }
  removeEventListener(t, fn) { if (this._ls?.[t]) this._ls[t] = this._ls[t].filter((x) => x.fn !== fn); }
}
const ALIAS = ['id', 'type', 'title', 'placeholder'];
class El extends Node_ {
  constructor(tag) { super(1); this.tagName = tag.toUpperCase(); this.localName = tag; this.at = {}; this._style = { setProperty() {}, removeProperty() {} }; this.style = this._style;
    const el = this; this.dataset = new Proxy({}, { get: (_, k) => el.at['data-' + String(k).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())], set: (_, k, v) => { el.at['data-' + k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())] = String(v); return true; } });
    this.classList = { add: (...c) => { el.className = [...new Set([...el._cl(), ...c])].join(' '); }, remove: (...c) => { el.className = el._cl().filter((x) => !c.includes(x)).join(' '); }, contains: (c) => el._cl().includes(c), toggle: (c, on) => { const want = on === undefined ? !el._cl().includes(c) : on; el.classList[want ? 'add' : 'remove'](c); return want; } };
    this._v = ''; this.checked = false; }
  _cl() { return (this.at.class || '').split(/\s+/).filter(Boolean); }
  get className() { return this.at.class || ''; } set className(v) { this.at.class = v; }
  setAttribute(k, v) { this.at[k] = String(v); if (k === 'value') this._v = String(v); if (k === 'checked') this.checked = true; } getAttribute(k) { return this.at[k] ?? null; } hasAttribute(k) { return k in this.at; } removeAttribute(k) { delete this.at[k]; }
  get hidden() { return 'hidden' in this.at; } set hidden(v) { if (v) this.at.hidden = ''; else delete this.at.hidden; }
  get disabled() { return 'disabled' in this.at; } set disabled(v) { if (v) this.at.disabled = ''; else delete this.at.disabled; }
  get value() { return this._v; } set value(v) { this._v = String(v); }
  get offsetWidth() { return 100; } get offsetHeight() { return 20; }
  getBoundingClientRect() { return { left: 0, right: 100, top: 0, bottom: 20, width: 100, height: 20 }; }
  getClientRects() { return this.isConnected && !this.closest('[hidden]') ? [1] : []; }
  matches(sel) { return sel.split(',').some((s) => matchOne(this, s.trim())); }
  closest(sel) { for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(sel)) return n; return null; }
  querySelectorAll(sel) { const out = []; const walk = (n) => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  focus() { if (!this.isConnected || this.disabled || document.activeElement === this) return; const old = document._active; document._active = this; if (old) old.dispatchEvent(new Event('blur')); this.dispatchEvent(new Event('focusin', { bubbles: true })); }
  blur() { if (document._active === this) document._active = null; }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true })); }
  get offsetTop() { return 0; } get clientWidth() { return 800; } get clientHeight() { return 600; }
  select() {} scrollIntoView() {}
}
for (const k of ALIAS) Object.defineProperty(El.prototype, k, { get() { return this.at[k] || ''; }, set(v) { this.at[k] = String(v); } });
function matchOne(el, s) {
  const parts = s.replace(/\s*>\s*/g, ' > ').split(/\s+(?![^[]*\])/);
  const one = (e, p) => {
    const toks = p.match(/:not\((?:[^()]*)\)|\[[^\]]+\]|\.[\w-]+|#[\w-]+|^[\w*-]+/g) || [];
    return toks.every((t) => {
      if (t.startsWith(':not(')) return !one(e, t.slice(5, -1));
      if (t[0] === '.') return e._cl().includes(t.slice(1));
      if (t[0] === '#') return e.at.id === t.slice(1);
      if (t[0] === '[') { const m = /^\[([\w-]+)(?:=(?:"([^"]*)"|([\w-]+)))?\]$/.exec(t); return m[2] === undefined && m[3] === undefined ? m[1] in e.at : e.at[m[1]] === (m[2] ?? m[3]); }
      return t === '*' || e.localName === t;
    });
  };
  let i = parts.length - 1; if (!one(el, parts[i])) return false; let n = el.parentNode; i--;
  while (i >= 0) { if (parts[i] === '>') { i--; if (!n || n.nodeType !== 1 || !one(n, parts[i])) return false; n = n.parentNode; i--; continue; } while (n && n.nodeType === 1 && !one(n, parts[i])) n = n.parentNode; if (!n || n.nodeType !== 1) return false; n = n.parentNode; i--; }
  return true;
}
class Doc extends Node_ {
  constructor() { super(9); this._active = null; }
  get activeElement() { return this._active || this.body; }
  createElement(t) { return new El(t); } createElementNS(_, t) { return new El(t); }
  createTextNode(d) { const n = new Node_(3); n.data = d; return n; }
  createDocumentFragment() { return new Node_(11); }
  querySelector(s) { return this.documentElement.querySelector(s); } querySelectorAll(s) { return this.documentElement.querySelectorAll(s); }
  getElementById(i) { return this.querySelector('#' + i); }
}
export function install() {
  globalThis.document = new Doc();
  document.documentElement = new El('html'); document.documentElement.parentNode = document; document.childNodes.push(document.documentElement);
  document.body = new El('body'); document.documentElement.appendChild(document.body);
  const own = new EventTarget();
  for (const k of ['addEventListener', 'removeEventListener', 'dispatchEvent']) globalThis[k] ??= own[k].bind(own);
  globalThis.window = globalThis; globalThis.innerWidth = 1200; globalThis.innerHeight = 800;
  globalThis.HTMLElement = El; globalThis.Element = El; globalThis.Node = Node_;
}
export const key = (el, k) => { const e = new Event('keydown', { bubbles: true, cancelable: true }); Object.assign(e, { key: k }); el.dispatchEvent(e); return e; };
export const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
