// One active tab (docs/SPEC.md §10.4). Owner: P07. Lifted from docs/spikes/web-storage/site/tabs.js.
//
// Leader side: createTabLock({onLost}) wraps navigator.locks 'sift-db-leader':
//   acquire({steal:false}) -> true (granted) | false (another tab holds it)   [ifAvailable]
//   acquire({steal:true})  -> true                                            [steal: the old holder's request
//                                                                              rejects with AbortError -> onLost]
//   release()
// Page side: showTabScreen(state, {onAction}) renders the full-window screen (the P00 app shell has no view for
//   it, SPEC-GAP recorded in docs/progress/P07.md):
//   'busy' | 'lost'   "Sift is open in another tab. [Use it here]"
//   'retry_failed'    "Close the other Sift tab, then [Try again]"
//   'failed'          "Sift could not open its storage." + the reason, [Try again] (reload; startup errors, §5.4)
//   hideTabScreen()

export const LOCK_NAME = 'sift-db-leader';

/** @param {{name?:string, locks?:LockManager, onLost?:(e:Error)=>void}} [o] */
export function createTabLock(o = {}) {
  const name = o.name || LOCK_NAME;
  const locks = o.locks || (globalThis.navigator && navigator.locks);
  let held = false;
  let releaseFn = null;

  function acquire({ steal = false } = {}) {
    if (!locks) return Promise.resolve(true);              // no Web Locks (very old browser): single-tab assumption
    if (held) return Promise.resolve(true);
    return new Promise((resolve, reject) => {
      let granted = false;
      const opts = steal ? { mode: 'exclusive', steal: true } : { mode: 'exclusive', ifAvailable: true };
      locks.request(name, opts, (lock) => {
        if (!lock) { resolve(false); return undefined; }
        granted = true;
        held = true;
        resolve(true);
        return new Promise((r) => { releaseFn = r; });
      }).then(() => { held = false; releaseFn = null; }, (e) => {
        const wasHeld = granted && held;
        held = false;
        releaseFn = null;
        if (!granted) { reject(e); return; }
        if (wasHeld && o.onLost) o.onLost(e);
      });
    });
  }

  function release() {
    if (releaseFn) { const r = releaseFn; releaseFn = null; held = false; r(); }
  }

  return { acquire, release, get held() { return held; } };
}

const TEXT = {
  busy: ['Sift is open in another tab.', 'Use it here'],
  lost: ['Sift is open in another tab.', 'Use it here'],
  retry_failed: ['Close the other Sift tab, then', 'Try again'],
  failed: ['Sift could not open its storage.', 'Try again'],
  starting: ['Opening Sift here…', null],
};

let screen = null;

/** Render the single-tab screen. onAction() runs on the button (a user click). */
export function showTabScreen(state, { onAction, detail = null, doc = globalThis.document } = {}) {
  if (!doc || !doc.body) return null;
  const [msg, label] = TEXT[state] || TEXT.busy;
  if (!screen) {
    screen = doc.createElement('div');
    screen.className = 'gone sift-tab-screen';
    screen.setAttribute('role', 'alertdialog');
    screen.setAttribute('aria-modal', 'true');
    doc.body.appendChild(screen);
  }
  screen.replaceChildren();
  screen.dataset.state = state;
  const p = doc.createElement('p');
  p.textContent = msg;
  p.id = 'sift-tab-screen-msg';
  screen.setAttribute('aria-labelledby', p.id);
  screen.appendChild(p);
  if (detail) {
    const d = doc.createElement('p');
    d.className = 'sift-tab-screen-detail';
    d.textContent = String(detail);
    screen.appendChild(d);
  }
  if (label) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'primary';
    b.textContent = label;
    b.addEventListener('click', () => {
      b.disabled = true;
      Promise.resolve().then(() => onAction && onAction()).catch(() => {}).finally(() => { b.disabled = false; });
    });
    screen.appendChild(b);
    try { b.focus(); } catch { /* not focusable yet */ }
  }
  const splash = doc.getElementById('splash');
  if (splash) splash.hidden = true;
  return screen;
}

export function hideTabScreen() {
  if (screen) { screen.remove(); screen = null; }
}
