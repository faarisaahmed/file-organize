// Date periods for date: filters and natural phrases (docs/SPEC.md §8.1). Owner: P01.
// Port of mac/sift/core/dates.py (vectors: tests/vectors/dates.json). Local time of the process / page
// (tests set TZ=Europe/Lisbon). Periods are [start, end) unix seconds.
import { PY_WS, pyStrip, cps, pyIntDigits } from './identifiers.js';

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december'];
/** month name / abbreviation (C locale, like Python's calendar module) -> 1..12 */
export const MONTHS = Object.freeze(Object.fromEntries([
  ...MONTH_NAMES.map((m, i) => [m, i + 1]),
  ...MONTH_NAMES.map((m, i) => [m.slice(0, 3), i + 1]),
  ['sept', 9],
]));

// A local wall-clock day: {y, m (1-12), d}. All values here are local midnights.
const ymdOf = (date) => ({ y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() });
const ts = (x) => new Date(x.y, x.m - 1, x.d).getTime() / 1000;

function local(t) {
  return new Date(t * 1000);
}

function make(y, m, d) {
  // dt.datetime(y, m, d): raises ValueError on an invalid date
  if (!(m >= 1 && m <= 12)) throw new RangeError('month');
  const dim = new Date(y, m, 0).getDate();
  if (!(d >= 1 && d <= dim)) throw new RangeError('day');
  return { y, m, d };
}

function addMonths(x, k) {
  const t = x.y * 12 + (x.m - 1) + k;
  const y = Math.floor(t / 12);
  return { y, m: t - y * 12 + 1, d: 1 };
}

function days(x, n) {
  const dd = new Date(x.y, x.m - 1, x.d + n);
  return ymdOf(dd);
}

const weekday = (x) => (new Date(x.y, x.m - 1, x.d).getDay() + 6) % 7; // Monday = 0

const DIGITS = '\\p{Nd}';
const RX_NUMERIC = new RegExp(`^(${DIGITS}{4})(?:[-/.](${DIGITS}{1,2}))?(?:[-/.](${DIGITS}{1,2}))?$`, 'u');
const RX_REL = /^(this|last|past)-?(week|month|year)$/;
const RX_N = new RegExp(`^(?:(?:last|past)-)?(${DIGITS}{1,4})-?(d|day|days|w|week|weeks|m|mo|month|months|y|year|years)$`, 'u');
const RX_MONTH_YEAR = new RegExp(`^([a-z]{3,9})-(${DIGITS}{4})$`, 'u');
const RX_SEP = new RegExp(`(?:${PY_WS}|_)+`, 'g');

/** '2023' | '2023-05' | '2023-05-17' | today | yesterday | this/last/past week|month|year | 7d 2w 3m 1y |
 * last-30-days | march-2024 | mar-2024 -> [start, end) or null. Never throws. */
export function parsePeriod(s, now) {
  let r;
  try {
    r = parse(s, now);
  } catch {
    return null;
  }
  return r == null ? null : [ts(r[0]), ts(r[1])];
}

function parse(s, now) {
  s = pyStrip(s ?? '').toLowerCase().replace(RX_SEP, '-');
  if (!s || cps(s).length > 40) return null;
  const today = ymdOf(local(now));
  let m = s.match(RX_NUMERIC);
  if (m) {
    const y = pyIntDigits(m[1]);
    if (!(y >= 1900 && y <= 2200)) return null;
    if (m[3] !== undefined) {
      const a = make(y, pyIntDigits(m[2]), pyIntDigits(m[3]));
      return [a, days(a, 1)];
    }
    if (m[2] !== undefined) {
      const a = make(y, pyIntDigits(m[2]), 1);
      return [a, addMonths(a, 1)];
    }
    return [{ y, m: 1, d: 1 }, { y: y + 1, m: 1, d: 1 }];
  }
  if (s === 'today') return [today, days(today, 1)];
  if (s === 'yesterday') return [days(today, -1), today];
  m = s.match(RX_REL);
  if (m) {
    const [, which, unit] = m;
    if (unit === 'week') {                       // ISO weeks, Monday start
      const a = days(today, -weekday(today));
      if (which === 'this') return [a, days(a, 7)];
      if (which === 'last') return [days(a, -7), a];
      return [days(today, -7), days(today, 1)];
    }
    if (unit === 'month') {
      const a = { y: today.y, m: today.m, d: 1 };
      if (which === 'this') return [a, addMonths(a, 1)];
      if (which === 'last') return [addMonths(a, -1), a];
      return [days(today, -30), days(today, 1)];
    }
    const a = { y: today.y, m: 1, d: 1 };
    if (which === 'this') return [a, { y: a.y + 1, m: 1, d: 1 }];
    if (which === 'last') return [{ y: a.y - 1, m: 1, d: 1 }, a];
    return [days(today, -365), days(today, 1)];
  }
  m = s.match(RX_N);
  if (m) {
    const k = pyIntDigits(m[1]);
    const u = m[2][0];
    if (k === 0) return null;
    const n = k * { d: 1, w: 7, m: 30, y: 365 }[u];
    if (n > 365 * 300) return null;
    const a = days(today, -n);
    if (a.y < 1) throw new RangeError('year');   // Python: OverflowError below datetime.min
    return [a, days(today, 1)];
  }
  m = s.match(RX_MONTH_YEAR);
  if (m && Object.hasOwn(MONTHS, m[1])) {
    const y = pyIntDigits(m[2]);
    if (!(y >= 1900 && y <= 2200)) return null;
    const a = { y, m: MONTHS[m[1]], d: 1 };
    return [a, addMonths(a, 1)];
  }
  return null;
}

/** 'today' | 'week' | 'month' | 'year' | 'older' (first that contains t; future dates count as today). */
export function bucket(t, now) {
  const b = bucketStarts(now);
  if (t >= b.today) return 'today';
  if (t >= b.week) return 'week';
  if (t >= b.month) return 'month';
  if (t >= b.year) return 'year';
  return 'older';
}

/** Start of today / this week / this month / this year (for SQL CASE in facets). */
export function bucketStarts(now) {
  const today = ymdOf(local(now));
  return {
    today: ts(today), week: ts(days(today, -weekday(today))),
    month: ts({ y: today.y, m: today.m, d: 1 }), year: ts({ y: today.y, m: 1, d: 1 }),
  };
}

/** 'YYYY-MM-DD' of t in local time. */
export function ymd(t) {
  const d = local(t);
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
