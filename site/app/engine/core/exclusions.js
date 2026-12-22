// What the scan skips, reads names-only, or indexes (docs/SPEC.md §7.7). Owner: P01.
// Port of mac/sift/core/exclusions.py (vectors: tests/vectors/exclusions.json).
//
// classify(relPath, isDir, rootSettings, sensitiveDefaults) -> 'skip' | 'names_only' | 'index'
//   relPath: NFC, '/'-separated, relative to the root ('' = the root itself).
//   rootSettings: {exclude: [glob], namesOnly: [glob], atHome?: bool, windows?: bool}
//   (`windows`: the engine says that the folder is on a Windows computer; its own files and folders are skipped too)
// Globs: '*' within one component, '**' across components, '?' one char, matched case-insensitively against the
// whole relative path; a glob without '/' also matches any single component (and so everything below it).
// A bundle directory classifies as 'index' (one row); the scanner must not walk into it: isBundle(name) tells it.
import { casefold, pyStrip } from './identifiers.js';

const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '__pycache__', '.venv', 'venv', '.tox', '.cache',
  'Caches', 'DerivedData', '.Trash', '.Trashes', '.Spotlight-V100', '.fseventsd', '.DocumentRevisions-V100',
  '_Sift Trash'].map(casefold));
const WIN_SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', 'appdata', '$windows.~bt', '$windows.~ws',
  '$winreagent', 'msocache', 'found.000']);
const WIN_SKIP_FILE_GLOBS = ['desktop.ini', 'thumbs.db', 'ehthumbs*.db', 'ntuser.*', 'pagefile.sys', 'swapfile.sys', 'hiberfil.sys', '*.lnk'];
const BUNDLE_EXTS = new Set(['app', 'photoslibrary', 'musiclibrary', 'tvlibrary', 'imovielibrary', 'fcpbundle',
  'logicx', 'bundle', 'framework', 'xcodeproj', 'xcworkspace']);
const SKIP_FILE_NAMES = new Set(['.ds_store', 'icon\r']);
const SKIP_FILE_GLOBS = ['._*', '*.tmp', '*.part', '*.partial', '*.crdownload', '~$*', '.~lock.*'];
const SENSITIVE_FILE_GLOBS = ['.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keychain*', '*.kdbx', '*.1pif',
  '*.agilekeychain', '*.opvault', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', '*.ovpn', 'wallet.dat'];
const SENSITIVE_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.password-store']);

function ext(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? casefold(name.slice(i + 1)) : '';
}

export function isBundle(name) {
  return BUNDLE_EXTS.has(ext(name));
}

const stripSlash = (s) => s.replace(/^\/+/, '').replace(/\/+$/, '');
const rxCache = new Map();

function globRx(glob) {
  let rx = rxCache.get(glob);
  if (rx) return rx;
  const g = Array.from(stripSlash(pyStrip(glob.normalize('NFC'))));
  const out = [];
  let i = 0;
  while (i < g.length) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i += 2;
        if (i < g.length && g[i] === '/') {
          i += 1;
          out.push('(?:.*/)?');
        } else {
          out.push('.*');
        }
        continue;
      }
      out.push('[^/]*');
    } else if (c === '?') {
      out.push('[^/]');
    } else {
      out.push(c.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'));
    }
    i += 1;
  }
  rx = new RegExp(`^(?:${out.join('')})$`, 'isu');
  if (rxCache.size > 1024) rxCache.clear();
  rxCache.set(glob, rx);
  return rx;
}

/** True if `glob` matches relPath, or (glob without '/') any component, or any ancestor directory. */
export function globMatch(glob, relPath) {
  if (!glob || !stripSlash(pyStrip(glob))) return false;
  const rx = globRx(glob);
  const p = stripSlash(relPath.normalize('NFC'));
  if (rx.test(p)) return true;
  const parts = p.split('/');
  if (!stripSlash(pyStrip(glob)).includes('/')) return parts.some((c) => rx.test(c));
  for (let k = 1; k < parts.length; k++) if (rx.test(parts.slice(0, k).join('/'))) return true;
  return false;
}

const fnmatchCi = (glob, name) => globRx(glob).test(name);
const truthy = (v) => !(v === null || v === undefined || v === 0 || v === false || v === '');

export function classify(relPath, isDir, rootSettings = null, sensitiveDefaults = true) {
  const rs = rootSettings || {};
  const p = stripSlash((relPath || '').normalize('NFC'));
  if (!p) return 'index';
  const parts = p.split('/');
  const name = parts[parts.length - 1];
  const dirs = isDir ? parts : parts.slice(0, -1);
  // always skipped directories (anywhere on the path)
  for (let i = 0; i < dirs.length; i++) {
    const comp = dirs[i];
    const cf = casefold(comp);
    if (SKIP_DIRS.has(cf) || (truthy(rs.windows) && WIN_SKIP_DIRS.has(cf))) return 'skip';
    if (i === 0 && cf === 'library' && truthy(rs.atHome)) return 'skip';
    if (ext(comp) === 'download') return 'skip';
    if (isBundle(comp) && (i < dirs.length - 1 || !isDir)) return 'skip'; // inside a bundle: never walked
  }
  if (!isDir) {
    if (SKIP_FILE_NAMES.has(casefold(name))) return 'skip';
    if (SKIP_FILE_GLOBS.some((g) => fnmatchCi(g, name))) return 'skip';
    if (truthy(rs.windows) && WIN_SKIP_FILE_GLOBS.some((g) => fnmatchCi(g, name))) return 'skip';
  }
  for (const g of rs.exclude || []) if (globMatch(String(g), p)) return 'skip';
  if (sensitiveDefaults) {
    if (dirs.some((c) => SENSITIVE_DIRS.has(casefold(c)))) return 'names_only';
    if (!isDir && SENSITIVE_FILE_GLOBS.some((g) => fnmatchCi(g, name))) return 'names_only';
  }
  for (const g of rs.namesOnly || []) if (globMatch(String(g), p)) return 'names_only';
  return 'index';
}
