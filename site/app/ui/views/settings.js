// View 'settings' (docs/SPEC.md §3.8 Settings — exactly six sections, §3.13, §5.5, §5.6, §10.8, §10.9). Owner: P12.
// Sources · Helpers · Reading · Privacy · History · About. ⌘, opens it.
import { applyCapabilities } from '../../engine/contract.js';
import { questionOf, skipText } from './folders.js';
import { put, bind, sheetFrame, bindSheet, fx, plural, pushToast, errorText, quiet, toggle, copyText, downloadBlob, isoDay, uid, trapFocus } from './toasts.js';
import { renderModelList, onStarting } from './helpers.js';
import { rootStateText } from './activity.js';
import { previewUndo } from './organize.js';
import { sourcesFromInput } from './welcome.js';

export const KEYS = [{ combo: 'Mod+,', scope: 'global', label: 'Settings' }];

export const SECTIONS = [
  ['sources', 'Sources'], ['helpers', 'Helpers'], ['reading', 'Reading'],
  ['privacy', 'Privacy'], ['history', 'History'], ['about', 'About'],
];
export const INSTALL_CMD = 'curl -fsSL https://faarisaahmed.github.io/file-organize/install.sh | bash';
const OCR_EXTRA = [['zh-Hans', 'Chinese'], ['ja-JP', 'Japanese'], ['ko-KR', 'Korean']];
const LANG_NAMES = { 'en-US': 'English', 'en-GB': 'English', 'fr-FR': 'French', 'it-IT': 'Italian', 'de-DE': 'German',
  'es-ES': 'Spanish', 'pt-BR': 'Portuguese', 'zh-Hans': 'Chinese (Simplified)', 'zh-Hant': 'Chinese (Traditional)',
  'yue-Hans': 'Cantonese', 'yue-Hant': 'Cantonese', 'ko-KR': 'Korean', 'ja-JP': 'Japanese', 'ru-RU': 'Russian', 'uk-UA': 'Ukrainian' };
const BATCH_STATE = { done: 'Done', partial: 'Partly done', undone: 'Undone', failed: 'Failed', applying: 'In progress', abandoned: 'Left as is', planned: 'Planned' };
const THIRD_PARTY = [
  ['SQLite', 'public domain'], ['highlight.js', 'BSD-3-Clause'], ['GitHub Linguist language data (v9.8.2)', 'MIT'],
  ['pdf.js', 'Apache-2.0'], ['tesseract.js', 'Apache-2.0'], ['transformers.js / ONNX Runtime', 'Apache-2.0 / MIT'],
  ['whisper.cpp and Whisper models', 'MIT'], ['Silero VAD', 'MIT'], ['mediabunny', 'MPL-2.0'], ['fflate', 'MIT'],
];

/** New OCR language list after ticking/unticking a CJK language: ticking puts it first (§3.8 Reading). */
export function ocrLanguagesWith(list, code, on) {
  const rest = (list || []).filter((c) => c !== code);
  const next = on ? [code, ...rest] : rest;
  return next.length ? next : ['en-US'];
}

export function mount(ctx) {
  bind(ctx);
  const { dom, keys, store, engine } = ctx;
  const h = dom.h;
  const root = dom.slot('settings');
  if (!root) return () => {};
  dom.clear(root);
  const F = fx(ctx.fmt);

  const offSheet = bindSheet(ctx, 'settings', root, (args) => {
    const caps = engine.capabilities || {};
    const isMac = (engine.info && engine.info.engine) === 'mac';
    let section = SECTIONS.some(([k]) => k === args.section) ? args.section : 'sources';
    const frame = sheetFrame(ctx, { name: 'settings', title: 'Settings', size: 'lg', className: 'settings-sheet' });
    let alive = true;
    const cleanups = [];
    const nav = h('nav', { class: 'settings-nav', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': 'Settings sections' });
    const panel = h('div', { class: 'settings-panel', role: 'tabpanel', tabindex: '-1' });
    frame.body.classList.add('settings-body');
    put(frame.body, nav, panel);
    frame.foot.remove();

    const flash = (text, kind) => {
      let s = panel.querySelector('.settings-flash');
      if (!s) { s = h('p', { class: 'settings-flash sheet-status', role: 'status' }); put(panel, s); }
      s.textContent = text || '';
      s.className = 'settings-flash sheet-status' + (kind ? ` is-${kind}` : '');
    };
    const setSetting = async (patch) => {
      try { await engine.setSettings(patch); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
    };
    const settings = () => store.get('settings') || {};
    const group = (title, ...kids) => h('section', { class: 'settings-group' }, title ? h('h2', { class: 'section-title' }, title) : null, ...kids);

    // ----------------------------------------------------------- confirm dialog (typed confirmation)
    const confirmDialog = ({ title, body, typed, confirmLabel, danger = true }) => new Promise((resolve) => {
      const iid = uid('confirm');
      const input = typed ? h('input', { type: 'text', id: iid, class: 'confirm-input', autocomplete: 'off', spellcheck: 'false', 'aria-label': `Type ${typed} to confirm` }) : null;
      const ok = h('button', { type: 'button', class: ['btn', danger ? 'danger' : 'primary'], disabled: Boolean(typed) }, confirmLabel);
      const cancel = h('button', { type: 'button', class: 'btn' }, 'Cancel');
      const box = h('div', { class: 'confirm-box', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', { class: 'confirm-title' }, title), ...[].concat(body).map((p) => (typeof p === 'string' ? h('p', null, p) : p)),
        typed ? h('label', { for: iid, class: 'confirm-label' }, 'Type ', h('strong', null, typed), ' to confirm') : null, input,
        h('div', { class: 'sheet-actions' }, cancel, ok));
      const layer = h('div', { class: 'confirm-layer' }, box);
      const untrap = trapFocus(box);
      const done = (v) => { untrap(); layer.remove(); resolve(v); frame.box.dispatchEvent(new CustomEvent('p12-confirm-closed')); };
      if (input) input.addEventListener('input', () => { ok.disabled = input.value.trim() !== typed; });
      if (input) input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ok.disabled) { ev.preventDefault(); done(true); } });
      ok.addEventListener('click', () => done(true));
      cancel.addEventListener('click', () => done(false));
      // Esc cancels this dialog only, not the whole Settings sheet
      box.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); done(false); } });
      frame.box.append(layer);
      (input || cancel).focus();
    });

    // ----------------------------------------------------------- Sources
    const renderSources = () => {
      const roots = store.get('roots') || [];
      const list = h('ul', { class: 'root-list' });
      for (const r of roots) put(list, rootCard(r));
      if (!roots.length) put(list, h('li', { class: 'empty-note' }, 'No folders yet. Add one to start searching.'));
      const dirInput = h('input', { type: 'file', class: 'p12-offscreen', webkitdirectory: '', multiple: '', tabindex: '-1', 'aria-hidden': 'true' });
      const addBtn = h('button', { type: 'button', class: 'btn primary' }, dom.icon('folder'), h('span', null, 'Add folder'));
      const add = async (p) => {
        try {
          const sources = await p;
          for (const s of sources || []) {
            try { await engine.addRoot(s); } catch (e) {
              if (quiet(e)) continue;
              flash(errorText(e), 'error');
            }
          }
        } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
      };
      addBtn.addEventListener('click', () => {
        if (!caps.nativeFolderDialog && !caps.directoryPicker) { dirInput.click(); return; }
        add(engine.pickFolders());              // inside the click (user activation)
      });
      dirInput.addEventListener('change', () => { const f = dirInput.files; add(Promise.resolve(sourcesFromInput(f))); dirInput.value = ''; });
      const snap = roots.some((r) => r.kind === 'snapshot') || caps.snapshotRoots;
      return [
        group(null, h('p', { class: 'section-lede' }, 'The folders Sift searches. Removing a folder only removes it from Sift’s index; your files are never touched.'),
          list, h('div', { class: 'row-actions' }, addBtn, dirInput),
          snap ? h('p', { class: 'muted' }, 'Live folders and file changes need Chrome, Edge or the Mac app.') : null),
      ];
    };

    const rootCard = (r) => {
      const st = rootStateText(r, caps);
      const facts = [plural(r.fileCount || 0, 'file')];
      if (r.lastScanAt && r.state !== 'scanning') facts.push(`checked ${F.relDate(r.lastScanAt, Date.now() / 1000)}`);
      if (r.volumeName && r.removable) facts.push(r.volumeName);
      const actions = h('div', { class: 'root-actions' });
      if (r.state === 'needs_permission') put(actions, h('button', { type: 'button', class: 'btn primary', onclick: async () => { try { await engine.reconnectRoot(r.id); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); } } }, isMac ? 'Open Privacy Settings' : 'Reconnect'));
      const review = (cls) => h('button', { type: 'button', class: cls, 'aria-label': `Review ${r.name}`, onclick: () => store.set({ sheet: 'folders', sheetArgs: { rootId: r.id, back: { sheet: 'settings', args: { section: 'sources' } } } }) }, 'Review');
      if (questionOf(r)) put(actions, review('btn primary'));
      else if (r.state === 'needs_attention') put(actions, h('button', { type: 'button', class: 'btn', onclick: async () => { try { await engine.rescan(r.id); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); } } }, 'Check again'));
      put(actions, h('button', { type: 'button', class: 'btn ghost', onclick: async () => {
        const yes = await confirmDialog({ title: `Remove ${r.name} from Sift?`, body: [`Sift forgets the ${plural(r.fileCount || 0, 'file')} it found there: their text, tags and stars. The files themselves stay exactly where they are.`], confirmLabel: 'Remove from Sift' });
        if (!yes) return;
        try { await engine.removeRoot(r.id); pushToast(store, `Removed ${r.name} from Sift. Your files were not touched.`); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
      } }, 'Remove'));
      const rules = h('details', { class: 'root-rules', 'data-focus-key': `rules-${r.id}` }, h('summary', null, 'Skip folders and private files'),
        globList(r, 'exclude', 'Skip these folders', 'Sift does not look inside them at all.', 'e.g. Archive/old or *.iso'),
        globList(r, 'namesOnly', 'Names only', 'Sift finds these by name but never reads inside them.', 'e.g. Clients/** or *.kdbx'),
        globList(r, 'include', 'Always include', 'Found even if .gitignore lists it or it looks like build output. A name alone means every folder of that name; /name only the one at the top.', 'e.g. /data or web/dist'),
        toggle(h, { id: `root-git-${r.id}`, label: 'Leave out what .gitignore lists', hint: 'In code projects: files the project itself does not keep.',
          checked: (r.settings || {}).respectGitignore !== false, onchange: async (on) => { try { await engine.setRootSettings(r.id, { respectGitignore: on }); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); } } }));
      const skipped = skipText(r.skipped);
      return h('li', { class: ['root-card', `is-${r.state}`], 'data-root': String(r.id) },
        h('div', { class: 'root-head' }, h('span', { class: 'root-icon', 'aria-hidden': 'true' }, dom.icon('folder')),
          h('div', { class: 'root-main' }, h('p', { class: 'root-name' }, h('bdi', null, r.name), h('span', { class: ['state-chip', `is-${r.state}`, r.kind === 'snapshot' && 'is-snapshot'] }, st)),
            h('p', { class: 'root-facts' }, r.path ? h('bdi', { class: 'root-path' }, r.path) : null, r.path ? ' · ' : null, facts.join(' · '))),
          actions),
        skipped ? h('p', { class: 'root-skips' }, h('span', null, skipped), questionOf(r) ? null : review('link-btn')) : null,
        rules);
    };

    const globList = (r, key, title, hint, placeholder) => {
      const vals = [...((r.settings && r.settings[key]) || [])];
      const ul = h('ul', { class: 'glob-list' });
      const save = async (next) => {
        try { await engine.setRootSettings(r.id, { [key]: next }); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
      };
      for (const v of vals) put(ul, h('li', { class: 'glob-chip' }, h('code', null, v), h('button', { type: 'button', class: 'tag-chip-x', 'aria-label': `Remove ${v}`, onclick: () => save(vals.filter((x) => x !== v)) }, '×')));
      const iid = uid('glob');
      const input = h('input', { type: 'text', id: iid, class: 'glob-input', placeholder, spellcheck: 'false', autocomplete: 'off', 'data-focus-key': `glob-${r.id}-${key}` });
      const addIt = () => { const v = input.value.trim(); if (v && !vals.includes(v)) save([...vals, v]); input.value = ''; };
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); addIt(); } });
      return h('div', { class: 'glob-group' }, h('label', { for: iid, class: 'glob-title' }, title, h('span', { class: 'setting-hint' }, hint)), ul,
        h('div', { class: 'glob-add' }, input, h('button', { type: 'button', class: 'btn btn-sm', onclick: addIt }, 'Add')));
    };

    // ----------------------------------------------------------- Helpers
    const renderHelpers = () => {
      const ul = h('ul', { class: 'model-list' });
      const draw = () => renderModelList(ctx, ul, store.get('models') || []);
      draw();
      cleanups.push(store.on('models', () => { if (section === 'helpers') draw(); }), onStarting(() => { if (section === 'helpers') draw(); }));
      return [group(null, h('p', { class: 'section-lede' }, 'Optional downloads that let Sift find more. Each one is pinned to an exact version and checked before use; after downloading, Sift works offline.'),
        ul, (store.get('models') || []).length ? null : h('p', { class: 'empty-note' }, 'No helpers are available here.'))];
    };

    // ----------------------------------------------------------- Reading
    const renderReading = () => {
      const s = settings();
      const out = [];
      if (isMac) {
        const langs = s['reading.ocrLanguages'] || ['en-US'];
        const names = [...new Set(langs.map((c) => LANG_NAMES[c] || c))];
        out.push(group('Text in photos',
          h('p', { class: 'section-lede' }, `Sift reads text in ${names.join(', ')}.`),
          ...OCR_EXTRA.map(([code, name]) => toggle(h, {
            id: `set-ocr-${code}`, label: `Also read ${name}`, hint: 'Reads it first; other languages still work.', checked: langs.includes(code),
            onchange: (on) => setSetting({ 'reading.ocrLanguages': ocrLanguagesWith(settings()['reading.ocrLanguages'] || langs, code, on) }),
          }))));
        out.push(group('Battery', toggle(h, {
          id: 'set-battery', label: 'Pause reading photos and recordings on battery',
          hint: 'Off: Sift reads more slowly on battery and pauses in Low Power Mode, below 20% or when the Mac is hot.',
          checked: s['reading.pauseOnBattery'], onchange: (on) => setSetting({ 'reading.pauseOnBattery': on }),
        })));
      } else {
        out.push(group('Text in photos', h('p', { class: 'section-lede' }, 'In the browser, Sift reads text in English only. The Mac app reads 14 languages.')));
      }
      out.push(group('Videos', toggle(h, {
        id: 'set-videotext', label: 'Read on-screen text in videos automatically',
        hint: isMac ? 'Needs ffmpeg. Off: only when you ask in the preview.' : 'For videos up to 20 minutes. Longer ones with one click in the preview.',
        checked: s['reading.videoTextAuto'] !== false, onchange: (on) => setSetting({ 'reading.videoTextAuto': on }),
      })));
      return out;
    };

    // ----------------------------------------------------------- Privacy
    const renderPrivacy = () => {
      const s = settings();
      const locs = h('ul', { class: 'loc-list' }, h('li', { class: 'muted' }, 'Measuring…'));
      const tech = h('div', { class: 'tech-body' }, h('p', { class: 'muted' }, 'Loading…'));
      (async () => {
        try {
          const rep = await engine.privacyReport();
          if (!alive) return;
          dom.clear(locs);
          for (const l of rep.locations || []) put(locs, h('li', { class: 'loc-row' }, h('span', { class: 'loc-label' }, l.label), h('bdi', { class: 'loc-path' }, l.path), h('span', { class: 'loc-size' }, F.bytes(l.bytes))));
          renderTech(tech, rep);
        } catch (e) { if (alive && !quiet(e)) { dom.clear(locs); put(locs, h('li', { class: 'is-error' }, errorText(e))); } }
      })();
      const out = [group(null,
        h('div', { class: 'privacy-hero' }, h('span', { class: 'hero-icon', 'aria-hidden': 'true' }, dom.icon('lock')),
          h('div', null, h('p', { class: 'hero-title' }, 'What leaves this device: nothing.'),
            h('p', { class: 'hero-text' }, 'Sift makes no network connections except the helper downloads you start.'))))];
      // §7.7 names-only defaults (privacy.sensitiveDefaults, both engines)
      out.push(group('Private files', toggle(h, {
        id: 'set-sensitive', label: 'Keep likely-secret files names-only (.env, keys, .ssh, …)',
        hint: 'Sift lists them by name but never reads what is inside. Changing this rescans your folders.',
        checked: s['privacy.sensitiveDefaults'] !== false, onchange: (on, ev) => {
          engine.setSettings({ 'privacy.sensitiveDefaults': on }).catch((e) => { if (!quiet(e)) { flash(errorText(e), 'error'); ev.target.checked = !on; } });
        },
      })));
      out.push(group('Where Sift keeps its data', locs));
      if (!isMac) {
        const st = store.get('storage');
        const chip = !st ? null : st.persisted ? ['Saved', 'ok', 'The browser keeps Sift’s data until you delete it.']
          : st.quota ? ['May be cleared by the browser', 'warn', 'Your tags would be lost if the browser clears its storage. Export them now.'] : ['Not saved', 'warn', 'This window forgets everything when it closes.'];
        out.push(group('Browser storage',
          chip ? h('p', { class: 'storage-line' }, h('span', { class: ['state-chip', `is-${chip[1]}`] }, chip[0]), ' ', chip[2]) : null,
          st && st.quota ? h('p', { class: 'muted' }, `Using ${F.bytes(st.usage || 0)} of ${F.bytes(st.quota)}.`) : null,
          h('p', { class: 'muted' }, 'This site’s address is shared with other projects by the same author. If you don’t trust those pages, use the Mac app or a Sift build on its own address. ', h('a', { class: 'link', href: '../privacy.html' }, 'How Sift protects your data'))));
      }
      const exportBtn = h('button', { type: 'button', class: 'btn', onclick: () => doExport() }, 'Export tags & saved searches');
      const importInput = h('input', { type: 'file', class: 'p12-offscreen', accept: '.json,application/json', tabindex: '-1', 'aria-hidden': 'true' });
      importInput.addEventListener('change', async () => {
        const f = importInput.files && importInput.files[0];
        importInput.value = '';
        if (!f) return;
        try {
          const r = await engine.importUserData(JSON.parse(await f.text()));
          flash(r.pending ? `Imported tags for ${plural(r.matched, 'file')}; ${plural(r.pending, 'more file')} will get theirs when their folder is added.` : `Imported tags for ${plural(r.matched, 'file')}.`, 'ok');
        } catch (e) { flash(e instanceof SyntaxError ? 'This is not a Sift backup file.' : errorText(e), 'error'); }
      });
      const importBtn = h('button', { type: 'button', class: 'btn', onclick: () => importInput.click() }, 'Import…');
      const wipeBtn = h('button', { type: 'button', class: 'btn danger-ghost', onclick: () => doWipe() }, 'Delete all Sift data…');
      out.push(group('Your tags and saved searches',
        h('p', { class: 'section-lede' }, isMac ? 'Sift also keeps a daily copy of your tags in its data folder.' : 'Export them to keep them safe, or to move them to the Mac app.'),
        h('div', { class: 'auto-backup', 'data-cap': 'autoBackupFile' }, toggle(h, {
          id: 'set-autobackup', label: 'Keep a backup of my tags in a file…', hint: 'Sift rewrites a file you choose a minute after your tags change.',
          checked: s['backup.autoExport'], onchange: (on, ev) => {
            // SPEC-GAP: the WebEngine shows showSaveFilePicker for this setting; the call stays inside the click.
            engine.setSettings({ 'backup.autoExport': on }).catch((e) => { if (!quiet(e)) { flash(errorText(e), 'error'); ev.target.checked = !on; } });
          },
        })),
        h('div', { class: 'row-actions' }, exportBtn, importBtn, importInput, h('span', { class: 'fill' }), wipeBtn)));
      out.push(h('details', { class: 'tech-details' }, h('summary', null, 'Technical details'), tech));
      return out;
    };

    const renderTech = (box, rep) => {
      dom.clear(box);
      const g = rep.guard || {};
      const kv = (k, v, ok) => h('li', { class: 'kv' }, h('span', { class: 'kv-k' }, k), h('span', { class: ['kv-v', ok === true && 'is-ok', ok === false && 'is-warn'] }, v));
      if (g.engine === 'mac') {
        const lanes = Object.entries(g.sandbox || {});
        put(box, h('ul', { class: 'kv-list' },
          kv('Network guard in Sift’s own code', g.socketGuard ? 'On' : 'Off', Boolean(g.socketGuard)),
          kv('Blocked connection attempts', F.count(g.blocked || 0)),
          kv('ffmpeg limited to local files', g.ffmpegWhitelist ? 'Yes' : 'No', Boolean(g.ffmpegWhitelist)),
          ...lanes.map(([lane, v]) => kv(`Sandbox: ${lane} workers`, v === 'on' ? 'On (no network)' : 'Off', v === 'on'))));
        const log = (rep.network && rep.network.log) || [];
        put(box, h('div', { 'data-cap': 'privacyNetLog' }, h('h3', { class: 'sub-title' }, 'Python network attempts'),
          log.length ? h('ul', { class: 'net-log' }, log.slice(-50).reverse().map((e) => h('li', { class: ['net-row', e.allowed ? 'is-ok' : 'is-blocked'] },
            h('span', { class: 'net-time' }, F.relDate(e.at, Date.now() / 1000)), h('bdi', { class: 'net-host' }, e.host), h('span', { class: 'net-purpose' }, e.purpose), h('span', { class: 'net-verdict' }, e.allowed ? 'allowed' : 'blocked'))))
            : h('p', { class: 'muted' }, 'None.'),
          h('p', { class: 'muted' }, `Allowed hosts: ${((rep.network && rep.network.allowedHosts) || []).join(', ') || 'none'}`)));
      } else {
        put(box, h('ul', { class: 'kv-list' },
          kv('Content Security Policy', g.csp ? 'On' : 'Off', Boolean(g.csp)),
          kv('Service worker (offline, checked files)', g.sw ? 'Active' : 'Not active', Boolean(g.sw)),
          kv('Cross-origin isolation', g.crossOriginIsolated ? 'On' : 'Off', Boolean(g.crossOriginIsolated)),
          kv('Requests to other sites this session', g.violations ? `${F.count(g.violations)} blocked` : 'None', !g.violations)));
      }
      const exp = h('button', { type: 'button', class: 'btn', 'data-cap': 'exportIndex', onclick: async (ev) => {
        ev.currentTarget.disabled = true;
        try {
          const r = await engine.exportIndex();
          if (r && r.path) pushToast(store, `Saved the index to ${r.path}`);
          else if (r && r.blobUrl) {
            const a = h('a', { href: r.blobUrl, download: r.name || 'sift-index.sqlite3', class: 'p12-offscreen' });
            put(document.body, a); a.click(); a.remove();
            setTimeout(() => { engine.releaseUrl(r.blobUrl).catch(() => {}); }, 15000);
          }
        } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
        ev.target.disabled = false;
      } }, 'Export full index');
      put(box, h('div', { class: 'row-actions' }, exp));
      applyCapabilities(box, caps);
    };

    const doExport = async () => {
      try {
        if (isMac) {
          const r = await engine.exportUserData({ save: true });
          pushToast(store, r && r.path ? `Saved to ${r.path}` : 'Exported.');
        } else {
          const doc = await engine.exportUserData();
          downloadBlob(doc, `Sift tags ${isoDay()}.sift.json`);
          try { localStorage.setItem('sift.lastExportAt', String(Math.round(Date.now() / 1000))); } catch { /* storage blocked */ }
          flash('Exported. Keep the file somewhere safe.', 'ok');
        }
      } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
    };

    const doWipe = async () => {
      const body = isMac
        ? ['This deletes Sift’s index, thumbnails, logs, tags, saved searches, undo history and downloaded helpers. Your files are not touched. Sift quits when it is done.',
          'macOS keeps its own Quick Look thumbnail cache, which Sift does not clear.']
        : ['This deletes everything Sift stored in this browser: the index, thumbnails, tags, saved searches, undo history and downloaded helpers. Your folders and their _Sift Trash are not touched. Sift reloads when it is done.',
          caps.siftTrash ? h('p', null, 'To delete files waiting in Sift Trash first, use ', h('button', { type: 'button', class: 'link-btn', onclick: () => { frame.box.querySelector('.confirm-layer') && frame.box.querySelector('.confirm-layer').remove(); show('history'); } }, 'History → Empty Sift Trash'), '.') : null];
      const yes = await confirmDialog({ title: 'Delete all Sift data?', body: body.filter(Boolean), typed: 'DELETE', confirmLabel: 'Delete everything' });
      if (!yes) return;
      try { await engine.wipeAll('DELETE'); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
    };

    // ----------------------------------------------------------- History
    const renderHistory = () => {
      const list = h('ul', { class: 'batch-list' }, h('li', { class: 'muted' }, 'Loading…'));
      const load = async () => {
        try {
          const batches = await engine.listBatches({ limit: 50 });
          if (!alive) return;
          dom.clear(list);
          if (!batches.length) put(list, h('li', { class: 'empty-note' }, `No changes yet. Renames, moves and trash show up here for ${settings()['history.keepDays'] || 90} days.`));
          for (const b of batches) {
            const c = b.counts || {};
            put(list, h('li', { class: ['batch-row', `is-${b.state}`] },
              h('div', { class: 'batch-main' }, h('p', { class: 'batch-title' }, b.title || b.op),
                h('p', { class: 'batch-facts' }, [F.relDate(b.appliedAt || b.createdAt, Date.now() / 1000), BATCH_STATE[b.state] || b.state,
                  c.total != null ? plural(c.total, 'file') : null, c.skipped ? `${c.skipped} left alone` : null, c.failed ? `${c.failed} failed` : null, b.undoneBy ? 'undone' : null].filter(Boolean).join(' · '))),
              b.canUndo ? h('button', { type: 'button', class: 'btn', 'data-cap': 'organize', onclick: () => previewUndo(ctx, b.id) }, b.op === 'undo' ? 'Redo' : 'Undo') : null));
          }
          applyCapabilities(list, caps);
        } catch (e) { if (alive && !quiet(e)) { dom.clear(list); put(list, h('li', { class: 'is-error' }, errorText(e))); } }
      };
      load();
      cleanups.push(store.on('batch', (b) => { if (section === 'history' && b && ['done', 'partial', 'failed', 'undone'].includes(b.state)) load(); }));
      const out = [group(null, h('p', { class: 'section-lede' }, `Renames, moves and trash from the last ${settings()['history.keepDays'] || 90} days. Undo shows a preview first.`), list)];
      if (caps.siftTrash) {
        const roots = (store.get('roots') || []).filter((r) => r.kind === 'handle');
        out.push(group('Sift Trash', h('p', { class: 'section-lede' }, 'In the browser, trashed files go to a “_Sift Trash” folder inside the folder you added. Emptying it deletes them for good.'),
          h('ul', { class: 'trash-roots' }, roots.length ? roots.map((r) => h('li', { class: 'trash-root' }, h('bdi', null, r.name),
            h('button', { type: 'button', class: 'btn danger-ghost', onclick: async () => {
              const yes = await confirmDialog({ title: `Empty Sift Trash in ${r.name}?`, body: ['The files in its _Sift Trash folder are deleted for good. Undo is no longer possible for those changes.'], typed: 'EMPTY', confirmLabel: 'Empty Sift Trash' });
              if (!yes) return;
              try { const res = await engine.emptySiftTrash(r.id); pushToast(store, `Deleted ${plural(res.removed || 0, 'file')} (${F.bytes(res.bytes || 0)}) from Sift Trash.`); load(); } catch (e) { if (!quiet(e)) flash(errorText(e), 'error'); }
            } }, 'Empty Sift Trash'))) : h('li', { class: 'muted' }, 'No folders with Sift Trash.'))));
      }
      return out;
    };

    // ----------------------------------------------------------- About
    const renderAbout = () => {
      const info = engine.info || {};
      const out = [group(null, h('div', { class: 'about-hero' }, h('span', { class: 'about-mark', 'aria-hidden': 'true' }, '◆'),
        h('div', null, h('p', { class: 'hero-title' }, 'Sift'), h('p', { class: 'muted' }, `Version ${info.version || '?'}${info.commit ? ` · ${String(info.commit).slice(0, 12)}` : ''} · ${isMac ? 'Mac app' : 'browser app'}`))))];
      if (isMac) {
        const copy = h('button', { type: 'button', class: 'btn btn-sm', onclick: async (ev) => { ev.currentTarget.textContent = (await copyText(INSTALL_CMD)) ? 'Copied' : 'Copy'; } }, 'Copy');
        out.push(group('Updates', h('p', { class: 'section-lede' }, 'Sift never updates itself. To update, run the install command again in Terminal:'),
          h('div', { class: 'cmd-box' }, h('code', null, INSTALL_CMD), copy)));
      } else {
        out.push(group('The Mac app', h('p', { class: 'section-lede' }, 'For whole-Mac search, live folders, 14 OCR languages and 200k+ files. ', h('a', { class: 'link', href: '../#mac' }, 'Get the Mac app →'))));
      }
      out.push(group('Licences', h('p', { class: 'section-lede' }, 'Sift is open source under the MIT licence. It is built on:'),
        h('ul', { class: 'licence-list' }, THIRD_PARTY.map(([n, l]) => h('li', null, h('span', null, n), h('span', { class: 'muted' }, l)))),
        h('p', { class: 'muted' }, 'Full licence texts are in the LICENSES folder of the source.')));
      out.push(group(null, h('button', { type: 'button', class: 'link-btn', onclick: () => store.set({ sheet: 'shortcuts', sheetArgs: {} }) }, 'Keyboard shortcuts')));
      return out;
    };

    const RENDER = { sources: renderSources, helpers: renderHelpers, reading: renderReading, privacy: renderPrivacy, history: renderHistory, about: renderAbout };
    const tabs = {};
    for (const [key, label] of SECTIONS) {
      const t = h('button', { type: 'button', role: 'tab', class: 'settings-tab', id: `settings-tab-${key}`, 'aria-selected': 'false', 'data-section': key, tabindex: '-1' }, label);
      t.addEventListener('click', () => show(key));
      t.addEventListener('keydown', (ev) => {
        const i = SECTIONS.findIndex(([k]) => k === key);
        const next = ev.key === 'ArrowDown' ? SECTIONS[(i + 1) % SECTIONS.length][0] : ev.key === 'ArrowUp' ? SECTIONS[(i + SECTIONS.length - 1) % SECTIONS.length][0] : null;
        if (next) { ev.preventDefault(); show(next); tabs[next].focus(); }
      });
      tabs[key] = t;
      nav.append(t);
    }
    let sectionCleanups = [];
    function show(key, { keep = false } = {}) {
      section = key;
      for (const [k, t] of Object.entries(tabs)) { const on = k === key; t.setAttribute('aria-selected', String(on)); t.tabIndex = on ? 0 : -1; }
      panel.setAttribute('aria-labelledby', `settings-tab-${key}`);
      // re-rendering a live section keeps scroll position, open disclosures and the focused control
      const top = panel.scrollTop;
      const a = document.activeElement;
      const focusKey = keep && a && panel.contains(a) && a.dataset ? a.dataset.focusKey : null;
      const open = keep ? [...panel.querySelectorAll('details[open][data-focus-key]')].map((d) => d.dataset.focusKey) : [];
      sectionCleanups.forEach((f) => f());
      sectionCleanups = [];
      cleanups.length = 0;
      dom.clear(panel);
      put(panel, h('h2', { class: 'panel-title' }, SECTIONS.find(([k]) => k === key)[1]), ...RENDER[key]().filter(Boolean));
      applyCapabilities(panel, caps);
      sectionCleanups.push(...cleanups.splice(0));
      if (!keep) return;
      for (const k of open) { const d = panel.querySelector(`details[data-focus-key="${CSS.escape(k)}"]`); if (d) d.open = true; }
      panel.scrollTop = top;
      if (focusKey) { const el = panel.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`); if (el) el.focus({ preventScroll: true }); }
    }
    show(section);
    tabs[section].setAttribute('data-autofocus', '');
    // live sections (a re-render waits while a confirmation is open)
    let pending = null;
    const refresh = (key) => {
      if (section !== key) return;
      if (frame.box.querySelector('.confirm-layer')) { pending = key; return; }
      show(key, { keep: true });
    };
    const onConfirmClosed = () => { if (pending) { const k = pending; pending = null; refresh(k); } };
    frame.box.addEventListener('p12-confirm-closed', onConfirmClosed);
    const offRoots = store.on('roots', () => refresh('sources'));
    const offSettings = store.on('settings', () => refresh('reading'));
    const offStorage = store.on('storage', () => refresh('privacy'));
    return { frame, cleanup: () => { alive = false; sectionCleanups.forEach((f) => f()); offRoots(); offSettings(); offStorage(); } };
  });

  const offKey = keys.register('Mod+,', () => { store.set({ popover: null }); store.set({ sheet: 'settings', sheetArgs: {} }); return true; }, { scope: 'global', label: 'Settings', owner: 'P12' });
  return () => { offSheet(); offKey(); dom.clear(root); };
}
