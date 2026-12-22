"""Power, thermal and disk policy (docs/SPEC.md §7.5, decision 29). Owner: P02.

On battery the engine THROTTLES (vision one worker at background QoS, speech and video one at a time). Heavy lanes
(vision, speech, video) PAUSE only in Low Power Mode ('lowpower'), below 20% battery while discharging ('battery'),
at serious/critical thermal state ('thermal'), or on battery when `reading.pauseOnBattery` is on ('battery').
All lanes pause when free disk space is below 5 GB ('disk'). Scan, meta and text never pause for power.

`read_power()` gathers the facts (`pmset -g batt` every 60 s, NSProcessInfo for Low Power Mode and thermal
state, `shutil.disk_usage` for the data volume); `decide()` is the pure policy (unit-tested with mocked facts).
"""
from __future__ import annotations

import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from typing import Callable, Optional

from sift import constants

HEAVY_LANES = ("vision", "speech", "video")
_PCT = re.compile(r"(\d{1,3})%")


@dataclass
class PowerFacts:
    on_battery: bool = False
    percent: Optional[int] = None
    discharging: bool = False
    low_power: bool = False
    thermal: int = 0                 # NSProcessInfoThermalState: 0 nominal, 1 fair, 2 serious, 3 critical
    free_bytes: Optional[int] = None


@dataclass
class PowerDecision:
    heavy_pause: Optional[str] = None     # 'lowpower' | 'battery' | 'thermal' | 'disk' | None
    all_pause: Optional[str] = None       # 'disk' | None
    throttled: bool = False

    def lane_paused(self, lane: str) -> Optional[str]:
        if self.all_pause:
            return self.all_pause
        if lane in HEAVY_LANES and self.heavy_pause:
            return self.heavy_pause
        return None


def parse_pmset(text: str) -> tuple[bool, Optional[int], bool]:
    """`pmset -g batt` -> (on_battery, percent, discharging). Desktops without a battery -> (False, None, False)."""
    low = text.lower()
    on_battery = "'battery power'" in low
    m = _PCT.search(text)
    pct = int(m.group(1)) if m else None
    if "discharging" in low:
        discharging = True
    else:
        discharging = on_battery and not re.search(r"\b(charging|charged|ac attached|finishing charge)\b", low)
    return on_battery, pct, bool(discharging)


def _run_pmset() -> str:
    try:
        r = subprocess.run(["/usr/bin/pmset", "-g", "batt"], capture_output=True, text=True, timeout=10,
                           stdin=subprocess.DEVNULL)
        return r.stdout or ""
    except (OSError, subprocess.SubprocessError):
        return ""


def _process_info() -> tuple[bool, int]:
    try:
        from Foundation import NSProcessInfo  # type: ignore
        pi = NSProcessInfo.processInfo()
        low = bool(pi.isLowPowerModeEnabled()) if hasattr(pi, "isLowPowerModeEnabled") else False
        thermal = int(pi.thermalState()) if hasattr(pi, "thermalState") else 0
        return low, thermal
    except Exception:  # noqa: BLE001 - no pyobjc (CI) or macOS without the API
        return False, 0


def _free_bytes(path: str) -> Optional[int]:
    try:
        return int(shutil.disk_usage(path).free)
    except OSError:
        return None


def read_power(data_path: str, *, pmset: Callable[[], str] = _run_pmset,
               process_info: Callable[[], tuple[bool, int]] = _process_info,
               free_bytes: Callable[[str], Optional[int]] = _free_bytes) -> PowerFacts:
    if sys.platform == "win32" and pmset is _run_pmset:
        from sift.win import power as win_power
        return PowerFacts(free_bytes=free_bytes(data_path), **win_power.facts())
    on_batt, pct, dis = parse_pmset(pmset())
    low, thermal = process_info()
    return PowerFacts(on_battery=on_batt, percent=pct, discharging=dis, low_power=low, thermal=thermal,
                      free_bytes=free_bytes(data_path))


def decide(f: PowerFacts, pause_on_battery: bool = False, *, below_percent: Optional[int] = None,
           min_free: Optional[int] = None) -> PowerDecision:
    below = int(below_percent if below_percent is not None else constants.get("mac.battery.pauseBelowPercent", 20))
    min_free = int(min_free if min_free is not None else constants.get("mac.minFreeBytes", 5_000_000_000))
    d = PowerDecision(throttled=f.on_battery)
    if f.free_bytes is not None and f.free_bytes < min_free:
        d.all_pause = "disk"
        d.heavy_pause = "disk"
        return d
    if f.low_power:
        d.heavy_pause = "lowpower"
    elif f.thermal >= 2:
        d.heavy_pause = "thermal"
    elif f.on_battery and f.discharging and f.percent is not None and f.percent < below:
        d.heavy_pause = "battery"
    elif f.on_battery and pause_on_battery:
        d.heavy_pause = "battery"
    return d
