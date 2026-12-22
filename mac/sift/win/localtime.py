"""Local time for every year: Windows' C library knows none before 1970 and applies today's summer time rules to all years."""
from __future__ import annotations

import datetime as dt
from functools import lru_cache
from typing import Optional

from sift.win import places


@lru_cache(maxsize=1)
def zone() -> Optional[dt.tzinfo]:
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo(places.timezone() or "")
    except Exception:  # noqa: BLE001 - a zone without a name: the C library then
        return None


def fromtimestamp(ts: float) -> dt.datetime:
    z = zone()
    if z is None:
        return dt.datetime.fromtimestamp(ts)
    return (dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc) + dt.timedelta(seconds=ts)).astimezone(z).replace(tzinfo=None)


def timestamp(d: dt.datetime) -> float:
    z = zone()
    return float((d if z is None or d.tzinfo else d.replace(tzinfo=z)).timestamp())
