// Is this browser running on Windows? Owner: WINDOWS (docs/progress/V2-WINDOWS.md).
// Works in the page and in workers. The shared core never asks: the engine passes the answer on (core/naming.js,
// core/exclusions.js), and tests pass their own.
export function isWindows(nav = globalThis.navigator) {
  if (!nav) return false;
  return /^win/i.test((nav.userAgentData && nav.userAgentData.platform) || nav.platform || '');
}

/** Longest path most Windows programs can use, the browsers included (MAX_PATH without its closing zero). */
export const WIN_MAX_PATH = 259;
/** The browser never says where a folder is. Until it is measured (organize/fsa-ops.js probePathLimit), room for this many
 *  characters is kept for the part of the path Sift cannot see. */
export const WIN_ROOT_GUESS = 90;

/** Folders of online storage, by the name their own programs give them on Windows ("OneDrive", "OneDrive - Contoso"). */
export function isCloudFolderName(name) {
  return /^(onedrive( - .+)?|icloud ?drive|dropbox( \(.+\))?|google drive|my drive|box)$/i.test(String(name || '').trim());
}
