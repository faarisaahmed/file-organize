// Browser task scheduler (docs/SPEC.md §7.1-§7.5, §10.6). Owner: P07.
//
// One loop per lane picks queued tasks (priority, then newest best_date), claims as many as the lane can start now
// (at most 20) in one short urgent write (state=1), runs `stage.run(file, ctx, args)` in the leader with the stage's time budget and an
// AbortSignal, and hands the StageResult to the writer (repo.applyResult, which also enqueues follow-up stages).
//   - pause({until}) / resume(): persisted in settings queue.paused / queue.pausedUntil; expired pauses clear.
//   - heavy lanes (ocr, ml, speech, video) start only under a service-worker controller (§10.6) and pause when the
//     page reports a discharging battery below web.batteryPauseBelow (§7.5).
//   - only one model-heavy lane (speech, ml) runs at a time; ocr may run beside it (§7.5 memory budgets).
//   - snapshot roots whose File objects are gone block tasks as 'needs_redrop'; models not ready block as
//     'needs_model:<id>' (§7.2), released by requeueRedrop(rootId) / modelReady(id).
//   - a result the writer cannot apply (storage full, DB error) puts its row back to queued with backoff, and tick()
//     returns rows left in state 1 that no lane is running to queued every o.sweepMs (30 s), so none stays 'running'.
//   - orderly stop resets running rows WITHOUT attempts+1 and writes settings['session.clean'] = 1; recover() at
//     start treats running rows as crash suspects when the last session was not clean (§7.2) and the page did not
//     report that session as closed (pagehide marker, see recover()).
//   v2 (W1-ENGINE, docs/V2-PLAN.md §5.3, §7.1, §7.6):
//   - lane 'embed' (meaning vectors): 1 slot, CPU-light (not a heavy lane: no service worker needed, no battery
//     pause), lowest priority: it claims last in every tick and only while the writer is not backed up.
//   - QueueStatus.coverage.embed: files whose embed task is done.
//   - a stage whose declared primary model is not in this engine's catalogue (o.isModelOffered(id) === false) blocks
//     as 'unavailable:<stage>' instead of 'needs_model:<id>'; modelsOffered() re-sorts blocked rows once the catalogue
//     is known (unavailable <-> needs_model), so nothing waits for a download that cannot exist (dead end D1). Those
//     rows appear in blockedByReason only, not in the stage/lane `blocked` counts.
import { ERR, SiftError, emptyQueueStatus } from '../contract.js';
import { T, errorOf } from './writer.js';
import { primaryModelOf } from './ml/models.js';

export const HEAVY_LANES = Object.freeze(['ocr', 'ml', 'speech', 'video']);
export const MODEL_HEAVY = Object.freeze(['speech', 'ml']);
/** Lanes that run only when the others have had their turn this tick (lowest priority). */
export const BACKGROUND_LANES = Object.freeze(['embed']);
const BACKGROUND_MAX_WRITES = 50;     // the embed lane waits while this many writer jobs are pending
const CRASH_FAIL_STAGES = new Set(['speech', 'video', 'ocr', 'labels']);
const STATE_NAMES = ['queued', 'running', 'done', 'failed', 'skipped', 'blocked'];
const CLAIM = 20;

/** A random id for one leader session (§7.2 crash accounting; see recover()). */
export function newSessionId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && c.getRandomValues) c.getRandomValues(b); else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Default lane concurrency (§7.3). */
export function laneConcurrency(cores = (globalThis.navigator && navigator.hardwareConcurrency) || 4) {
  const big = cores >= 8;
  return { io: 2, extract: big ? 2 : 1, ocr: big ? 2 : 1, ml: 1, speech: 1, video: 1, embed: 1 };
}

/**
 * @param {{db:object, writer:object, repo:object, stages:object[], ctxFor:(file:object, task:object, signal:AbortSignal)=>object,
 *   emit:(type:string, data:any)=>void, now?:()=>number, constants:object, isModelReady?:(id)=>boolean,
 *   isModelOffered?:(id)=>boolean|null, isRootLive?:(rootId)=>boolean, swControlled?:boolean, concurrency?:object,
 *   scanning?:()=>object[], onTaskDone?:(fileId:number, stage:string, outcome:string)=>void}} o
 */
export function createScheduler(o) {
  const { db, writer, repo } = o;
  const now = o.now || (() => Date.now() / 1000);
  const K = o.constants;
  const stages = o.stages || [];
  const byName = new Map(stages.map((s) => [s.name, s]));
  const conc = { ...laneConcurrency(), ...(o.concurrency || {}) };
  const lanes = new Map();          // lane -> {name, stages:[names], running:Map<key, {ac, started, fileId, name}>, claiming, done}
  for (const s of stages) {
    if (!lanes.has(s.lane)) lanes.set(s.lane, { name: s.lane, stages: [], running: new Map(), claiming: false, done: [] });
    lanes.get(s.lane).stages.push(s.name);
  }
  let paused = false;
  let pauseReason = null;
  let pausedUntil = null;
  let pauseTimer = null;
  let battery = { charging: true, level: 1 };
  let swControlled = o.swControlled !== false;
  let stopped = false;
  let started = false;
  let current = null;
  let timer = null;
  let lastEmit = 0;
  let emitTimer = null;
  let statusCache = null;
  const sweepMs = Number(o.sweepMs ?? 30000);
  const claimed = new Set();          // `${file_id}:${stage}` set to state 1 by a claim that has not resolved yet
  let lastSweep = Date.now();

  // ------------------------------------------------------------------ state
  function loadPause() {
    const p = repo.getSetting(db, 'queue.paused', false);
    const u = repo.getSetting(db, 'queue.pausedUntil', null);
    if (p && u != null && u <= now()) return { paused: false, until: null, expired: true };
    return { paused: Boolean(p), until: p ? u : null, expired: false };
  }

  function heavyBlockedReason() {
    if (paused) return pauseReason || 'user';
    const below = Number((K.web && K.web.batteryPauseBelow) ?? 0.2);
    if (battery && battery.charging === false && Number(battery.level) < below) return 'battery';
    return null;
  }

  function laneMayRun(lane) {
    if (stopped || !started) return false;
    if (paused) return false;
    if (BACKGROUND_LANES.includes(lane.name)) {
      let backlog = 0;
      try { backlog = Number(writer.pending()) || 0; } catch { backlog = 0; }
      if (backlog > BACKGROUND_MAX_WRITES) return false;
    }
    if (HEAVY_LANES.includes(lane.name)) {
      if (!swControlled) return false;
      if (heavyBlockedReason()) return false;
      if (MODEL_HEAVY.includes(lane.name)) {
        // Only a RUNNING task of the other model-heavy lane blocks this one. A claim in flight does not: tick() claims
        // for every lane in one pass, so an idle lane that claims first on every tick (and finds nothing) would starve
        // the other forever (speech never ran while the ml lane had no work). Two claims that both return rows are
        // sorted out when they resolve: claim() re-checks laneMayRun() before starting and requeues what cannot run.
        for (const other of MODEL_HEAVY) {
          if (other === lane.name) continue;
          const l = lanes.get(other);
          if (l && l.running.size) return false;
        }
      }
    }
    return true;
  }

  /** Snapshot roots whose File objects are gone in this session (their tasks wait for a re-drop). */
  function deadSnapshotRoots() {
    if (!o.isRootLive) return [];
    let rows = [];
    try { rows = db.all("SELECT id FROM roots WHERE kind = 'snapshot' ORDER BY id"); } catch { rows = []; }
    return rows.map((r) => r.id).filter((id) => !o.isRootLive(id));
  }
  const inList = (ids) => ids.map(() => '?').join(', ');      // SQLite accepts an empty IN ()

  // ------------------------------------------------------------------ loop
  function wake(delay = 0) {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, delay);
  }

  function tick() {
    timer = null;
    if (stopped) return;
    let nextDelay = 2000;
    // background lanes (embed) claim after every other lane
    const order = [...lanes.values()].sort((a, b) => Number(BACKGROUND_LANES.includes(a.name)) - Number(BACKGROUND_LANES.includes(b.name)));
    for (const lane of order) {
      if (!laneMayRun(lane)) continue;
      const free = (conc[lane.name] ?? 1) - lane.running.size;
      if (free <= 0) continue;
      if (!lane.claiming) claim(lane, free);
    }
    if (Date.now() - lastSweep >= sweepMs) { lastSweep = Date.now(); sweepOrphans(); }
    // backoff rows become runnable later
    try {
      const nb = db.value(`SELECT min(not_before) FROM tasks WHERE state = 0 AND not_before > ?`, [now()]);
      if (nb != null) nextDelay = Math.min(nextDelay, Math.max(50, (nb - now()) * 1000));
    } catch { /* closed */ }
    wake(nextDelay);
  }

  // Claims only as many rows as the lane can start now (at most CLAIM = 20, §7.2), so state=1 always means "running
  // in a lane": after a tab crash, recover() blames exactly the files that were being read, not up to 20 rows that
  // were merely waiting in a buffer, and QueueStatus never shows waiting rows as running (e.g. under a battery pause).
  function claim(lane, free) {
    const n = Math.max(1, Math.min(CLAIM, free));
    lane.claiming = true;
    const names = lane.stages;
    const mine = [];                  // keys this claim set to state 1, until they reach a lane (or go back)
    const settle = () => { for (const k of mine) claimed.delete(k); };
    writer.submit((d) => {
      // only files that are there (status ok) in roots readable this session: not a snapshot root without its File
      // objects, not a folder waiting for permission (those rows stay queued until the root comes back)
      const dead = deadSnapshotRoots();
      const rows = d.all(`SELECT t.file_id, t.stage, t.args, t.attempts, t.priority FROM tasks t JOIN files f ON f.id = t.file_id ` +
        `JOIN roots r ON r.id = f.root_id WHERE t.state = 0 AND f.status = 'ok' AND r.state <> 'needs_permission' ` +
        `AND f.root_id NOT IN (${inList(dead)}) ` +
        `AND t.stage IN (${names.map(() => '?').join(', ')}) AND t.not_before <= ? ORDER BY t.priority, t.sort_key LIMIT ?`,
      [...dead, ...names, now(), n]);
      const t = now();
      for (const r of rows) {
        d.run('UPDATE tasks SET state = 1, updated_at = ? WHERE file_id = ? AND stage = ?', [t, r.file_id, r.stage]);
        const k = `${r.file_id}:${r.stage}`;
        claimed.add(k);
        mine.push(k);
      }
      return rows;
    }, { urgent: true }).then((rows) => {
      lane.claiming = false;
      settle();
      if (stopped) { requeue(rows); return; }
      const back = [];
      for (const r of rows) {
        // the lane may have been paused (user, battery, other model-heavy lane) while the claim was in the writer
        if (lane.running.size < (conc[lane.name] ?? 1) && laneMayRun(lane)) start(lane, r); else back.push(r);
      }
      requeue(back);
      if (rows.length) changed();
      if (back.length) wake(0);
    }, () => { lane.claiming = false; settle(); });
  }

  function requeue(rows) {
    if (!rows || !rows.length) return;
    writer.submit((d) => { for (const r of rows) d.run('UPDATE tasks SET state = 0 WHERE file_id = ? AND stage = ? AND state = 1', [r.file_id, r.stage]); }, { urgent: true }).catch(() => {});
  }

  function start(lane, task) {
    const key = `${task.file_id}:${task.stage}`;
    const ac = new AbortController();
    const entry = { ac, started: Date.now(), fileId: task.file_id, name: '', stage: task.stage };
    lane.running.set(key, entry);
    run(lane, task, entry).finally(() => {
      lane.running.delete(key);
      if (current && current.fileId === task.file_id && current.lane === lane.name) current = null;
      changed();
      wake(0);
    });
  }

  /** True when the stage's declared primary model is known not to be in this engine's catalogue. */
  function unavailable(stage) {
    const id = primaryModelOf(stage);
    if (!id || !o.isModelOffered) return false;
    try { return o.isModelOffered(id) === false; } catch { return false; }
  }

  async function run(lane, task, entry) {
    const stage = byName.get(task.stage);
    let file;
    try { file = repo.fileRow(db, task.file_id); } catch { file = null; }
    let result;
    if (!stage || !file) {
      result = { skip: 'E_NOT_FOUND' };
    } else if (file.root_kind === 'snapshot' && o.isRootLive && !o.isRootLive(file.root_id)) {
      result = { blocked: 'needs_redrop' };
    } else if (unavailable(stage)) {
      result = { blocked: `unavailable:${stage.name}` };
    } else if (stage.needsModel && !(o.isModelReady && o.isModelReady(stage.needsModel))) {
      result = { blocked: `needs_model:${stage.needsModel}` };
    } else {
      entry.name = file.name;
      current = { lane: lane.name, fileId: file.id, name: file.name };
      let args = null;
      try { args = task.args ? JSON.parse(task.args) : null; } catch { args = null; }
      let budget = 30000;
      try { budget = Number(stage.timeoutMs(file)) || 30000; } catch { /* default */ }
      let to = null;
      const timeout = new Promise((_, reject) => { to = setTimeout(() => { entry.ac.abort(); reject(new SiftError(ERR.TIMEOUT, 'took too long')); }, budget); });
      try {
        const ctx = o.ctxFor(file, task, entry.ac.signal);
        result = await Promise.race([Promise.resolve().then(() => stage.run(file, ctx, args)), timeout]);
        if (result == null) result = {};
      } catch (e) {
        if (stopped) return;           // orderly stop: the row goes back to queued without attempts+1
        result = { error: errorOf(e) };
      } finally { clearTimeout(to); }
    }
    if (stopped) return;
    const t0 = Date.now();
    try {
      const outcome = await writer.submit((d) => repo.applyResult(d, task.file_id, task.stage, result, { version: stage ? stage.version : null }));
      if (outcome === 'done' || outcome === 'skipped' || outcome === 'failed') lane.done.push(t0);
      if (o.onTaskDone) o.onTaskDone(task.file_id, task.stage, outcome);
    } catch (e) {
      if (stopped || (e && e.code === ERR.CANCELLED)) return;     // writer closed
      await requeueAfterWriteFailure(task, e);
    }
  }

  /**
   * The result could not be written (SQLITE_FULL / quota in the job's savepoint or at COMMIT, any other DB error):
   * the row must not stay 'running' for the session (and be blamed after a later tab crash). It goes back to queued
   * with backoff. Storage full does not use up an attempt (the file is fine; it runs again once space is freed);
   * other errors count, and the last attempt marks the task failed.
   */
  function requeueAfterWriteFailure(task, e) {
    const code = String((e && e.code) || ERR.INTERNAL);
    const quota = code === ERR.QUOTA;
    const maxA = Number((K.retry && K.retry.maxAttempts) ?? 3);
    const base = Number((K.retry && K.retry.backoffBaseSec) ?? 30);
    const factor = Number((K.retry && K.retry.backoffFactor) ?? 4);
    return writer.submit((d) => {
      const row = d.get('SELECT state, attempts FROM tasks WHERE file_id = ? AND stage = ?', [task.file_id, task.stage]);
      if (!row || row.state !== 1) return;
      const t = now();
      const attempts = quota ? row.attempts : row.attempts + 1;
      if (!quota && attempts >= maxA) {
        d.run('UPDATE tasks SET state = 3, attempts = ?, error = ?, updated_at = ? WHERE file_id = ? AND stage = ?', [attempts, code, t, task.file_id, task.stage]);
        return;
      }
      const back = base * Math.pow(factor, Math.max(1, attempts));
      d.run('UPDATE tasks SET state = 0, attempts = ?, not_before = ?, error = ?, updated_at = ? WHERE file_id = ? AND stage = ?',
        [attempts, t + back, code, t, task.file_id, task.stage]);
    }, { urgent: true }).catch(() => { /* still failing: the sweep in tick() puts the row back */ });
  }

  /**
   * Backstop (§7.2: state 1 means "running in a lane"): rows left in state 1 that no lane is running go back to
   * queued. Rows of a claim whose result has not reached its lane yet (`claimed`) are left alone.
   */
  function sweepOrphans() {
    if (stopped || !started) return;
    writer.submit((d) => {
      if (stopped) return 0;
      const running = new Set(claimed);
      for (const l of lanes.values()) for (const k of l.running.keys()) running.add(k);
      let n = 0;
      for (const r of d.all('SELECT file_id, stage FROM tasks WHERE state = 1')) {
        if (running.has(`${r.file_id}:${r.stage}`)) continue;
        d.run('UPDATE tasks SET state = 0 WHERE file_id = ? AND stage = ? AND state = 1', [r.file_id, r.stage]);
        n++;
      }
      return n;
    }, { urgent: true }).then((n) => { if (n) { changed(); wake(0); } }, () => {});
  }

  // ------------------------------------------------------------------ status (QueueStatus, §6.1)
  function rate(lane) {
    const nowMs = Date.now();
    lane.done = lane.done.filter((t) => nowMs - t < 120000);
    if (lane.done.length < 3) return null;
    const span = (nowMs - lane.done[0]) / 1000;
    if (span < 30) return null;                       // ETAs only after 30 s of steady throughput (§3.8)
    return (lane.done.length / span) * 60;
  }

  function computeStatus() {
    const st = emptyQueueStatus();
    // like the Mac scheduler: a battery pause of the heavy lanes reports paused with pauseReason 'battery'
    const reason = heavyBlockedReason();
    st.paused = reason != null;
    st.pauseReason = reason;
    st.pausedUntil = paused ? pausedUntil : null;
    st.throttled = false;
    const blankLane = () => ({ queued: 0, running: 0, done: 0, failed: 0, blocked: 0, ratePerMin: null, etaSec: null });
    // queued / running / blocked count only files that are there (status ok), as on the Mac; queued rows of a
    // snapshot root without its File objects count as blocked (needs_redrop): nothing can run them until a re-drop
    const dead = deadSnapshotRoots();
    // rows blocked 'unavailable:<stage>' wait for nothing (this engine cannot run the stage): they are listed in
    // blockedByReason only, never counted as blocked work of a stage or lane (so nothing looks pending for ever)
    const rows = db.all(`SELECT t.stage, t.state, (f.root_id IN (${inList(dead)})) AS redrop, count(*) AS n FROM tasks t ` +
      `JOIN files f ON f.id = t.file_id WHERE (t.state IN (2, 3, 4) OR f.status = 'ok') ` +
      `AND NOT (t.state = 5 AND t.error LIKE 'unavailable:%') GROUP BY t.stage, t.state, redrop`, dead);
    for (const s of stages) st.stages[s.name] = blankLane();
    for (const l of lanes.keys()) st.lanes[l] = blankLane();
    const keyOf = { 0: 'queued', 1: 'running', 2: 'done', 3: 'failed', 4: 'done', 5: 'blocked' };
    let redropQueued = 0;
    for (const r of rows) {
      const k = r.state === 0 && r.redrop ? 'blocked' : keyOf[r.state];
      if (k === 'blocked' && r.state === 0) redropQueued += r.n;
      if (!k) continue;
      const s = (st.stages[r.stage] ||= blankLane());
      s[k] += r.n;
      const lane = byName.get(r.stage) ? byName.get(r.stage).lane : null;
      if (lane) st.lanes[lane][k] += r.n;
    }
    for (const [name, lane] of lanes) {
      const ls = st.lanes[name];
      const rpm = rate(lane);
      ls.ratePerMin = rpm == null ? null : Math.round(rpm * 10) / 10;
      ls.etaSec = rpm ? Math.round(((ls.queued + ls.running) / rpm) * 60) : null;
    }
    const cov = db.get("SELECT count(*) AS files, coalesce(sum(has_text), 0) AS text, coalesce(sum(has_ocr), 0) AS ocr, " +
      "coalesce(sum(has_speech), 0) AS speech, coalesce(sum(sensitivity = 1), 0) AS private FROM files WHERE status IN ('ok', 'offline')");
    st.coverage.files = cov.files;
    st.coverage.text = cov.text;
    st.coverage.ocr = cov.ocr;
    st.coverage.speech = cov.speech;
    st.coverage.video = db.value("SELECT count(*) FROM tasks WHERE stage = 'video' AND state = 2") || 0;
    st.coverage.labels = db.value("SELECT count(*) FROM tasks WHERE stage = 'labels' AND state = 2") || 0;
    st.coverage.embed = db.value("SELECT count(*) FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.stage = 'embed' AND t.state = 2 " +
      "AND f.status IN ('ok', 'offline')") || 0;
    st.keptPrivate = cov.private;
    let failed = 0;
    for (const r of db.all("SELECT coalesce(error, 'E_INTERNAL') AS code, count(DISTINCT file_id) AS n FROM tasks WHERE state = 3 GROUP BY code")) {
      st.failedByReason[r.code] = r.n;
      if (r.code !== 'E_DATALESS') failed += r.n;
    }
    const dl = db.value("SELECT count(DISTINCT file_id) FROM tasks WHERE state = 4 AND error = 'E_DATALESS'") || 0;
    if (dl) st.failedByReason.E_DATALESS = (st.failedByReason.E_DATALESS || 0) + dl;
    st.failed = failed;
    for (const r of db.all("SELECT coalesce(t.error, 'unknown') AS reason, count(*) AS n FROM tasks t JOIN files f ON f.id = t.file_id " +
      "WHERE t.state = 5 AND f.status = 'ok' GROUP BY reason")) {
      st.blockedByReason[r.reason] = r.n;
    }
    if (redropQueued) st.blockedByReason.needs_redrop = (st.blockedByReason.needs_redrop || 0) + redropQueued;
    st.current = current ? { ...current } : null;
    st.scanning = o.scanning ? o.scanning() : [];
    return st;
  }

  function status() {
    if (statusCache && Date.now() - statusCache.at < 400) return statusCache.v;
    const v = computeStatus();
    statusCache = { at: Date.now(), v };
    return v;
  }

  /** Something changed: emit a `queue` event at most twice a second. */
  function changed(force = false) {
    statusCache = null;
    const nowMs = Date.now();
    const fire = () => { emitTimer = null; lastEmit = Date.now(); try { o.emit('queue', status()); } catch { /* closed */ } };
    if (force) { if (emitTimer) { clearTimeout(emitTimer); emitTimer = null; } fire(); return; }
    if (emitTimer) return;
    const wait = Math.max(0, 500 - (nowMs - lastEmit));
    emitTimer = setTimeout(fire, wait);
  }

  // ------------------------------------------------------------------ control
  async function setPause(on, until, reason = 'user') {
    paused = on;
    pauseReason = on ? reason : null;
    pausedUntil = on ? (until ?? null) : null;
    if (pauseTimer) { clearTimeout(pauseTimer); pauseTimer = null; }
    if (on && pausedUntil != null) {
      const ms = Math.max(0, (pausedUntil - now()) * 1000);
      pauseTimer = setTimeout(() => { resume().catch(() => {}); }, Math.min(ms, 2 ** 31 - 1));
    }
    await writer.submit((d) => {
      repo.setSetting(d, 'queue.paused', on);
      repo.setSetting(d, 'queue.pausedUntil', on ? (until ?? null) : null);
    }, { urgent: true });
    if (o.onSettings) o.onSettings();
    changed(true);
    if (!on) wake(0);
    return status();
  }

  async function pause(opts = {}) {
    const until = opts && opts.until != null ? Number(opts.until) : null;
    if (until != null && !Number.isFinite(until)) throw new SiftError(ERR.BAD_REQUEST, 'until must be a number or null');
    return setPause(true, until);
  }
  async function resume() { return setPause(false, null); }

  /**
   * P0 for every pending stage of these files (§7.4). The second argument is the §6.7 ctx form `include` (an array
   * of stage names) or the RPC form `{include}` (§6.2); both are accepted.
   */
  async function prioritize(ids, includeOrOpts = null) {
    ids = (ids || []).map(Number).filter(Number.isFinite);
    const raw = Array.isArray(includeOrOpts) ? includeOrOpts : ((includeOrOpts && includeOrOpts.include) || []);
    const include = (Array.isArray(raw) ? raw : [raw]).map(String);
    if (!ids.length) return;
    await writer.submit((d) => {
      d.run(`UPDATE tasks SET priority = 0 WHERE state IN (0, 5) AND file_id IN (${ids.map(() => '?').join(', ')})`, ids);
      for (const id of ids) {
        for (const stage of include) {
          if (!byName.has(stage)) continue;
          const row = d.get('SELECT state FROM tasks WHERE file_id = ? AND stage = ?', [id, stage]);
          if (row && (row.state === T.DONE || row.state === T.RUNNING)) continue;
          // §7.1: `include` ignores duration limits; the stage sees args.force
          repo.enqueue(d, id, { [stage]: 0 }, { [stage]: { force: true } }, { reset: Boolean(row && row.state !== T.QUEUED && row.state !== T.BLOCKED) });
        }
      }
    }, { urgent: true });
    changed();
    wake(0);
  }

  async function retry(ids) {
    const list = ids == null ? null : (ids || []).map(Number);
    const n = await writer.submit((d) => {
      if (list && !list.length) return 0;
      const where = list ? `AND file_id IN (${list.map(() => '?').join(', ')})` : '';
      return d.run(`UPDATE tasks SET state = 0, attempts = 0, not_before = 0, error = NULL, updated_at = ? WHERE state = 3 ${where}`, [now(), ...(list || [])]).changes;
    }, { urgent: true });
    changed();
    wake(0);
    return { requeued: n };
  }

  async function enqueue(ids, stagesMap) {
    await writer.submit((d) => { for (const id of ids) repo.enqueue(d, Number(id), stagesMap); }, { urgent: true });
    changed();
    wake(0);
  }

  async function modelReady(id) {
    await writer.submit((d) => d.run("UPDATE tasks SET state = 0, error = NULL, updated_at = ? WHERE state = 5 AND error = ?", [now(), `needs_model:${id}`]), { urgent: true });
    changed();
    wake(0);
  }

  /**
   * The catalogue is known (o.isModelOffered answers true/false): rows blocked 'unavailable:<stage>' whose primary
   * model is offered after all go back to queued (run() then blocks them on needs_model if it is not installed), and
   * rows blocked 'needs_model:<id>' of a stage whose primary model is not offered become 'unavailable:<stage>'.
   * @returns {Promise<{released:number, unavailable:number}>}
   */
  async function modelsOffered() {
    const plan = [];
    for (const s of stages) {
      const id = primaryModelOf(s);
      if (!id || !o.isModelOffered) continue;
      let offered = null;
      try { offered = o.isModelOffered(id); } catch { offered = null; }
      if (offered === true || offered === false) plan.push({ stage: s.name, offered });
    }
    if (!plan.length) return { released: 0, unavailable: 0 };
    const out = await writer.submit((d) => {
      const t = now();
      let released = 0;
      let gone = 0;
      for (const p of plan) {
        if (p.offered) {
          released += d.run('UPDATE tasks SET state = 0, error = NULL, updated_at = ? WHERE stage = ? AND state = 5 AND error = ?',
            [t, p.stage, `unavailable:${p.stage}`]).changes;
        } else {
          gone += d.run("UPDATE tasks SET state = 5, error = ?, updated_at = ? WHERE stage = ? AND ((state = 5 AND error LIKE 'needs_model:%') OR state = 0)",
            [`unavailable:${p.stage}`, t, p.stage]).changes;
        }
      }
      return { released, unavailable: gone };
    }, { urgent: true });
    changed();
    wake(0);
    return out;
  }

  async function requeueRedrop(rootId) {
    const n = await writer.submit((d) => d.run("UPDATE tasks SET state = 0, error = NULL, updated_at = ? WHERE state = 5 AND error = 'needs_redrop' " +
      'AND file_id IN (SELECT id FROM files WHERE root_id = ?)', [now(), rootId]).changes, { urgent: true });
    changed();
    wake(0);
    return n;
  }

  /** Abort running tasks of these files (removed root / deleted files). */
  function cancelFiles(ids) {
    const set = new Set(ids);
    for (const lane of lanes.values()) {
      for (const e of lane.running.values()) if (set.has(e.fileId)) e.ac.abort();
    }
  }

  /**
   * §7.2 start: crash suspects (session not clean) and expired pauses; then session.clean = 0. Synchronous.
   * A tab close kills the leader worker before its orderly stop can commit, so session.clean alone cannot tell a
   * close from a crash. The page therefore records the id of the session it closed (localStorage, written in
   * `pagehide`, which a crashed renderer never runs) and passes it here as `closedSession`: when it equals the
   * stored `session.id`, the last session ended normally and its running rows go back to queued without attempts+1.
   * `session` is the id of the new session (stored as `session.id`; returned in the result).
   * @param {{closedSession?:string|null, session?:string}} [opts]
   */
  function recover(opts = {}) {
    const out = { suspects: 0, failed: 0 };
    const session = String(opts.session || newSessionId());
    db.tx(() => {
      const prev = repo.getSetting(db, 'session.id', null);
      const closedCleanly = Boolean(opts.closedSession) && prev != null && String(opts.closedSession) === String(prev);
      const clean = repo.getSetting(db, 'session.clean', 1) === 1 || closedCleanly;
      const running = db.all('SELECT file_id, stage, attempts FROM tasks WHERE state = 1');
      const maxA = Number((K.retry && K.retry.maxAttempts) ?? 3);
      const t = now();
      for (const r of running) {
        if (clean) { db.run('UPDATE tasks SET state = 0 WHERE file_id = ? AND stage = ?', [r.file_id, r.stage]); continue; }
        out.suspects++;
        if (CRASH_FAIL_STAGES.has(r.stage) || r.attempts + 1 >= maxA) {
          // a tab crash takes the UI with it: fail heavy stages at once (E_TOO_LARGE) so the user sees it once
          const code = CRASH_FAIL_STAGES.has(r.stage) ? 'E_TOO_LARGE' : 'E_TIMEOUT';
          db.run('UPDATE tasks SET state = 3, attempts = attempts + 1, error = ?, updated_at = ? WHERE file_id = ? AND stage = ?', [code, t, r.file_id, r.stage]);
          db.run('UPDATE files SET error = ? WHERE id = ?', [code, r.file_id]);
          db.run('INSERT INTO activity(at, kind, file_id, data) VALUES (?, ?, ?, ?)', [t, 'stage_failed', r.file_id, JSON.stringify({ stage: r.stage, code, crash: true })]);
          out.failed++;
        } else {
          db.run('UPDATE tasks SET state = 0, attempts = attempts + 1, updated_at = ? WHERE file_id = ? AND stage = ?', [t, r.file_id, r.stage]);
        }
      }
      const p = loadPause();
      if (p.expired) { repo.setSetting(db, 'queue.paused', false); repo.setSetting(db, 'queue.pausedUntil', null); }
      repo.setSetting(db, 'session.clean', 0);
      repo.setSetting(db, 'session.id', session);
      // snapshot roots lose their File objects with the page: queued work waits for a re-drop
      db.run("UPDATE tasks SET state = 5, error = 'needs_redrop' WHERE state = 0 AND file_id IN " +
        "(SELECT f.id FROM files f JOIN roots r ON r.id = f.root_id WHERE r.kind = 'snapshot')");
    });
    Object.defineProperty(out, 'session', { value: session, enumerable: false });
    return out;
  }

  function startLoop() {
    if (started) return;
    started = true;
    const p = loadPause();
    paused = p.paused;
    pausedUntil = p.until;
    pauseReason = paused ? 'user' : null;
    if (paused && pausedUntil != null) setPause(true, pausedUntil).catch(() => {});
    wake(0);
    changed(true);
  }

  /** Orderly stop (§7.2): abort running work, reset rows without attempts+1, session.clean = 1. Synchronous DB part. */
  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    if (pauseTimer) clearTimeout(pauseTimer);
    if (emitTimer) clearTimeout(emitTimer);
    for (const lane of lanes.values()) for (const e of lane.running.values()) e.ac.abort();
    try {
      db.tx(() => {
        db.run('UPDATE tasks SET state = 0 WHERE state = 1');
        repo.setSetting(db, 'session.clean', 1);
      });
    } catch { /* db closed or read-only */ }
  }

  return {
    status, changed, wake, pause, resume, prioritize, retry, enqueue, modelReady, modelsOffered, requeueRedrop, cancelFiles, recover,
    start: startLoop, stop,
    setBattery(b) { battery = { charging: b && b.charging !== false, level: b && b.level != null ? Number(b.level) : 1 }; changed(); wake(0); },
    setSwControlled(v) { swControlled = Boolean(v); wake(0); },
    get swControlled() { return swControlled; },
    get paused() { return paused; },
    lanes, STATE_NAMES,
  };
}
