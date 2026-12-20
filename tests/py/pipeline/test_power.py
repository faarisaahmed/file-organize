"""Power policy (§7.5): throttle on battery; heavy lanes pause on Low Power Mode, < 20% discharging, serious
thermal state, pauseOnBattery; every lane pauses below 5 GB free (mocked pmset / NSProcessInfo / disk)."""
from __future__ import annotations

import pipeline_fakes as F
from pl_helpers import add_and_scan, drain, make_pipeline, q, write
from sift.pipeline import power as P
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)

AC = """Now drawing from 'AC Power'
 -InternalBattery-0 (id=1234567)	100%; charged; 0:00 remaining present: true
"""
AC_CHARGING = """Now drawing from 'AC Power'
 -InternalBattery-0 (id=1234567)	55%; charging; 1:10 remaining present: true
"""
BATT = """Now drawing from 'Battery Power'
 -InternalBattery-0 (id=1234567)	64%; discharging; 4:31 remaining present: true
"""
BATT_LOW = """Now drawing from 'Battery Power'
 -InternalBattery-0 (id=1234567)	15%; discharging; 0:40 remaining present: true
"""
DESKTOP = "Now drawing from 'AC Power'\n"
GB = 1_000_000_000


def facts(text, low=False, thermal=0, free=100 * GB):
    return P.read_power("/", pmset=lambda: text, process_info=lambda: (low, thermal), free_bytes=lambda p: free)


def test_parse_pmset():
    assert P.parse_pmset(AC) == (False, 100, False)
    assert P.parse_pmset(AC_CHARGING) == (False, 55, False)
    assert P.parse_pmset(BATT) == (True, 64, True)
    assert P.parse_pmset(BATT_LOW) == (True, 15, True)
    assert P.parse_pmset(DESKTOP) == (False, None, False)
    assert P.parse_pmset("") == (False, None, False)


def test_decide_matrix():
    d = P.decide(facts(AC))
    assert (d.throttled, d.heavy_pause, d.all_pause) == (False, None, None)
    d = P.decide(facts(BATT))
    assert d.throttled and d.heavy_pause is None
    assert P.decide(facts(BATT), pause_on_battery=True).heavy_pause == "battery"
    assert P.decide(facts(AC), pause_on_battery=True).heavy_pause is None
    assert P.decide(facts(BATT_LOW)).heavy_pause == "battery"
    assert P.decide(facts(AC, low=True)).heavy_pause == "lowpower"
    assert P.decide(facts(AC, thermal=1)).heavy_pause is None
    assert P.decide(facts(AC, thermal=2)).heavy_pause == "thermal"
    assert P.decide(facts(AC, thermal=3)).heavy_pause == "thermal"
    d = P.decide(facts(AC, free=4 * GB))
    assert d.all_pause == "disk" and d.lane_paused("io") == "disk" and d.lane_paused("vision") == "disk"
    d = P.decide(facts(AC, low=True))
    assert d.lane_paused("io") is None and d.lane_paused("speech") == "lowpower"


def test_read_power_real_machine_does_not_crash():
    f = P.read_power("/")
    assert isinstance(f.on_battery, bool) and f.free_bytes and f.free_bytes > 0


def _stages():
    return {"meta": F.FakeMeta(), "text": F.FakeText(), "ocr": F.FakeOcr()}


def test_scheduler_heavy_pause_keeps_io_running(pstate, lib):
    write(lib / "a.txt", "text file")
    write(lib / "b.png", b"png-bytes")
    sched, roots = make_pipeline(pstate, _stages())
    add_and_scan(roots, lib)
    sched.apply_power(facts(AC, low=True))
    drain(sched)
    rows = {(r["stage"]): r["state"] for r in q(pstate, "SELECT stage, state FROM tasks")
            if r["stage"] in ("text", "ocr")}
    assert rows == {"text": 2, "ocr": 0}
    st = sched.status()
    assert st["paused"] and st["pauseReason"] == "lowpower"
    sched.apply_power(facts(AC))
    drain(sched)
    assert {r["state"] for r in q(pstate, "SELECT state FROM tasks")} == {2}
    assert not sched.status()["paused"]


def test_scheduler_disk_pause_stops_everything(pstate, lib):
    write(lib / "a.txt", "text file")
    sched, roots = make_pipeline(pstate, _stages())
    add_and_scan(roots, lib)
    sched.apply_power(facts(AC, free=1 * GB))
    assert drain(sched) == 0
    assert sched.status()["pauseReason"] == "disk"
    sched.apply_power(facts(AC))
    assert drain(sched) > 0


def test_scheduler_throttles_on_battery(pstate, lib):
    sched, roots = make_pipeline(pstate, _stages())
    reniced = []

    class W:
        def renice(self, v):
            reniced.append(v)

        def kill(self):
            pass
    sched.lanes["vision"].worker = W()
    sched.apply_power(facts(BATT))
    assert sched.status()["throttled"] is True
    assert reniced == [15]
    sched.apply_power(facts(AC))
    assert sched.status()["throttled"] is False
    assert sched.lanes["vision"].restart_worker is True


def test_pause_on_battery_setting(pstate, lib):
    sched, roots = make_pipeline(pstate, _stages())
    pstate.settings.update({"reading.pauseOnBattery": True})
    sched.apply_power(facts(BATT))
    assert sched.status()["pauseReason"] == "battery"
    assert sched.lane_pause_reason("io") is None
