// Stored titles are worked out again, once, after an update that changed the title rules (core/smarttitle.js).
// Twin: mac/sift/pipeline/retitle.py. Owner: TITLES (docs/V2-PLAN.md §11.1, docs/progress/V2-TITLES.md).
//
// Why: the first release could take a password from a photo as the file's title. The rule is fixed, but a stored title
// is only derived again when its file is. This goes over the whole index once per TITLE_RULES and replaces what changed.
//
//   - Only stored text is used (repo.setFlags, the writer's own derive code): no file is opened, nothing is read again,
//     so files of offline folders and folders without permission are done too. User data is not an input or an output.
//   - Copies of a title: files.smart_title and doc_text.title (setFlags), both FTS tables (triggers on doc_text), and the
//     title's meaning vector: deleted here at once, and the file's embed task is queued again to make the new one.
//   - One writer job per batch, short (BATCH_MS), with a pause after each; shorter and rarer while the user searches.
//     The place reached is stored in the same transaction (settings row KEY), so a closed tab continues where it stopped.
//   - An index without files gets the finished mark at once: whatever is added later is titled by the current rules.
//   - Nothing here logs or returns a title or any text.
import { SiftError } from '../contract.js';

/** Version of the title rules. Raise it, here and in retitle.py, with every change of core/smarttitle that must reach stored titles. */
export const TITLE_RULES = 2;
/** settings row (internal: readSettings leaves it out): {rules, after, upTo, done}; ids <= after are done. */
export const KEY = 'titles.refresh';
export const BATCH_MS = 30;             // work per batch when nobody searches
export const BUSY_MS = 8;               // ... and within 5 s of a search
const PAGE = 200;                       // most files per batch
const WEIGHT = 100;                     // writer rows: while the user searches, no other job joins the batch's transaction
const START_MS = 500;

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const isId = (n) => Number.isInteger(n) && n >= 0;

/** What is left to do: {rules, after, upTo}, or null. Files added after the first look (id > upTo) have current titles. */
export function pendingTitles(db, repo) {
  const s = repo.getSetting(db, KEY, null);
  if (s && Number(s.rules) >= TITLE_RULES) {
    if (s.done) return null;
    if (isId(s.after) && isId(s.upTo)) return { rules: s.rules, after: s.after, upTo: s.upTo };
  }
  return { rules: TITLE_RULES, after: 0, upTo: db.value('SELECT max(id) FROM files') || 0 };
}

/** Derive one file again. Returns whether anything shown or searched changed. */
function retitle(db, repo, f) {
  const written = repo.setFlags(db, f.id);
  if (!written.size) return false;
  repo.refreshDocTags(db, [f.id]);      // the tags are what they were: this reports the file as changed (library event, providers)
  if (written.has('title') && Number(f.sensitivity) !== 1) {
    db.run("DELETE FROM embeddings WHERE file_id = ? AND col = 'title'", [f.id]);
    // enqueueEmbed passes over files that are gone for now: their finished row waits for them as queued
    if (!repo.enqueueEmbed(db, f.id)) {
      db.run("UPDATE tasks SET state = 0, attempts = 0, not_before = 0, error = NULL WHERE file_id = ? AND stage = 'embed' AND state IN (2, 3)", [f.id]);
    }
  }
  return true;
}

/** One batch, inside a writer job. Returns {files, changed, skipped, done}. */
export function retitleBatch(db, repo, left, budgetMs) {
  const t0 = performance.now();
  const out = { files: 0, changed: 0, skipped: 0, done: false };
  const rows = db.all('SELECT id, sensitivity FROM files WHERE id > ? AND id <= ? ORDER BY id LIMIT ?', [left.after, left.upTo, PAGE]);
  let { after } = left;
  for (const f of rows) {
    try { if (db.savepoint(() => retitle(db, repo, f))) out.changed++; } catch (e) {
      if (e instanceof SiftError) throw e;             // the database (full, closed): the whole batch is tried again next time
      out.skipped++;                                   // one file the rules cannot handle must not stop the others
    }
    after = f.id;
    out.files++;
    if (performance.now() - t0 >= budgetMs) break;
  }
  out.done = out.files === rows.length && rows.length < PAGE;
  repo.setSetting(db, KEY, out.done ? { rules: left.rules, done: true } : { ...left, after });
  return out;
}

/**
 * Start-up call of the leader; ends by itself when the writer closes. Resolves to counts only, or null when there was
 * nothing to do.
 * @param {{db:object, repo:object, writer:object, readonly?:boolean}} ctx @param {{startMs?:number, batchMs?:number}} [o]
 */
export async function refreshTitles({ db, repo, writer, readonly = false }, { startMs = START_MS, batchMs = BATCH_MS } = {}) {
  if (readonly) return null;
  // looked up before the first await: files added from now on are not old
  const first = pendingTitles(db, repo);
  if (!first) return null;
  const total = { files: 0, changed: 0, skipped: 0, batches: 0, longestMs: 0 };
  const batch = (left, ms) => writer.submit((d) => {
    const t0 = performance.now();
    const r = retitleBatch(d, repo, left, ms);
    total.longestMs = Math.max(total.longestMs, performance.now() - t0);
    return r;
  }, { weight: WEIGHT });
  let left = first;
  if (left.upTo > 0) await sleep(startMs);             // the first screen comes first
  while (left) {
    const idle = writer.userIdle();
    const r = await batch(left, idle ? batchMs : BUSY_MS);
    for (const k of ['files', 'changed', 'skipped']) total[k] += r[k];
    total.batches++;
    if (r.done) break;
    await sleep(idle ? 15 : 150);
    left = pendingTitles(db, repo);
  }
  return total;
}
