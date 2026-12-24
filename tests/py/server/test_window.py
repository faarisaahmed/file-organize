"""shell/window.py without a window (docs/V2-PLAN.md §8, W3-MAC): the minimum size, when real window material is asked for
and what apply_vibrancy does to the native view. The page side of it is tests/web/ui/v2-mac-caps.spec.mjs; the real window
is tests/e2e/test_mac_window.py (CI)."""
from __future__ import annotations

import sys
from types import SimpleNamespace

import pytest

from sift.shell import window as W

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="Mac window")


class Event(list):
    def __iadd__(self, fn):
        self.append(fn)
        return self


class Settings(dict):
    def update(self, patch):
        super().update(patch)


def _run_window(monkeypatch, geo, vibrancy):
    """run_window with a stand-in for pywebview; returns (create_window's arguments, the window)."""
    made = {}
    win = SimpleNamespace(events=SimpleNamespace(before_show=Event(), closing=Event(), shown=None))

    def create_window(title, url, **kw):
        made.update(kw, title=title, url=url)
        return win

    fake = SimpleNamespace(create_window=create_window, start=lambda fn, **kw: made.update(start=kw))
    monkeypatch.setitem(sys.modules, "webview", fake)
    monkeypatch.setitem(sys.modules, "webview.dom", SimpleNamespace(_dnd_state={"num_listeners": 0, "paths": []}))
    monkeypatch.setattr(W, "vibrancy_supported", lambda: vibrancy)
    monkeypatch.setattr(W, "_install_reopen", lambda fn: None)
    monkeypatch.setattr(W.native, "set_window", lambda w: None)
    from sift.shell import signals
    monkeypatch.setattr(signals, "install", lambda *a, **kw: None)
    W.run_window("http://127.0.0.1:1/", SimpleNamespace(settings=Settings({"ui.window": geo})))
    return made, win


@pytest.mark.parametrize("geo,size", [(None, (1200, 800)), ({"w": 200, "h": 100}, (760, 480)), ({"w": 900, "h": 700}, (900, 700))])
def test_window_is_never_smaller_than_the_drawer_layout(monkeypatch, geo, size):
    made, _ = _run_window(monkeypatch, geo, False)
    assert made["min_size"] == W.MIN_SIZE == (760, 480)
    assert (made["width"], made["height"]) == size
    assert made["start"]["private_mode"] is True and made["start"]["debug"] is False


def test_vibrancy_is_asked_for_only_where_it_is_supported(monkeypatch):
    monkeypatch.delenv("SIFT_DEV", raising=False)
    done = []
    monkeypatch.setattr(W, "allow_fullscreen", lambda w: done.append("fullscreen") or False)
    monkeypatch.setattr(W, "apply_vibrancy", lambda w: done.append("vibrancy") or False)
    made, win = _run_window(monkeypatch, None, False)
    assert made["vibrancy"] is False
    assert [f() for f in win.events.before_show] == [None] and done == ["fullscreen"]
    done.clear()
    made, win = _run_window(monkeypatch, None, True)
    assert made["vibrancy"] is True
    assert [f() for f in win.events.before_show] == [None, None]      # a False can mean "cancel" to pywebview
    assert done == ["fullscreen", "vibrancy"]


def test_fullscreen_for_videos_is_switched_on_where_macos_has_it(monkeypatch):
    for has in (True, False):
        calls = []
        prefs = SimpleNamespace(respondsToSelector_=lambda s: has and s == "setElementFullscreenEnabled:",
                                setElementFullscreenEnabled_=calls.append)
        view = SimpleNamespace(configuration=lambda: SimpleNamespace(preferences=lambda: prefs))
        monkeypatch.setitem(sys.modules, "webview.platforms.cocoa",
                            SimpleNamespace(BrowserView=SimpleNamespace(instances={"m": SimpleNamespace(webview=view)})))
        W.allow_fullscreen(SimpleNamespace(uid="m"))
        assert calls == ([True] if has else [])
    W.allow_fullscreen(SimpleNamespace(uid="gone"))                    # never keeps the window from opening


@pytest.mark.parametrize("version,ok", [("12.7.6", False), ("13.0", True), ("26.1", True), ("", False)])
def test_vibrancy_needs_macos_13(monkeypatch, version, ok):
    monkeypatch.setattr(W.platform, "mac_ver", lambda: (version, ("", "", ""), ""))
    assert W.vibrancy_supported() is ok


class Native:
    """Records the calls apply_vibrancy makes on the web view, the effect view and the window."""

    def __init__(self, calls, name, effect=False, subviews=()):
        self._calls, self._name, self._effect, self._subviews = calls, name, effect, subviews

    def subviews(self):
        return self._subviews

    def isKindOfClass_(self, cls):
        return self._effect

    def configuration(self):
        return self

    userContentController = configuration

    def __getattr__(self, method):
        if method.startswith("_"):
            raise AttributeError(method)
        return lambda *a: self._calls.append((self._name, method, a))


def _view(monkeypatch, effect=True):
    calls = []
    subviews = [Native(calls, "other")] + ([Native(calls, "effect", effect=True)] if effect else [])
    view = Native(calls, "view", subviews=subviews)
    monkeypatch.setitem(sys.modules, "webview.platforms.cocoa", SimpleNamespace(
        BrowserView=SimpleNamespace(instances={"master": SimpleNamespace(webview=view)})))
    return calls, SimpleNamespace(uid="master", native=Native(calls, "window"))


def test_apply_vibrancy_gives_the_window_the_sidebar_material(monkeypatch):
    import AppKit
    calls, win = _view(monkeypatch)
    assert W.apply_vibrancy(win) is True
    assert ("effect", "setMaterial_", (AppKit.NSVisualEffectMaterialSidebar,)) in calls
    assert ("view", "setValue_forKey_", (False, "drawsBackground")) in calls
    assert ("window", "setBackgroundColor_", (AppKit.NSColor.windowBackgroundColor(),)) in calls
    assert not [c for c in calls if c[1] == "setOpaque_"]        # no hole in the window: the desktop never shows bare
    name, method, (script,) = calls[-1]                          # last: no class on the page unless the rest worked
    assert (name, method) == ("view", "addUserScript_")
    assert script.injectionTime() == 0 and script.isForMainFrameOnly()
    assert "classList.add('mac-vibrancy')" in script.source() and "min-width:1000px" in script.source()


def test_without_the_effect_view_the_page_keeps_its_own_look(monkeypatch):
    calls, win = _view(monkeypatch, effect=False)
    assert W.apply_vibrancy(win) is False
    assert calls == []
