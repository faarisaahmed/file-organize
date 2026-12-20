// scan exclusions (mac/sift/core/exclusions.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** classify(relPath, isDir, rootSettings, sensitiveDefaults) -> 'skip'|'names_only'|'index' */
export function classify(...args) { throw notImplemented('exclusions.js classify'); }

/** isBundle(name) -> boolean */
export function isBundle(...args) { throw notImplemented('exclusions.js isBundle'); }

/** globMatch(glob, relPath) -> boolean */
export function globMatch(...args) { throw notImplemented('exclusions.js globMatch'); }
