// date periods (mac/sift/core/dates.py)
// stub->P01: created by P00 with the exact exports of docs/SPEC.md §6.8; bodies throw E_NOT_IMPLEMENTED until P01
// ports the Python source of truth (mac/sift/core/) and passes tests/vectors/*.json.
import { notImplemented } from '../contract.js';

/** parsePeriod(s, now) -> [start, end) | null */
export function parsePeriod(...args) { throw notImplemented('dates.js parsePeriod'); }

/** bucket(ts, now) -> 'today'|'week'|'month'|'year'|'older' */
export function bucket(...args) { throw notImplemented('dates.js bucket'); }

/** bucketStarts(now) -> {today, week, month, year} */
export function bucketStarts(...args) { throw notImplemented('dates.js bucketStarts'); }
