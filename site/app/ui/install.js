// "Install app" (docs/progress/V2-WINDOWS.md). Owner: WINDOWS.
// Chrome and Edge say that a site can be installed with a `beforeinstallprompt` event, soon after the page loaded. Sift
// keeps it instead of letting the browser show its own bar, and offers it quietly in Settings › About and among the
// commands of the search field. Where the browser offers nothing (Safari, Firefox, the Mac app) nothing is shown.
let offer = null;                 // the event, until it was used: a prompt can be shown once
let done = false;
const listeners = new Set();
const changed = () => { for (const f of [...listeners]) { try { f(); } catch (e) { console.error(e); } } };

/** Listen from the start: the event comes once and early. */
export function watch(win = globalThis) {
  if (!win.addEventListener) return;
  win.addEventListener('beforeinstallprompt', (ev) => { ev.preventDefault(); offer = ev; changed(); });
  win.addEventListener('appinstalled', () => { offer = null; done = true; changed(); });
}

/** Does this page run in the installed app's own window? */
export function installed(win = globalThis) {
  if (done) return true;
  try { return ['standalone', 'window-controls-overlay'].some((m) => win.matchMedia(`(display-mode: ${m})`).matches); } catch { return false; }
}

export const available = () => Boolean(offer) && !installed();

/** Show the browser's own question. Needs a click. Resolves 'accepted' | 'dismissed' | null. */
export async function install() {
  const ev = offer;
  if (!ev) return null;
  offer = null;
  try {
    await ev.prompt();
    return ((await ev.userChoice) || {}).outcome || null;
  } catch { return null; } finally { changed(); }
}

export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
