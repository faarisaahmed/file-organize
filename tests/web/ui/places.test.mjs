// The Folders section of the sidebar without a page (views/folders/_places.js): which rows there are, in which order, what is
// kept under "More folders", icons. Owner: PLACES.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addLine, MANY, placeOf, rootIcon, sidebarPlaces, stillHidden } from '../../../site/app/ui/views/folders/_places.js';
import { folderPath } from '../../../site/app/ui/views/folders/_menu.js';

const HOME = '/Users/u';
const MAC = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music'].map((name) => ({ id: name.toLowerCase(), name, path: `${HOME}/${name}` }));
const root = (id, path, o = {}) => ({ id, kind: 'path', name: path.split('/').pop(), path, state: 'ok', removable: false, settings: { exclude: [] }, ...o });
const say = (l) => l.map((x) => `${x.missing ? '-' : ''}${x.name}`);
const std = (...names) => names.map((n, i) => root(i + 1, `${HOME}/${n}`));

test("standard folders come first, in Finder's order, then the other added folders as they were added", () => {
  const v = sidebarPlaces([root(1, '/Users/u/Work'), root(2, `${HOME}/Music`), ...std('Downloads', 'Desktop', 'Movies', 'Pictures', 'Documents').map((r) => ({ ...r, id: r.id + 2 })), root(9, '/Volumes/Backup/Old')], MAC);
  assert.deepEqual(say(v.rows), ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music', 'Work', 'Old']);
  assert.deepEqual(v.rows.map((x) => x.icon), ['desktop', 'documents', 'downloads', 'pictures', 'movies', 'music', 'folder', 'folder']);
  assert.deepEqual(v.more, []);
  assert.ok(v.rows.every((x) => x.side === 'hide'));
});

test('one or two that are not added stand in their place; more of them stay together under More folders', () => {
  assert.equal(MANY, 3);
  const two = sidebarPlaces(std('Desktop', 'Documents', 'Downloads', 'Pictures'), MAC);
  assert.deepEqual(say(two.rows), ['Desktop', 'Documents', 'Downloads', 'Pictures', '-Movies', '-Music']);
  const three = sidebarPlaces(std('Desktop', 'Documents', 'Movies'), MAC);
  assert.deepEqual([say(three.rows), say(three.more)], [['Desktop', 'Documents', 'Movies'], ['-Downloads', '-Pictures', '-Music']]);
  assert.ok(three.more.every((x) => x.side === null));                   // nothing to hide or show: they are there because there are many
  const none = sidebarPlaces([], MAC);
  assert.deepEqual([none.rows.length, none.more.length], [0, 6]);
});

test('a standard folder inside an added one is that subfolder; one that is left out there has no row', () => {
  const v = sidebarPlaces([root(4, HOME, { settings: { exclude: ['Music/**'] } }), root(5, '/Users/u2/Pictures')], MAC);
  assert.deepEqual(say(v.rows), ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'u', 'Pictures']);
  assert.deepEqual(v.rows.slice(0, 2).map((x) => [x.rootId, x.rel]), [[4, 'Desktop'], [4, 'Documents']]);
  assert.equal(v.rows.at(-1).icon, 'folder');                            // only called so: another person's folder
  // two added folders around it: the closest one
  assert.deepEqual(sidebarPlaces([root(1, '/Users'), root(2, HOME)], MAC).rows[0].rootId, 2);
  // an added folder inside a standard one that is not added is a folder of its own
  assert.deepEqual(say(sidebarPlaces([...std('Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies'), root(9, `${HOME}/Music/Live`)], MAC).rows).slice(-2), ['-Music', 'Live']);
});

test('hidden rows are under More folders and nowhere else, and can be shown again', () => {
  const roots = [root(1, HOME), root(2, '/Users/shared/Work')];
  const v = sidebarPlaces(roots, MAC, ['place:music', 'folder:/Users/shared/Work', 'place:unknown']);
  assert.deepEqual([say(v.rows), say(v.more)], [['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'u'], ['Music', 'Work']]);
  assert.ok(v.more.every((x) => x.side === 'show'));
  // one that is not added and hidden: also with one or two missing
  const w = sidebarPlaces(std('Desktop', 'Documents', 'Downloads', 'Pictures'), MAC, ['place:music']);
  assert.deepEqual([say(w.rows).at(-1), say(w.more), w.more[0].side], ['-Movies', ['-Music'], 'show']);
});

test('a hidden folder that is removed from Sift is forgotten, so it is listed when it is added again', () => {
  const a = root(1, '/a/Work'), b = root(2, '/a/Play');
  assert.deepEqual(stillHidden(['folder:/a/Work', 'place:music'], [a, b], [b]), ['place:music']);
  const same = ['folder:/a/Work'];
  assert.deepEqual(stillHidden(same, [a, b], [a]), same);
  assert.equal(stillHidden(same, [], [a, b]), same);                     // the app starts: nothing was removed
});

test('browser: added folders only, a folder with the name of a standard one has its icon and place', () => {
  const web = (id, name, o) => ({ id, kind: 'handle', name, path: null, state: 'ok', ...o });
  const v = sidebarPlaces([web(1, 'Projects'), web(2, 'Videos'), web(3, 'documents'), web(4, 'gone', { state: 'removed' })]);
  assert.deepEqual(v.rows.map((x) => [x.name, x.icon]), [['documents', 'documents'], ['Videos', 'movies'], ['Projects', 'folder']]);
  assert.deepEqual(v.more, []);
  assert.notEqual(v.rows[0].hideId, sidebarPlaces([web(9, 'documents')]).rows[0].hideId);
});

test('Windows: Videos, and folders that OneDrive moved', () => {
  const win = [{ id: 'documents', name: 'Documents', path: '/C:/Users/u/OneDrive/Dokumente' }, { id: 'videos', name: 'Videos', path: '/C:/Users/u/Videos' }];
  const v = sidebarPlaces([root(1, '/C:/Users/u/OneDrive/Dokumente')], win);
  assert.deepEqual(v.rows.map((x) => [x.name, x.icon, Boolean(x.missing)]), [['Dokumente', 'documents', false], ['Videos', 'movies', true]]);
  assert.match(addLine(true), /not downloaded/);
  assert.match(addLine(false), /macOS may ask/);
});

test('icons: a whole external drive, and a folder on it', () => {
  assert.equal(rootIcon(root(1, '/Volumes/Stick', { removable: true, volumeName: 'Stick' }), MAC), 'drive');
  assert.equal(rootIcon(root(1, '/Volumes/Stick/Trips', { removable: true, volumeName: 'Stick' }), MAC), 'folder');
  assert.equal(rootIcon(root(1, '/E:/', { name: 'E:', removable: true, volumeName: 'Backup' }), MAC), 'drive');
  assert.equal(placeOf(root(1, `${HOME}/Movies`), MAC), 'movies');
  assert.equal(placeOf({ name: 'constructor', path: null }, null), null);
});

test('Copy path of a folder: written the way this computer writes paths', () => {
  assert.equal(folderPath({ path: '/Users/u/Work' }, 'Letters/2026', false), '/Users/u/Work/Letters/2026');
  assert.equal(folderPath({ path: '/Users/u/Work' }, '', false), '/Users/u/Work');
  assert.equal(folderPath({ path: '/C:/Users/u/Work' }, 'Letters/2026', true), 'C:\\Users\\u\\Work\\Letters\\2026');
  assert.equal(folderPath({ path: '/D:/' }, 'Letters', true), 'D:\\Letters');
  assert.equal(folderPath({ path: '/UNC/server/share' }, 'x', true), '\\\\server\\share\\x');
});
