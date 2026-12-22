// Turns the index in OPFS into one of the first release for retitle-leader.spec.mjs: `line` as every stored title, no mark.
import { openDatabases } from '../engine/web/db.js';

self.onmessage = async ({ data: { line, key, word } }) => {
  try {
    const dbs = await openDatabases({ retrySec: 10 });
    dbs.index.run('UPDATE files SET smart_title = ?', [line]);
    dbs.index.run('UPDATE doc_text SET title = ?', [line]);
    dbs.index.run('DELETE FROM settings WHERE key = ?', [key]);
    const found = dbs.index.value('SELECT count(*) FROM fts_docs WHERE fts_docs MATCH ?', [`title:${word}`]);
    dbs.close();
    self.postMessage({ found });
  } catch (e) { self.postMessage({ error: String((e && e.message) || e) }); }
};
