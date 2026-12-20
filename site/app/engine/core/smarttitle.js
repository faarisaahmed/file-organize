// junk names and smart titles (mac/sift/core/smarttitle.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** isJunk(name) -> boolean */
export function isJunk(...args) { throw notImplemented('smarttitle.js isJunk'); }

/** smartTitle(file, doc, segments, labels, tz, shared) -> string|null */
export function smartTitle(...args) { throw notImplemented('smarttitle.js smartTitle'); }

/** mediaTitle(file, tz, forName = false) -> string|null */
export function mediaTitle(...args) { throw notImplemented('smarttitle.js mediaTitle'); }
