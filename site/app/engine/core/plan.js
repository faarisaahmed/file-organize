// SQL plans (mac/sift/core/plan.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** planCount(cq) -> [sql, params] */
export function planCount(...args) { throw notImplemented('plan.js planCount'); }

/** planPage(cq, total, opts, shared) -> [sql, params, tier] */
export function planPage(...args) { throw notImplemented('plan.js planPage'); }

/** planNames(cq, opts) -> [sql, params] | null */
export function planNames(...args) { throw notImplemented('plan.js planNames'); }

/** planSegCols(ids) -> [sql, params] */
export function planSegCols(...args) { throw notImplemented('plan.js planSegCols'); }

/** planDecorate(cq, ids, segCols, shared) -> [sql, params] */
export function planDecorate(...args) { throw notImplemented('plan.js planDecorate'); }

/** planSegments(ids, cols) -> [sql, params] */
export function planSegments(...args) { throw notImplemented('plan.js planSegments'); }

/** planFacets(cq, now, shared, kindsOnly) -> [facet, sql, params][] */
export function planFacets(...args) { throw notImplemented('plan.js planFacets'); }

/** planFiles(ids) -> [sql, params]   (SPEC-GAP addition, see plan.py) */
export function planFiles(...args) { throw notImplemented('plan.js planFiles'); }

/** planNamesHl(cq, ids) -> [sql, params] | null   (SPEC-GAP addition) */
export function planNamesHl(...args) { throw notImplemented('plan.js planNamesHl'); }

/** planTags(ids) -> [sql, params]   (SPEC-GAP addition) */
export function planTags(...args) { throw notImplemented('plan.js planTags'); }

/** planPending() -> [sql, params]   (SPEC-GAP addition) */
export function planPending(...args) { throw notImplemented('plan.js planPending'); }

/** planVocab(minLen, minDocs) -> [sql, params][]   (SPEC-GAP addition) */
export function planVocab(...args) { throw notImplemented('plan.js planVocab'); }
