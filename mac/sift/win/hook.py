"""Import hook (Windows only): how the shared engine runs unchanged on Windows (docs/WINDOWS-APP.md §1).

- `TWINS`: importing the Mac-only module on the left gives the Windows module on the right. Both have the same functions.
- Every other `sift.*` module that did `import os` gets `sift.win.wos` in its place: the same names, but paths in Sift's own
  form ('/C:/Users/me/a.txt'), long paths, read sharing and so on. Modules in `sift.win` keep the real `os`.
"""
from __future__ import annotations

import importlib
import importlib.abc
import importlib.machinery
import os as _real_os
import sys
from typing import Any, Optional

TWINS = {
    "sift.shell.native": "sift.win.native",
    "sift.shell.openwith": "sift.win.openwith",
    "sift.shell.single_instance": "sift.win.single_instance",
    "sift.shell.window": "sift.win.window",
    "sift.media.vision": "sift.win.vision",
    "sift.formats.textutil": "sift.win.textutil",
    "sift.stages.labels": "sift.win.labels",
    "sift.pipeline.sandbox_exec": "sift.win.sandbox",
}


class _TwinLoader(importlib.abc.Loader):
    def __init__(self, target: str) -> None:
        self.target = target

    def create_module(self, spec: Any) -> None:
        return None

    def exec_module(self, module: Any) -> None:
        sys.modules[module.__name__] = importlib.import_module(self.target)


class _OsLoader(importlib.abc.Loader):
    """The module's own loader; afterwards the module's `os` is sift.win.wos."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner

    def __getattr__(self, name: str) -> Any:            # get_source, get_data, is_package ... (tracebacks, inspect)
        return getattr(self._inner, name)

    def create_module(self, spec: Any) -> Any:
        return self._inner.create_module(spec)

    def exec_module(self, module: Any) -> None:
        from sift.win import wos
        self._inner.exec_module(module)
        if module.__dict__.get("os") is _real_os:
            module.__dict__["os"] = wos


class _Finder(importlib.abc.MetaPathFinder):
    def find_spec(self, name: str, path: Any = None, target: Any = None) -> Optional[Any]:
        if not name.startswith("sift.") or name == "sift.win" or name.startswith("sift.win."):
            return None
        twin = TWINS.get(name)
        if twin is not None:
            return importlib.machinery.ModuleSpec(name, _TwinLoader(twin))
        for f in sys.meta_path:
            if f is self or not hasattr(f, "find_spec"):
                continue
            spec = f.find_spec(name, path, target)
            if spec is not None:
                if spec.loader is not None:
                    spec.loader = _OsLoader(spec.loader)
                return spec
        return None


def install() -> None:
    if any(isinstance(f, _Finder) for f in sys.meta_path):
        return
    sys.meta_path.insert(0, _Finder())
    _see_placeholders()


def _see_placeholders() -> None:
    """Show OneDrive's online-only files as what they are (their attributes), so that they are never opened."""
    try:
        import ctypes
        ctypes.WinDLL("ntdll").RtlSetProcessPlaceholderCompatibilityMode(ctypes.c_byte(2))   # PHCM_EXPOSE_PLACEHOLDERS
    except (OSError, AttributeError):
        pass
