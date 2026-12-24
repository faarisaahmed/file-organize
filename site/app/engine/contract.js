// Engine contract shared by the UI and both engines (docs/SPEC.md §6.1–§6.5). Owner: P00; v2 additions: W1-CORE
// (docs/V2-PLAN.md §7.1). Nobody else edits this file; changes go through a SPEC-GAP note (§4).
//
// Shapes (JSDoc typedefs, §6.1). "?" = key may be absent; null only where written.

/** @typedef {number} FileId */
/** Sort orders of search() and the ui.sort setting (v2: 'largest', 'name'). Without a free-text word 'relevance' is newest
 *  first. 'name' is the file name, case ignored. */
export const SORT_VALUES = Object.freeze(['relevance', 'newest', 'largest', 'name']);
/** A stored sort order, or relevance when it is none of them. */
export const savedSort = (v) => (SORT_VALUES.includes(v) ? v : 'relevance');
/** @typedef {'relevance'|'newest'|'largest'|'name'} SortValue */
/** @typedef {{mode?:'typing'|'submit', sort?:SortValue, offset?:number, limit?:number, channel?:string,
 *   noCorrect?:boolean}} SearchOptions */
/** @typedef {{key:string, value:string, label:string, raw:string, span:[number,number], natural:boolean, negated:boolean}} Chip
 *  natural: read from plain words ('pdfs', 'from march', 'big videos', 'older than 6 months'); raw is the whole phrase, and
 *  the same phrase in quotes is plain text. */
/** @typedef {'filename'|'title'|'tag'|'label'|'folder'|'code'|'page'|'text'|'meta'|'photo_text'|'screenshot_text'|'scan_page'|'video_text'|'speech'|'meaning'|'looks'} ReasonKind
 *  'meaning' (v2): similar meaning (embedding chunk; col = the chunk column, charStart = chunk start);
 *  'looks' (v2): looks like the query (photo search; col 'image', snippetHtml = the escaped query text). */
/** @typedef {{kind:ReasonKind, snippetHtml:string, col:string, t?:number, page?:number, line?:number,
 *   box?:[number,number,number,number], symbol?:string, tag?:string, label?:string, folder?:string, charStart?:number}} Reason */
/** @typedef {{id:FileId, rootId:number, name:string, smartTitle:string|null, junkName:boolean, kind:string, group:string,
 *   ext:string, lang:string|null, folder:string, relPath:string, size:number, date:number, mtime:number,
 *   duration:number|null, width:number|null, height:number|null, favorite:boolean, status:'ok'|'missing'|'offline',
 *   error:string|null, pendingDeep:boolean, hasThumb:boolean, reason:Reason|null, moreReasons:number, score:number}} Hit */
/** @typedef {{q:string, total:number, tier:'ranked'|'recent'|'names'|'closest', hits:Hit[], offset:number, limit:number,
 *   chips:Chip[], scope:null|'name'|'content'|'ocr'|'transcript'|'symbols', warnings:string[], terms:string[],
 *   corrected:string|null, didYouMean:string|null, pending:{text:number, ocr:number, speech:number, video:number},
 *   missing:string[], tookMs:number}} SearchResult
 *  tier 'closest' (v2): no file has all the words; hits are files with any of them (up to search.closestMax), best
 *  first. missing (v2, always present): positive free-text words of the query that occur in no file ([] otherwise). */
/** @typedef {{value:string, label:string, count:number, raw:string}} FacetValue */
/** @typedef {{total:number, kinds:FacetValue[], dates:FacetValue[], folders:FacetValue[], langs:FacetValue[],
 *   tags:FacetValue[], cats:FacetValue[], withoutChip:{raw:string, count:number}[]}} Facets */
/** @typedef {{recent:Hit[], examples:{kind:ReasonKind, label:string, query:string}[],
 *   shelves:{id:string, label:string, query:string, count:number, sub?:{label:string, query:string, count:number}[]}[],
 *   tags:{name:string, count:number, query:string}[],
 *   saved:{id:number, name:string, query:string, count:number, newCount:number}[],
 *   duplicates:{files:number, bytes:number, query:string}, unnamed:{files:number, query:string},
 *   kinds:FacetValue[], langs:FacetValue[], added:Hit[]}} Home
 *  v2: kinds = live files per filetypes.json group (raw 'type:<group>', group order, zero counts omitted);
 *  langs = top home.langsMax languages; added = top home.addedMax live files by files.first_seen desc;
 *  saved[].count = files the saved query finds, saved[].newCount = of those, files first seen after
 *  settings['saved.seenAt'][id] (else after the saved search's created_at); both 0 past home.savedCountMax. */
/** @typedef {Reason & {charStart:number}} Match */
/** @typedef {Hit & {path:string, mime:string|null, ctime:number|null, takenAt:number|null, pages:number|null,
 *   gps:boolean, camera:string|null, tags:string[], labels:{label:string, confidence:number, source:string}[],
 *   suggestedTags:string[], symbols:{name:string, line:number}[], categories:string[],
 *   stages:Object<string,'queued'|'running'|'done'|'failed'|'skipped'|'blocked'>, duplicates:{id:FileId, path:string}[],
 *   available:boolean, unavailableReason:string|null, textStats:{content:number, ocr:number, transcript:number}}} FileDetail */
/** @typedef {{text:string, marks:[number,number][], segments:{charStart:number, charEnd:number, t?:number, tEnd?:number,
 *   page?:number, line?:number, box?:number[]}[], offset:number, truncated:boolean, total:number}} TextSlice */
/** @typedef {{source:'path', path:string} | {source:'handle', handle:any} | {source:'files', files:File[], name:string}} RootSource */
/** @typedef {{id:number, kind:'path'|'handle'|'snapshot', name:string, path:string|null,
 *   state:'ok'|'scanning'|'needs_permission'|'needs_attention'|'offline'|'removed', fileCount:number,
 *   lastScanAt:number|null, snapshotAt:number|null, removable:boolean, volumeName:string|null,
 *   attention:null|{vanished:number, reason:'many_vanished'|'volume_changed'}|{reason:'large_folder'|'many_ignored', files:number},
 *   settings:RootSettings, skipped?:SkipCounts|null}} Root
 *  attention 'large_folder' (code folders): the scan found more than constants.scan.confirmFiles files to add, so nothing
 *  was indexed yet; the UI shows scanPreview(rootId) and answers with setRootSettings(rootId, {..., acceptLarge:true}) or
 *  rescan(rootId, {acceptLarge:true}). 'many_ignored': ignore files (.gitignore ...) would take `files` files, a large part
 *  of what is indexed, out of the index for the first time; they stay until rescan(rootId, {acceptMissing:true}) (take them
 *  out) or setRootSettings(rootId, {respectGitignore:false}) (keep them). skipped: what the last scan left out (null before the first one). */
/** @typedef {{exclude:string[], namesOnly:string[], include?:string[], respectGitignore?:boolean}} RootSettings
 *  include: folders/files (globs) brought back although a built-in rule or an ignore file skips them ('/data' = the one at
 *  the top of the folder, 'data' = every folder or file of that name, 'a/data' = that one); respectGitignore
 *  (default true): .gitignore, .ignore and .git/info/exclude hide files (.siftignore always does). setRootSettings also
 *  takes acceptLarge:true (index the folder however large it is; remembered for this root, never asked again). */
/** @typedef {'vcs'|'system'|'bundle-inner'|'junk'|'excluded'|'deps'|'venv'|'cache'|'build'|'build-ambiguous'|'gitignore'|
 *   'git-exclude'|'ignorefile'|'siftignore'} SkipReason  (core/exclusions REASONS) */
/** @typedef {{files:number, folders:number, uncounted:number}} SkipCounts
 *  files: skipped files known so far; folders: skipped folders (never opened by the scan); uncounted: how many of those
 *  have files that were not counted yet, so `files` is "at least" while uncounted > 0. */
/** @typedef {{root:string, name:string, kind:string, kinds:string[], branch:string|null, parent:string|null,
 *   files:number, langs:string[]}} CodeProject
 *  root = folder relative to the root ('' = the root itself); parent = enclosing project's root (monorepo packages). */
/** rootSkipSummary(rootId, {countMs?}) -> what the last scan of a folder skipped and kept, for the review sheet.
 *  countMs (default 0, at most 10000): also spend up to that long counting the files inside skipped folders (the scan
 *  prunes them unopened); call again until skipped.uncounted is 0 or canCount is false. Lists hold the biggest first, at most
 *  100 entries; up to 50 of topSkipped are kept for 'build-ambiguous' folders (a committed vendor/ or target/), however small.
 * @typedef {{rootId:number, scannedAt:number|null, respectGitignore:boolean, included:{files:number, namesOnly:number},
 *   skipped:SkipCounts, byReason:(SkipCounts & {reason:SkipReason})[],
 *   topSkipped:{rel:string, reason:SkipReason, files:number|null, direct:boolean, project:string|null,
 *     include:string|null, source?:string, line?:number, pattern?:string}[],
 *   topIncluded:{rel:string, files:number, exclude:string}[], projects:CodeProject[], canCount?:boolean}} SkipSummary
 *  canCount false: the folders still uncounted cannot be counted now (the folder is not connected, or they are not readable):
 *  do not ask again before the next scan, show "at least". Absent = true.
 *  topSkipped: direct false = the folder `rel` is skipped whole (files null until counted); direct true = single files
 *  in `rel` are skipped, the folder itself is not. include = the glob to add to settings.include to bring it back
 *  ('/rel' for a top-level folder; 'rel/*' for a direct row: the loose files only, never the skipped folders beside them; null: cannot be, e.g. .git or
 *  loose *.pyc); reason 'excluded' is undone by editing settings.exclude. source/line/pattern: the ignore-file rule. topIncluded[].exclude = the glob to add to settings.exclude (a top-level folder needs 'name/**': a glob without '/'
 *  names every folder of that name). */
/** scanPreview(rootId) -> the last scan by top-level folder, for the large-folder confirmation.
 * @typedef {{rootId:number, needsConfirm:boolean, scannedAt:number|null, files:number, looseFiles:number,
 *   threshold:number, maxFiles:number|null, skipped:SkipCounts,
 *   folders:{rel:string, name:string, files:number, skippedFolders:number, exclude:string, project:string|null,
 *     kind:string|null}[]}} ScanPreview
 *  files = files the scan would index (looseFiles of them directly in the folder); folders: biggest first, every
 *  top-level folder with files (unticking one = add its `exclude` glob to settings.exclude). maxFiles: how many of them this engine
 *  can take (browser; null = no limit). kind = the project kind when the folder is a code project. */
/** @typedef {{queued:number, running:number, done:number, failed:number, blocked:number, ratePerMin:number|null, etaSec:number|null}} LaneStatus */
/** @typedef {{paused:boolean, pauseReason:null|'user'|'lowpower'|'battery'|'thermal'|'disk', pausedUntil:number|null,
 *   throttled:boolean, lanes:Object<string,LaneStatus>, stages:Object<string,LaneStatus>,
 *   coverage:{files:number, text:number, ocr:number, speech:number, video:number, labels:number, embed:number}, failed:number,
 *   failedByReason:Object<string,number>, blockedByReason:Object<string,number>,
 *   current:{lane:string, fileId:FileId, name:string}|null,
 *   scanning:{rootId:number, found:number, skipped?:SkipCounts, byReason?:Object<string,SkipCounts>}[], keptPrivate:number}} QueueStatus
 *  blockedByReason keys: a model id (needs_model) or, v2, 'unavailable:<stage>' (the stage's model is not offered by
 *  this engine: never shown as a download). coverage.embed (v2): files with meaning vectors. */
/** @typedef {{id:string, label:string, purpose:string, bytes:number, downloadBytes:number, host:string, licence:string,
 *   bundle:boolean, state:'absent'|'downloading'|'verifying'|'preparing'|'ready'|'failed', received?:number, error?:string,
 *  feature:'speech'|'speech-multi'|'photos'|'ocr'|'meaning'|null, auto:boolean, role:'primary'|'optional'|'legacy'}} ModelState
 *  v2: feature = the user-facing feature the model serves; auto = installed without asking when the feature is on;
 *  role = how a stage/provider declares it (legacy models are listed only while installed). */
/** @typedef {{seq:number, id:FileId|null, kind:'rename'|'move'|'trash'|'restore'|'newFolder'|'removeFolder', src:string, dst:string|null,
 *   displaySrc:string, displayDst:string|null, status:'ok'|'renamed'|'skip', reason?:string, note?:string, rule?:string}} PlanItem
 *  kind 'restore' (both engines): the inverse of 'trash', moving a file back out of the Trash / `_Sift Trash`; undo
 *  plans of a trash batch are made of restores (and the journal's op rows use the same kinds). 'newFolder': an empty folder
 *  (id null, dst = the folder, status 'renamed' when the name was taken: 'Trips (2)'); 'removeFolder': its undo, which skips
 *  when the folder is no longer empty. rule: in 'sort' plans, the id of the SortRule that chose this file. */
/** @typedef {{planId:string, planHash:string, op:'rename'|'move'|'trash'|'dedupe'|'undo'|'newFolder'|'sort', title:string, items:PlanItem[],
 *   totals:{count:number, bytes:number, skipped:number}, warnings:{code:string, message:string, count:number}[], expiresAt:number,
 *   rootId?:number}} Plan
 *  rootId (browser only, optional): the plan's single root, so the page can request readwrite permission on it inside
 *  the Apply click even when no item has a file id (restores after browser eviction). The Mac omits it. */
/** Folders (docs/progress/V2-W4-FOLDERS-ENGINE.md). `rel` = the path below the added folder, '' = the added folder itself.
 * Everything that changes files goes through planOrganize -> applyPlan (preview, journal, undo); a UI that offers it checks the
 * capability `organize`. Listing and suggesting read only the index, so they work without folder permission.
 *
 * browseFolder(rootId, rel?) -> FolderListing: one level of the folder tree with counts. Folders without indexed files are
 *  listed too when the engine can read the disk now.
 * @typedef {{name:string, rel:string, files:number, total:number, hasFolders:boolean|null, project:string|null}} FolderEntry
 *  files: directly in it; total: in it and below; hasFolders null = not known (no indexed file in it); project = the kind of
 *  code project this folder is.
 * @typedef {{rootId:number, rel:string, name:string, exists:boolean|null, query:string, files:number, total:number,
 *   folders:FolderEntry[]}} FolderListing
 *  exists null = the disk cannot be read now; query = the search text that searches in this folder ('in:"/Home/My Docs"').
 *
 * folderFiles(rootId, rel?, {sort?:'name'|'newest'|'largest', offset?, limit?, deep?}) -> FolderPage: the files directly in the
 *  folder (deep: and below), default sort 'name', limit at most 200.
 * @typedef {{rootId:number, rel:string, sort:string, total:number, offset:number, limit:number, hits:Hit[]}} FolderPage
 *
 * suggestDestinations(ids, {limit?}) -> Destination[]: folders where files like these already are, best first ([] = no idea).
 *  Only folders these files can be moved to (Mac: the same drive; browser: the same added folder).
 * @typedef {{rootId:number, rel:string, name:string, files:number, count:number, why:'tag'|'name'|'category'|'type',
 *   reason:string, score:number}} Destination
 *  files: in the folder; count: of those, the similar ones; reason: for people ('12 files tagged “Taxes” here').
 *
 * createFolder(rootId, rel, name) -> {batchId, rootId, rel, name}: a new empty folder in one step (a click on "New folder"); rel
 *  and name are what it became ('Trips (2)' when 'Trips' was taken). Same as applying planOrganize({op:'newFolder',
 *  dest:{rootId, rel}, name}); undo with planOrganize({op:'undo', batchId}).
 *
 * Auto-sort rules live in the setting 'organize.rules' (at most 50; first match wins). planOrganize({op:'sort'}) runs the enabled
 *  ones, {op:'sort', ruleIds:[...]} just those, {op:'sort', rules:[...]} tries rules that are not saved; each makes a plan of
 *  moves to look over and never more than that. Files already in the destination (or in a folder below it) stay, so running the
 *  rules again changes nothing. Files Sift keeps private are left alone, and so are files inside code projects unless the rule
 *  names the project (then all but its code). Warnings: 'sort_more', 'sort_folder_gone', 'sort_not_ready'; browser only, where a
 *  plan changes one added folder: 'sort_next_folder' (files of the other ones: run the rules again), 'sort_other_folder' (rules
 *  with from and dest in different added folders).
 * @typedef {{id:string, name:string, enabled:boolean, match:{kinds?:string[], tags?:string[], olderThanDays?:number,
 *   project?:string}, from?:{rootId:number, rel:string}|null, dest:{rootId:number, rel:string},
 *   template?:'{yyyy}'|'{yyyy}/{mm}'|null}} SortRule
 *  match: every key given must fit (kinds: filetypes.json group ids, any of them; tags: any of them; olderThanDays: by the file's
 *  date; project: CodeProject.name); from: only files in that folder and below (else anywhere in the added folder of dest). */
/** @typedef {{id:string, op:string, state:string, title:string, createdAt:number, appliedAt:number|null,
 *   counts:{total:number, done:number, skipped:number, failed:number}, undoOf:string|null, undoneBy:string|null, canUndo:boolean}} Batch */
/** @typedef {{label:string, method:string, args:any[]}} NoticeAction */
/** @typedef {{id:string, level:'info'|'warn'|'error', code:string, message:string, action?:NoticeAction,
 *   actions?:NoticeAction[], data?:object, at:number}} Notice
 *  code 'organize_interrupted': data is OrganizeInterruptedData; actions = recoverBatch(batchId, 'undo'|'finish'|'leave') */
/** @typedef {{batchId:string, done:number, total:number, failed?:number, needsAttention?:string[]}} OrganizeInterruptedData
 *  failed: ops that failed (Mac); needsAttention: up to 20 display paths of files not found where Sift left them (Mac,
 *  only when there are any). The browser sends {batchId, done, total}. */
/** @typedef {{col:string, charStart:number, charEnd:number, model:string, vec:Uint8Array}} Embedding
 *  vec = float16 little-endian, L2-normalised (core/embed toF16); offsets in code points. */
/** @typedef {{doc?:Object<string,string>, files?:object, segments?:Object<string,object[]>, labels?:object[],
 *   enqueue?:Object<string,number>, enqueue_args?:Object<string,object>, skip?:string,
 *   error?:{code:string, message:string, retry:boolean}, producer?:string, offsets?:'cp', blocked?:string,
 *   embeddings?:Embedding[]}} StageResult
 *  The browser stages' result (§6.7; the Mac twin is the StageResult dataclass). offsets 'cp': segment char offsets
 *  are already code points (every browser stage sets it), so the writer does not convert UTF-16 offsets.
 *  embeddings (v2): the writer replaces all rows of that file + model (+ col set). */
/** Open with another app (capabilities openWith, openWithList; docs/SPEC.md §9.7). The page never sees or sends the path of an app.
 *
 * openWithApps(ids) -> AppList: the apps that open all these files (at most 100), the one a plain Open uses first.
 * @typedef {{apps:{id:string, name:string, default:boolean}[], other:boolean, ext:string|null, always:string|null}} AppList
 *  id: good for these files for ten minutes; other: Sift can show the system's dialog for any other app; ext: the type a choice can be
 *  kept for; always: the name of the app kept for it now.
 * appIcons(appIds) -> {[id]: string|null}: data: addresses.
 * openWith(ids, appId | 'other', {always?:boolean}) -> {opened:number, skipped:number, cancelled:boolean, app:string|null,
 *  remembered:boolean}. Windows: only 'other', one file, nothing is remembered.
 * openWithRules() -> {ext:string, app:string, missing:boolean, icon:string|null}[]; forgetOpenWith(ext) -> void.
 * open(id) adds appGone (a name) when the app kept for this type is gone and the default app opened the file. */
/** Thumbnail sizes (px, longest side) engines render; a request is clamped to the nearest size >= it (v2). */
export const THUMB_SIZES = Object.freeze([96, 256, 512, 1024]);
/** @typedef {96|256|512|1024} ThumbSize */
/** @typedef {{engine:'mac', sandbox:Object<string,'on'|'off'>, socketGuard:boolean, blocked:number, ffmpegWhitelist:boolean}} MacGuard */
/** @typedef {{engine:'web', csp:boolean, sw:boolean, crossOriginIsolated:boolean, violations:number, sharedOrigin:boolean}} WebGuard */
/** @typedef {{locations:{label:string, path:string, bytes:number}[],
 *   network:{allowedHosts:string[], log:{at:number, host:string, purpose:string, allowed:boolean}[]}, guard:MacGuard|WebGuard}} PrivacyReport */
/** @typedef {{code:string, message:string, details?:object}} SiftErrorShape */

/** Capability flags, in this order (§6.5). */
export const CAPABILITY_FLAGS = Object.freeze([
  'fileInput', 'directoryPicker', 'nativeFolderDialog', 'persistentFolderAccess', 'watchFolders', 'snapshotRoots',
  'organize', 'renameFiles', 'moveFiles', 'systemTrash', 'siftTrash', 'revealInFileManager', 'openWithDefaultApp',
  'openWith', 'openWithList', 'quickLook', 'ocrImages', 'imageLabels', 'videoText', 'transcribeAudio', 'pdfPageRender', 'frameExtraction',
  'threads', 'webgpu', 'offline', 'serviceWorker', 'jobsSurviveReload', 'privacyNetLog', 'exportIndex',
  'autoBackupFile', 'semanticSearch', 'imageSearch',
]);

/** Every flag false. */
export const NO_CAPABILITIES = Object.freeze(Object.fromEntries(CAPABILITY_FLAGS.map((f) => [f, false])));

/**
 * Hide every element under `root` (including root) whose data-cap flag is false in `caps`; show those whose flag is
 * true. `data-cap="!flag"` inverts (shown only when the flag is false). Unknown flags count as false.
 * @param {ParentNode & {querySelectorAll:Function}} root
 * @param {Object<string,boolean>} caps
 */
export function applyCapabilities(root, caps) {
  const els = [];
  if (root && root.getAttribute && root.getAttribute('data-cap') != null) els.push(root);
  if (root && root.querySelectorAll) els.push(...root.querySelectorAll('[data-cap]'));
  for (const el of els) {
    const spec = String(el.getAttribute('data-cap') || '').trim();
    const neg = spec.startsWith('!');
    const flag = neg ? spec.slice(1) : spec;
    const on = Boolean(caps && caps[flag]);
    el.hidden = neg ? on : !on;
  }
  return els.length;
}

/** Error codes (§6.4); mirrors mac/sift/errors.py. */
export const ERR = Object.freeze({
  BAD_REQUEST: 'E_BAD_REQUEST', AUTH: 'E_AUTH', NOT_FOUND: 'E_NOT_FOUND', CONFLICT: 'E_CONFLICT',
  PLAN_STALE: 'E_PLAN_STALE', FILE_CHANGED: 'E_FILE_CHANGED', PLAN_TOO_BIG: 'E_PLAN_TOO_BIG',
  UNSUPPORTED: 'E_UNSUPPORTED', NOT_IMPLEMENTED: 'E_NOT_IMPLEMENTED', TCC_DENIED: 'E_TCC_DENIED',
  PERMISSION: 'E_PERMISSION', OFFLINE: 'E_OFFLINE', NO_SPACE: 'E_NO_SPACE', QUOTA: 'E_QUOTA',
  DOWNLOAD: 'E_DOWNLOAD', HASH_MISMATCH: 'E_HASH_MISMATCH', TIMEOUT: 'E_TIMEOUT', CANCELLED: 'E_CANCELLED',
  SUPERSEDED: 'E_SUPERSEDED', READONLY_INDEX: 'E_READONLY_INDEX', INTERNAL: 'E_INTERNAL',
  // stage failure codes (files.error / tasks.error)
  ENCRYPTED: 'E_ENCRYPTED', CORRUPT: 'E_CORRUPT', UNSUPPORTED_FORMAT: 'E_UNSUPPORTED_FORMAT', CODEC: 'E_CODEC',
  TOO_LARGE: 'E_TOO_LARGE', DATALESS: 'E_DATALESS', IO: 'E_IO',
});

/** HTTP status per code on the Mac (§6.4). */
export const HTTP_STATUS = Object.freeze({
  E_BAD_REQUEST: 400, E_AUTH: 403, E_NOT_FOUND: 404, E_CONFLICT: 409, E_PLAN_STALE: 409, E_FILE_CHANGED: 409,
  E_PLAN_TOO_BIG: 413, E_UNSUPPORTED: 501, E_NOT_IMPLEMENTED: 501, E_TCC_DENIED: 403, E_PERMISSION: 403,
  E_OFFLINE: 409, E_NO_SPACE: 507, E_QUOTA: 507, E_DOWNLOAD: 502, E_HASH_MISMATCH: 502, E_TIMEOUT: 504,
  E_CANCELLED: 499, E_SUPERSEDED: 499, E_READONLY_INDEX: 409, E_INTERNAL: 500,
});

/** The error every engine method rejects with: instanceof Error, with {code, message, details}. */
export class SiftError extends Error {
  /** @param {string} code @param {string} [message] @param {object} [details] */
  constructor(code, message, details) {
    super(message || code);
    this.name = 'SiftError';
    this.code = code || ERR.INTERNAL;
    this.details = details || {};
  }
  toJSON() { return { code: this.code, message: this.message, details: this.details }; }
}

/** Normalise anything thrown into a SiftError (unknown errors become E_INTERNAL). */
export function toSiftError(e) {
  if (e instanceof SiftError) return e;
  if (e && typeof e === 'object' && typeof e.code === 'string' && e.code.startsWith('E_')) {
    return new SiftError(e.code, e.message || e.code, e.details || {});
  }
  if (e && e.name === 'AbortError') return new SiftError(ERR.CANCELLED, 'cancelled');
  return new SiftError(ERR.INTERNAL, (e && e.message) || String(e || 'internal error'));
}

/** Wave-0 stub bodies throw this. */
export function notImplemented(what) {
  return new SiftError(ERR.NOT_IMPLEMENTED, `${what} is not implemented yet`);
}

/** Event types (§6.3). v2: 'capabilities' {capabilities}: the engine's flags changed after engineInfo() (a search provider
 * turned on); the engine has already replaced engine.capabilities / engine.info. The Mac never sends it. */
export const EVENTS = Object.freeze(['queue', 'library', 'roots', 'models', 'batch', 'notice', 'settings', 'storage', 'update', 'bye', 'capabilities']);

/** Kind 'rpc' methods of §6.2, in table order: Mac RPC names and page <-> leader RPC names. */
export const RPC_METHODS = Object.freeze([
  'engineInfo', 'status', 'pickFolders', 'droppedPaths', 'addRoot', 'removeRoot', 'reconnectRoot', 'rescan',
  'setRootSettings', 'listFolders', 'pickDestination', 'search', 'facets', 'home', 'matches', 'getFile', 'getText',
  'open', 'reveal', 'quickLook', 'markOpened', 'prioritize', 'retry', 'pause', 'resume', 'listTags', 'tagFiles',
  'untagFiles', 'renameTag', 'deleteTag', 'setFavorite', 'dismissLabel', 'listSaved', 'saveSearch', 'renameSaved',
  'deleteSaved', 'suggestNames', 'planOrganize', 'applyPlan', 'listBatches', 'recoverBatch', 'emptySiftTrash',
  'listModels', 'downloadModels', 'cancelDownload', 'removeModel', 'getSettings', 'setSettings', 'privacyReport',
  'exportUserData', 'importUserData', 'exportIndex', 'wipeAll', 'dismissNotice',
  // code folders (docs/progress/CODEFOLDERS-WEB.md)
  'rootSkipSummary', 'scanPreview',
  // folders (docs/progress/V2-W4-FOLDERS-ENGINE.md)
  'browseFolder', 'folderFiles', 'suggestDestinations', 'createFolder',
  // open files in another app (docs/SPEC.md §9.7)
  'openWithApps', 'appIcons', 'openWith', 'openWithRules', 'forgetOpenWith',
]);

/** Kind 'page' methods: implemented in the page by each engine, never sent over RPC. */
export const PAGE_METHODS = Object.freeze(['on', 'close', 'releaseUrl', 'mediaUrl', 'mediaBytes', 'thumbnailUrl', 'frameUrl', 'pageUrl']);

/** Answered with E_UNSUPPORTED by the engine itself, without a request. */
export const MAC_UNSUPPORTED = Object.freeze(['emptySiftTrash']);
export const WEB_UNSUPPORTED = Object.freeze(['pickDestination', 'droppedPaths', 'reveal', 'quickLook',
  'openWithApps', 'appIcons', 'openWith', 'openWithRules', 'forgetOpenWith']);

/** Settings keys (§6.10.2). */
export const SETTINGS_KEYS = Object.freeze([
  'ui.sort', 'ui.window', 'ui.firstRunAt', 'ui.closeHintShown', 'home.examplesDismissed', 'reading.ocrLanguages',
  'reading.pauseOnBattery', 'reading.videoTextAuto', 'privacy.sensitiveDefaults', 'helpers.cardDismissed',
  'queue.paused', 'queue.pausedUntil', 'history.keepDays', 'backup.autoExport', 'log.level',
  // v2 (docs/V2-PLAN.md §7.1)
  'search.recent', 'search.rememberRecent', 'search.meaning', 'saved.seenAt', 'ui.sidebar', 'ui.sidebarCollapsed',
  'ui.sidebarHidden', 'organize.rules',
]);

/** Settings never written into exportUserData documents (local history; rules that name folders by this device's ids). */
export const NEVER_EXPORT_SETTINGS = Object.freeze(['search.recent', 'saved.seenAt', 'ui.sidebarHidden', 'organize.rules']);

/** engineInfo() on the Mac app and the Windows program also has `places`: [{id, name, path}], the user's standard folders (Desktop,
 *  Documents, Downloads, Pictures, Movies or Videos, Music) in this order. The engine works the paths out without opening one; they
 *  may not be added, and need not exist. reveal() takes a file id, or {rootId, rel} for an added folder or one inside it. */

/** An empty QueueStatus (before the first status()). */
export function emptyQueueStatus() {
  return {
    paused: false, pauseReason: null, pausedUntil: null, throttled: false, lanes: {}, stages: {},
    coverage: { files: 0, text: 0, ocr: 0, speech: 0, video: 0, labels: 0, embed: 0 }, failed: 0, failedByReason: {},
    blockedByReason: {}, current: null, scanning: [], keptPrivate: 0,
  };
}
