// did-you-mean helpers (mac/sift/core/fuzzy.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** stemSql(terms) -> [sql, params][] */
export function stemSql(...args) { throw notImplemented('fuzzy.js stemSql'); }

/** knownSql(term) -> [sql, params] */
export function knownSql(...args) { throw notImplemented('fuzzy.js knownSql'); }

/** candidatesSql(stem, limit) -> [sql, params] | null */
export function candidatesSql(...args) { throw notImplemented('fuzzy.js candidatesSql'); }

/** pick(stem, rows) -> string|null */
export function pick(...args) { throw notImplemented('fuzzy.js pick'); }

/** surfaceSql(stem) -> [sql, params] */
export function surfaceSql(...args) { throw notImplemented('fuzzy.js surfaceSql'); }

/** surfaceOf(snippetText) -> string|null */
export function surfaceOf(...args) { throw notImplemented('fuzzy.js surfaceOf'); }

/** damerau(a, b, cap) -> number */
export function damerau(...args) { throw notImplemented('fuzzy.js damerau'); }
