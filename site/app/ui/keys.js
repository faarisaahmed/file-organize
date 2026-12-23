// Keyboard registry (docs/SPEC.md §3.10, §3.14). Owner: P00.
//   register(combo, handler, {scope:'global'|'list'}) -> unregister; throws Error('duplicate key …') when the
//   combo is already registered in that scope.
// Combos: 'Mod+K' (⌘ on macOS, Ctrl elsewhere), 'Alt+Space', 'Shift+Tab', '/', '?', 'S', 'ArrowDown', 'Mod+Enter',
// 'Mod+Backspace', 'Mod+[', 'Mod+,', 'Escape'. Letters are case-insensitive; Shift is implied by printable keys.
// Scope 'list' keys fire only while focus is inside an element with data-key-scope="list" (results, preview);
// 'global' keys fire anywhere, except that keys without Mod/Ctrl/Alt never fire while typing in a field.

import { isWindows as onWindows } from '../engine/web/platform.js';

const MOD_ORDER = ['Mod', 'Ctrl', 'Alt', 'Shift'];
const NAMED = { esc: 'Escape', escape: 'Escape', space: 'Space', ' ': 'Space', enter: 'Enter', return: 'Enter',
  backspace: 'Backspace', delete: 'Delete', tab: 'Tab', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft',
  right: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown' };

export const isMac = (() => {
  const p = (globalThis.navigator && (navigator.userAgentData?.platform || navigator.platform)) || '';
  return /mac|iphone|ipad/i.test(p);
})();

export const isWindows = !isMac && onWindows();
/** What looking at a file with Space is called: Quick Look is the Mac's own word for it. */
export const quickLookName = (caps = {}, windows = isWindows) => (windows && !caps.quickLook ? 'Quick view' : 'Quick Look');

function normKey(k) {
  if (k.length === 1) return k === ' ' ? 'Space' : k.toLowerCase();
  return NAMED[k.toLowerCase()] || k;
}

/** Canonical form of a combo string ('cmd+k' -> 'Mod+k'). */
export function normalize(combo) {
  const parts = String(combo).split('+');
  let key = parts.pop();
  if (key === '' && parts.length && parts[parts.length - 1] === '') { parts.pop(); key = '+'; }
  const mods = new Set();
  for (const p of parts) {
    const m = p.trim().toLowerCase();
    if (['mod', 'cmd', 'meta', 'command', '⌘'].includes(m)) mods.add('Mod');
    else if (['ctrl', 'control'].includes(m)) mods.add('Ctrl');
    else if (['alt', 'option', 'opt', '⌥'].includes(m)) mods.add('Alt');
    else if (m === 'shift') mods.add('Shift');
    else throw new Error(`bad key combo ${combo}`);
  }
  const k = normKey(key);
  if (k.length === 1) mods.delete('Shift');
  return [...MOD_ORDER.filter((m) => mods.has(m)), k].join('+');
}

/** Combo of a KeyboardEvent, in canonical form. */
export function comboOf(ev) {
  const mods = [];
  // Windows: AltGr types a character ("ś", "[", "@") and is reported as Ctrl+Alt; it is typing, not a shortcut
  if (!isMac && typeof ev.getModifierState === 'function' && ev.getModifierState('AltGraph')) return normKey(ev.key || '');
  const mod = isMac ? ev.metaKey : ev.ctrlKey;
  if (mod) mods.push('Mod');
  if (isMac && ev.ctrlKey) mods.push('Ctrl');
  if (ev.altKey) mods.push('Alt');
  let key = ev.key;
  if (ev.altKey && ev.code && ev.code.startsWith('Key')) key = ev.code.slice(3);      // ⌥ changes ev.key on macOS
  if (ev.altKey && ev.code === 'Space') key = ' ';
  const k = normKey(key || '');
  if (ev.shiftKey && k.length !== 1) mods.push('Shift');
  return [...mods, k].join('+');
}

const scopes = { global: new Map(), list: new Map() };

export function register(combo, handler, opts = {}) {
  const scope = opts.scope || 'global';
  if (!scopes[scope]) throw new Error(`unknown key scope ${scope}`);
  if (typeof handler !== 'function') throw new Error('key handler must be a function');
  const c = normalize(combo);
  const table = scopes[scope];
  if (table.has(c)) throw new Error(`duplicate key ${c} in scope ${scope}`);
  const entry = { handler, label: opts.label || '', owner: opts.owner || '' };
  table.set(c, entry);
  return () => { if (table.get(c) === entry) table.delete(c); };
}

/** [{combo, scope, label, owner}] for the shortcuts sheet and tests. */
export function list() {
  const out = [];
  for (const [scope, t] of Object.entries(scopes)) for (const [combo, e] of t) out.push({ combo, scope, label: e.label, owner: e.owner });
  return out;
}

export function reset() { scopes.global.clear(); scopes.list.clear(); }

function isTyping(el) {
  if (!el) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') return !['checkbox', 'radio', 'button', 'submit', 'range', 'file'].includes((el.type || '').toLowerCase());
  return Boolean(el.isContentEditable);
}

/** Dispatch one keydown; returns true when a handler ran. */
export function handle(ev) {
  if (ev.defaultPrevented || ev.isComposing) return false;
  let c = comboOf(ev);
  if (isWindows && c === 'Alt+Space') return false;       // the window menu; K plays and pauses too
  const target = ev.target;
  const typing = isTyping(target);
  const plain = !c.includes('Mod+') && !c.includes('Ctrl+') && !c.includes('Alt+');
  if (!isMac && c === 'Delete') c = 'Mod+Backspace';       // the delete key of a PC keyboard
  const inList = Boolean(target && target.closest && target.closest('[data-key-scope="list"]'));
  const order = inList ? ['list', 'global'] : ['global'];
  for (const s of order) {
    const e = scopes[s].get(c);
    if (!e) continue;
    if (typing && plain && c !== 'Escape') return false;
    const r = e.handler(ev);
    if (r !== false) ev.preventDefault();
    return true;
  }
  return false;
}

let installed = false;
/** Attach the document listener (ui/app.js calls this once). */
export function install(doc = globalThis.document) {
  if (installed || !doc) return;
  installed = true;
  doc.addEventListener('keydown', handle);
}
