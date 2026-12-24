// Words that differ between the Mac app and the Windows program (docs/WINDOWS-APP.md §4), in this one place. The engine says which one it
// is (engine.info.platform), not the browser; the browser app has Sift Trash and says so itself (capability siftTrash).

/** The Windows program (its engine is the Mac app's engine, so `engine` says 'mac'), not the browser app on Windows. */
export const isWindowsApp = (info) => Boolean(info && info.platform === 'windows');

/** The button for a folder that may not be read (engine.reconnectRoot): what it does here. */
export const accessAction = (info) => (isWindowsApp(info) ? 'Check again' : info && info.engine === 'mac' ? 'Open Privacy Settings' : 'Reconnect');

const MAC = Object.freeze({
  THIS_COMPUTER: 'this Mac', FILE_MANAGER: 'Finder', BIN: 'Trash', THE_BIN: 'the Trash', BLOCKED: 'macOS blocked access',
  TOO_HOT: 'the Mac is too hot', SAVER: 'Low Power Mode', ONLINE_ONLY: 'in iCloud, not downloaded',
});
export const WINDOWS = Object.freeze({
  THIS_COMPUTER: 'this PC', FILE_MANAGER: 'Explorer', BIN: 'Recycle Bin', THE_BIN: 'the Recycle Bin', BLOCKED: 'Windows blocked access',
  TOO_HOT: 'the PC is too hot', SAVER: 'Battery saver', ONLINE_ONLY: 'only online, not on this PC',
});
/** BIN follows "to": "Move to Trash", "Move to Recycle Bin". */
export let { THIS_COMPUTER, FILE_MANAGER, BIN, THE_BIN, BLOCKED, TOO_HOT, SAVER, ONLINE_ONLY } = MAC;
/** True in the Windows program. */
export let WINDOWS_PROGRAM = false;

/** Once, before the views are made. A table made when its file loads uses a getter: `get system() { return THE_BIN; }`. */
export function useWords(info) {
  WINDOWS_PROGRAM = isWindowsApp(info);
  ({ THIS_COMPUTER, FILE_MANAGER, BIN, THE_BIN, BLOCKED, TOO_HOT, SAVER, ONLINE_ONLY } = WINDOWS_PROGRAM ? WINDOWS : MAC);
}

/** A path as this computer writes it. The Windows program's index has /C:/Users/… and /UNC/server/share/… (mac/sift/win/wpath.py). */
export function shownPath(path, windows = WINDOWS_PROGRAM) {
  const p = String(path ?? '');
  if (!windows) return p;
  if (/^\/[A-Za-z]:(\/|$)/.test(p)) return p.slice(1).replaceAll('/', '\\') + (p.length === 3 ? '\\' : '');
  return p.startsWith('/UNC/') ? `\\\\${p.slice(5).replaceAll('/', '\\')}` : p;
}
