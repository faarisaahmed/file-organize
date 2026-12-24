"""Settings validation, the event bus, RPC dispatch and capabilities (docs/SPEC.md §6, §9; §14.1 P00)."""
from __future__ import annotations

import json
import threading

import pytest

from sift import capabilities, events, settings
from sift.errors import SiftError
from sift.server import dispatch

ROOT = __import__("pathlib").Path(__file__).resolve().parents[3]


def contract_list(name: str) -> list[str]:
    """Read an exported string array from site/app/engine/contract.js (JS is the published contract)."""
    import re
    src = (ROOT / "site/app/engine/contract.js").read_text()
    m = re.search(rf"export const {name} = Object\.freeze\(\[(.*?)\]\)", src, re.S)
    assert m, name
    return re.findall(r"'([^']+)'", m.group(1))


def test_settings_defaults_and_validation(data_dir):
    s = settings.Settings()
    assert s.get("ui.sort") in ("relevance", "newest")
    with pytest.raises(SiftError):
        settings.validate({"nope.key": 1})
    with pytest.raises(SiftError):
        settings.validate({"history.keepDays": "ninety"})
    with pytest.raises(SiftError):
        settings.validate({"ui.sort": "sideways"})
    with pytest.raises(SiftError):
        settings.validate("not a dict")
    assert settings.validate({"history.keepDays": 30}) == {"history.keepDays": 30}


def test_settings_persistence_split(data_dir):
    stored = {}
    s = settings.Settings()
    s.attach_db({}, lambda patch: stored.update(patch))
    s.update({"ui.sort": "newest", "log.level": "debug"})
    assert stored.get("ui.sort") == "newest"
    s2 = settings.Settings()                                 # boot keys are also kept in settings.json
    assert s2.boot("log.level") == "debug"
    assert s.all()["ui.sort"] == "newest"


def test_settings_keys_match_contract():
    assert set(settings.DEFAULTS) == set(contract_list("SETTINGS_KEYS"))


def test_capability_flags_match_contract():
    assert list(capabilities.CAPABILITY_FLAGS) == contract_list("CAPABILITY_FLAGS")
    caps = capabilities.compute(None)
    assert set(caps) == set(capabilities.CAPABILITY_FLAGS) and all(isinstance(v, bool) for v in caps.values())


def test_event_types_match_contract():
    assert set(events.EVENT_TYPES) == set(contract_list("EVENTS"))


def test_bus_drops_oldest_queue_event_first():
    bus = events.EventBus()
    sub = bus.subscribe(maxsize=3)
    bus.publish("library", {"n": 1})
    for i in range(5):
        bus.publish("queue", {"i": i})
    got = []
    while sub.pending():
        got.append(sub.get(0))
    assert ("library", {"n": 1}) in got
    assert len(got) == 3
    assert got[-1] == ("queue", {"i": 4})
    sub.close()
    assert bus.subscriber_count() == 0


def test_bus_thread_safety():
    bus = events.EventBus()
    sub = bus.subscribe(maxsize=10000)
    ts = [threading.Thread(target=lambda: [bus.publish("library", i) for i in range(500)]) for _ in range(4)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert sub.pending() == 2000


def test_dispatch_discovers_system_methods():
    h = dispatch.discover("sift.rpc")
    assert {"engineInfo", "status", "dismissNotice"} <= set(h)


def test_dispatch_duplicate_detection(tmp_path, monkeypatch):
    pkg = tmp_path / "duprpc"
    pkg.mkdir()
    (pkg / "__init__.py").write_text("")
    (pkg / "a.py").write_text("def x(ctx):\n    return 1\nMETHODS = {'x': x}\n")
    (pkg / "b.py").write_text("def x(ctx):\n    return 2\nMETHODS = {'x': x}\n")
    monkeypatch.syspath_prepend(str(tmp_path))
    with pytest.raises(Exception) as ei:
        dispatch.discover("duprpc")
    assert "duplicate" in str(ei.value) and "'x'" in str(ei.value)


def test_dispatch_call_errors():
    class S:
        handlers = None
    h = {"echo": lambda ctx, a, b=2: [a, b]}
    assert dispatch.call(S(), "echo", [1], h) == [1, 2]
    with pytest.raises(SiftError) as ei:
        dispatch.call(S(), "echo", [1, 2, 3], h)
    assert ei.value.code == "E_BAD_REQUEST"
    with pytest.raises(SiftError) as ei:
        dispatch.call(S(), "missing", [], h)
    assert ei.value.code == "E_NOT_FOUND"


def test_handlers_cover_rpc_methods_once_all_packages_land():
    h = set(dispatch.discover("sift.rpc"))
    want = set(contract_list("RPC_METHODS")) - set(contract_list("MAC_UNSUPPORTED"))
    if not want <= h:
        pytest.skip(f"stubs remain: {len(want - h)} methods not implemented yet (wave 1)")
    assert h == want


def test_rpc_method_list_is_complete():
    names = contract_list("RPC_METHODS")
    assert len(names) == len(set(names)) == 65
