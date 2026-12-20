// Module worker for the sahpool specs: opens the three databases through db.js and answers commands.
import { openDatabases, POOL } from '../engine/web/db.js';
let dbs = null;
self.onmessage = async (ev) => {
  const { cmd, retrySec } = ev.data || {};
  try {
    if (cmd === 'open') {
      dbs = await openDatabases({ retrySec: retrySec ?? 10 });
      const cap = dbs.pool ? dbs.pool.getCapacity() : 0;
      self.postMessage({ ok: true, vfs: dbs.vfs, capacity: cap, initial: POOL.initialCapacity, notices: dbs.notices,
        rebuilt: dbs.rebuilt, readonly: dbs.readonly, uv: dbs.index.value('PRAGMA user_version'),
        tables: dbs.index.value("SELECT count(*) FROM sqlite_master WHERE type = 'table'"),
        jm: dbs.index.value('PRAGMA journal_mode'), files: dbs.pool ? dbs.pool.getFileNames().sort() : [] });
    } else if (cmd === 'write') {
      dbs.index.run("INSERT INTO settings(key, value) VALUES ('t.x', '1') ON CONFLICT(key) DO UPDATE SET value = value + 1");
      self.postMessage({ ok: true, v: dbs.index.value("SELECT value FROM settings WHERE key = 't.x'") });
    } else if (cmd === 'bump') {
      dbs.index.exec('PRAGMA user_version = 99');
      self.postMessage({ ok: true });
    } else if (cmd === 'corrupt') {
      dbs.close({ pause: false });
      const bytes = new Uint8Array(8192).fill(7);
      bytes.set(new TextEncoder().encode('SQLite format 3\0'), 0);
      await dbs.pool.importDb('/index.db', bytes);
      dbs.pool.pauseVfs();
      self.postMessage({ ok: true });
    } else if (cmd === 'close') {
      dbs.close();
      self.postMessage({ ok: true });
    } else if (cmd === 'export') {
      const b = dbs.exportIndex();
      self.postMessage({ ok: true, head: new TextDecoder().decode(b.slice(0, 15)) });
    }
  } catch (e) {
    self.postMessage({ ok: false, code: e.code, message: String(e.message || e), poolBusy: Boolean(e.poolBusy) });
  }
};
