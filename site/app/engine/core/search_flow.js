// search orchestration over a synchronous db adapter (mac/sift/core/search_flow.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** runSearch(db, q, opts, now, shared) -> SearchResult */
export function runSearch(...args) { throw notImplemented('search_flow.js runSearch'); }

/** runFacets(db, q, now, shared, opts) -> Facets */
export function runFacets(...args) { throw notImplemented('search_flow.js runFacets'); }

/** runHome(db, now, shared, settings) -> Home */
export function runHome(...args) { throw notImplemented('search_flow.js runHome'); }

/** runMatches(db, id, q, limit, now, shared) -> Match[] */
export function runMatches(...args) { throw notImplemented('search_flow.js runMatches'); }

/** runGetText(db, id, col, offset, limit, q, now, shared) -> TextSlice */
export function runGetText(...args) { throw notImplemented('search_flow.js runGetText'); }
