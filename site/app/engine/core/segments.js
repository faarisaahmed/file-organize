// locating hits (mac/sift/core/segments.py); re-exports cp.js
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** locate(markedFullText, col, segs, kind) -> [{charStart, t?, page?, line?, box?, symbol?}] */
export function locate(...args) { throw notImplemented('segments.js locate'); }

/** markerOffsets(marked) -> [[cpOffset, token], …] */
export function markerOffsets(...args) { throw notImplemented('segments.js markerOffsets'); }
export { cpLength, cpSlice, utf16ToCp, cpToUtf16 } from './cp.js';
