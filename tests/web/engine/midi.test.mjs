// MIDI files in the browser engine's queue: an index made before they were read reads them again, and only them
// (constants.stageChanges, writer.js requeueVersions; Mac twin: tests/py/pipeline/test_midi_engine.py); never sent to speech.
import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { addRoot, coreDeps, memoryDbs, mod, sharedData } from './_node.mjs';

let W; let S; let deps; let shared; let dbs; let db; let stages;
before(async () => {
  [W, S] = await Promise.all(['writer', 'scheduler'].map((m) => mod(`engine/web/${m}.js`)));
  stages = [(await mod('engine/web/stages/meta.js')).stage, (await mod('engine/web/stages/speech.js')).stage];
  deps = await coreDeps();
  shared = sharedData();
});
beforeEach(async () => { dbs = await memoryDbs(); db = dbs.index; });
afterEach(() => dbs.close());

const task = (id, stage) => db.get('SELECT state, priority, version, error FROM tasks WHERE file_id = ? AND stage = ?', [id, stage]);

function setup() {
  const repo = W.createRepo({ deps, shared, now: () => 1797700000, stages, isModelReady: () => false });
  const root = addRoot(db);
  const file = (name, more = {}) => repo.upsertFile(db, { root_id: root, rel_path: name, path: `/Docs/${name}`, name, ext: name.split('.').pop(),
    kind: 'audio', size: 10, mtime: 1, ...more });
  const row = (id, stage, state, version, error = null) => db.run('INSERT OR REPLACE INTO tasks(file_id, stage, state, priority, version, error, updated_at) VALUES (?, ?, ?, 1, ?, ?, 5)',
    [id, stage, state, version, error]);
  return { repo, file, row };
}

test('an update reads the MIDI files again and leaves every other file as it is', () => {
  const { repo, file, row } = setup();
  const mid = file('a.mid', { mime: 'audio/midi', error: 'E_CORRUPT' });
  const unknown = file('b.midi');                       // no mime yet: the name decides
  const mp3 = file('c.mp3', { mime: 'audio/mpeg' });
  const named = file('d.mid', { mime: 'audio/mpeg' });  // an MP3 with the wrong name
  const secret = file('e.mid', { mime: 'audio/midi', sensitivity: 1 });
  for (const id of [mid, unknown, mp3, named, secret]) { row(id, 'meta', 2, 1); row(id, 'speech', 5, 1, 'needs_model:whisper-tiny.en'); }
  row(mid, 'speech', 3, 1, 'E_CORRUPT');
  const failed = file('f.mp3', { mime: 'audio/mpeg' });
  row(failed, 'meta', 3, 1, 'E_IO');
  repo.requeueVersions(db);
  for (const id of [mid, unknown]) {
    assert.deepEqual({ ...task(id, 'meta') }, { state: 0, priority: 7, version: 1, error: null });
    assert.equal(task(id, 'speech'), undefined);
  }
  assert.equal(db.value('SELECT error FROM files WHERE id = ?', [mid]), null);
  for (const id of [mp3, named]) {
    assert.deepEqual({ ...task(id, 'meta') }, { state: 2, priority: 1, version: 2, error: null });
    assert.equal(task(id, 'speech').state, 5);
  }
  assert.equal(task(secret, 'meta').state, 2);
  assert.equal(task(failed, 'meta').state, 3);
  const before = db.all('SELECT * FROM tasks ORDER BY file_id, stage');
  repo.requeueVersions(db);                             // the next start: nothing more to do
  assert.deepEqual(db.all('SELECT * FROM tasks ORDER BY file_id, stage'), before);
});

test('speech does not apply to MIDI, not even when it is asked for', async () => {
  const { repo, file } = setup();
  const speech = stages[1];
  assert.equal(speech.applies({ kind: 'audio', mime: 'audio/mpeg', ext: 'mp3', duration: 60 }), true);
  assert.equal(speech.applies({ kind: 'audio', mime: 'audio/midi', ext: 'mid', duration: 60 }), false);
  const writer = W.createWriter({ db, constants: shared.constants });
  const scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, isModelReady: () => false, swControlled: true, emit: () => {}, ctxFor: () => ({}) });
  scheduler.pause();
  const mid = file('a.mid', { mime: 'audio/midi' });
  const mp3 = file('c.mp3', { mime: 'audio/mpeg' });
  await scheduler.prioritize([mid, mp3], { include: ['speech'] });
  assert.equal(task(mid, 'speech'), undefined);
  assert.ok(task(mp3, 'speech'));
  scheduler.stop();
});
