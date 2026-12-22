// View 'activity' (docs/SPEC.md §3.8 Activity, §3.9): what Sift is reading, what it couldn't read, and the
// sources. Opened by the status pill (actions.openSheet('activity')). Owner: P12.
import { withStarting, startDownload, onStarting, progressOf } from './helpers.js';
import { blockedModelId } from '../waiting.js';
import { questionStateText, questionOf, skipText } from './folders.js';
import { put, bind, sheetFrame, bindSheet, fx, plural, pushToast, errorText, quiet, runQuery, copyText, progressBar } from './toasts.js';

export const KEYS = [];

const STEADY_SEC = 30;             // ETAs appear only after 30 s of steady throughput (§3.8)

/** Rows in display order: [stage key, label, unit]. */
export const ROWS = [
  ['text', 'Documents and code', 'file'],
  ['ocr', 'Text in photos', 'file'],
  ['labels', 'Things in photos', 'photo'],
  ['speech', 'Speech', 'recording'],
  ['video', 'Text in videos', 'video'],
];
const ML_STAGES = ['ocr', 'labels', 'speech', 'video'];
/** Stages that can wait on a downloadable model, and how the row names it. */
const MODEL_WORD = { speech: 'speech', labels: 'photo' };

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
    case 'lowpower': return 'Paused while Low Power Mode is on';
    case 'battery': return 'Paused: battery below 20%';
    case 'thermal': return 'Paused: the Mac is too hot';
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

function total(l) { return l ? (l.done || 0) + (l.queued || 0) + (l.running || 0) + (l.blocked || 0) + (l.failed || 0) : 0; }

/** Root state wording (Activity "Sources" and Settings → Sources). */
export function rootStateText(r, caps) {
  if (r.state === 'scanning') return 'Finding files…';
  if (r.state === 'needs_permission') return caps.nativeFolderDialog ? 'macOS blocked access' : 'Needs permission';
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
    const caps = engine.capabilities || {};
    const isMac = (engine.info && engine.info.engine) === 'mac';
    const frame = sheetFrame(ctx, { name: 'activity', title: 'Reading your files', size: 'md', className: 'activity-sheet' });
    const headExtra = h('div', { class: 'activity-pause' });
    frame.box.querySelector('.sheet-head').insertBefore(headExtra, frame.box.querySelector('.sheet-close'));
    const rows = h('ul', { class: 'activity-rows', 'aria-label': 'What Sift is reading' });
    const sources = h('ul', { class: 'activity-sources', 'aria-label': 'Sources' });
    const status = h('p', { class: 'sheet-status', role: 'status' });
    put(frame.body, rows, h('h2', { class: 'section-title' }, 'Sources'), sources, status);
    let menuOpen = false;

    const setStatus = (t, kind) => { status.textContent = t || ''; status.className = 'sheet-status' + (kind ? ` is-${kind}` : ''); };

    const glyph = (kind, frac) => {
      if (kind === 'done') return h('span', { class: 'act-glyph is-done', role: 'img', 'aria-label': 'Done' }, dom.icon('check'));
      if (kind === 'run') {
        const g = h('span', { class: 'act-glyph is-run', role: 'img', 'aria-label': 'In progress' });
        g.style.setProperty('--p', String(Math.round((frac || 0) * 100)));
        return g;
      }
      if (kind === 'warn') return h('span', { class: 'act-glyph is-warn', role: 'img', 'aria-label': 'Problem' }, dom.icon('warning'));
      if (kind === 'lock') return h('span', { class: 'act-glyph is-lock', role: 'img', 'aria-label': 'Private' }, dom.icon('lock'));
      if (kind === 'cloud') return h('span', { class: 'act-glyph is-cloud', role: 'img', 'aria-label': 'In iCloud' }, dom.icon('offline'));
      return h('span', { class: 'act-glyph is-wait', role: 'img', 'aria-label': 'Waiting' });
    };
    const row = (g, label, count, extra, opts = {}) => h('li', { class: ['act-row', opts.cls], 'data-row': opts.key || null },
      g, h('span', { class: 'act-label' }, label), h('span', { class: 'act-count' }, count), h('span', { class: 'act-extra' }, extra));
    const showBtn = (q) => h('button', { type: 'button', class: 'link-btn', onclick: () => runQuery(store, q) }, 'Show');

    // the model THIS stage waits on: blockedByReason holds every stage's needs_model keys, in no stage order
    const modelFor = (stage, blocked) => {
      const id = blockedModelId(stage, blocked);
      if (!id) return null;
      return withStarting(store.get('models')).find((m) => m.id === id) || { id, label: `${MODEL_WORD[stage]} model`, downloadBytes: 0, state: 'absent' };
    };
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
        ['hour', 'tomorrow', 'resumed'].map((c) => h('button', { type: 'button', role: 'menuitem', class: 'menu-item', onclick: async () => {
          menuOpen = false;
          try { await engine.pause({ until: pauseUntil(c) }); } catch (e) { if (!quiet(e)) setStatus(errorText(e), 'error'); }
        } }, { hour: 'For 1 hour', tomorrow: 'Until tomorrow', resumed: 'Until I resume' }[c])));
      const btn = h('button', { type: 'button', class: 'btn', 'aria-haspopup': 'menu', 'aria-expanded': String(menuOpen), onclick: () => {
        menuOpen = !menuOpen;
        renderPause(store.get('queue') || q);
        if (menuOpen) { const first = headExtra.querySelector('.menu-item'); if (first) first.focus(); }
      } }, 'Pause ', h('span', { 'aria-hidden': 'true', class: 'caret' }, '▾'));
      if (q.throttled) put(headExtra, h('span', { class: 'pause-reason is-soft' }, 'On battery: reading more slowly'));
      put(headExtra, h('div', { class: 'menu-wrap' }, btn, menu));
    };

    const render = () => {
      const q = store.get('queue') || { stages: {}, coverage: {}, failedByReason: {}, blockedByReason: {}, scanning: [] };
      renderPause(q);
      dom.clear(rows);
      const stages = q.stages || {};
      const blocked = q.blockedByReason || {};
      const scanning = (q.scanning || []).filter(Boolean);
      const found = scanning.reduce((s, x) => s + (x.found || 0), 0);
      const files = (q.coverage && q.coverage.files) || 0;
      const left = scanning.reduce((s, x) => { for (const k of Object.keys(s)) s[k] += (x.skipped && x.skipped[k]) || 0; return s; }, { files: 0, folders: 0, uncounted: 0 });
      const leftText = skipText(left);
      put(rows, scanning.length
        ? row(glyph('run', 0.5), 'Names and dates', `Finding files… ${F.count(found)}`, leftText ? h('span', { class: 'act-note muted' }, leftText) : null, { key: 'names' })
        : row(glyph('done'), 'Names and dates', plural(files, 'file'), null, { key: 'names' }));
      const ffmpegMissing = isMac && (caps.videoText === false || blocked.needs_ffmpeg > 0);
      const reload = needsReload();
      const now = Date.now() / 1000;
      for (const [key, label, unit] of ROWS) {
        const l = stages[key];
        if (!l && !(key === 'speech' || key === 'video')) continue;
        if (key === 'labels' && !l) continue;
        if (key === 'speech' && caps.transcribeAudio === false && !ffmpegMissing) continue;
        if (key === 'video' && caps.videoText === false && !ffmpegMissing) continue;
        const t = total(l);
        const done = (l && l.done) || 0;
        const pending = l ? (l.queued || 0) + (l.running || 0) : 0;
        let g, count, extra = null;
        if (ML_STAGES.includes(key) && reload) {
          g = glyph('wait');
          count = `${F.count(done)} of ${plural(t, unit)}`;
          extra = h('span', { class: 'act-note' }, `${label}: reload Sift to enable `, h('button', { type: 'button', class: 'btn btn-sm', onclick: () => location.reload() }, 'Reload'));
        } else if ((key === 'speech' || key === 'video') && ffmpegMissing) {
          g = glyph('wait');
          count = `${F.count(done)} of ${plural(t, unit)}`;
          const cmd = 'brew install ffmpeg';
          extra = h('span', { class: 'act-note' }, 'needs ffmpeg: ', h('code', null, cmd), ' ',
            h('button', { type: 'button', class: 'btn btn-sm', onclick: async (ev) => { const ok = await copyText(cmd); ev.target.textContent = ok ? 'Copied' : 'Copy'; } }, 'Copy'));
        } else if (MODEL_WORD[key] && l && l.blocked && modelFor(key, blocked)) {
          const m = modelFor(key, blocked);
          const word = `${MODEL_WORD[key]} model`;
          g = glyph('wait');
          count = `${F.count(done)} of ${plural(t, unit)}`;
          if (['downloading', 'verifying', 'preparing'].includes(m.state)) {
            const bar = progressBar(h, `${word[0].toUpperCase()}${word.slice(1)} download`);
            const p = progressOf(m);
            bar.set(p ? p.frac : null);
            const text = m.state !== 'downloading' ? `checking the ${word}…` : p ? `downloading the ${word} · ${F.bytes(p.received)} of ${F.bytes(p.total)}` : `downloading the ${word}…`;
            extra = h('span', { class: 'act-note' }, text, bar);
          } else {
            extra = h('span', { class: 'act-note' }, `needs the ${word} · `,
              h('button', { type: 'button', class: 'btn btn-sm primary', onclick: async (ev) => {
                ev.currentTarget.disabled = true;
                try { await startDownload(engine, store, [m.id]); } catch (e) { if (!quiet(e)) setStatus(errorText(e), 'error'); }
              } }, `Download ${F.bytes(m.downloadBytes || m.bytes)}`));
          }
        } else if (!l || pending === 0) {
          g = l && l.blocked ? glyph('wait') : glyph('done');
          count = plural(done, unit);
          if (l && l.blocked && blocked.needs_redrop) extra = h('span', { class: 'act-note' }, 'Drop the folder again to read the rest');
        } else {
          g = glyph('run', t ? done / t : 0);
          count = `${F.count(done)} of ${F.count(t)}`;
          const since = steadySince.get(key);
          const eta = l.etaSec != null && since != null && now - since >= STEADY_SEC ? F.eta(l.etaSec) : '';
          const cur = q.current && l.running > 0 && laneMatches(q.current.lane, key) ? q.current.name : '';
          extra = h('span', { class: 'act-note' }, eta ? h('span', { class: 'act-eta' }, eta) : null, cur ? h('span', { class: 'act-now' }, 'now: ', h('bdi', null, cur)) : null);
        }
        put(rows, row(g, label, count, extra, { key }));
      }
      // Couldn't read (E_DATALESS excluded, shown on its own line)
      const reasons = Object.entries(q.failedByReason || {}).filter(([k, n]) => k !== 'E_DATALESS' && n > 0);
      if (q.failed > 0) {
        const breakdown = reasons.sort((a, b) => b[1] - a[1]).map(([k, n]) => `${F.errorLabel(k)} ${F.count(n)}`).join(' · ');
        put(rows, row(glyph('warn'), "Couldn't read", plural(q.failed, 'file'),
          h('span', { class: 'act-note' }, showBtn('is:unreadable'), breakdown ? h('span', { class: 'muted' }, ` (${breakdown}) `) : ' ',
            h('button', { type: 'button', class: 'btn btn-sm', onclick: async (ev) => {
              ev.currentTarget.disabled = true;
              try { const r = await engine.retry(); pushToast(store, r && r.requeued ? `Trying ${plural(r.requeued, 'file')} again.` : 'Nothing to retry.'); } catch (e) { if (!quiet(e)) setStatus(errorText(e), 'error'); }
            } }, 'Retry')), { key: 'failed', cls: 'is-warn' }));
      }
      if (q.keptPrivate > 0) put(rows, row(glyph('lock'), 'Kept private', plural(q.keptPrivate, 'file'), h('span', { class: 'act-note' }, showBtn('is:private'), h('span', { class: 'muted' }, ' names only, never read')), { key: 'private' }));
      const dataless = (q.failedByReason || {}).E_DATALESS || 0;
      if (isMac && dataless > 0) put(rows, row(glyph('cloud'), 'Only in iCloud', plural(dataless, 'file'), h('span', { class: 'act-note muted' }, 'Sift finds them by name'), { key: 'icloud' }));

      // Sources
      dom.clear(sources);
      const list = store.get('roots') || [];
      if (!list.length) put(sources, h('li', { class: 'muted' }, 'No folders yet.'));
      for (const r of list) {
        const st = rootStateText(r, caps);
        put(sources, h('li', { class: ['src-row', `is-${r.state}`] },
          h('span', { class: 'src-name' }, dom.icon('folder'), h('bdi', null, r.name)),
          h('span', { class: 'src-state' }, st),
          h('span', { class: 'src-count' }, r.state === 'offline' ? h('span', { class: 'muted' }, 'files stay searchable; previews need the drive') : plural(r.fileCount || 0, 'file'),
            questionOf(r) || (r.state !== 'offline' && skipText(r.skipped)) ? [' · ', questionOf(r) ? null : `${skipText(r.skipped).toLowerCase()} `,
              h('button', { type: 'button', class: 'link-btn', 'aria-label': `Review ${r.name}`, onclick: () => store.set({ sheet: 'folders', sheetArgs: { rootId: r.id, back: { sheet: 'activity' } } }) }, 'Review')] : null)));
      }
    };
    render();
    const offs = ['queue', 'roots', 'models'].map((k) => store.on(k, render));
    offs.push(onStarting(render));
    const onDoc = (ev) => { if (menuOpen && !headExtra.contains(ev.target)) { menuOpen = false; render(); } };
    document.addEventListener('mousedown', onDoc);
    put(frame.foot, h('p', { class: 'sheet-footnote' }, isMac ? 'Sift reads in the background, a few files at a time.' : 'Work continues while this tab is hidden; closing it stops work.'),
      h('div', { class: 'sheet-actions' }, h('button', { type: 'button', class: 'btn', 'data-autofocus': '', onclick: () => store.set({ sheet: null }) }, 'Done')));
    return { frame, cleanup: () => { offs.forEach((f) => f()); document.removeEventListener('mousedown', onDoc); } };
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
