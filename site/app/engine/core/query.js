// parse, compileQuery and build (mac/sift/core/query_parser.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** parse(q, now, home = null, naturalDates = true, prefixLast = false, shared) -> ParsedQuery */
export function parse(...args) { throw notImplemented('query.js parse'); }

/** compileQuery(pq) -> CompiledQuery (toJSON(): {match, where, params, namesMatch, namesPrefix, warnings, chips, terms, sortHint, scope}) */
export function compileQuery(...args) { throw notImplemented('query.js compileQuery'); }

/** build(q, opts) -> CompiledQuery */
export function build(...args) { throw notImplemented('query.js build'); }

/** ftsQuote(s) -> FTS5 string literal */
export function ftsQuote(...args) { throw notImplemented('query.js ftsQuote'); }
