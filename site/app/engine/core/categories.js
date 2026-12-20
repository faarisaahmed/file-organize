// categories and tag suggestions (mac/sift/core/categories.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** computeCats(file, labels, doc, shared) -> number */
export function computeCats(...args) { throw notImplemented('categories.js computeCats'); }

/** suggestTags(file, labels, tags, dismissed, folderTags, shared) -> string[] */
export function suggestTags(...args) { throw notImplemented('categories.js suggestTags'); }

/** catNames(cats) -> string[] */
export function catNames(...args) { throw notImplemented('categories.js catNames'); }
