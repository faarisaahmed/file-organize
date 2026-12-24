// What the folder views decide without a page (docs/progress/V2-W4-FOLDERS-UI.md), for Node tests too: which folder a
// saved search means, the crumbs of a folder, whether a plan may run without its preview, rules in words.
// Owner: W4-FOLDERS-UI.
import { cleanRel, relOf } from '../../../engine/core/folders.js';
import { accessAction } from '../../words.js';

const local = (n) => Number(n).toLocaleString('en-US');
const files = (n) => `${local(n)} ${n === 1 ? 'file' : 'files'}`;

export const dirOf = (rel) => { const i = String(rel || '').lastIndexOf('/'); return i < 0 ? '' : rel.slice(0, i); };
export const lastOf = (rel) => String(rel || '').slice(String(rel || '').lastIndexOf('/') + 1);
export const nodeKey = (rootId, rel) => `${rootId}:${rel || ''}`;
export const samePlace = (a, b) => Boolean(a && b) && a.rootId === b.rootId && (a.rel || '') === (b.rel || '');
/** The same folder in the same mode ("This folder" or "All inside"): only then do rows belong to what is open. */
export const sameView = (a, b) => samePlace(a, b) && Boolean(a.deep) === Boolean(b.deep);

/** Roots that can be browsed, in the order the user added them. */
export const shownRoots = (roots) => (roots || []).filter((r) => r && r.state !== 'removed');

/** {rootId, rel} when the whole query is one `in:` filter with the full path of an added folder or of one inside it. */
export function folderFromQuery(q, roots) {
  const m = /^\s*in:(?:"((?:[^"]|"")+)"|([^\s"]+))\s*$/.exec(String(q || ''));
  const path = m && (m[1] ? m[1].replace(/""/g, '"') : m[2]).replace(/\/+$/, '');
  if (!path || !path.startsWith('/')) return null;
  let best = null;
  for (const r of shownRoots(roots)) {
    const base = String(r.path || `/${r.name}`);
    const rel = relOf(path, base);
    if (rel !== null && cleanRel(rel) !== null && (!best || base.length > best.base.length)) best = { base, rootId: r.id, rel };
  }
  return best && { rootId: best.rootId, rel: best.rel };
}

/** The way to a folder: [{rootId, rel, name}], the added folder first. */
export function crumbsOf(rootId, rel, rootName) {
  const out = [{ rootId, rel: '', name: rootName }];
  let at = '';
  for (const part of String(rel || '').split('/').filter(Boolean)) {
    at = at ? `${at}/${part}` : part;
    out.push({ rootId, rel: at, name: part });
  }
  return out;
}

/** Crumbs for `room` places: the first and the last ones; the middle goes into a menu. */
export function foldCrumbs(crumbs, room) {
  if (crumbs.length <= room) return { head: crumbs, hidden: [], tail: [] };
  const tail = Math.max(1, room - 2);
  return { head: crumbs.slice(0, 1), hidden: crumbs.slice(1, crumbs.length - tail), tail: crumbs.slice(-tail) };
}

const MAX_DIRECT = 1000;
/** A move with nothing to decide: every file goes where it was dropped under its own name, and nothing needs saying. */
export function isCleanMove(plan) {
  const t = (plan && plan.totals) || {};
  return Boolean(plan) && plan.op === 'move' && t.count > 0 && t.count <= MAX_DIRECT && !t.skipped
    && (plan.items || []).every((i) => i.status === 'ok' && !i.note)
    && (plan.warnings || []).every((w) => w.code === 'demo');
}

/**
 * Why these files cannot be dropped there, or null. `places` are the folders the files are in, as {rootId, rel}.
 * Only an engine with real paths (`across`) moves files from one added folder to another.
 */
export function dropProblem(places, dest, { across = false } = {}) {
  if (!places.length) return 'unknown';
  if (places.every((p) => samePlace(p, dest))) return 'here';
  if (!across && places.some((p) => p.rootId !== dest.rootId)) return 'other-root';
  return null;
}

// ---------------------------------------------------------------------------------------------- auto-sort rules
export const KIND_WORDS = Object.freeze({ photos: 'Photos', videos: 'Videos', audio: 'Audio', documents: 'Documents', code: 'Code',
  archives: 'Archives', other: 'Other files' });
/** [days, label] of the ages the editor offers. */
export const AGES = Object.freeze([[7, '1 week'], [30, '1 month'], [90, '3 months'], [180, '6 months'], [365, '1 year'], [730, '2 years']]);

const listed = (l, word) => (l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} ${word} ${l[l.length - 1]}`);
export const ageWords = (days) => (AGES.find(([d]) => d === days) || [0, `${local(days)} ${days === 1 ? 'day' : 'days'}`])[1];

/** "Photos and Videos tagged holiday, older than 1 year" */
export function matchWords(match) {
  const m = match || {};
  let out = m.kinds && m.kinds.length ? listed(m.kinds.map((k) => KIND_WORDS[k] || k), 'and') : 'Files';
  if (m.tags && m.tags.length) out += ` tagged ${listed(m.tags, 'or')}`;
  if (m.project) out += ` in the project ${m.project}`;
  if (m.olderThanDays) out += `${out === 'Files' ? '' : ','} older than ${ageWords(m.olderThanDays)}`;
  return out;
}

/** "Pictures / 2026" of a place, or null when its added folder is gone. */
export function placeWords(place, roots) {
  const r = place && (roots || []).find((x) => x.id === place.rootId && x.state !== 'removed');
  return r ? [r.name, ...String(place.rel || '').split('/').filter(Boolean)].join(' / ') : null;
}

export function newRuleId(taken = [], random = Math.random) {
  for (;;) {
    const id = `r${Math.floor(random() * 36 ** 8).toString(36).padStart(8, '0')}`;
    if (!taken.includes(id)) return id;
  }
}

/** The line under a folder's name. */
export function folderSub(f) {
  if (f.project) return `Code project · ${files(f.total)}`;
  return f.total ? files(f.total) : f.hasFolders ? 'No files yet' : 'Empty';
}

/** What stands in the way of a complete folder: {tone, text, action?} or null. info: engine.info (what reconnecting is called here). */
export function rootNote(root, { found = 0, info = null } = {}) {
  if (!root) return null;
  switch (root.state) {
    case 'scanning': return { tone: 'busy', text: found > 0 ? `Finding files… ${local(found)} so far` : 'Finding files…' };
    case 'needs_permission': return { tone: 'warn', text: info && info.engine === 'mac' ? 'Sift can’t read this folder now.' : 'Sift needs your permission to see changes and open files here.', action: accessAction(info) };
    case 'offline': return { tone: 'warn', text: 'This folder is on a drive that is not connected. You see it as it was.' };
    case 'needs_attention': return { tone: 'warn', text: 'Sift has a question about this folder.', action: 'Review' };
    default: return null;
  }
}
