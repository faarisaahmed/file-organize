// The words about skipped files and the project list (ui/views/skips.js, ui/views/skips/_projects.js), without a page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { skipText, skipGroups, whereSkipped, questionOf, questionStateText, GROUPS, REASON_TEXT } from '../../../site/app/ui/views/skips.js';
import { projectsOf, findProjects, isProjectPill, projectQuery } from '../../../site/app/ui/views/skips/_projects.js';
import { SCAN, counted } from './skips-scan.mjs';

test('every skip reason has words and belongs to one group', () => {
  const all = GROUPS.flatMap((g) => g.reasons);
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual([...all].sort(), Object.keys(REASON_TEXT).sort());
});

test('skipText: with and without the reasons', () => {
  assert.equal(skipText(null), null);
  assert.equal(skipText({ files: 0, folders: 0, uncounted: 0 }), null);
  assert.equal(skipText({ files: 81006, folders: 412, uncounted: 0 }), 'Skipped 81,006 files in 412 folders');
  assert.equal(skipText({ files: 81006, folders: 412, uncounted: 3 }), 'Skipped at least 81,006 files in 412 folders');
  assert.equal(skipText({ files: 1, folders: 0, uncounted: 0 }), 'Skipped 1 file');
  assert.equal(skipText({ files: 0, folders: 2, uncounted: 2 }), 'Skipped 2 folders');
  const byReason = [{ reason: 'build', files: 20, folders: 1, uncounted: 0 }, { reason: 'deps', files: 900, folders: 2, uncounted: 0 }, { reason: 'gitignore', files: 7, folders: 0, uncounted: 0 }, { reason: 'build-ambiguous', files: 5, folders: 1, uncounted: 0 }];
  const topSkipped = [{ rel: 'a/node_modules', reason: 'deps' }];
  assert.equal(skipText({ files: 932, folders: 4, uncounted: 0 }, { byReason, topSkipped }), 'Skipped 932 files in node_modules, build folders and git-ignored files');
  assert.equal(skipText({ files: 0, folders: 4, uncounted: 4 }, { byReason: { deps: { files: 0, folders: 4, uncounted: 4 } } }), 'Skipped 4 folders: installed packages');
  assert.equal(whereSkipped(counted().summary), 'node_modules, git-ignored files, build folders and more');
  assert.equal(whereSkipped(null), '');
  assert.deepEqual(skipGroups(byReason).map((g) => [g.id, g.files, g.folders]), [['packages', 900, 2], ['build', 25, 2], ['git', 7, 0]]);
});

test('questionOf: only the two questions of code folders', () => {
  const r = (reason) => ({ state: 'needs_attention', attention: { reason } });
  assert.equal(questionOf(r('large_folder')), 'large_folder');
  assert.equal(questionOf(r('many_ignored')), 'many_ignored');
  assert.equal(questionOf(r('many_vanished')), null);
  assert.equal(questionOf({ state: 'ok', attention: { reason: 'large_folder' } }), null);
  assert.equal(questionStateText(r('large_folder')), 'Large folder: waiting for your OK');
  assert.equal(questionStateText({ state: 'ok' }), null);
});

test('projects: one filter each, biggest first; folders of one name are told apart; nested ones only by name', () => {
  assert.equal(projectQuery('Code', 'acme-web'), 'in:Code/acme-web');
  assert.equal(projectQuery('My "Code"', ''), 'in:"My ""Code"""');
  const list = projectsOf([{ id: 1, name: 'Code', state: 'ok' }], { 1: SCAN.summary });
  assert.deepEqual(list.map((p) => p.name), ['work-app', 'My Shop', 'game-prototype', 'thesis', 'ui']);
  assert.equal(list[1].raw, 'in:"Code/client-sites/My Shop"');
  assert.deepEqual(findProjects(list, '').map((p) => p.name), ['work-app', 'My Shop', 'game-prototype', 'thesis']);
  assert.deepEqual(findProjects(list, 'work').map((p) => p.name), ['work-app', 'ui']);          // ui is inside work-app
  assert.deepEqual(findProjects(list, 'nothing'), []);
  assert.equal(isProjectPill({ raw: 'in:"code/client-sites/my shop"' }, list), true);
  assert.equal(isProjectPill({ raw: 'in:Code' }, list), false);
  assert.equal(isProjectPill(null, list), false);

  const p = { root: 'api', name: 'api', kind: 'go', parent: null, files: 3 };
  const two = projectsOf([{ id: 1, name: 'Code', path: '/Users/me/Code', state: 'ok' }, { id: 2, name: 'Code', path: '/Volumes/Old/Code', state: 'ok' }, { id: 3, name: 'Gone', state: 'removed' }], { 1: { projects: [p] }, 2: { projects: [{ ...p, files: 0 }, { ...p, root: '' }] }, 3: { projects: [p] } });
  assert.deepEqual(two.map((x) => x.raw), ['in:/Users/me/Code/api', 'in:/Volumes/Old/Code']);
  assert.deepEqual(projectsOf(null, null), []);
});
