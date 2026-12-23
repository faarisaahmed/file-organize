// The page on Windows (docs/progress/V2-WINDOWS.md): keys, words, the install offer, the manifest. Owner: WINDOWS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../site/app');
const read = (f) => fs.readFileSync(path.join(APP, f), 'utf8');

/** ui/keys.js as it is on a computer (the platform is read once, when the module loads). */
async function keysOn(platform) {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform, userAgentData: { platform } } });
  try { return await import(`../../../site/app/ui/keys.js?on=${platform}`); } finally {
    if (own) Object.defineProperty(globalThis, 'navigator', own); else delete globalThis.navigator;
  }
}
const ev = (key, o = {}) => ({ key, code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: false, isComposing: false,
  target: { tagName: 'DIV', closest: () => ({}) }, preventDefault() { this.defaultPrevented = true; },
  getModifierState: (k) => k === 'AltGraph' && Boolean(o.altGr), ...o });

test('Windows keys: AltGr types, Alt Space is the window menu, Delete moves to the trash', async () => {
  const keys = await keysOn('Windows');
  assert.equal(keys.isWindows, true);
  const ran = [];
  for (const [combo, scope] of [['Mod+Alt+S', 'global'], ['Alt+Space', 'list'], ['Mod+Backspace', 'list'], ['Mod+K', 'global']]) keys.register(combo, () => { ran.push(combo); }, { scope });
  // Polish AltGr+S writes a letter; the browser reports Ctrl and Alt as held
  assert.equal(keys.handle(ev('\u015b', { code: 'KeyS', ctrlKey: true, altKey: true, altGr: true })), false);
  assert.equal(keys.handle(ev('s', { code: 'KeyS', ctrlKey: true, altKey: true })), true);
  const menu = ev(' ', { code: 'Space', altKey: true });
  assert.equal(keys.handle(menu), false);
  assert.equal(menu.defaultPrevented, false);
  assert.equal(keys.handle(ev('Delete')), true);
  assert.equal(keys.handle(ev('Delete', { target: { tagName: 'INPUT', type: 'text', closest: () => ({}) } })), false);
  assert.equal(keys.handle(ev('k', { ctrlKey: true })), true);
  assert.deepEqual(ran, ['Mod+Alt+S', 'Mod+Backspace', 'Mod+K']);
});

test('a Mac keeps its keys', async () => {
  const keys = await keysOn('macOS');
  assert.equal(keys.isWindows, false);
  const ran = [];
  for (const combo of ['Alt+Space', 'Mod+Backspace']) keys.register(combo, () => { ran.push(combo); }, { scope: 'list' });
  assert.equal(keys.handle(ev('\u00a0', { code: 'Space', altKey: true })), true);
  assert.equal(keys.handle(ev('Delete')), false);
  assert.equal(keys.handle(ev('Backspace', { metaKey: true })), true);
  assert.deepEqual(ran, ['Alt+Space', 'Mod+Backspace']);
});

test('shortcuts sheet: only what this computer and this engine can do', async () => {
  const { tableFor } = await import('../../../site/app/ui/views/shortcuts.js');
  const rows = (caps, on) => tableFor(caps, on).flatMap(([, r]) => r).map(([k, what]) => `${k.map((c) => c.join('+')).join(' or ')}: ${what}`);
  const win = rows({ siftTrash: true, organize: true }, { mac: false, windows: true });
  assert.ok(win.includes('Del: Move to Sift Trash (asks first)'));
  assert.ok(win.includes('K: Play / pause'));
  assert.equal(win.some((r) => /Finder|\u232b|Alt\+Space/.test(r)), false);
  assert.ok(win.includes('Space: Quick view'));                      // Quick Look is a Mac word
  assert.equal(win.some((r) => /Quick Look/.test(r)), false);
  const mac = rows({ systemTrash: true, quickLook: true, organize: true, revealInFileManager: true }, { mac: true });
  assert.ok(mac.includes('Mod+Enter: Show in Finder (Mac app)'));
  assert.ok(mac.includes('Mod+\u232b: Move to Trash (asks first)'));
  assert.ok(mac.includes('K or Alt+Space: Play / pause'));
  assert.ok(mac.includes('Space: Quick Look'));
});

test('a refused folder: what to do instead, without the Mac app', async () => {
  const { blockedText } = await import('../../../site/app/ui/views/welcome.js');
  assert.equal(blockedText({ details: { name: 'Documents' } }, true),
    "Browsers don't let websites open your whole Documents folder on Windows. Pick a folder inside it. Pictures, Music, Videos and OneDrive open as they are.");
  assert.match(blockedText({}, false), /or use the Mac app/);
});

test('files that were open in another program are named as that', async () => {
  const { doneMessage } = await import('../../../site/app/ui/views/organize.js');
  const plan = { op: 'move', items: [{ status: 'ok', dst: 'Sorted/a.docx' }], totals: { count: 3, skipped: 0 } };
  assert.equal(doneMessage(plan, { done: 1, total: 3, failed: 2, openElsewhere: 1 }, {}), 'Moved 1 file to Sorted \u00b7 1 not changed, open in another program \u00b7 1 failed');
  assert.equal(doneMessage(plan, { done: 2, total: 3, failed: 1, openElsewhere: 1 }, {}), 'Moved 2 files to Sorted \u00b7 1 not changed, open in another program');
});

test('install offer: kept from the first event, used once, gone in the installed window', async () => {
  const install = await import('../../../site/app/ui/install.js');
  const on = {};
  const win = { addEventListener: (t, f) => { on[t] = f; }, matchMedia: () => ({ matches: false }) };
  let told = 0;
  install.onChange(() => { told++; });
  install.watch(win);
  assert.equal(install.available(), false);
  let asked = 0;
  const e = { preventDefault() { this.kept = true; }, prompt: async () => { asked++; }, userChoice: Promise.resolve({ outcome: 'dismissed' }) };
  on.beforeinstallprompt(e);
  assert.equal(e.kept, true);
  assert.equal(install.available(), true);
  assert.equal(await install.install(), 'dismissed');
  assert.equal(await install.install(), null);
  assert.equal(asked, 1);
  on.beforeinstallprompt(e);
  on.appinstalled();
  assert.equal(install.available(), false);
  assert.equal(install.installed(), true);
  assert.equal(install.installed({ matchMedia: () => ({ matches: false }) }), true);
  assert.ok(told >= 4);
});

test('manifest: complete for an install, one identity, title bar in the colour of the window', () => {
  const m = JSON.parse(read('manifest.webmanifest'));
  assert.equal(m.id, '/file-organize/app/');                                // build-site rewrites the base; another id is another app
  assert.equal(m.display, 'standalone');
  const html = read('index.html');
  const light = /name="theme-color" content="(#\w+)" media="\(prefers-color-scheme: light\)"/.exec(html)[1];
  assert.equal(m.theme_color, light);
  assert.equal(m.background_color, light);
  for (const i of [...m.icons, ...(m.screenshots || [])]) assert.ok(fs.existsSync(path.join(APP, i.src)), i.src);
  for (const s of ['192x192', '512x512']) assert.ok(m.icons.some((i) => i.sizes === s && !i.purpose), s);
  assert.ok(m.icons.some((i) => i.purpose === 'maskable'));
});

test('look: Segoe UI before Helvetica, and the high contrast sheet comes last', () => {
  const font = /--font: ([^;]+);/.exec(read('ui/tokens.css'))[1];
  assert.ok(font.indexOf('"Segoe UI"') < font.indexOf('"Helvetica Neue"'));
  const sheets = [...read('index.html').matchAll(/rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(sheets.at(-1), './ui/css/contrast.css');
  const css = read('ui/css/contrast.css');
  assert.match(css, /@media \(forced-colors: active\)/);
  assert.equal(/#[0-9a-f]{3,8}\b|rgba?\(/i.test(css), false);
});

test('paths of the Windows program are shown the way Windows writes them', async () => {
  const { shownPath } = await import('../../../site/app/ui/words.js');
  for (const [p, want] of [['/C:/Users/me/a b.txt', 'C:\\Users\\me\\a b.txt'], ['/D:', 'D:\\'], ['/UNC/server/share/x', '\\\\server\\share\\x'],
    ['C:\\Users\\me', 'C:\\Users\\me'], ['Documents/x', 'Documents/x'], ['', ''], [null, '']]) assert.equal(shownPath(p, true), want);
  assert.equal(shownPath('/C:/x', false), '/C:/x');
});

test('the words follow the engine, also in tables made when the page loads', async () => {
  const words = await import('../../../site/app/ui/words.js');
  const fmt = await import('../../../site/app/ui/format.js');
  const { REASON_TEXT } = await import('../../../site/app/ui/views/folders.js');
  assert.equal(words.BIN, 'Trash');
  assert.match(REASON_TEXT.system[1], /^the Trash /);
  try {
    words.useWords({ engine: 'mac', platform: 'windows' });
    assert.equal(words.FILE_MANAGER, 'Explorer');
    assert.match(REASON_TEXT.system[1], /^the Recycle Bin /);
    assert.equal(fmt.errorLabel('E_TCC_DENIED'), 'Windows blocked access');
    assert.equal(words.shownPath('/C:/x'), 'C:\\x');
  } finally { words.useWords({ engine: 'mac', platform: 'mac' }); }
  assert.equal(words.FILE_MANAGER, 'Finder');
  assert.equal(words.shownPath('/C:/x'), '/C:/x');
});
