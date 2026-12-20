// file-name helpers (mac/sift/core/naming.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** nameKey(name) -> string */
export function nameKey(...args) { throw notImplemented('naming.js nameKey'); }

/** sanitize(name) -> string */
export function sanitize(...args) { throw notImplemented('naming.js sanitize'); }

/** suggestName(file, smartTitle, tz) -> string|null */
export function suggestName(...args) { throw notImplemented('naming.js suggestName'); }

/** resolveConflict(name, takenKeys:Set) -> string */
export function resolveConflict(...args) { throw notImplemented('naming.js resolveConflict'); }

/** expandTemplate(tpl, file, tz) -> string */
export function expandTemplate(...args) { throw notImplemented('naming.js expandTemplate'); }
