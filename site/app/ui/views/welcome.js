// View 'welcome' (docs/V2-PLAN.md §3.5.12, docs/SPEC.md §3.8, §10.5, §10.8): first run in one sheet. Owner:
// W2-FIRSTRUN (was P12).
//   1 Intro     what Sift does, then the folder: a drop target with "Choose a folder" (browser: directory picker or
//               <input webkitdirectory>; Mac: the standard folders with ticks, "Add another folder…" and Start), the
//               sample library link (browser) and one switch for the helpers Sift suggests (.welcome-speech).
//   2 Understand  one switch per feature (speech, photos) with its size and live state. Shown only when there is more
//               than one helper to choose and the intro switch was not turned off by hand. The downloads the intro
//               switch stands for start with the folder; a switch here starts or cancels one.
//   3 Doing     what is happening right now, from `queue` events; closes into Home after 4 to 8 seconds.
// Also exported for the sidebar, Home and the drop overlay: sourcesFromDrop, sourcesFromInput, addSources, addedText,
// failedText, saidByDemo.
import { applyCapabilities } from '../../engine/contract.js';
import { startDownload as downloadHelpers, cancelModel, stateText } from './helpers.js';
import { put, bind, sheetFrame, bindSheet, fx, plural, pushToast, errorText, quiet, isWebKitBrowser, uid } from './toasts.js';
import { isWindows } from '../keys.js';
import { firstRunStages, firstRunCounts, isScanning, queueIdle } from '../homedata.js';
import { THIS_COMPUTER, WINDOWS_PROGRAM } from '../words.js';

export const KEYS = [];

/** Step 3 stays at least MIN, at most MAX milliseconds. */
export const DOING_MS = Object.freeze({ min: 4000, max: 8000 });
/** Step 2 left alone this long closes by itself once everything is read (nobody is looking at it). */
const UNATTENDED_MS = 12000;

// The UI does not know the home folder: standard folders are sent as "~/<name>" and the Mac addRoot expands a
// leading "~/" to the user's home. A folder that is already a source (picked twice, or a standard folder picked by
// its full path) comes back as E_CONFLICT {reason:'same_root'}: shown as "already included", never as an error.
export const WINDOWS_FOLDERS = [
  { name: 'Desktop', on: true }, { name: 'Documents', on: true }, { name: 'Downloads', on: true },
  { name: 'Pictures', on: true }, { name: 'Videos', on: true }, { name: 'Music', on: false },
];
export const MAC_FOLDERS = [
  { name: 'Desktop', on: true }, { name: 'Documents', on: true }, { name: 'Downloads', on: true },
  { name: 'Pictures', on: true }, { name: 'Movies', on: true }, { name: 'Music', on: false },
];

/** Bundle models a download would fetch now, and their total size (§3.8: computed, never hard-coded). */
export function bundleInfo(models) {
  const want = (models || []).filter((m) => m && m.bundle && m.state !== 'ready');
  const bytes = want.reduce((s, m) => s + (Number(m.downloadBytes) || Number(m.bytes) || 0), 0);
  const host = want.length ? want[0].host : '';
  const speech = want.find((m) => /whisper|speech/i.test(`${m.id} ${m.label}`));
  const labels = want.find((m) => /clip|label/i.test(`${m.id} ${m.label}`));
  return { want, bytes, host, speech: Boolean(speech), labels: Boolean(labels), downloading: (models || []).some((m) => m.bundle && ['downloading', 'verifying', 'preparing'].includes(m.state)) };
}

/** addRoot refused because the folder is already a source (§6.4 E_CONFLICT, details.reason 'same_root'). */
export function isSameRoot(e) {
  return Boolean(e && e.code === 'E_CONFLICT' && e.details && e.details.reason === 'same_root');
}

/** "Documents is already included." / "Documents and Pictures are already included." */
export function alreadyText(names) {
  const list = [...new Set(names)];
  const joined = list.length <= 1 ? (list[0] || 'This folder') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
  return `${joined} ${list.length > 1 ? 'are' : 'is'} already included.`;
}

/**
 * The browser picker refused a system-sensitive folder (§3.9 "Browser folder blocked"): the web engine reports it as
 * E_PERMISSION {reason:'refused'}; 'blocked' and a raw SecurityError mean the same.
 */
export function isFolderBlocked(e) {
  if (!e) return false;
  if (e.name === 'SecurityError') return true;
  const reason = e.details && e.details.reason;
  return reason === 'refused' || reason === 'blocked';
}

/** Said before the picker opens on Windows (what the browsers refuse there: tests/windows/facts.spec.mjs). */
export const WINDOWS_TIP = 'Browsers don\u2019t open all of Documents, Desktop or Downloads: pick a folder inside them. In OneDrive, files that are only online are downloaded when Sift reads them.';

/** §3.9 text, naming the refused folder when the engine knows it. */
export function blockedText(e, windows = isWindows) {
  const name = e && e.details && (e.details.name || e.details.folder);
  const what = name ? `your whole ${name} folder` : 'that folder';
  if (windows) return `Browsers don't let websites open ${what} on Windows. Pick a folder inside it. Pictures, Music, Videos and OneDrive open as they are.`;
  return `Chrome doesn't let websites open ${what}. Pick a folder inside it, or use the Mac app for whole-Mac search.`;
}

/** Walk dropped DataTransfer items into RootSources (browser). Files get webkitRelativePath like the input gives. */
export async function sourcesFromDrop(dt, caps) {
  const items = [...(dt.items || [])].filter((i) => i.kind === 'file');
  const out = [];
  const loose = [];
  const files0 = items.map((i) => i.getAsFile());      // before any await: a DataTransfer is empty once the event is over
  // Chromium: live folders through FS Access handles
  if (caps.directoryPicker && items.length && typeof items[0].getAsFileSystemHandle === 'function') {
    const handles = await Promise.all(items.map((i) => i.getAsFileSystemHandle().catch(() => null)));
    for (let k = 0; k < handles.length; k++) {
      const hd = handles[k];
      if (hd && hd.kind === 'directory') out.push({ source: 'handle', handle: hd });
      else { const f = files0[k]; if (f) loose.push(f); }
    }
  } else {
    const entries = items.map((i) => (typeof i.webkitGetAsEntry === 'function' ? i.webkitGetAsEntry() : null));
    for (let k = 0; k < items.length; k++) {
      const en = entries[k];
      if (en && en.isDirectory) {
        const files = [];
        await walkEntry(en, en.name, files);
        out.push({ source: 'files', files, name: en.name });
      } else {
        const f = files0[k];
        if (f) loose.push(f);
      }
    }
  }
  if (loose.length) out.push({ source: 'files', files: loose, name: `Dropped files ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` });
  return out;
}

async function walkEntry(entry, rel, out) {
  if (entry.isFile) {
    const f = await new Promise((res) => entry.file(res, () => res(null)));
    if (f) {
      // SPEC-GAP: RootSource {source:'files'} carries File[] only; dropped files get the same webkitRelativePath an
      // <input webkitdirectory> would give ("<folder>/<rel>") as an own property, so P07 can read relPaths in the page.
      try { Object.defineProperty(f, 'webkitRelativePath', { value: rel, configurable: true }); } catch { /* read-only */ }
      out.push(f);
    }
    return;
  }
  if (!entry.isDirectory) return;
  const reader = entry.createReader();
  for (;;) {
    const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
    if (!batch.length) break;
    for (const e of batch) await walkEntry(e, `${rel}/${e.name}`, out);
  }
}

/** Files from <input webkitdirectory> → one RootSource per top folder. */
export function sourcesFromInput(fileList) {
  const groups = new Map();
  for (const f of [...(fileList || [])]) {
    const top = (f.webkitRelativePath || f.name).split('/')[0] || 'Folder';
    if (!groups.has(top)) groups.set(top, []);
    groups.get(top).push(f);
  }
  return [...groups.entries()].map(([name, files]) => ({ source: 'files', files, name }));
}

// ------------------------------------------------------------------------------------------------ helper choices
const modelBytes = (m) => Number(m && (m.downloadBytes || m.bytes)) || 0;
/** The feature a model serves: ModelState.feature (v2), else guessed from its id and label (older engines). */
function featureOf(m) {
  if (m.feature === 'speech') return 'speech';
  if (m.feature === 'photos' || m.feature === 'ocr') return 'photos';
  if (m.feature) return null;
  const s = `${m.id} ${m.label}`;
  if (/whisper|speech/i.test(s)) return 'speech';
  return /clip|label|photo|ocr|tesseract|text in/i.test(s) ? 'photos' : null;
}

/** Helpers Sift suggests at first run: the bundle, minus what is built in, optional, legacy or already here. */
export function offeredModels(models) {
  return (models || []).filter((m) => m && m.bundle && !m.auto && m.state !== 'ready' && m.role !== 'optional' && m.role !== 'legacy');
}

/**
 * The switches of step 2: [{id, icon, tint, label, hint, ids, bytes, host}], one per feature with something to
 * download. Mac: one choice for its whole bundle (`ids: ['bundle']`).
 */
export function featureChoices(models, { mac = false, caps = {} } = {}) {
  const list = offeredModels(models);
  const pack = (id, icon, tint, label, hint, ms, ids) => ({ id, icon, tint, label, hint, ids: ids || ms.map((m) => m.id),
    bytes: ms.reduce((n, m) => n + modelBytes(m), 0), host: ms[0].host || '' });
  if (mac) {
    if (!list.length || caps.transcribeAudio === false) return [];
    const meaning = list.some((m) => m.feature === 'meaning');
    const photos = list.some((m) => m.feature === 'photos');               // the Windows program
    return [pack('speech', 'waveform', 'audio', photos ? "What's said in recordings and videos, what photos show, and what files mean" : meaning ? "What's said in recordings and videos, and what files mean" : "What's said in recordings and videos",
      'Find a voice memo by any sentence in it', list, ['bundle'])];
  }
  const out = [];
  const speech = caps.transcribeAudio === false ? [] : list.filter((m) => featureOf(m) === 'speech');
  const photos = list.filter((m) => featureOf(m) === 'photos');
  if (speech.length) out.push(pack('speech', 'waveform', 'audio', "What's said in recordings and videos", 'Find a voice memo by any sentence in it', speech));
  if (photos.length) out.push(pack('photos', 'photo', 'photo', "What's in your photos", 'Find a picture by what it shows', photos));
  return out;
}

/** The one line under the switches. */
export function downloadLine(choices, bytesText) {
  if (!choices.length) return 'Off. Nothing is downloaded; you can add this later in Settings.';
  const bytes = choices.reduce((n, c) => n + c.bytes, 0);
  const host = choices[0].host;
  return `Downloads in the background from ${host === 'this site' || !host ? 'this site' : host} · ${bytesText(bytes)} · nothing is uploaded`;
}

/** Helpers default on, except when the browser asks to save data. */
export function helpersDefaultOn(nav = globalThis.navigator) {
  return !(nav && nav.connection && nav.connection.saveData === true);
}

// ------------------------------------------------------------------------------------------------ adding folders
/** Display name of a RootSource. */
export function sourceName(src) {
  return (src && src.path ? String(src.path).split('/').filter(Boolean).pop() : (src && (src.name || (src.handle && src.handle.name)))) || 'Folder';
}

/**
 * Add each source → {added: Root[], already: names, failed: [{src, name, error}]}. One that is already a source is
 * "already included" (a success), not an error. One that fails does not stop the others; when nothing at all could be
 * added, the first error is thrown.
 */
export async function addSources(engine, sources) {
  const added = [];
  const already = [];
  const failed = [];
  for (const src of sources || []) {
    try {
      added.push(await engine.addRoot(src));
    } catch (e) {
      if (quiet(e)) continue;
      // a folder inside one that is already added is searched too: nothing to do, and no reason for an error
      if (isSameRoot(e) || (e && e.code === 'E_CONFLICT' && e.details && e.details.reason === 'inside_root')) { already.push(sourceName(src)); continue; }
      failed.push({ src, name: sourceName(src), error: e });
      if (saidByDemo(engine, e)) break;                  // it refuses every folder, and says so each time
    }
  }
  if (failed.length && !added.length && !already.length) throw failed[0].error;
  return { added, already, failed };
}

/** The sample library refused a folder: its own notice says so already. */
export function saidByDemo(engine, e) {
  return Boolean(engine.info && engine.info.demo && e && e.code === 'E_UNSUPPORTED');
}

/** "Couldn't add Trips and Work. The disk is full." '' when nothing failed. */
export function failedText(failed) {
  if (!failed || !failed.length) return '';
  const names = [...new Set(failed.map((f) => f.name))];
  const joined = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `Couldn't add ${joined}. ${[...new Set(failed.map((f) => errorText(f.error)))].join(' ')}`;
}

/** What to say after folders were added outside the Welcome sheet (Home, the drop overlay). '' = nothing. */
export function addedText({ added = [], already = [] }) {
  const denied = added.filter((r) => r && r.state === 'needs_permission').map((r) => r.name);
  if (denied.length) return WINDOWS_PROGRAM ? `Windows didn't allow ${denied.join(', ')}.` : `macOS didn't allow ${denied.join(', ')}. Sift will show how to turn it on.`;
  if (added.length) return `Finding files in ${added.length === 1 ? added[0].name : plural(added.length, 'folder')}… Names are searchable in a few seconds.`;
  return already.length ? alreadyText(already) : '';
}

const GLYPHS = [['photo', 'photo'], ['waveform', 'audio'], ['video', 'video'], ['code', 'code']];

export function mount(ctx) {
  bind(ctx);
  const { dom, store, engine } = ctx;
  const h = dom.h;
  const root = dom.slot('welcome');
  if (!root) return () => {};
  dom.clear(root);
  const F = fx(ctx.fmt);
  const mac = () => (engine.info && engine.info.engine) === 'mac' || Boolean((engine.capabilities || {}).nativeFolderDialog);

  const off = bindSheet(ctx, 'welcome', root, () => {
    const caps = engine.capabilities || {};
    const isMac = mac();
    const frame = sheetFrame(ctx, { name: 'welcome', title: "Find any file by what's in it", size: 'md', className: 'welcome-sheet' });
    const title = frame.box.querySelector('.sheet-title');
    title.setAttribute('tabindex', '-1');
    title.setAttribute('data-autofocus', '');            // a sheet opens on its heading, not on a ringed button
    let alive = true;
    let busy = false;
    let step = 1;
    let stepOff = () => {};                              // listeners and timers of the current step
    const status = h('p', { class: 'sheet-status welcome-status', role: 'status', 'aria-live': 'polite' });
    const setStatus = (parts, kind) => {
      dom.clear(status);
      put(status, [].concat(parts));
      status.className = ['sheet-status welcome-status', kind && `is-${kind}`].filter(Boolean).join(' ');
    };
    const dots = (n) => h('span', { class: 'welcome-dots', 'aria-label': `Step ${n} of 3`, role: 'img' },
      [1, 2, 3].map((i) => h('span', { class: i === n ? 'on' : null })));

    function showStep(n, heading, fill) {
      stepOff();
      stepOff = () => {};
      step = n;
      frame.box.dataset.step = String(n);
      frame.setTitle(heading);
      dom.clear(frame.body); dom.clear(frame.foot);
      frame.body.scrollTop = 0;
      const o = fill();
      if (o) stepOff = o;
      applyCapabilities(frame.el, caps);
      if (n > 1) title.focus({ preventScroll: true });
    }

    // ------------------------------------------------------------ the helpers switch (step 1)
    let wantHelpers = helpersDefaultOn();
    let helpersByHand = false;                           // the person moved the switch themselves
    const choicesNow = () => featureChoices(store.get('models'), { mac: isMac, caps });
    const speechId = uid('speech');
    const speechBox = h('input', { type: 'checkbox', id: speechId, class: 'switch' });
    speechBox.checked = wantHelpers;
    speechBox.addEventListener('change', () => { wantHelpers = speechBox.checked; helpersByHand = true; renderSpeech(); });
    const speechText = h('span', { class: 'check-text' });
    const speechIcon = h('span', { class: 'kind-tile s32 cont k-audio', 'aria-hidden': 'true' });
    const speechRow = h('label', { class: 'welcome-speech', for: speechId }, speechIcon, speechText, speechBox);
    const renderSpeech = () => {
      const cs = choicesNow();
      speechRow.hidden = !cs.length;
      if (!cs.length) return;
      const label = cs.length > 1 ? 'Also understand speech and photos' : `Also understand ${cs[0].label[0].toLowerCase()}${cs[0].label.slice(1)}`;
      dom.clear(speechText); dom.clear(speechIcon);
      speechIcon.className = `kind-tile s32 cont k-${cs[0].tint}`;
      put(speechIcon, dom.icon(cs.length > 1 ? 'sparkle' : cs[0].icon));
      put(speechText, h('span', { class: 'check-label' }, label), h('span', { class: 'check-hint' }, downloadLine(wantHelpers ? cs : [], F.bytes)));
    };
    renderSpeech();
    const offModels = store.on('models', () => { if (step === 1) renderSpeech(); });

    const startIds = (ids) => {
      if (!ids.length) return;
      downloadHelpers(engine, store, ids).catch((e) => { if (!quiet(e)) pushToast(store, errorText(e)); });
    };

    // ------------------------------------------------------------ after the folder
    function finish() {
      if (!alive) return;
      store.set({ sheet: null });
    }
    /** Folders were added (or were there already): start the helpers, then step 2 or 3. */
    function proceed({ added, already, failed }) {
      if (failed && failed.length) pushToast(store, failedText(failed));
      if (!alive) return;
      const choices = choicesNow();
      if (wantHelpers && choices.length) startIds(choices.flatMap((c) => c.ids));
      const denied = added.filter((r) => r && r.state === 'needs_permission');
      if (denied.length || !added.length) {
        const text = addedText({ added, already });
        store.set({ sheet: null });
        if (text) pushToast(store, text);
        return;
      }
      if (choices.length > 1 && !(helpersByHand && !wantHelpers)) understandStep(choices, added);
      else doingStep(added);
    }

    // ------------------------------------------------------------ step 2: what should Sift understand?
    function understandStep(choices, added) {
      showStep(2, 'What should Sift understand?', () => {
        const on = new Map(choices.map((c) => [c.id, wantHelpers]));
        const line = h('p', { class: 'welcome-total', role: 'status' });
        const rows = choices.map((c) => {
          const id = uid('feature');
          const box = h('input', { type: 'checkbox', class: 'switch', id, 'data-feature': c.id });
          box.checked = on.get(c.id);
          const hint = h('span', { class: 'check-hint' });
          box.addEventListener('change', () => {
            on.set(c.id, box.checked);
            if (box.checked) startIds(c.ids);
            else for (const m of modelsOf(c)) if (m.state !== 'ready') cancelModel(engine, m.id).catch(() => {});
            render();
          });
          return { c, hint, el: h('label', { class: 'welcome-feature', for: id, 'data-feature': c.id },
            h('span', { class: `kind-tile s32 cont k-${c.tint}`, 'aria-hidden': 'true' }, dom.icon(c.icon)),
            h('span', { class: 'check-text' }, h('span', { class: 'check-label' }, c.label), hint), box) };
        });
        const modelsOf = (c) => (store.get('models') || []).filter((m) => m && c.ids.includes(m.id));
        const render = () => {
          for (const r of rows) {
            const ms = modelsOf(r.c);
            const active = ms.find((m) => ['downloading', 'verifying', 'preparing', 'failed'].includes(m.state));
            const ready = ms.length > 0 && ms.every((m) => m.state === 'ready');
            r.hint.textContent = ready ? `${r.c.hint} · ready`
              : on.get(r.c.id) && active ? stateText(active, F) : `${r.c.hint} · ${F.bytes(r.c.bytes)}`;
          }
          line.textContent = downloadLine(choices.filter((c) => on.get(c.id)), F.bytes);
        };
        render();
        const next = h('button', { type: 'button', class: 'btn primary btn-lg' }, 'Continue');
        next.addEventListener('click', () => doingStep(added));
        put(frame.body, h('p', { class: 'sheet-lede' }, 'Text in documents, code and pictures is always read. These two need a one-time download, and everything runs on this device.'),
          h('div', { class: 'welcome-features' }, rows.map((r) => r.el)), line);
        put(frame.foot, dots(2), h('div', { class: 'sheet-actions' }, next));
        // Left alone until everything is read: nobody is choosing any more, so do not keep the app covered.
        const t0 = Date.now();
        let touched = false;
        const touch = () => { touched = true; };
        frame.box.addEventListener('pointerdown', touch);
        frame.box.addEventListener('keydown', touch);
        const timer = setInterval(() => {
          if (!touched && Date.now() - t0 >= UNATTENDED_MS && queueIdle(store.get('queue'), store.get('roots'), store.get('models'))) finish();
        }, 400);
        const offM = store.on('models', render);
        return () => { clearInterval(timer); offM(); frame.box.removeEventListener('pointerdown', touch); frame.box.removeEventListener('keydown', touch); };
      });
    }

    // ------------------------------------------------------------ step 3: what Sift is doing
    function doingStep(added) {
      showStep(3, "Here's what Sift is doing", () => {
        const list = h('ul', { class: 'welcome-doing' });
        const items = [['scan', null], ...firstRunStages(null, [], []).map((s) => [s.id, s])].map(([id]) => {
          const mark = h('span', { class: 'wd-mark', 'aria-hidden': 'true' });
          const value = h('span', { class: 'wd-value' });
          const el = h('li', { 'data-stage': id }, mark, h('span', { class: 'wd-label' }, ctx.fmt.stageLabel ? ctx.fmt.stageLabel(id) : id), value);
          put(list, el);
          return { id, el, mark, value, state: null };
        });
        const set = (it, state, value) => {
          it.value.textContent = value;
          if (it.state === state) return;
          it.state = state;
          it.el.className = `is-${state}`;
          dom.clear(it.mark);
          if (state === 'done') put(it.mark, dom.icon('check'));
        };
        const render = () => {
          const q = store.get('queue');
          const roots = store.get('roots');
          const files = firstRunCounts(q, store.get('home')).files;
          const scanning = isScanning(q, roots);
          const st = new Map(firstRunStages(q, roots, store.get('models'), store.get('home')).map((s) => [s.id, s]));
          for (const it of items) {
            if (it.id === 'scan') { set(it, scanning ? 'run' : 'done', files ? F.count(files) : ''); continue; }
            const s = st.get(it.id);
            const text = { wait: '', none: 'None found', off: 'Needs a helper', helper: 'After the download' }[s.state];
            set(it, s.state, text !== undefined ? text : `${F.count(s.done)}${s.state === 'run' && s.total > s.done ? ` of ${F.count(s.total)}` : ''}`);
          }
        };
        render();
        const go = h('button', { type: 'button', class: 'btn primary btn-lg' }, 'Start searching');
        go.addEventListener('click', finish);
        const names = added.length === 1 ? added[0].name : plural(added.length, 'folder');
        put(frame.body, h('p', { class: 'sheet-lede' }, 'Finding files in ', h('strong', null, names), '. You can search right away; more turns up as Sift reads.'), list);
        put(frame.foot, dots(3), h('div', { class: 'sheet-actions' }, go));
        const t0 = Date.now();
        const timer = setInterval(() => {
          const ms = Date.now() - t0;
          if (ms >= DOING_MS.max || (ms >= DOING_MS.min && queueIdle(store.get('queue'), store.get('roots'), store.get('models')))) finish();
        }, 200);
        const offs = [store.on('queue', render), store.on('roots', render), store.on('models', render), store.on('home', render)];
        return () => { clearInterval(timer); offs.forEach((f) => f()); };
      });
    }

    // ------------------------------------------------------------ drag and drop (anywhere while step 1 is open)
    const onDragOver = (ev) => {
      ev.preventDefault();
      if (busy || step !== 1) { if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'none'; return; }
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
      frame.box.classList.add('is-dragging');
    };
    const onDragLeave = (ev) => { if (!ev.relatedTarget || !frame.el.contains(ev.relatedTarget)) frame.box.classList.remove('is-dragging'); };
    const onDrop = async (ev) => {
      ev.preventDefault();
      frame.box.classList.remove('is-dragging');
      if (busy || step !== 1) return;
      busy = true;
      try {
        const sources = isMac ? await engine.droppedPaths() : await sourcesFromDrop(ev.dataTransfer, caps);
        if (!sources || !sources.length) { if (alive) setStatus('Drop a folder to add it.'); busy = false; return; }
        if (isMac) {
          const drops = sources.map((s) => addExtra(s, true));
          setStatus('Adding the dropped folders…');
          let r;
          try { r = await addSources(engine, sources); } catch (e) { drops.forEach(dropExtra); throw e; }
          const { added, already, failed } = r;
          if (!alive) return;
          for (const x of drops) if (failed.some((f) => f.src === x.src)) dropExtra(x);
          for (const r of added) { markAdded(r.name); dropped.push(r); }
          for (const n of already) markAdded(n, true);
          setStatus([added.length ? `Added ${added.map((r) => r.name).join(', ')}.` : '', already.length ? alreadyText(already) : '', failedText(failed)].filter(Boolean).join(' '),
            failed.length ? 'error' : (added.length || already.length) ? 'ok' : undefined);
        } else {
          setStatus('Adding…');
          proceed(await addSources(engine, sources));
        }
      } catch (e) {
        if (alive && !quiet(e)) setStatus(errorText(e), 'error');
      }
      busy = false;
    };
    frame.el.addEventListener('dragover', onDragOver);
    frame.el.addEventListener('dragleave', onDragLeave);
    frame.el.addEventListener('drop', onDrop);

    // ------------------------------------------------------------ step 1, Mac
    const extras = [];                     // picked or dropped sources
    const dropped = [];                    // roots added by a drop, before Start
    const folderGrid = h('div', { class: 'folder-grid', role: 'group', 'aria-label': 'Folders to search' });
    const addExtra = (src, added) => {
      const e = { src, name: sourceName(src), on: true, added: Boolean(added) };
      extras.push(e);
      e.tile = tile(e, true);
      folderGrid.insertBefore(e.tile, folderGrid.querySelector('.folder-add'));
      return e;
    };
    /** A dropped folder that could not be added leaves the list (it can be dropped or picked again). */
    const dropExtra = (e) => { extras.splice(extras.indexOf(e), 1); e.tile.remove(); };
    /** Mark a tile (standard or extra) as added, or as already included. */
    const markAdded = (name, already) => {
      const e = extras.find((x) => x.name === name);
      if (e) e.added = true;
      const t = folderGrid.querySelector(`[data-folder="${CSS.escape(name)}"]`);
      if (!t) return;
      t.classList.add('is-added');
      if (already) t.classList.add('is-included');
      const cb = t.querySelector('input[type="checkbox"]');
      if (cb) cb.disabled = true;
      let badge = t.querySelector('.folder-badge');
      if (!badge) { badge = h('span', { class: 'folder-badge' }); t.appendChild(badge); }
      badge.textContent = already ? 'Already included' : 'Added';
    };
    const tile = (f, extra) => {
      const id = uid('fd');
      const cb = h('input', { type: 'checkbox', class: 'check', id, disabled: Boolean(f.added) });
      cb.checked = f.on;
      cb.addEventListener('change', () => { f.on = cb.checked; });
      return h('label', { class: ['folder-tile', extra && 'is-extra', f.added && 'is-added'], for: id, 'data-folder': f.name },
        cb, dom.icon('folder'), h('span', { class: 'folder-name' }, f.name), f.added ? h('span', { class: 'folder-badge' }, 'Added') : null);
    };

    const macBody = () => {
      const folders = (WINDOWS_PROGRAM ? WINDOWS_FOLDERS : MAC_FOLDERS).map((f) => ({ ...f }));
      for (const f of folders) put(folderGrid, tile(f));
      const addBtn = h('button', { type: 'button', class: 'folder-tile folder-add', 'data-cap': 'nativeFolderDialog' }, dom.icon('plus'), h('span', null, 'Add another folder…'));
      addBtn.addEventListener('click', async () => {
        try {
          const picked = await engine.pickFolders();
          // the same folder picked twice is listed once; a folder that is already a source (e.g. Documents picked
          // by its full path) is sorted out by addRoot (same_root → "already included")
          for (const s of picked || []) if (!extras.some((x) => x.src.path === s.path)) addExtra(s);
        } catch (e) { if (!quiet(e)) setStatus(errorText(e), 'error'); }
      });
      put(folderGrid, addBtn);
      const start = h('button', { type: 'button', class: 'btn primary btn-lg' }, 'Start');
      let leftover = null;                   // after problems, "Continue" goes on with what was added
      start.addEventListener('click', async () => {
        if (leftover) { proceed(leftover); return; }
        if (busy) return;
        busy = true;
        start.disabled = true;
        for (const i of folderGrid.querySelectorAll('input, button')) i.disabled = true;
        const queue = [...folders.filter((f) => f.on).map((f) => ({ name: f.name, src: { source: 'path', path: `~/${f.name}` } })),
          ...extras.filter((x) => x.on && !x.added).map((x) => ({ name: x.name, src: x.src }))];
        const added = [...dropped];
        const already = [];
        const problems = [];
        for (const item of queue) {
          if (!alive) return;
          setStatus([WINDOWS_PROGRAM ? 'Adding ' : 'macOS is asking about ', h('strong', null, item.name), '…']);
          try {
            added.push(await engine.addRoot(item.src));
            markAdded(item.name);
          } catch (e) {
            if (quiet(e)) continue;
            if (isSameRoot(e)) { already.push(item.name); markAdded(item.name, true); continue; }
            problems.push(`${item.name}: ${errorText(e)}`);
          }
        }
        busy = false;
        if (problems.length && alive) {
          setStatus(problems.join(' '), 'error');
          start.disabled = false; start.textContent = 'Continue';
          leftover = { added, already };
          return;
        }
        proceed({ added, already });
      });
      put(frame.body,
        folderGrid,
        h('div', { class: 'drop-zone is-slim', 'aria-hidden': 'true' }, '…or drop folders here'),
        speechRow,
        h('p', { class: 'welcome-tip' }, WINDOWS_PROGRAM ? 'Files that are only online in OneDrive are found by name. Sift never downloads them.' : 'macOS asks once for each folder. For the Photos app, export originals (File → Export) to a folder in Pictures.'),
        status);
      put(frame.foot, dots(1), h('div', { class: 'sheet-actions' }, start));
    };

    // ------------------------------------------------------------ step 1, browser
    const webBody = () => {
      const snapshot = !caps.directoryPicker;
      const dirInput = h('input', { type: 'file', class: 'p12-offscreen', webkitdirectory: '', multiple: '', tabindex: '-1', 'aria-hidden': 'true' });
      const choose = h('button', { type: 'button', class: 'btn primary btn-lg' }, h('span', null, 'Choose a folder'));
      const run = async (getSources) => {
        if (busy) return;
        busy = true; choose.disabled = true;
        try {
          const sources = await getSources();
          if (sources && sources.length) { setStatus('Adding…'); proceed(await addSources(engine, sources)); }
        } catch (e) {
          if (alive && !quiet(e)) {
            if (isFolderBlocked(e)) {
              // §3.9 "Browser folder blocked": the picker refused a system-sensitive folder
              const again = h('button', { type: 'button', class: 'btn welcome-again' }, 'Choose a folder');
              again.addEventListener('click', pick);
              setStatus([blockedText(e), ' ', again], 'error');
            } else setStatus(errorText(e), 'error');
          }
        }
        busy = false; choose.disabled = false;
      };
      // pickFolders must run inside the click (user activation): call it synchronously from the handler.
      const pick = () => {
        if (busy) return;
        if (snapshot) { dirInput.click(); return; }
        const p = engine.pickFolders();
        run(() => p);
      };
      choose.addEventListener('click', pick);
      dirInput.addEventListener('change', () => { const src = sourcesFromInput(dirInput.files); dirInput.value = ''; run(async () => src); });

      const restoreInput = h('input', { type: 'file', class: 'p12-offscreen', accept: '.json,application/json', tabindex: '-1', 'aria-hidden': 'true' });
      const restore = h('button', { type: 'button', class: 'welcome-quiet' }, 'Restore tags from a backup file…');
      restore.addEventListener('click', () => restoreInput.click());
      restoreInput.addEventListener('change', async () => {
        const f = restoreInput.files && restoreInput.files[0];
        restoreInput.value = '';
        if (!f) return;
        try {
          const doc = JSON.parse(await f.text());
          const r = await engine.importUserData(doc);
          if (!alive) return;
          setStatus(!r.matched ? `Kept the tags for ${plural(r.pending, 'file')}. They appear when you add their folder.`
            : r.pending ? `Restored tags for ${plural(r.matched, 'file')}. ${plural(r.pending, 'more file')} will get theirs when you add their folder.`
            : `Restored tags for ${plural(r.matched, 'file')}.`, 'ok');
        } catch (e) {
          if (alive) setStatus(e instanceof SyntaxError ? 'This is not a Sift backup file.' : errorText(e), 'error');
        }
      });

      const demo = Boolean(engine.info && engine.info.demo);
      put(frame.body,
        h('div', { class: 'drop-zone cont' },
          h('span', { class: 'dz-icon', 'aria-hidden': 'true' }, dom.icon('folder')), choose,
          h('span', { class: 'dz-text' }, 'or drop files and folders here'), dirInput),
        demo ? null : h('p', { class: 'welcome-sample' }, 'Not ready? ', h('a', { class: 'link', href: './?demo' }, 'Look around with sample files', dom.icon('arrow-right'))),
        snapshot ? h('p', { class: 'welcome-note' }, "This browser can read a copy of a folder, but can't watch it or change it. Drop the folder again any time to pick up new files. Chrome and Edge can do both.") : null,
        snapshot && isWebKitBrowser() ? h('p', { class: 'welcome-note is-warn' }, "Safari deletes a website's data after 7 days without a visit. Export your tags (Settings → Privacy) to keep them.") : null,
        isWindows && caps.directoryPicker ? h('p', { class: 'welcome-note' }, WINDOWS_TIP) : null,
        speechRow,
        status);
      put(frame.foot, restore, restoreInput, dots(1), isWindows ? h('span') : h('a', { href: '../#mac', class: 'welcome-quiet' }, 'Or get the Mac app →'));
    };

    // ------------------------------------------------------------ open on step 1
    const heading = frame.box.querySelector('.sheet-heading');
    heading.insertBefore(h('div', { class: 'welcome-glyphs', 'aria-hidden': 'true' }, GLYPHS.map(([icon, tint], i) =>
      h('span', { class: `wg wg-${i + 1}` }, h('span', { class: 'wg-off' }, dom.icon(icon)), h('span', { class: `wg-on kind-tile k-${tint}` }, dom.icon(icon))))), title);
    heading.appendChild(h('p', { class: 'welcome-lede' }, isMac ? 'Text in photos, words in recordings, functions in code. Sift reads your files where they are, on '.concat(THIS_COMPUTER, '.')
      : 'Text in photos, words in recordings, functions in code. Your files stay on this device; nothing is uploaded.'));
    showStep(1, "Find any file by what's in it", () => { if (isMac) macBody(); else webBody(); });
    return { frame, cleanup: () => { alive = false; stepOff(); offModels(); } };
  });

  // First run (§3.9 "Empty library": no roots → Welcome).
  if (!(store.get('roots') || []).length && !store.get('sheet')) store.set({ sheet: 'welcome', sheetArgs: {} });
  return () => { off(); dom.clear(root); };
}
