// Words that differ between Mac and Windows (docs/WINDOWS-APP.md §4), in this one place. In the Mac app and on every other computer they
// are the Mac's; the browser app on Windows has Sift Trash and says so itself (capability siftTrash).
import { isWindows } from './keys.js';

/** The Windows program (its engine is the Mac app's engine, so `engine` says 'mac'), not the browser app on Windows. */
export const isWindowsApp = (info) => Boolean(info && info.platform === 'windows');

const MAC = Object.freeze({
  THIS_COMPUTER: 'this Mac', FILE_MANAGER: 'Finder', BIN: 'Trash', THE_BIN: 'the Trash', BLOCKED: 'macOS blocked access',
  TOO_HOT: 'the Mac is too hot', SAVER: 'Low Power Mode', ONLINE_ONLY: 'in iCloud, not downloaded',
});
export const WINDOWS = Object.freeze({
  THIS_COMPUTER: 'this PC', FILE_MANAGER: 'Explorer', BIN: 'Recycle Bin', THE_BIN: 'the Recycle Bin', BLOCKED: 'Windows blocked access',
  TOO_HOT: 'the PC is too hot', SAVER: 'Battery saver', ONLINE_ONLY: 'only online, not on this PC',
});
/** BIN follows "to": "Move to Trash", "Move to Recycle Bin". */
export const { THIS_COMPUTER, FILE_MANAGER, BIN, THE_BIN, BLOCKED, TOO_HOT, SAVER, ONLINE_ONLY } = isWindows ? WINDOWS : MAC;

/** A path as this computer writes it. The Windows program's index has /C:/Users/… and /UNC/server/share/… (mac/sift/win/wpath.py). */
export function shownPath(path, windows = isWindows) {
  const p = String(path ?? '');
  if (!windows) return p;
  if (/^\/[A-Za-z]:(\/|$)/.test(p)) return p.slice(1).replaceAll('/', '\\') + (p.length === 3 ? '\\' : '');
  return p.startsWith('/UNC/') ? `\\\\${p.slice(5).replaceAll('/', '\\')}` : p;
}
