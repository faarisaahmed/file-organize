"""Battery facts for sift.pipeline.power (GetSystemPowerStatus). Windows has no simple thermal state: 0."""
from __future__ import annotations

import ctypes


class _Status(ctypes.Structure):
    _fields_ = [("ACLineStatus", ctypes.c_ubyte), ("BatteryFlag", ctypes.c_ubyte), ("BatteryLifePercent", ctypes.c_ubyte),
                ("SystemStatusFlag", ctypes.c_ubyte), ("BatteryLifeTime", ctypes.c_uint32),
                ("BatteryFullLifeTime", ctypes.c_uint32)]


def facts() -> dict:
    """{on_battery, percent, discharging, low_power}: low_power = Windows' battery saver."""
    s = _Status()
    if not ctypes.WinDLL("kernel32").GetSystemPowerStatus(ctypes.byref(s)):
        return {"on_battery": False, "percent": None, "discharging": False, "low_power": False}
    battery = not s.BatteryFlag & 128 and s.BatteryFlag != 255
    on = battery and s.ACLineStatus == 0
    return {"on_battery": on, "percent": s.BatteryLifePercent if battery and s.BatteryLifePercent <= 100 else None,
            "discharging": on, "low_power": s.SystemStatusFlag == 1}
