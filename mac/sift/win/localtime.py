"""Local time for every year: Windows' C library knows none before 1970 and applies today's summer time rules to all years."""
from __future__ import annotations

import datetime as dt
import time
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


EPOCH = dt.datetime(1970, 1, 1)


def fromtimestamp(ts: float) -> dt.datetime:
    z = zone()
    if z is None:
        try:
            return dt.datetime.fromtimestamp(ts)
        except OSError:
            return EPOCH + dt.timedelta(seconds=ts - time.timezone)
    return (EPOCH.replace(tzinfo=dt.timezone.utc) + dt.timedelta(seconds=ts)).astimezone(z).replace(tzinfo=None)


def timestamp(d: dt.datetime) -> float:
    z = zone()
    try:
        return float((d if z is None or d.tzinfo else d.replace(tzinfo=z)).timestamp())
    except OSError:
        return (d - EPOCH).total_seconds() + time.timezone
