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
//   v2 (W2-SPEED, docs/V2-PLAN.md §5.4, §6):
//   - poolSizes({cores, memoryGb, shrink}): lane sizes from the machine; the leader passes them and shrinks them after a
//     session that crashed (setConcurrency).
//   - claims read the tasks_pick index stage by stage, so picking work costs the same with 10 or 100,000 rows queued; a
//     lane without queued rows does not claim at all.
//   - a finished task's slot is refilled in the transaction that stores its result: the workers keep reading while the
//     writer writes. Its row stays state 1 until the result is stored (at most MAX_STORING results per slot wait).
//     Not so for the stages a crash fails at once (CRASH_FAIL_STAGES): their slot stays taken until the result is stored,
//     so a crash never fails more files than the lane has slots.
//   - createQueueCounts: task and coverage counters kept in SQLite's in-memory temp database by triggers, so every
//     claim, result, enqueue, delete and rollback is counted exactly, whoever writes; compared with the full GROUP BY every 30 s.
//   - noteTyping(): for 2 s after a typing-mode search heavy lanes (OCR, labels, speech, video) start nothing and the
//     others start one task at a time, none in the first 0.4 s (between two keystrokes): each finished task is a
//     transaction on the thread that also answers the search.
//   - setVisible(false): no `queue` events while the page is hidden; one event with the current state when it returns.
//   - ctxFor's 4th argument `clock` {pause(), resume()} stops a task's time budget while its call waits for a free worker.
//   v2 (W3-OCR, docs/V2-PLAN.md §11.1): reading again. A stage with `reread: {model, kind, from, producer}` (ocr: photo text):
//   once `model` is installed, done tasks of files of that kind made by `from` are queued again at `polish` priority.
//   - each at most once per install. The install number is a setting (AGAIN_KEY); a row's args carry {"reread":n} while it
//     is queued and {"tried":n} once that reading failed. A changed file gets a new row, so no mark outlives its content.
//   - the row goes back to `done` with the old text unless the result is the helper's own: failure, no turn, helper gone,
//     crash, closed tab. Only the helper's result replaces anything, in the transaction that stores it.
//   - at most AGAIN_BATCH rows are queued at a time, and they start only when no other lane (but embed) has run anything
//     for AGAIN_IDLE_MS: new files and recordings go first, and a photo waits for the model slot in `done`, not in the queue.
import { ERR, SiftError, emptyQueueStatus } from '../contract.js';
import { isMidi } from '../core/midi.js';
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
const MAX_STORING = 4;                // finished tasks per slot whose results may wait for the writer
const RETRY_LOOK_MS = 30000;          // how often the earliest retry time is looked up again when nothing changed it
const RECONCILE_MS = 30000;
const RECONCILE_BUSY_MS = 120000;     // while the user keeps searching the full count waits, at most this long
export const TYPING_HOLD_MS = 2000;
export const AGAIN_KEY = 'ocr.photoHelper';   // {n: installs so far, on: installed}
const AGAIN_BATCH = 40;
const AGAIN_IDLE_MS = 3000;
const AGAIN_STALE_MS = 30000;         // queued again but nothing starts (their folder went away): back to done
const AGAIN_LOOK_MS = 600000;         // looks for more now and then (a disk or folder that came back)
const AGAIN_LIKE = '{"reread":%';
const isAgain = (task) => typeof task.args === 'string' && task.args.startsWith('{"reread":');

/** A random id for one leader session (§7.2 crash accounting; see recover()). */
export function newSessionId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && c.getRandomValues) c.getRandomValues(b); else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Memory of one tesseract worker (MB), and the share of the reported memory OCR may use. */
export const OCR_WORKER_MB = 263;
const OCR_MEMORY_SHARE = 1 / 4;
const nav = () => globalThis.navigator || {};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Lane sizes for this machine (docs/V2-PLAN.md §6): a third of the cores for reading and for OCR (1 to 4 each), OCR also
 * within a quarter of the reported memory. `memoryGb` is navigator.deviceMemory; browsers without it count as 4 GB.
 * `shrink` (0..2) halves the parallel lanes once per step after sessions that crashed. One model at a time, always.
 * @param {{cores?:number, memoryGb?:number, shrink?:number}} [o]
 */
export function poolSizes({ cores = nav().hardwareConcurrency, memoryGb = nav().deviceMemory, shrink = 0 } = {}) {
  const c = Number(cores) > 0 ? Number(cores) : 4;
  const mem = Number(memoryGb) > 0 ? Number(memoryGb) : 4;
  const third = clamp(Math.floor(c / 3), 1, 4);
  const byMemory = Math.floor((mem * 1024 * OCR_MEMORY_SHARE) / OCR_WORKER_MB);
  const cut = 2 ** clamp(Math.trunc(Number(shrink) || 0), 0, 2);
  const less = (n) => Math.max(1, Math.floor(n / cut));
  return { io: less(4), extract: less(third), ocr: less(clamp(Math.min(third, byMemory), 1, 4)), ml: 1, speech: 1, video: 1, embed: 1 };
}

/** Default lane concurrency (§7.3). */
export function laneConcurrency(cores = nav().hardwareConcurrency, memoryGb = nav().deviceMemory) {
  return poolSizes({ cores, memoryGb });
}

// ------------------------------------------------------------------ queue counters
const LIVE = (f) => `(CASE ${f}.status WHEN 'ok' THEN 2 WHEN 'offline' THEN 1 ELSE 0 END)`;
const REASON = (t) => `(CASE WHEN ${t}.state = 5 THEN coalesce(${t}.error, 'unknown') WHEN ${t}.state = 4 AND ${t}.error = 'E_DATALESS' THEN ${t}.error ELSE '' END)`;
const FULL_TASKS = `SELECT t.stage AS stage, t.state AS state, f.root_id AS root, ${LIVE('f')} AS live, ${REASON('t')} AS reason, count(*) AS n ` +
  'FROM tasks t JOIN files f ON f.id = t.file_id GROUP BY 1, 2, 3, 4, 5';
const FULL_FILES = 'SELECT count(*) AS files, coalesce(sum(has_text), 0) AS text, coalesce(sum(has_ocr), 0) AS ocr, ' +
  "coalesce(sum(has_speech), 0) AS speech, coalesce(sum(sensitivity = 1), 0) AS private FROM files WHERE status IN ('ok', 'offline')";
const FILE_KEYS = ['files', 'text', 'ocr', 'speech', 'private'];

/**
 * Counters over `tasks` (by stage, state, root, file there?, reason) and `files` (coverage), held in the connection's
 * temp database (memory) and kept by TEMP triggers. They are part of every transaction, so a rolled-back job rolls its
 * counts back too. rows()/files() answer from the counters, or from the full query while they are not installed
 * (read-only index). reconcile() runs the full query, repairs a difference and returns how many counters were wrong.
 * @param {object} db index Db wrapper
 */
export function createQueueCounts(db) {
  let live = false;
  const bump = (t, sign, f, where) => `INSERT INTO sift_task_counts(stage, state, root, live, reason, n) ` +
    `SELECT ${t}.stage, ${t}.state, ${f}.root_id, ${LIVE(f)}, ${REASON(t)}, ${sign} FROM ${where} ` +
    'ON CONFLICT(stage, state, root, live, reason) DO UPDATE SET n = n + excluded.n;';
  const there = (r) => `(${r}.status IN ('ok', 'offline'))`;
  const fileBump = (sign, r) => `UPDATE sift_file_counts SET files = files ${sign} 1, text = text ${sign} ${r}.has_text, ocr = ocr ${sign} ${r}.has_ocr, ` +
    `speech = speech ${sign} ${r}.has_speech, private = private ${sign} (${r}.sensitivity = 1) WHERE ${there(r)};`;
  const TRIGGERS = {
    sift_tasks_ai: `AFTER INSERT ON main.tasks BEGIN ${bump('NEW', 1, 'f', 'files f WHERE f.id = NEW.file_id')} END`,
    // a row removed with its file (cascade) was already taken off by sift_files_bd: its file is gone here
    sift_tasks_ad: `AFTER DELETE ON main.tasks BEGIN ${bump('OLD', -1, 'f', 'files f WHERE f.id = OLD.file_id')} END`,
    sift_tasks_au: 'AFTER UPDATE OF state, error ON main.tasks WHEN OLD.state <> NEW.state OR OLD.error IS NOT NEW.error BEGIN ' +
      `${bump('OLD', -1, 'f', 'files f WHERE f.id = OLD.file_id')} ${bump('NEW', 1, 'f', 'files f WHERE f.id = NEW.file_id')} END`,
    sift_files_ai: `AFTER INSERT ON main.files BEGIN ${fileBump('+', 'NEW')} END`,
    sift_files_bd: `BEFORE DELETE ON main.files BEGIN ${bump('t', -1, 'OLD', 'tasks t WHERE t.file_id = OLD.id')} ${fileBump('-', 'OLD')} END`,
    sift_files_place: 'AFTER UPDATE OF status, root_id ON main.files WHEN OLD.status <> NEW.status OR OLD.root_id <> NEW.root_id BEGIN ' +
      `${bump('t', -1, 'OLD', 'tasks t WHERE t.file_id = NEW.id')} ${bump('t', 1, 'NEW', 'tasks t WHERE t.file_id = NEW.id')} END`,
    sift_files_flags: 'AFTER UPDATE OF status, has_text, has_ocr, has_speech, sensitivity ON main.files WHEN OLD.status <> NEW.status OR ' +
      'OLD.has_text <> NEW.has_text OR OLD.has_ocr <> NEW.has_ocr OR OLD.has_speech <> NEW.has_speech OR OLD.sensitivity <> NEW.sensitivity ' +
      `BEGIN ${fileBump('-', 'OLD')} ${fileBump('+', 'NEW')} END`,
  };
  const cov = (r) => Object.fromEntries(FILE_KEYS.map((k) => [k, Number((r && r[k]) || 0)]));

  function fill() {
    db.run('DELETE FROM temp.sift_task_counts');
    db.run('DELETE FROM temp.sift_file_counts');
    db.run(`INSERT INTO temp.sift_task_counts(stage, state, root, live, reason, n) ${FULL_TASKS}`);
    db.run(`INSERT INTO temp.sift_file_counts(${FILE_KEYS.join(', ')}) ${FULL_FILES}`);
  }

  function install() {
    if (live || db.readonly) return live;
    try {
      db.tx(() => {
        db.exec('CREATE TEMP TABLE IF NOT EXISTS sift_task_counts(stage TEXT NOT NULL, state INTEGER NOT NULL, root INTEGER NOT NULL, ' +
          'live INTEGER NOT NULL, reason TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (stage, state, root, live, reason)) WITHOUT ROWID');
        db.exec(`CREATE TEMP TABLE IF NOT EXISTS sift_file_counts(${FILE_KEYS.map((k) => `${k} INTEGER NOT NULL`).join(', ')})`);
        for (const [name, body] of Object.entries(TRIGGERS)) {
          db.exec(`DROP TRIGGER IF EXISTS temp.${name}`);
          db.exec(`CREATE TEMP TRIGGER ${name} ${body}`);
        }
        fill();
      });
      live = true;
    } catch { live = false; }
    return live;
  }

  const full = () => ({ tasks: db.all(FULL_TASKS), files: cov(db.get(FULL_FILES)) });
  const keyOf = (r) => JSON.stringify([r.stage, r.state, r.root, r.live, r.reason]);

  return {
    install, full,
    get live() { return live; },
    rows() { return live ? db.all('SELECT stage, state, root, live, reason, n FROM temp.sift_task_counts WHERE n <> 0') : db.all(FULL_TASKS); },
    files() { return cov(live ? db.get('SELECT * FROM temp.sift_file_counts') : db.get(FULL_FILES)); },
    /** Queued rows of these stages; null when the counters are not installed. */
    queued(stages) {
      if (!live) return null;
      return db.value(`SELECT coalesce(sum(n), 0) FROM temp.sift_task_counts WHERE state = 0 AND stage IN (${stages.map(() => '?').join(', ')})`, stages) || 0;
    },
    reconcile() {
      if (!live) return 0;
      const want = full();
      const have = new Map(db.all('SELECT stage, state, root, live, reason, n FROM temp.sift_task_counts WHERE n <> 0').map((r) => [keyOf(r), r.n]));
      let wrong = 0;
      for (const r of want.tasks) { if (have.get(keyOf(r)) !== r.n) wrong++; have.delete(keyOf(r)); }
      wrong += have.size;
      const f = cov(db.get('SELECT * FROM temp.sift_file_counts'));
      for (const k of FILE_KEYS) if (f[k] !== want.files[k]) wrong++;
      if (wrong) db.tx(() => fill());
      return wrong;
    },
  };
}

/**
 * @param {{db:object, writer:object, repo:object, stages:object[], ctxFor:(file:object, task:object, signal:AbortSignal)=>object,
 *   emit:(type:string, data:any)=>void, now?:()=>number, constants:object, isModelReady?:(id)=>boolean,
 *   isModelOffered?:(id)=>boolean|null, isRootLive?:(rootId)=>boolean, swControlled?:boolean, concurrency?:object,
 *   scanning?:()=>object[], onTaskDone?:(fileId:number, stage:string, outcome:string)=>void, sweepMs?:number,
 *   typingHoldMs?:number, reconcileMs?:number, againIdleMs?:number}} o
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
  const counts = createQueueCounts(db);
  counts.install();
  const reconcileMs = Number(o.reconcileMs ?? RECONCILE_MS);
  let lastReconcile = Date.now();
  let drift = 0;                      // counters the full query had to correct (0 unless a trigger is wrong)
  const typingHoldMs = Number(o.typingHoldMs ?? TYPING_HOLD_MS);
  let typingUntil = 0;
  let quietUntil = 0;                 // between keystrokes: no lane starts anything
  let typingTimer = null;
  let visible = true;
  let missedEmit = false;             // something changed while the page was hidden
  let retryAt = null;                 // earliest not_before in the future, as of retryLook
  let retryLook = 0;                  // 0: look it up at the next tick
  const claimed = new Set();          // `${file_id}:${stage}` set to state 1 by a claim that has not resolved yet
  let lastSweep = Date.now();
  let releases = 0;                   // modelReady() calls so far
  const releasedAt = new Map();       // 'needs_model:<id>' -> the `releases` count of its last release

  // reading again (see the header); null when no stage asks for it
  const againStage = stages.find((s) => s.reread) || null;
  const againIdleMs = Number(o.againIdleMs ?? AGAIN_IDLE_MS);
  const again = { n: 0, on: false, settled: false, todo: null, lookedAt: 0, queued: new Set(), filling: false, movedAt: 0, busyAt: 0 };
  if (againStage) {
    try { const v = repo.getSetting(db, AGAIN_KEY, null); if (v) { again.n = Number(v.n) || 0; again.on = Boolean(v.on); } } catch { /* a new index */ }
  }

  // ------------------------------------------------------------------ reading again
  const againReady = () => Boolean(againStage && o.isModelReady && o.isModelReady(againStage.reread.model));
  const triedArgs = () => JSON.stringify({ tried: again.n });

  function againInstalled(on) {
    again.on = on;
    if (on) again.n++;
    const v = { n: again.n, on };
    writer.submit((d) => repo.setSetting(d, AGAIN_KEY, v), { urgent: true }).catch(() => {});
  }

  /** The model says it is ready: a new install, or (before the catalogue is settled) the one of an earlier session. */
  function againModelReady() {
    if (again.settled || !again.on) againInstalled(true);
    again.todo = null;
  }

  /** Queued readings go back to done, with nothing marked. */
  function againRelease() {
    again.queued.clear();
    writer.submit((d) => d.run('UPDATE tasks SET state = 2, args = NULL WHERE stage = ? AND state IN (0, 5) AND args LIKE ?',
      [againStage.name, AGAIN_LIKE]), { urgent: true }).then(() => changed(), () => {});
  }

  /** Another lane works, or did a moment ago: the slot and the machine are not free for reading again. */
  function againHeld(lane) {
    const t = Date.now();
    for (const l of lanes.values()) if (l !== lane && l.running.size && !BACKGROUND_LANES.includes(l.name)) again.busyAt = t;
    return t - again.busyAt < againIdleMs;
  }

  const AGAIN_FILES = (dead) => "f.kind = ? AND f.status = 'ok' AND coalesce(f.sensitivity, 0) = 0 AND r.state <> 'needs_permission' " +
    `AND f.root_id NOT IN (${inList(dead)})`;

  /** Queue the next few done tasks for the installed helper (called by tick). */
  function readAgain() {
    if (!againStage) return;
    if (!againReady()) {
      if (again.on && again.settled) { againInstalled(false); againRelease(); }
      return;
    }
    const lane = lanes.get(againStage.lane);
    const t = Date.now();
    if (!again.on || !laneMayRun(lane) || againHeld(lane)) { again.movedAt = t; return; }
    if (again.filling) return;
    const { kind, from } = againStage.reread;
    if (again.queued.size && !lane.claiming && !lane.running.size && t - again.movedAt > AGAIN_STALE_MS) { againRelease(); again.todo = null; }
    if (again.queued.size > AGAIN_BATCH / 4) return;
    if (again.todo && !again.todo.length && t - again.lookedAt > AGAIN_LOOK_MS) again.todo = null;
    try {
      const dead = deadSnapshotRoots();
      if (!again.todo) {
        again.lookedAt = t;
        again.todo = db.all('SELECT t.file_id AS id FROM tasks t JOIN files f ON f.id = t.file_id JOIN roots r ON r.id = f.root_id ' +
          `WHERE t.stage = ? AND t.state = 2 AND t.producer = ? AND t.args IS NOT ? AND ${AGAIN_FILES(dead)} ORDER BY f.best_date DESC`,
        [againStage.name, from, triedArgs(), kind, ...dead]).map((r) => r.id);
      }
      const ids = again.todo.splice(0, AGAIN_BATCH);
      if (!ids.length) return;
      again.filling = true;
      writer.submit((d) => ids.filter((id) => d.run('UPDATE tasks SET state = 0, priority = ?, args = ?, attempts = 0, not_before = 0, updated_at = ? ' +
        'WHERE file_id = ? AND stage = ? AND state = 2 AND producer = ? AND args IS NOT ? AND file_id IN ' +
        `(SELECT f.id FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ? AND ${AGAIN_FILES(dead)})`,
      [Number((K.priorities && K.priorities.polish) ?? 7), JSON.stringify({ reread: again.n }), now(), id, againStage.name, from, triedArgs(), id, kind, ...dead]).changes))
        .then((got) => {
          again.filling = false;
          again.movedAt = Date.now();
          for (const id of got) again.queued.add(id);
          if (stopped || !again.queued.size) return;
          if (!againReady()) { againRelease(); return; }
          changed();
          wake(0);
        }, () => { again.filling = false; again.todo = null; });
    } catch { /* closed */ }
  }

  /** Store the result of reading again: only the helper's own replaces what is there; else the row is done as before. */
  function applyAgain(d, task, result, version) {
    if (result.producer === againStage.reread.producer && result.doc && !result.error && !result.skip && !result.blocked) {
      const outcome = repo.applyResult(d, task.file_id, task.stage, result, { version });
      if (outcome === 'done') d.run('UPDATE tasks SET args = NULL WHERE file_id = ? AND stage = ?', [task.file_id, task.stage]);
      return outcome;
    }
    keepOld(d, task, result.noTurn || !againReady() ? null : triedArgs());
    return 'kept';
  }
  function keepOld(d, task, args) {
    d.run('UPDATE tasks SET state = 2, args = ? WHERE file_id = ? AND stage = ? AND state = 1 AND args LIKE ?', [args, task.file_id, task.stage, AGAIN_LIKE]);
  }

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
      if (Date.now() < typingUntil) return false;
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
    readAgain();
    // background lanes (embed) claim after every other lane
    const order = [...lanes.values()].sort((a, b) => Number(BACKGROUND_LANES.includes(a.name)) - Number(BACKGROUND_LANES.includes(b.name)));
    for (const lane of order) refill(lane);
    if (Date.now() - lastSweep >= sweepMs) { lastSweep = Date.now(); sweepOrphans(); }
    reconcileCounts();
    // backoff rows become runnable later. Finding the earliest one reads every queued row, so it is looked up only when a
    // result set a retry time, when the known one has passed, and now and then
    try {
      const t = now();
      if (!retryLook || Date.now() - retryLook >= RETRY_LOOK_MS || (retryAt != null && retryAt <= t)) {
        retryLook = Date.now();
        retryAt = db.value('SELECT min(not_before) FROM tasks WHERE state = 0 AND not_before > ?', [t]) ?? null;
      }
      if (retryAt != null) nextDelay = Math.min(nextDelay, Math.max(50, (retryAt - t) * 1000));
    } catch { /* closed */ }
    wake(nextDelay);
  }

  /** Tasks this lane may run at once now. */
  const slots = (lane) => {
    const t = Date.now();
    return t < quietUntil ? 0 : t < typingUntil ? 1 : (conc[lane.name] ?? 1);
  };
  const active = (lane) => { let n = 0; for (const e of lane.running.values()) if (!e.storing) n++; return n; };

  /** Claim rows for this lane's free slots, if it may run and has queued rows. */
  function refill(lane) {
    if (lane.claiming || !laneMayRun(lane)) return;
    const size = slots(lane);
    const busy = active(lane);
    const free = size - busy;
    if (free <= 0 || lane.running.size - busy > size * MAX_STORING) return;
    try {
      const queued = counts.queued(lane.stages);
      if (queued === 0) return;
      // only photos to read again are queued, and it is not their turn
      if (again.queued.size && queued != null && lane.name === againStage.lane && againHeld(lane) &&
        queued <= [...again.queued].filter((id) => !lane.running.has(`${id}:${againStage.name}`)).length) return;
    } catch { /* closed: claim() settles it */ }
    claim(lane, free);
  }

  /** The counters against the full query (every reconcileMs; later while the user is searching). */
  function reconcileCounts() {
    const age = Date.now() - lastReconcile;
    if (age < reconcileMs) return;
    let idle = true;
    try { idle = typeof writer.userIdle !== 'function' || writer.userIdle(); } catch { idle = true; }
    if (!idle && age < Math.max(reconcileMs, RECONCILE_BUSY_MS)) return;
    lastReconcile = Date.now();
    let wrong = 0;
    try { wrong = counts.reconcile(); } catch { return; }
    if (wrong) { drift += wrong; changed(); }
  }

  /** The user is typing a search: see slots(); heavy lanes start nothing until the hold ends (laneMayRun). */
  function noteTyping() {
    const t = Date.now();
    typingUntil = t + typingHoldMs;
    quietUntil = t + typingHoldMs / 5;
    if (typingTimer) return;
    // the running timer may be up to 2 s away: the lanes must start again when each part of the hold ends
    const again = () => {
      typingTimer = null;
      if (stopped) return;
      const n = Date.now();
      if (n >= quietUntil) wake(0);
      const next = n < quietUntil ? quietUntil : typingUntil;
      if (next > n) typingTimer = setTimeout(again, next - n + 5);
    };
    typingTimer = setTimeout(again, typingHoldMs / 5 + 5);
  }

  // Claims only as many rows as the lane can start now (at most CLAIM = 20, §7.2), so state=1 means "running in a lane,
  // or read and about to be stored", never "waiting in a buffer", and QueueStatus never shows waiting rows as running
  // (e.g. under a battery pause). After a tab crash recover() blames these rows. For OCR, labels, speech and video,
  // which it fails at once, that is at most one row per slot; for the light stages a few files already read may be
  // among them, which costs those one of their attempts.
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
      // One stage at a time, straight off tasks_pick (state, stage, priority, sort_key): the first rows of the index are
      // the answer. `state IN (0, 5)` is what lets SQLite use that partial index; without it every claim sorted the
      // lane's whole queue. A row whose earlier run is still finishing here (its file changed meanwhile) waits for it.
      const t = now();
      const want = n + lane.running.size;
      const found = [];
      for (const name of names) {
        const firstOnly = againStage && name === againStage.name && againHeld(lane) ? 'AND (t.args IS NULL OR t.args NOT LIKE ?) ' : '';
        found.push(...d.all('SELECT t.file_id, t.stage, t.args, t.attempts, t.priority, t.sort_key FROM tasks t CROSS JOIN files f ON f.id = t.file_id ' +
          'CROSS JOIN roots r ON r.id = f.root_id WHERE t.state IN (0, 5) AND t.state = 0 AND t.stage = ? AND t.not_before <= ? ' +
          `AND f.status = 'ok' AND r.state <> 'needs_permission' AND f.root_id NOT IN (${inList(dead)}) ${firstOnly}ORDER BY t.priority, t.sort_key LIMIT ?`,
        [name, t, ...dead, ...(firstOnly ? [AGAIN_LIKE] : []), want]));
      }
      const rows = found.filter((r) => !lane.running.has(`${r.file_id}:${r.stage}`))
        .sort((a, b) => (a.priority - b.priority) || (a.sort_key - b.sort_key)).slice(0, n);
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
        if (active(lane) < slots(lane) && laneMayRun(lane) && !(isAgain(r) && againStage && againHeld(lane))) start(lane, r); else back.push(r);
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
    const entry = { ac, started: Date.now(), fileId: task.file_id, name: '', stage: task.stage, storing: false };
    lane.running.set(key, entry);
    const other = againStage && lane.name !== againStage.lane && !BACKGROUND_LANES.includes(lane.name);
    if (other) again.busyAt = Date.now();
    run(lane, task, entry).finally(() => {
      if (other) again.busyAt = Date.now();
      if (lane.running.get(key) === entry) lane.running.delete(key);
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
    const releasesAtStart = releases;
    const rereads = againStage && task.stage === againStage.name;
    const second = rereads && isAgain(task);
    const helped = rereads && againReady();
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
      const clock = budgetClock(budget);
      const timeout = clock.expired.then(() => { entry.ac.abort(); throw new SiftError(ERR.TIMEOUT, 'took too long'); });
      timeout.catch(() => {});
      try {
        const ctx = o.ctxFor(file, task, entry.ac.signal, clock);
        result = await Promise.race([Promise.resolve().then(() => stage.run(file, ctx, args)), timeout]);
        if (result == null) result = {};
      } catch (e) {
        if (stopped) return;           // orderly stop: the row goes back to queued without attempts+1
        result = { error: errorOf(e) };
      } finally { clock.stop(); }
    }
    if (stopped) return;
    const t0 = Date.now();
    try {
      const stored = writer.submit((d) => {
        if (second) return applyAgain(d, task, result, stage.version);
        const outcome = repo.applyResult(d, task.file_id, task.stage, result, { version: stage ? stage.version : null });
        // the helper became ready while this task ran: modelReady() has already released the blocked rows, so this one
        // would wait for ever. Only a release since the start counts, so a stage that keeps saying "blocked" cannot loop.
        if (outcome === 'blocked' && (releasedAt.get(String(result.blocked)) || 0) > releasesAtStart) {
          d.run('UPDATE tasks SET state = 0, error = NULL WHERE file_id = ? AND stage = ? AND state = 5', [task.file_id, task.stage]);
        }
        // the installed helper has just failed on this file: this install does not try it a second time
        if (helped && outcome === 'done' && result.producer === againStage.reread.from && !result.noTurn && file.kind === againStage.reread.kind) {
          d.run('UPDATE tasks SET args = ? WHERE file_id = ? AND stage = ?', [triedArgs(), task.file_id, task.stage]);
        }
        return outcome;
      });
      // the slot is free now: its next claim goes into the same transaction as this result. A stage that recover()
      // fails after a crash keeps its slot instead: a file that was read must not pile up in state 1 and be blamed.
      if (!CRASH_FAIL_STAGES.has(task.stage)) {
        entry.storing = true;
        refill(lane);
      }
      const outcome = await stored;
      if (second) { again.queued.delete(task.file_id); again.movedAt = Date.now(); }
      // read by the plain reader although the helper is (now) there: look for it when the slot is free
      if (rereads && againReady() && (result.noTurn || (!helped && result.producer === againStage.reread.from))) again.todo = null;
      if (outcome === 'retry') retryLook = 0;
      if (outcome === 'done' || outcome === 'skipped' || outcome === 'failed') lane.done.push(t0);
      if (o.onTaskDone) o.onTaskDone(task.file_id, task.stage, outcome);
    } catch (e) {
      if (stopped || (e && e.code === ERR.CANCELLED)) return;     // writer closed
      if (second) {
        again.queued.delete(task.file_id);
        await writer.submit((d) => keepOld(d, task, triedArgs()), { urgent: true }).catch(() => { /* the sweep puts it back */ });
        return;
      }
      await requeueAfterWriteFailure(task, e);
    }
  }

  /**
   * A task's time budget. pause()/resume() (counted, so they may nest) stop it while the task only waits for a worker.
   * `expired` resolves when the budget is used up.
   */
  function budgetClock(ms) {
    let left = ms;
    let since = 0;
    let to = null;
    let pauses = 0;
    let done = false;
    let fire;
    const expired = new Promise((r) => { fire = r; });
    const run = () => { since = Date.now(); to = setTimeout(() => { done = true; fire(); }, Math.max(0, left)); };
    run();
    return {
      expired,
      pause() { if (done || pauses++) return; clearTimeout(to); left -= Date.now() - since; },
      resume() { if (done || !pauses || --pauses) return; run(); },
      stop() { done = true; clearTimeout(to); },
    };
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
    retryLook = 0;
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
    const dead = new Set(deadSnapshotRoots());
    // rows blocked 'unavailable:<stage>' wait for nothing (this engine cannot run the stage): they are listed in
    // blockedByReason only, never counted as blocked work of a stage or lane (so nothing looks pending for ever)
    const rows = counts.rows();
    for (const s of stages) st.stages[s.name] = blankLane();
    for (const l of lanes.keys()) st.lanes[l] = blankLane();
    const keyOf = { 0: 'queued', 1: 'running', 2: 'done', 3: 'failed', 4: 'done', 5: 'blocked' };
    let redropQueued = 0;
    const failedStages = new Set();
    let dataless = 0;
    let video = 0;
    let labels = 0;
    let embed = 0;
    for (const r of rows) {
      const there = r.live === 2;
      if (r.state === 3) failedStages.add(r.stage);
      if (r.state === 4 && r.reason === 'E_DATALESS') dataless += r.n;
      if (r.state === 2) {
        if (r.stage === 'video') video += r.n;
        else if (r.stage === 'labels') labels += r.n;
        else if (r.stage === 'embed' && r.live) embed += r.n;
      }
      if ((r.state === 0 || r.state === 1 || r.state === 5) && !there) continue;
      if (r.state === 5) {
        st.blockedByReason[r.reason] = (st.blockedByReason[r.reason] || 0) + r.n;
        if (r.reason.startsWith('unavailable:')) continue;
      }
      const redrop = r.state === 0 && dead.has(r.root);
      const k = redrop ? 'blocked' : keyOf[r.state];
      if (redrop) redropQueued += r.n;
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
    const cov = counts.files();
    st.coverage.files = cov.files;
    st.coverage.text = cov.text;
    st.coverage.ocr = cov.ocr;
    st.coverage.speech = cov.speech;
    st.coverage.video = video;
    st.coverage.labels = labels;
    st.coverage.embed = embed;
    st.keptPrivate = cov.private;
    // files (not tasks) by reason: distinct counts, read from the index only when something failed
    let failed = 0;
    if (failedStages.size) {
      const names = [...failedStages];
      for (const r of db.all(`SELECT coalesce(error, 'E_INTERNAL') AS code, count(DISTINCT file_id) AS n FROM tasks WHERE stage IN (${inList(names)}) ` +
        'AND state = 3 GROUP BY code', names)) {
        st.failedByReason[r.code] = r.n;
        if (r.code !== 'E_DATALESS') failed += r.n;
      }
    }
    if (dataless) {
      const dl = db.value("SELECT count(DISTINCT file_id) FROM tasks WHERE state = 4 AND error = 'E_DATALESS'") || 0;
      if (dl) st.failedByReason.E_DATALESS = (st.failedByReason.E_DATALESS || 0) + dl;
    }
    st.failed = failed;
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

  /** Something changed: emit a `queue` event at most twice a second (none while the page is hidden). */
  function changed(force = false) {
    statusCache = null;
    if (!visible) { missedEmit = true; return; }
    const nowMs = Date.now();
    const fire = () => { emitTimer = null; lastEmit = Date.now(); try { o.emit('queue', status()); } catch { /* closed */ } };
    if (force) { if (emitTimer) { clearTimeout(emitTimer); emitTimer = null; } fire(); return; }
    if (emitTimer) return;
    const wait = Math.max(0, 500 - (nowMs - lastEmit));
    emitTimer = setTimeout(fire, wait);
  }

  /** The page went to the background (false) or came back (true: one event with the state of now, if it changed). */
  function setVisible(v) {
    const on = Boolean(v);
    if (on === visible) return;
    visible = on;
    if (!on) {
      if (emitTimer) { clearTimeout(emitTimer); emitTimer = null; missedEmit = true; }
      return;
    }
    if (missedEmit) { missedEmit = false; if (!stopped) changed(true); }
  }

  /** New lane sizes (fewer after a crash). Running tasks finish; the lanes fill up to the new size. */
  function setConcurrency(sizes) {
    for (const [k, v] of Object.entries(sizes || {})) if (Number(v) >= 1) conc[k] = Math.floor(Number(v));
    wake(0);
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
          const row = d.get('SELECT state, args FROM tasks WHERE file_id = ? AND stage = ?', [id, stage]);
          if (row && isAgain(row)) continue;                // it has its text already: args {reread} must stay
          if (row && (row.state === T.DONE || row.state === T.RUNNING)) continue;
          if (stage === 'speech' && isMidi(d.get('SELECT mime, ext FROM files WHERE id = ?', [id]) || {})) continue;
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
    releasedAt.set(`needs_model:${id}`, ++releases);
    if (againStage && id === againStage.reread.model) againModelReady();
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
    again.settled = true;             // from here on isModelReady() is the truth, and modelReady() means a new install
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
      // readings again that were queued or running: done with the old text, as before; one that ran in a crash is not tried again
      const crashed = clean ? 0 : db.run('UPDATE tasks SET state = 2, args = ? WHERE state = 1 AND args LIKE ?', [triedArgs(), AGAIN_LIKE]).changes;
      out.suspects += crashed;
      db.run('UPDATE tasks SET state = 2, args = NULL WHERE state IN (0, 1, 5) AND args LIKE ?', [AGAIN_LIKE]);
      again.queued.clear();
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
    if (typingTimer) clearTimeout(typingTimer);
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
    noteTyping, setVisible, setConcurrency,
    get visible() { return visible; },
    get concurrency() { return { ...conc }; },
    counts, get countDrift() { return drift; },
    lanes, STATE_NAMES,
  };
}
