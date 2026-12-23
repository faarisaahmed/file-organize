// Node-side environment for the P10 organize specs: sqlite-wasm in-memory index + journal (the real schema), the
// real P07 writer/repo, the core modules, a FakeFs root and a leader-like ctx (§6.7) for createOrganizer. Owner: P10.
import { memoryDbs, coreDeps, sharedData, mod, addRoot, until, sleep } from '../engine/_node.mjs';
import { FakeFs } from './_fakefs.mjs';

export { until, sleep, mod };

let W;
let deps;
let shared;

const KINDS = { txt: 'text', md: 'text', jpg: 'image', png: 'image', pdf: 'pdf', mp3: 'audio', py: 'code' };

/**
 * Build a world: {fs, ctx, dbs, rootId, ids(rel)->id, organizer(opts)->Organizer, events, notices, rescans}.
 * files: {rel: body | {body, lastModified, tags?, favorite?, contentHash?, bestDate?}}
 */
export async function world({ files = {}, fsOpts = {}, rootName = 'Docs', fs = null, dbs = null, index = true } = {}) {
  W ??= await mod('engine/web/writer.js');
  deps ??= await coreDeps();
  shared ??= sharedData();
  const O = await mod('engine/web/organize/organizer.js');
  dbs ??= await memoryDbs();
  fs ??= new FakeFs(fsOpts);
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const writer = W.createWriter({ db, constants: shared.constants });
  const existing = db.get('SELECT id FROM roots WHERE name = ?', [rootName]);
  const rootId = existing ? existing.id : addRoot(db, rootName, 'handle');
  const handle = fs.dir(rootName);
  for (const [rel, spec] of Object.entries(files)) {
    const s = typeof spec === 'string' ? { body: spec } : spec;
    fs.write(`${rootName}/${rel}`, s.body, { lastModified: s.lastModified });
  }
  const events = [];
  const notices = new Map();
  const rescans = [];
  const settings = { 'privacy.sensitiveDefaults': true, 'history.keepDays': 90 };
  const clock = { offset: 0 };
  const ctx = {
    db, journal: dbs.journal, writer, repo, shared, readonly: false,
    get settings() { return settings; },
    emit: (type, data) => events.push({ type, data }),
    now: () => Date.now() / 1000 + clock.offset,
    notices: {
      raise: (n) => { notices.set(n.id || n.code, n); return n; },
      clear: (id) => notices.delete(id),
      dismiss: (id) => notices.delete(id),
      list: () => [...notices.values()],
    },
    scheduler: { cancelFiles: () => {} },
    fs: {
      getRootHandle: async (id) => (id === rootId ? handle : null),
      rootRow: (id) => {
        const r = db.get('SELECT * FROM roots WHERE id = ?', [Number(id)]);
        if (!r) throw Object.assign(new Error('no such folder'), { code: 'E_NOT_FOUND' });
        return r;
      },
      idle: async () => {},
      rescan: async (id) => { rescans.push(id); },
    },
  };
  /** Index rows for the files (like a finished scan). */
  async function indexFiles(list = Object.keys(files)) {
    await writer.submit((d) => {
      for (const rel of list) {
        const n = fs.node(`${rootName}/${rel}`);
        const s = typeof files[rel] === 'object' ? files[rel] : {};
        const name = rel.split('/').pop();
        const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
        const id = repo.upsertFile(d, { root_id: rootId, rel_path: rel, path: `/${rootName}/${rel}`, name, ext,
          kind: KINDS[ext] || 'other', size: n.bytes.length, mtime: Math.round(n.lastModified) / 1000, status: 'ok',
          content_hash: s.contentHash ?? null, taken_at: s.takenAt ?? null, sensitivity: s.sensitivity ?? 0 });
        if (s.tags && s.tags.length) repo.tagFiles(d, [id], s.tags);
        if (s.favorite) repo.setFavorite(d, [id], true);
      }
    }, { urgent: true });
  }
  if (index) await indexFiles();
  const ids = (rel) => {
    const r = db.get('SELECT id FROM files WHERE root_id = ? AND rel_path = ?', [rootId, rel]);
    return r ? r.id : null;
  };
  const row = (id) => db.get('SELECT * FROM files WHERE id = ?', [id]);
  const tagsOf = (id) => db.all('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ORDER BY t.name', [id]).map((r) => r.name);
  // the same on every computer: a test that is about Windows says so (Node on Windows would switch it on by itself)
  const organizer = (opts = {}) => O.createOrganizer(ctx, { pollMs: 0, tz: 'UTC', windows: false, ...opts });
  return { fs, ctx, dbs, db, rootId, rootName, handle, ids, row, tagsOf, organizer, events, notices, rescans, settings, clock,
    indexFiles, writer, repo, close: () => dbs.close() };
}

/** Plan + apply + wait for the batch to finish. Returns {plan, batchId, result}. */
export async function planApply(org, req) {
  const plan = await org.plan(req);
  const r = await org.apply(plan.planId, plan.planHash);
  const result = await r._done;
  return { plan, batchId: r.batchId, result };
}
