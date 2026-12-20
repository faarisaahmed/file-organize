// View 'welcome' (docs/SPEC.md §3.8, §3.9 "Empty library", §10.5, §10.8): first run — choose folders. Owner: P12.
// Mac: standard folders (Desktop, Documents, Downloads, Pictures, Movies ticked; Music not), "Add another folder…"
// (native dialog), drop folders (droppedPaths), speech checkbox → downloadModels(['bundle']).
// Browser: "Choose a folder" (directory picker, or <input webkitdirectory> in snapshot mode), drop files/folders,
// computed speech download size, "Restore tags from a backup file…" (importUserData).
import { applyCapabilities } from '../../engine/contract.js';
import { startDownload as downloadHelpers } from './helpers.js';
import { put, bind, sheetFrame, bindSheet, fx, plural, pushToast, errorText, quiet, isWebKitBrowser, uid } from './toasts.js';

export const KEYS = [];

// The UI does not know the home folder: standard folders are sent as "~/<name>" and the Mac addRoot expands a
// leading "~/" to the user's home. A folder that is already a source (picked twice, or a standard folder picked by
// its full path) comes back as E_CONFLICT {reason:'same_root'}: shown as "already included", never as an error.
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

/** §3.9 text, naming the refused folder when the engine knows it. */
export function blockedText(e) {
  const name = e && e.details && (e.details.name || e.details.folder);
  const what = name ? `your whole ${name} folder` : 'that folder';
  return `Chrome doesn't let websites open ${what}. Pick a folder inside it, or use the Mac app for whole-Mac search.`;
}

/** Walk dropped DataTransfer items into RootSources (browser). Files get webkitRelativePath like the input gives. */
export async function sourcesFromDrop(dt, caps) {
  const items = [...(dt.items || [])].filter((i) => i.kind === 'file');
  const out = [];
  const loose = [];
  // Chromium: live folders through FS Access handles
  if (caps.directoryPicker && items.length && typeof items[0].getAsFileSystemHandle === 'function') {
    const handles = await Promise.all(items.map((i) => i.getAsFileSystemHandle().catch(() => null)));
    for (let k = 0; k < handles.length; k++) {
      const hd = handles[k];
      if (hd && hd.kind === 'directory') out.push({ source: 'handle', handle: hd });
      else { const f = items[k].getAsFile(); if (f) loose.push(f); }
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
        const f = items[k].getAsFile();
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
    const frame = sheetFrame(ctx, { name: 'welcome', title: "Make your files searchable by what's inside them.", size: 'md', className: 'welcome-sheet' });
    frame.box.classList.add('is-hero');
    let alive = true;
    let busy = false;
    const status = h('p', { class: 'sheet-status welcome-status', role: 'status', 'aria-live': 'polite' });
    const setStatus = (parts, kind) => {
      dom.clear(status);
      for (const p of [].concat(parts)) put(status, typeof p === 'string' ? p : p);
      status.className = ['sheet-status welcome-status', kind && `is-${kind}`].filter(Boolean).join(' ');
    };

    // ---- speech checkbox (computed size)
    const speechId = uid('speech');
    const speechBox = h('input', { type: 'checkbox', id: speechId, checked: true });
    speechBox.checked = true;
    const speechText = h('span', { class: 'check-text' });
    const speechRow = h('label', { class: 'welcome-speech', for: speechId }, speechBox, dom.icon('wave'), speechText);
    const renderSpeech = () => {
      const b = bundleInfo(store.get('models'));
      speechRow.hidden = !b.want.length || !(caps.transcribeAudio !== false);
      const what = b.labels ? 'speech and photos' : 'speech';
      const host = b.host === 'this site' ? 'this site' : b.host || 'the internet';
      dom.clear(speechText);
      put(speechText, h('span', { class: 'check-label' }, `Also turn ${what} into searchable text`),
        h('span', { class: 'check-hint' }, `One-time download, ${F.bytes(b.bytes)} from ${host}. After that, everything stays offline.`));
    };
    renderSpeech();
    const offModels = store.on('models', renderSpeech);

    const startDownload = async () => {
      if (!speechBox.checked || speechRow.hidden) return;
      try { await downloadHelpers(engine, store, ['bundle']); } catch (e) { if (!quiet(e)) pushToast(store, errorText(e)); }
    };

    const nameOf = (src) => (src && src.path ? String(src.path).split('/').filter(Boolean).pop() : (src && (src.name || (src.handle && src.handle.name)))) || 'Folder';
    /** Add each source; one that is already a source is "already included" (a success), not an error. */
    const addSources = async (sources) => {
      const added = [];
      const already = [];
      for (const src of sources) {
        try {
          added.push(await engine.addRoot(src));
        } catch (e) {
          if (quiet(e)) continue;
          if (isSameRoot(e)) { already.push(nameOf(src)); continue; }
          throw e;
        }
      }
      return { added, already };
    };

    const finish = (added, already = []) => {
      if (!alive) return;
      store.set({ sheet: null });
      const denied = added.filter((r) => r && r.state === 'needs_permission').map((r) => r.name);
      if (denied.length) pushToast(store, `macOS didn't allow ${denied.join(', ')}. Sift will show how to turn it on.`);
      else if (added.length) pushToast(store, `Finding files in ${added.length === 1 ? added[0].name : plural(added.length, 'folder')}… Names are searchable in a few seconds.`);
      else if (already.length) pushToast(store, alreadyText(already));
    };

    // ---- drop zone (both)
    const dropZone = h('div', { class: 'drop-zone', 'aria-hidden': 'true' }, mac() ? '…or drop folders here' : '…or drop files and folders here');
    const onDragOver = (ev) => { if (busy) return; ev.preventDefault(); if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy'; frame.box.classList.add('is-dragging'); };
    const onDragLeave = (ev) => { if (ev.target === frame.box || !frame.box.contains(ev.relatedTarget)) frame.box.classList.remove('is-dragging'); };
    const onDrop = async (ev) => {
      ev.preventDefault();
      frame.box.classList.remove('is-dragging');
      if (busy) return;
      busy = true;
      try {
        const sources = mac() ? await engine.droppedPaths() : await sourcesFromDrop(ev.dataTransfer, caps);
        if (!sources || !sources.length) { busy = false; return; }
        if (mac()) {
          for (const s of sources) addExtra(s, true);
          setStatus('Adding the dropped folders…');
          const { added, already } = await addSources(sources);
          if (!alive) return;
          for (const r of added) markAdded(r.name);
          for (const n of already) markAdded(n, true);
          setStatus([added.length ? `Added ${added.map((r) => r.name).join(', ')}.` : '', added.length && already.length ? ' ' : '',
            already.length ? alreadyText(already) : ''].join(''), (added.length || already.length) ? 'ok' : undefined);
          busy = false;
        } else {
          setStatus('Adding…');
          const { added, already } = await addSources(sources);
          await startDownload();
          finish(added, already);
        }
      } catch (e) {
        busy = false;
        if (alive && !quiet(e)) setStatus(errorText(e), 'error');
      }
    };
    frame.box.addEventListener('dragover', onDragOver);
    frame.box.addEventListener('dragleave', onDragLeave);
    frame.box.addEventListener('drop', onDrop);

    // ---- Mac body
    const extras = [];                     // picked or dropped sources
    const folderGrid = h('div', { class: 'folder-grid', role: 'group', 'aria-label': 'Folders to search' });
    const addExtra = (src, added) => {
      const name = src.path ? src.path.split('/').filter(Boolean).pop() : src.name || 'Folder';
      const e = { src, name, on: true, added: Boolean(added) };
      extras.push(e);
      folderGrid.insertBefore(tile(e, true), folderGrid.querySelector('.folder-add'));
    };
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
      const cb = h('input', { type: 'checkbox', id, checked: f.on, disabled: Boolean(f.added) });
      cb.checked = f.on;
      cb.addEventListener('change', () => { f.on = cb.checked; });
      return h('label', { class: ['folder-tile', extra && 'is-extra', f.added && 'is-added'], for: id, 'data-folder': f.name },
        cb, dom.icon('folder'), h('span', { class: 'folder-name' }, f.name), f.added ? h('span', { class: 'folder-badge' }, 'Added') : null);
    };

    const macBody = () => {
      const folders = MAC_FOLDERS.map((f) => ({ ...f }));
      for (const f of folders) put(folderGrid, tile(f));
      const addBtn = h('button', { type: 'button', class: 'folder-tile folder-add', 'data-cap': 'nativeFolderDialog' }, h('span', { class: 'plus', 'aria-hidden': 'true' }, '+'), h('span', null, 'Add another folder…'));
      addBtn.addEventListener('click', async () => {
        try {
          const picked = await engine.pickFolders();
          // the same folder picked twice is listed once; a folder that is already a source (e.g. Documents picked
          // by its full path) is sorted out by addRoot (same_root → "already included")
          for (const s of picked || []) if (!extras.some((x) => x.src.path === s.path)) addExtra(s);
        } catch (e) { if (!quiet(e)) setStatus(errorText(e), 'error'); }
      });
      put(folderGrid, addBtn);
      const start = h('button', { type: 'button', class: 'btn primary btn-lg', 'data-autofocus': '' }, 'Start');
      let leftover = null;                   // after problems, "Continue" closes with what was added
      start.addEventListener('click', async () => {
        if (leftover) { finish(leftover); return; }
        if (busy) return;
        busy = true;
        start.disabled = true;
        for (const i of folderGrid.querySelectorAll('input, button')) i.disabled = true;
        const queue = [...folders.filter((f) => f.on).map((f) => ({ name: f.name, src: { source: 'path', path: `~/${f.name}` } })),
          ...extras.filter((x) => x.on && !x.added).map((x) => ({ name: x.name, src: x.src }))];
        const added = [];
        const already = [];
        const problems = [];
        for (const item of queue) {
          if (!alive) return;
          setStatus(['macOS is asking about ', h('strong', null, item.name), '…']);
          try {
            const r = await engine.addRoot(item.src);
            added.push(r);
            markAdded(item.name);
          } catch (e) {
            if (quiet(e)) continue;
            if (isSameRoot(e)) { already.push(item.name); markAdded(item.name, true); continue; }
            problems.push(`${item.name}: ${errorText(e)}`);
          }
        }
        await startDownload();
        if (problems.length && alive) {
          setStatus(problems.join(' '), 'error');
          start.disabled = false; start.textContent = 'Continue';
          busy = false;
          leftover = added;
          return;
        }
        finish(added, already);
      });
      put(frame.body, 
        h('p', { class: 'sheet-lede' }, 'Sift reads files where they are, on this Mac. Nothing is uploaded and nothing is moved.'),
        folderGrid,
        h('div', { class: 'welcome-drop-row' }, dropZone, h('span', { class: 'muted' }, 'macOS will ask once for each of these.')),
        speechRow,
        h('p', { class: 'welcome-tip' }, h('strong', null, 'Photos app: '), 'select photos → File → Export → Export Unmodified Originals → a folder in Pictures. Sift will pick them up.'),
        status);
      put(frame.foot, h('span'), h('div', { class: 'sheet-actions' }, start));
    };

    // ---- browser body
    const webBody = () => {
      const snapshot = !caps.directoryPicker;
      const dirInput = h('input', { type: 'file', class: 'p12-offscreen', webkitdirectory: '', multiple: '', tabindex: '-1', 'aria-hidden': 'true' });
      const choose = h('button', { type: 'button', class: 'btn primary btn-lg', 'data-autofocus': '' }, dom.icon('folder'), h('span', null, 'Choose a folder'));
      const run = async (getSources) => {
        if (busy) return;
        busy = true; choose.disabled = true;
        try {
          const sources = await getSources();
          if (!sources || !sources.length) { busy = false; choose.disabled = false; return; }
          setStatus('Adding…');
          const { added, already } = await addSources(sources);
          await startDownload();
          finish(added, already);
        } catch (e) {
          busy = false; choose.disabled = false;
          if (!alive || quiet(e)) return;
          if (isFolderBlocked(e)) {
            // §3.9 "Browser folder blocked": the picker refused a system-sensitive folder
            const again = h('button', { type: 'button', class: 'btn welcome-again' }, 'Choose a folder');
            again.addEventListener('click', pick);
            setStatus([blockedText(e), ' ', again], 'error');
            return;
          }
          setStatus(errorText(e), 'error');
        }
      };
      // pickFolders must run inside the click (user activation): call it synchronously from the handler.
      const pick = () => {
        if (snapshot) { dirInput.click(); return; }
        const p = engine.pickFolders();
        run(() => p);
      };
      choose.addEventListener('click', pick);
      dirInput.addEventListener('change', () => { const files = dirInput.files; run(async () => sourcesFromInput(files)); dirInput.value = ''; });

      const restoreInput = h('input', { type: 'file', class: 'p12-offscreen', accept: '.json,application/json', tabindex: '-1', 'aria-hidden': 'true' });
      const restore = h('button', { type: 'button', class: 'link-btn' }, 'Restore tags from a backup file…');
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

      put(frame.body, 
        h('p', { class: 'sheet-lede' }, 'Files stay in this browser. Nothing is uploaded, ever.'),
        snapshot ? h('p', { class: 'welcome-note' }, "This browser can read a copy of a folder, but can't watch it or change it. Drop the folder again any time to pick up new files.") : null,
        h('div', { class: 'welcome-choose' }, choose, dropZone, dirInput),
        h('p', { class: 'welcome-tip' }, 'Tip: pick a specific folder like ', h('em', null, 'Documents/Taxes'), ' or ', h('em', null, 'Pictures/Phone'), '.'),
        speechRow,
        snapshot && isWebKitBrowser() ? h('p', { class: 'welcome-note is-warn' }, "Safari deletes a website's data after 7 days without a visit. Export your tags (Settings → Privacy) to keep them.") : null,
        status);
      put(frame.foot, 
        h('p', { class: 'sheet-footnote' }, 'Works best in Chrome or Edge. For whole-Mac search, ', h('a', { href: '../#mac', class: 'link' }, 'get the Mac app →')),
        h('div', { class: 'sheet-actions' }, restore, restoreInput));
    };

    if (mac()) macBody(); else webBody();
    applyCapabilities(frame.el, caps);
    return { frame, cleanup: () => { alive = false; offModels(); } };
  });

  // First run (§3.9 "Empty library": no roots → Welcome).
  if (!(store.get('roots') || []).length && !store.get('sheet')) store.set({ sheet: 'welcome', sheetArgs: {} });
  return () => { off(); dom.clear(root); };
}
