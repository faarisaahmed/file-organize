// View 'activity' (docs/V2-PLAN.md §4.1 D1, §5.2; docs/SPEC.md §3.8 Activity, §3.9): what Sift is reading, with a bar per
// stage, what it couldn't read, helper offers in context, and the sources. Opened by the status pill
// (actions.openSheet('activity')). Owner: W3-SHEETS (was P12).
// A stage this engine cannot run ('unavailable:<stage>', or blocked on a model it does not list) is never shown as
// waiting and never offers a download (D1): it shows what it did read, or nothing.
import { withStarting, startDownload, onStarting, progressOf, kitSheet, featureOf, modelSize, downloadLabel, ACTIVE, helperOffers, probeOffers, dismissedOffers, offerCard, liveCaps } from './helpers.js';
import { blockedModelId } from '../waiting.js';
import { put, bind, bindSheet, fx, plural, pushToast, errorText, quiet, runQuery, copyText, progressBar } from './toasts.js';
import { BLOCKED, isWindowsApp, SAVER, TOO_HOT } from '../words.js';
import { questionStateText, questionOf, skipText } from './skips.js';

export const KEYS = [];

const STEADY_SEC = 30;             // ETAs appear only after 30 s of steady throughput (§3.8)

/** Rows in display order: [stage key, label, unit, icon, tint]. */
export const ROWS = [
  ['text', 'Documents and code', 'file', 'doc', 'k-doc'],
  ['ocr', 'Text in photos', 'file', 'text', 'k-slides'],
  ['labels', 'Photo search', 'photo', 'photo', 'k-photo'],
  ['speech', 'Speech', 'recording', 'waveform', 'k-audio'],
  ['video', 'Text in videos', 'video', 'video', 'k-video'],
  ['embed', 'Understanding meaning', 'file', 'sparkle', 'k-email'],
];
const ML_STAGES = ['ocr', 'labels', 'speech', 'video'];
/** Stages that can wait on a downloadable model, and how the row names it. */
const MODEL_WORD = { speech: 'speech', labels: 'photo', ocr: 'text', embed: 'meaning' };

/** The model id `stage` waits for in blockedByReason, or null. waiting.js knows the deep stages; meaning is only here. */
export function stageModelId(stage, blocked, models) {
  if (stage !== 'embed') return blockedModelId(stage, blocked, models);
  for (const [k, n] of Object.entries(blocked || {})) {
    if (!(n > 0) || !k.startsWith('needs_model:')) continue;
    const id = k.slice('needs_model:'.length);
    if (featureOf((models || []).find((m) => m && m.id === id) || { id }) === 'meaning') return id;
  }
  return null;
}

/**
 * The stage rows to show for a queue: [{key, label, unit, icon, tint, done, total, pending, state, model}], state
 * 'done' | 'run' | 'model' (waits for a listed model) | 'blocked' (waits for something else). A stage with nothing to
 * show is left out, and so is one this engine cannot run (V2-PLAN D1). Pure.
 */
export function stageRows(q, models, caps = {}) {
  const stages = (q && q.stages) || {};
  const blocked = (q && q.blockedByReason) || {};
  const out = [];
  for (const [key, label, unit, icon, tint] of ROWS) {
    const l = stages[key];
    if (key === 'speech' && caps.transcribeAudio === false && !caps.ffmpegMissing) continue;
    if (key === 'video' && caps.videoText === false && !caps.ffmpegMissing) continue;
    if (!l && !(caps.ffmpegMissing && (key === 'speech' || key === 'video'))) continue;
    const id = l && l.blocked > 0 ? stageModelId(key, blocked, models) : null;
    const model = id ? (models || []).find((m) => m && m.id === id) || null : null;
    const dead = Boolean((id && !model) || blocked[`unavailable:${key}`] > 0);
    const done = (l && l.done) || 0;
    const failed = (l && l.failed) || 0;
    const pending = l ? (l.queued || 0) + (l.running || 0) : 0;
    const waiting = l && !dead ? l.blocked || 0 : 0;
    const total = done + failed + pending + waiting;
    if (!total && key !== 'text' && !caps.ffmpegMissing) continue;
    const state = model ? 'model' : pending ? 'run' : waiting ? 'blocked' : 'done';
    out.push({ key, label, unit, icon, tint, done, failed, total, pending, state, model });
  }
  return out;
}

/** Pause-menu "until" timestamps (seconds). */
export function pauseUntil(choice, now = new Date()) {
  if (choice === 'hour') return Math.round(now.getTime() / 1000) + 3600;
  if (choice === 'tomorrow') {
    const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 8, 0, 0);
    return Math.round(t.getTime() / 1000);
  }
  return null;
}

export function pauseReasonText(q, F) {
  switch (q.pauseReason) {
    case 'lowpower': return `Paused while ${SAVER} is on`;
    case 'battery': return 'Paused: battery below 20%';
    case 'thermal': return `Paused: ${TOO_HOT}`;
    case 'disk': return 'Paused: less than 5 GB free';
    default: {
      if (!q.pausedUntil) return 'Paused until you resume';
      const d = new Date(q.pausedUntil * 1000);
      const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      const today = new Date();
      return d.toDateString() === today.toDateString() ? `Paused until ${time}` : `Paused until tomorrow, ${time}`;
    }
  }
}

/** Root state wording (Activity "Sources" and Settings → Sources). */
export function rootStateText(r, caps) {
  if (r.state === 'scanning') return 'Finding files…';
  if (r.state === 'needs_permission') return caps.nativeFolderDialog ? BLOCKED : 'Needs permission';
  if (r.state === 'needs_attention') return questionStateText(r) || 'Needs your attention';
  if (r.state === 'offline') return 'Not connected';
  if (r.kind === 'snapshot') {
    const t = r.snapshotAt ? new Date(r.snapshotAt * 1000) : null;
    return t ? `Snapshot · ${t.getDate()} ${t.toLocaleString('en-GB', { month: 'short' })}` : 'Snapshot';
  }
  return caps.watchFolders === false ? 'Up to date' : 'Live';
}

export function mount(ctx) {
  bind(ctx);
  const { dom, store, engine } = ctx;
  const h = dom.h;
  const root = dom.slot('activity');
  if (!root) return () => {};
  dom.clear(root);
  const F = fx(ctx.fmt);

  // steady-throughput tracking per stage, kept across openings
  const steadySince = new Map();
  const trackSteady = (q) => {
    const now = Date.now() / 1000;
    for (const [key, l] of Object.entries((q && q.stages) || {})) {
      const steady = l && l.running > 0 && l.ratePerMin > 0 && l.etaSec != null && !q.paused;
      if (!steady) steadySince.delete(key);
      else if (!steadySince.has(key)) steadySince.set(key, now);
    }
  };
  const offTrack = store.on('queue', trackSteady);
  trackSteady(store.get('queue'));

  const offSheet = bindSheet(ctx, 'activity', root, () => {
    let caps = liveCaps(ctx);
    const isMac = (engine.info && engine.info.engine) === 'mac';
    const frame = kitSheet(ctx, { name: 'activity', title: 'Reading your files', subtitle: ' ', size: 'md', className: 'activity-sheet' });
    const lede = frame.box.querySelector('.sheet-subtitle');
    const headExtra = h('div', { class: 'activity-pause' });
    frame.box.querySelector('.sheet-head').insertBefore(headExtra, frame.box.querySelector('.sheet-close'));
    const rows = h('ul', { class: 'activity-rows', 'aria-label': 'What Sift is reading' });
    const sources = h('ul', { class: 'activity-sources', 'aria-label': 'Sources' });
    const status = h('p', { class: 'sheet-status', role: 'status' });
    const offers = h('div', { class: 'activity-offers', hidden: true });
    put(frame.body, rows, offers, h('h2', { class: 'section-title' }, 'Sources'), sources, status);
    let menuOpen = false;
    let probe = null;
    let alive = true;

    const setStatus = (t, kind) => { status.textContent = t || ''; status.className = 'sheet-status' + (kind ? ` is-${kind}` : ''); };

    const glyph = (kind, frac) => {
      const mark = (cls, label, icon) => h('span', { class: ['act-glyph', cls], role: 'img', 'aria-label': label, title: label }, icon ? dom.icon(icon) : null);
      if (kind === 'done') return mark('is-done', 'Done', 'check');
      if (kind === 'run') { const g = mark('is-run', 'In progress'); g.style.setProperty('--p', String(Math.round((frac || 0) * 100))); return g; }
      if (kind === 'warn') return mark('is-warn', 'Problem', 'warning');
      if (kind === 'lock') return mark('is-lock', 'Private', 'lock');
      if (kind === 'cloud') return mark('is-cloud', 'In iCloud', 'offline');
      return mark('is-wait', 'Waiting');
    };
    /** One row: icon tile · label, count, state glyph · bar (0..1, null = moving, undefined = none) · note. */
    const row = ({ key, icon, tint, label, count, g, bar, barLabel, extra, cls }) => {
      let b = null;
      if (bar !== undefined) { b = progressBar(h, barLabel || label); b.set(bar); }
      return h('li', { class: ['act-row', cls], 'data-row': key },
        h('span', { class: ['kind-tile', 's28', tint], 'aria-hidden': 'true' }, dom.icon(icon)),
        h('div', { class: 'act-main' },
          h('div', { class: 'act-line' }, h('span', { class: 'act-label' }, label), h('span', { class: 'act-count' }, count), g),
          b, extra ? h('div', { class: 'act-extra' }, extra) : null));
    };
    const note = (...kids) => h('span', { class: 'act-note' }, ...kids);
    const showBtn = (q) => h('button', { type: 'button', class: 'link-btn', 'data-act': 'show', onclick: () => runQuery(store, q) }, 'Show');
    const needsReload = () => !isMac && caps.serviceWorker && typeof navigator !== 'undefined' && navigator.serviceWorker && !navigator.serviceWorker.controller;

    const renderPause = (q) => {
      dom.clear(headExtra);
      if (q.paused) {
        put(headExtra, h('span', { class: 'pause-reason' }, pauseReasonText(q, F)),
          q.pauseReason === 'user' || !q.pauseReason ? h('button', { type: 'button', class: 'btn primary', onclick: async () => {
            try { await engine.resume(); } catch (e) { if (!quiet(e)) setStatus(errorText(e), 'error'); }
          } }, 'Resume') : null);
        return;
      }
      const menu = h('div', { class: 'menu', role: 'menu', hidden: !menuOpen, 'aria-label': 'Pause reading' },
        ['hour', 'tomorrow', 'resumed'].map((c) => h('button', { type: 'button', role: 'menuitem', class: 'menu-item', tabindex: '-1', onclick: async () => {
          menuOpen = false;
          try { await engine.pause({ until: pauseUntil(c) }); } catch (e) { if (!quiet(e)) setStatus(errorText(e), 'error'); }
        } }, { hour: 'For 1 hour', tomorrow: 'Until tomorrow', resumed: 'Until I resume' }[c])));
      const btn = h('button', { type: 'button', class: 'btn', 'aria-haspopup': 'menu', 'aria-expanded': String(menuOpen), onclick: () => {
        menuOpen = !menuOpen;
        renderPause(store.get('queue') || q);
        if (menuOpen) { const first = headExtra.querySelector('.menu-item'); if (first) first.focus(); }
      } }, dom.icon('pause'), 'Pause', dom.icon('chevron-down', { class: 'caret' }));
      menu.addEventListener('keydown', (ev) => {
        const items = [...menu.querySelectorAll('.menu-item')];
        const i = items.indexOf(document.activeElement);
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); items[(i + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus(); }
        if (ev.key === 'Escape' || ev.key === 'Tab') {      // closes the menu, not the sheet
          ev.preventDefault(); ev.stopPropagation(); menuOpen = false; render();
          const back = headExtra.querySelector('[aria-haspopup]'); if (back) back.focus();
        }
      });
      if (q.throttled) put(headExtra, h('span', { class: 'pause-reason is-soft' }, 'On battery: reading more slowly'));
      put(headExtra, h('div', { class: 'menu-wrap' }, btn, menu));
    };

    const renderOffers = () => {
      const list = probe ? helperOffers(withStarting(store.get('models')), probe, dismissedOffers()) : [];
      const act = offers.contains(document.activeElement) ? document.activeElement.dataset.act : null;
      dom.clear(offers);
      offers.hidden = !list.length;
      for (const o of list) put(offers, offerCard(ctx, o, { onDismiss: () => { renderOffers(); frame.body.focus(); }, onError: (t) => setStatus(t, 'error') }));
      if (act) { const b = offers.querySelector(`[data-act="${act}"]`) || offers.querySelector('button'); if (b) b.focus({ preventScroll: true }); }
    };

    const render = () => {
      const q = store.get('queue') || { stages: {}, coverage: {}, failedByReason: {}, blockedByReason: {}, scanning: [] };
      // a re-render keeps keyboard focus on the same button of the same row
      const at = document.activeElement;
      const li = at && rows.contains(at) ? at.closest('[data-row]') : null;
      const keep = li ? [li.dataset.row, at.dataset.act] : null;
      if (!(menuOpen && headExtra.contains(at))) renderPause(q);
      dom.clear(rows);
      const blocked = q.blockedByReason || {};
      const models = withStarting(store.get('models'));
      const scanning = (q.scanning || []).filter(Boolean);
      const found = scanning.reduce((s, x) => s + (x.found || 0), 0);
      const files = (q.coverage && q.coverage.files) || 0;
      const left = scanning.reduce((s, x) => { for (const k of Object.keys(s)) s[k] += (x.skipped && x.skipped[k]) || 0; return s; }, { files: 0, folders: 0, uncounted: 0 });
      const why = scanning.reduce((m, x) => {
        for (const [k, v] of Object.entries(x.byReason || {})) { const t = m[k] || (m[k] = { files: 0, folders: 0, uncounted: 0 }); for (const n of Object.keys(t)) t[n] += v[n] || 0; }
        return m;
      }, {});
      const leftText = skipText(left, { byReason: why });
      put(rows, scanning.length
        ? row({ key: 'names', icon: 'folder', tint: 'k-code', label: 'Names and dates', count: `Finding files… ${F.count(found)}`, g: glyph('run', 0.5), bar: null, extra: leftText ? note(leftText) : null })
        : row({ key: 'names', icon: 'folder', tint: 'k-code', label: 'Names and dates', count: plural(files, 'file'), g: glyph('done') }));
      const ffmpegMissing = isMac && (caps.videoText === false || blocked.needs_ffmpeg > 0);
      const reload = needsReload();
      const now = Date.now() / 1000;
      const list = stageRows(q, models, { transcribeAudio: caps.transcribeAudio, videoText: caps.videoText, ffmpegMissing });
      for (const r of list) {
        const { key, label, unit, done, total: t, state, model: m } = r;
        const l = (q.stages || {})[key];
        const ofAll = `${F.count(done)} of ${plural(t, unit)}`;
        const frac = t ? (done + r.failed) / t : 0;
        const base = { key, icon: r.icon, tint: r.tint, label };
        if (ML_STAGES.includes(key) && reload) {
          put(rows, row({ ...base, count: ofAll, g: glyph('wait'), extra: note(`${label}: reload Sift to enable `, h('button', { type: 'button', class: 'btn btn-sm', 'data-act': 'reload', onclick: () => location.reload() }, 'Reload')) }));
        } else if ((key === 'speech' || key === 'video') && ffmpegMissing) {
          const cmd = 'brew install ffmpeg';
          put(rows, row({ ...base, count: ofAll, g: glyph('wait'), extra: note('needs ffmpeg: ', h('code', null, cmd), ' ',
            h('button', { type: 'button', class: 'btn btn-sm', 'data-act': 'copy', onclick: async (ev) => { const b = ev.currentTarget; b.textContent = (await copyText(cmd)) ? 'Copied' : 'Copy'; } }, 'Copy')) }));
        } else if (state === 'model') {
          const word = key === 'embed' ? 'word table' : `${MODEL_WORD[key]} model`;
          if (ACTIVE.includes(m.state)) {
            const p = progressOf(m);
            const text = m.state !== 'downloading' ? `checking the ${word}…` : p ? `downloading the ${word} · ${F.bytes(p.received)} of ${F.bytes(p.total)}` : `downloading the ${word}…`;
            put(rows, row({ ...base, count: ofAll, g: glyph('wait'), bar: p ? p.frac : null, barLabel: `${word[0].toUpperCase()}${word.slice(1)} download`, extra: note(text) }));
          } else if (m.state === 'ready') {
            put(rows, row({ ...base, count: ofAll, g: glyph('run', frac), bar: frac }));
          } else if (m.auto && m.state !== 'failed') {        // built in: it comes by itself
            put(rows, row({ ...base, count: ofAll, g: glyph('wait'), extra: note(`waiting for the ${word}`) }));
          } else {
            put(rows, row({ ...base, count: ofAll, g: glyph('wait'), extra: note(`needs the ${word}`,
              h('button', { type: 'button', class: 'btn btn-sm primary', 'data-act': 'download', onclick: async (ev) => {
                ev.currentTarget.disabled = true;
                try { await startDownload(engine, store, [m.id]); } catch (e) { if (!quiet(e)) setStatus(errorText(e), 'error'); }
              } }, m.state === 'failed' ? 'Try again' : downloadLabel(modelSize(m), F))) }));
          }
        } else if (state === 'run') {
          const since = steadySince.get(key);
          const eta = l.etaSec != null && since != null && now - since >= STEADY_SEC ? F.eta(l.etaSec) : '';
          const cur = q.current && l.running > 0 && laneMatches(q.current.lane, key) ? q.current.name : '';
          put(rows, row({ ...base, count: `${F.count(done)} of ${F.count(t)}`, g: glyph('run', frac), bar: frac,
            extra: eta || cur ? note(eta ? h('span', { class: 'act-eta' }, eta) : null, cur ? h('span', { class: 'act-now' }, 'now: ', h('bdi', null, cur)) : null) : null }));
        } else {
          put(rows, row({ ...base, count: plural(done, unit), g: glyph(state === 'blocked' ? 'wait' : 'done'),
            extra: state === 'blocked' && blocked.needs_redrop ? note('Drop the folder again to read the rest') : null }));
        }
      }
      lede.textContent = q.paused ? 'You can search everything that is read so far.'
        : scanning.length || list.some((r) => r.pending) ? 'You can search what is ready while Sift reads the rest.'
          : files ? 'Everything Sift can read is searchable.' : 'Add a folder to start.';
      // Couldn't read (E_DATALESS excluded, shown on its own line)
      const reasons = Object.entries(q.failedByReason || {}).filter(([k, n]) => k !== 'E_DATALESS' && n > 0);
      if (q.failed > 0) {
        const breakdown = reasons.sort((a, b) => b[1] - a[1]).map(([k, n]) => `${F.errorLabel(k)} ${F.count(n)}`).join(' · ');
        put(rows, row({ key: 'failed', icon: 'doc', tint: 'k-pdf', label: "Couldn't read", count: plural(q.failed, 'file'), g: glyph('warn'), cls: 'is-warn',
          extra: note(breakdown ? h('span', null, breakdown) : null, showBtn('is:unreadable'),
            h('button', { type: 'button', class: 'link-btn', 'data-act': 'retry', onclick: async (ev) => {
              ev.currentTarget.disabled = true;
              try { const r = await engine.retry(); pushToast(store, r && r.requeued ? `Trying ${plural(r.requeued, 'file')} again.` : 'Nothing to retry.'); } catch (e) { if (!quiet(e)) setStatus(errorText(e), 'error'); }
            } }, 'Retry')) }));
      }
      if (q.keptPrivate > 0) put(rows, row({ key: 'private', icon: 'lock', tint: 'k-code', label: 'Kept private', count: plural(q.keptPrivate, 'file'), g: glyph('lock'), extra: note('Names only, never read', showBtn('is:private')) }));
      const dataless = (q.failedByReason || {}).E_DATALESS || 0;
      if (isMac && dataless > 0) put(rows, row({ key: 'icloud', icon: 'offline', tint: 'k-doc', label: isWindowsApp(engine.info) ? 'Only online' : 'Only in iCloud', count: plural(dataless, 'file'), g: glyph('cloud'), extra: note('Sift finds them by name') }));
      if (keep) {
        const li2 = rows.querySelector(`[data-row="${keep[0]}"]`);
        const b = li2 && (li2.querySelector(`[data-act="${keep[1]}"]`) || li2.querySelector('button'));
        (b || frame.body).focus({ preventScroll: true });
      }

      // Sources
      dom.clear(sources);
      const folders = store.get('roots') || [];
      if (!folders.length) put(sources, h('li', { class: 'muted' }, 'No folders yet.'));
      for (const r of folders) {
        const st = rootStateText(r, caps);
        const warn = r.state === 'needs_permission' || r.state === 'needs_attention';
        put(sources, h('li', { class: ['src-row', `is-${r.state}`] },
          h('span', { class: 'src-name' }, dom.icon('folder'), h('bdi', null, r.name)),
          h('span', { class: 'src-count' }, r.state === 'offline' ? 'files stay searchable; previews need the drive' : plural(r.fileCount || 0, 'file'),
            questionOf(r) || (r.state !== 'offline' && skipText(r.skipped)) ? [' · ', questionOf(r) ? null : `${skipText(r.skipped).replace(/^S/, 's')} `,
              h('button', { type: 'button', class: 'link-btn', 'aria-label': `Review ${r.name}`, onclick: () => store.set({ sheet: 'skips', sheetArgs: { rootId: r.id, back: { sheet: 'activity' } } }) }, 'Review')] : null),
          h('span', { class: ['state-chip', `is-${r.state}`] }, warn ? dom.icon('warning') : null, st)));
      }
    };
    render();
    const loadProbe = async () => {
      const p = await probeOffers(engine, store.get('models'), store.get('home'), dismissedOffers());
      if (alive) { probe = p; renderOffers(); }
    };
    loadProbe();
    const offs = ['queue', 'roots', 'models'].map((k) => store.on(k, render));
    offs.push(store.on('info', () => { caps = liveCaps(ctx); render(); }), onStarting(render), store.on('models', renderOffers), onStarting(renderOffers));
    const onDoc = (ev) => { if (menuOpen && !headExtra.contains(ev.target)) { menuOpen = false; render(); } };
    document.addEventListener('mousedown', onDoc);
    put(frame.foot, h('p', { class: 'sheet-footnote' }, isMac ? 'Sift reads in the background, a few files at a time.' : 'Work continues while this tab is hidden; closing it stops work.'),
      h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn primary', onclick: () => store.set({ sheet: null }) }, 'Done')));
    return { frame, cleanup: () => { alive = false; offs.forEach((f) => f()); document.removeEventListener('mousedown', onDoc); } };
  });

  return () => { offSheet(); offTrack(); dom.clear(root); };
}

/** QueueStatus.current.lane may be a lane ('light'/'heavy'/…) or a stage name. */
function laneMatches(lane, stage) {
  if (!lane) return false;
  if (lane === stage) return true;
  if (lane === 'light') return stage === 'text';
  if (lane === 'heavy' || lane === 'ml') return ML_STAGES.includes(stage);
  return lane === 'ocr' ? stage === 'ocr' : lane === 'speech' ? stage === 'speech' : lane === 'video' ? stage === 'video' : false;
}
