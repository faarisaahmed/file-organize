// Words that differ between Mac and Windows (docs/WINDOWS-APP.md §4). In the Mac app and on every other computer they are the Mac's;
// the browser app on Windows has Sift Trash and says so itself (capability siftTrash).
import { isWindows } from './keys.js';

/** The Windows program (its engine is the Mac app's engine, so `engine` says 'mac'), not the browser app on Windows. */
export const isWindowsApp = (info) => Boolean(info && info.platform === 'windows');

export const THIS_COMPUTER = isWindows ? 'this PC' : 'this Mac';
export const FILE_MANAGER = isWindows ? 'Explorer' : 'Finder';
/** After "to": "Move to Trash", "Move to Recycle Bin". */
export const BIN = isWindows ? 'Recycle Bin' : 'Trash';
export const THE_BIN = isWindows ? 'the Recycle Bin' : 'the Trash';
export const BLOCKED = isWindows ? 'Windows blocked access' : 'macOS blocked access';
export const TOO_HOT = isWindows ? 'the PC is too hot' : 'the Mac is too hot';
export const SAVER = isWindows ? 'Battery saver' : 'Low Power Mode';
export const ONLINE_ONLY = isWindows ? 'only online, not on this PC' : 'in iCloud, not downloaded';
