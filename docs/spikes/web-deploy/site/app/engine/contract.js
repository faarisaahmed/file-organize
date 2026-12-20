// The seam between the one UI and the two engines. Both engines implement EXACTLY this shape;
// the UI imports nothing engine-specific. Plain JSDoc so there is no build step.
//
/**
 * @typedef {Object} Engine
 * @property {'http'|'browser'} kind
 * @property {Capabilities} capabilities          frozen; known before the first render
 * @property {(type: 'job'|'library', fn: (data: any) => void) => () => void} on   subscribe; returns unsubscribe
 * @property {(files: File[]) => Promise<{added: number}>} addFiles               browser: File objects (input, drop, FS Access)
 * @property {(path?: string) => Promise<{added: number}>} addFolder              http: native dialog / path
 * @property {(kind: 'index', params?: object) => Promise<{jobId: string}>} startJob   returns at once; progress arrives as 'job' events
 * @property {(jobId: string) => Promise<void>} cancelJob                          resolves when the request is accepted; a final 'job' event with state 'cancelled' follows
 * @property {(q: string, opts?: {limit?: number}) => Promise<{total: number, hits: Hit[]}>} search
 * @property {(id: string, opts?: {size?: number}) => Promise<MediaRef>} thumbnail
 * @property {(id: string) => Promise<void>} reveal                                only if capabilities.revealInFileManager
 * @property {() => Promise<object>} selfTest
 * @property {() => Promise<void>} close
 *
 * @typedef {Object} JobEvent     every progress / terminal update of a long job
 * @property {string} id
 * @property {string} kind
 * @property {'running'|'done'|'error'|'cancelled'} state
 * @property {number} done
 * @property {number} total
 * @property {string} [label]     what is being processed right now (file name)
 * @property {string} [error]
 *
 * @typedef {Object} Hit
 * @property {string} id
 * @property {string} name
 * @property {string} [lang]      recognised programming language
 * @property {string} [snippet]
 *
 * @typedef {Object} MediaRef     how binary previews are addressed in BOTH engines
 * @property {string} url         http engine: same-origin URL (cookie-authenticated, Range capable)
 *                                browser engine: blob: object URL
 * @property {() => void} release http engine: no-op; browser engine: URL.revokeObjectURL
 */

/** Every capability the UI may ask about, all off. An engine spreads this and turns on what it has,
 *  so a capability added later is automatically "false" in the engine that does not know it.
 * @typedef {typeof NO_CAPABILITIES} Capabilities */
export const NO_CAPABILITIES = Object.freeze({
  // getting files in
  fileInput: false,              // <input type=file> / drag-and-drop of File objects
  directoryPicker: false,        // File System Access API showDirectoryPicker() (Chromium)
  nativeFolderDialog: false,     // the OS folder dialog, opened by the engine (Mac app)
  persistentFolderAccess: false, // folders stay indexed across launches without re-picking
  watchFolders: false,           // live re-index when files change on disk
  // organising
  renameFiles: false,
  moveFiles: false,
  systemTrash: false,
  revealInFileManager: false,
  openWithDefaultApp: false,
  // understanding content
  ocrImages: false,
  ocrVideoFrames: false,
  transcribeAudio: false,
  // runtime
  threads: false,                // SharedArrayBuffer available (cross-origin isolated) or native
  webgpu: false,
  offline: false,                // works with the network off
  jobsSurviveReload: false,      // a running index continues if the window is reloaded
});

/** Hide every element whose data-cap names a capability this engine lacks. */
export function applyCapabilities(root, caps) {
  for (const el of root.querySelectorAll('[data-cap]')) el.hidden = !caps[el.dataset.cap];
}
