// safe snippets and reasons (mac/sift/core/snippet.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** escapeMarked(s) -> html */
export function escapeMarked(...args) { throw notImplemented('snippet.js escapeMarked'); }

/** trimSnippet(html, maxCp = 240) -> html */
export function trimSnippet(...args) { throw notImplemented('snippet.js trimSnippet'); }

/** marksOf(markedText) -> [text, [[start, end], …]] */
export function marksOf(...args) { throw notImplemented('snippet.js marksOf'); }

/** makeReason(row, cq, shared) -> Reason|null */
export function makeReason(...args) { throw notImplemented('snippet.js makeReason'); }

/** moreReasons(row, shared) -> number */
export function moreReasons(...args) { throw notImplemented('snippet.js moreReasons'); }
