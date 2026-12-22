"""Date periods for date: filters and natural phrases (docs/SPEC.md §8.1). Local time of the process
(tests set TZ=Europe/Lisbon). Periods are [start, end) unix seconds."""
from __future__ import annotations

import calendar
import datetime as dt
import re
import sys

MONTHS = {m.lower(): i for i, m in enumerate(calendar.month_name) if m}
MONTHS.update({m.lower(): i for i, m in enumerate(calendar.month_abbr) if m})
MONTHS["sept"] = 9
WEEKDAYS = {d.lower(): i for i, d in enumerate(calendar.day_name)}                    # monday = 0
SEASONS = {"spring": 3, "summer": 6, "autumn": 9, "fall": 9, "winter": 12}            # first month; three months long
_AGO = re.compile(r"([0-9]{1,4})-(day|week|month|year)s?-ago")


def _local(ts: float) -> dt.datetime:
    return dt.datetime.fromtimestamp(ts)


def _sod(d: dt.datetime) -> dt.datetime:
    return d.replace(hour=0, minute=0, second=0, microsecond=0)


def _add_months(d: dt.datetime, k: int) -> dt.datetime:
    y, m = divmod(d.year * 12 + (d.month - 1) + k, 12)
    return d.replace(year=y, month=m + 1, day=1)


def _days(d: dt.datetime, n: int) -> dt.datetime:
    """Calendar-day arithmetic on local wall time (same as JS new Date(y, m, d + n))."""
    base = dt.date(d.year, d.month, d.day) + dt.timedelta(days=n)
    return d.replace(year=base.year, month=base.month, day=base.day)


def _ts(d: dt.datetime) -> float:
    return float(d.timestamp())


if sys.platform == "win32":
    from sift.win.localtime import fromtimestamp as _local, timestamp as _ts  # noqa: F811


def parse_period(s: str, now: float) -> list[float] | None:
    """'2023' | '2023-05' | '2023-05-17' | today | yesterday | this/last/past week|month|year | 7d 2w 3m 1y |
    last-30-days | march-2024 | mar-2024 | march (the most recent one) | summer-2023 | this/last-summer |
    3-days-ago | monday (the most recent one, today included) | last-monday | this-morning
    -> [start, end) or None. Never raises."""
    try:
        r = _parse(s, now)
    except (ValueError, OverflowError, OSError):
        return None
    return None if r is None else [_ts(r[0]), _ts(r[1])]


def _parse(s: str, now: float):
    s = re.sub(r"[\s_]+", "-", (s or "").strip().lower())
    if not s or len(s) > 40:
        return None
    n = _local(now)
    today = _sod(n)
    m = re.fullmatch(r"(\d{4})(?:[-/.](\d{1,2}))?(?:[-/.](\d{1,2}))?", s)
    if m:
        y, mo, d = int(m.group(1)), m.group(2), m.group(3)
        if not 1900 <= y <= 2200:
            return None
        if d:
            a = dt.datetime(y, int(mo), int(d))
            return a, _days(a, 1)
        if mo:
            a = dt.datetime(y, int(mo), 1)
            return a, _add_months(a, 1)
        return dt.datetime(y, 1, 1), dt.datetime(y + 1, 1, 1)
    if s == "today":
        return today, _days(today, 1)
    if s == "yesterday":
        return _days(today, -1), today
    m = re.fullmatch(r"(this|last|past)-?(week|month|year)", s)
    if m:
        which, unit = m.groups()
        if unit == "week":                        # ISO weeks, Monday start
            a = _days(today, -today.weekday())
            if which == "this":
                return a, _days(a, 7)
            if which == "last":
                return _days(a, -7), a
            return _days(today, -7), _days(today, 1)
        if unit == "month":
            a = today.replace(day=1)
            if which == "this":
                return a, _add_months(a, 1)
            if which == "last":
                return _add_months(a, -1), a
            return _days(today, -30), _days(today, 1)
        a = today.replace(month=1, day=1)
        if which == "this":
            return a, a.replace(year=a.year + 1)
        if which == "last":
            return a.replace(year=a.year - 1), a
        return _days(today, -365), _days(today, 1)
    m = re.fullmatch(r"(?:(?:last|past)-)?(\d{1,4})-?(d|day|days|w|week|weeks|m|mo|month|months|y|year|years)", s)
    if m:
        k, u = int(m.group(1)), m.group(2)[0]
        if k == 0:
            return None
        days = k * {"d": 1, "w": 7, "m": 30, "y": 365}[u]
        if days > 365 * 300:
            return None
        return _days(today, -days), _days(today, 1)
    m = re.fullmatch(r"([a-z]{3,9})-(\d{4})", s)
    if m and m.group(1) in MONTHS:
        y = int(m.group(2))
        if not 1900 <= y <= 2200:
            return None
        a = dt.datetime(y, MONTHS[m.group(1)], 1)
        return a, _add_months(a, 1)
    return _parse_words(s, today)


def _parse_words(s: str, today: dt.datetime):
    """The v2 periods of natural phrases (docs/V2-PLAN.md W3-QUERY)."""
    if s == "this-morning":
        return today, today.replace(hour=12)
    if s in MONTHS:
        a = today.replace(year=today.year if MONTHS[s] <= today.month else today.year - 1, month=MONTHS[s], day=1)
        return a, _add_months(a, 1)
    m = re.fullmatch(r"([a-z]{4,6})-([0-9]{4})", s)
    if m and m.group(1) in SEASONS:                  # winter-2023 = December 2023 to February 2024
        y = int(m.group(2))
        if not 1900 <= y <= 2200:
            return None
        a = dt.datetime(y, SEASONS[m.group(1)], 1)
        return a, _add_months(a, 3)
    m = re.fullmatch(r"(this|last)-([a-z]{4,6})", s)
    if m and m.group(2) in SEASONS:                  # this = the latest that has begun, last = the latest that is over
        start = SEASONS[m.group(2)]
        a = today.replace(year=today.year if start <= today.month else today.year - 1, month=start, day=1)
        if m.group(1) == "last" and _add_months(a, 3) > today:
            a = a.replace(year=a.year - 1)
        return a, _add_months(a, 3)
    m = re.fullmatch(r"(last-)?([a-z]{6,9})", s)
    if m and m.group(2) in WEEKDAYS:
        back = (today.weekday() - WEEKDAYS[m.group(2)]) % 7
        if m.group(1) and back == 0:
            back = 7
        a = _days(today, -back)
        return a, _days(a, 1)
    m = _AGO.fullmatch(s)
    if m:                                            # that day, that week, that month or that year
        k, u = int(m.group(1)), m.group(2)
        if k == 0 or k * {"day": 1, "week": 7, "month": 31, "year": 366}[u] > 36600:
            return None
        if u == "day":
            a = _days(today, -k)
            return a, _days(a, 1)
        if u == "week":
            a = _days(today, -today.weekday() - 7 * k)
            return a, _days(a, 7)
        if u == "month":
            a = _add_months(today, -k)
            return a, _add_months(a, 1)
        a = today.replace(year=today.year - k, month=1, day=1)
        return a, a.replace(year=a.year + 1)
    return None


def bucket(ts: float, now: float) -> str:
    """'today' | 'week' | 'month' | 'year' | 'older' (first that contains ts; future dates count as today)."""
    n = _local(now)
    today = _sod(n)
    if ts >= _ts(today):
        return "today"
    if ts >= _ts(_days(today, -today.weekday())):
        return "week"
    if ts >= _ts(today.replace(day=1)):
        return "month"
    if ts >= _ts(today.replace(month=1, day=1)):
        return "year"
    return "older"


def bucket_starts(now: float) -> dict[str, float]:
    """Start of today / this week / this month / this year (for SQL CASE in facets)."""
    today = _sod(_local(now))
    return {"today": _ts(today), "week": _ts(_days(today, -today.weekday())),
            "month": _ts(today.replace(day=1)), "year": _ts(today.replace(month=1, day=1))}


def ymd(ts: float) -> str:
    d = _local(ts)
    return f"{d.year:04d}-{d.month:02d}-{d.day:02d}"
