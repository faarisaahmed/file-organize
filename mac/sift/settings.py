"""User settings (docs/SPEC.md §6.10.2). Same keys in both engines; unknown keys are rejected.

Storage: the index `settings` table (key -> JSON). Boot keys that must exist before the database opens
(`ui.window`, `log.level`, plus the internal `port`) are mirrored in settings.json.
"""
from __future__ import annotations

import json
import locale
import os
import threading
from typing import Any, Callable

from sift import paths
from sift.errors import E_BAD_REQUEST, SiftError


def _default_ocr_languages() -> list[str]:
    first = None
    try:
        from Foundation import NSLocale  # type: ignore
        langs = list(NSLocale.preferredLanguages() or [])
        if langs:
            first = str(langs[0])
    except Exception:
        lang = (locale.getlocale()[0] or os.environ.get("LANG") or "").split(".")[0]
        first = lang.replace("_", "-") if lang else None
    out = []
    if first and first not in ("en-US", "C", "POSIX"):
        out.append(first)
    out.append("en-US")
    return out


DEFAULTS: dict[str, Any] = {
    "ui.sort": "relevance",
    "ui.window": None,
    "ui.firstRunAt": None,
    "ui.closeHintShown": False,
    "home.examplesDismissed": False,
    "reading.ocrLanguages": ["en-US"],          # replaced at runtime by first system language + en-US
    "reading.pauseOnBattery": False,
    "reading.videoTextAuto": True,
    "privacy.sensitiveDefaults": True,
    "helpers.cardDismissed": False,
    "queue.paused": False,
    "queue.pausedUntil": None,
    "history.keepDays": 90,
    "backup.autoExport": False,
    "log.level": "info",
}
BOOT_KEYS = ("ui.window", "log.level")
INTERNAL_KEYS = ("import.pending", "schema.fts_tokenizer_version", "session.clean")


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _window(v: Any) -> bool:
    return v is None or (isinstance(v, dict) and set(v) <= {"w", "h", "x", "y"} and all(_is_num(x) for x in v.values()))


VALIDATORS: dict[str, Callable[[Any], bool]] = {
    "ui.sort": lambda v: v in ("relevance", "newest"),
    "ui.window": _window,
    "ui.firstRunAt": lambda v: v is None or _is_num(v),
    "ui.closeHintShown": lambda v: isinstance(v, bool),
    "home.examplesDismissed": lambda v: isinstance(v, bool),
    "reading.ocrLanguages": lambda v: isinstance(v, list) and 0 < len(v) <= 20 and all(
        isinstance(x, str) and 0 < len(x) <= 20 for x in v),
    "reading.pauseOnBattery": lambda v: isinstance(v, bool),
    "reading.videoTextAuto": lambda v: isinstance(v, bool),
    "privacy.sensitiveDefaults": lambda v: isinstance(v, bool),
    "helpers.cardDismissed": lambda v: isinstance(v, bool),
    "queue.paused": lambda v: isinstance(v, bool),
    "queue.pausedUntil": lambda v: v is None or _is_num(v),
    "history.keepDays": lambda v: isinstance(v, int) and not isinstance(v, bool) and 1 <= v <= 3650,
    "backup.autoExport": lambda v: isinstance(v, bool),
    "log.level": lambda v: v in ("debug", "info", "warning", "error"),
}
assert set(VALIDATORS) == set(DEFAULTS)


def validate(patch: Any) -> dict[str, Any]:
    if not isinstance(patch, dict):
        raise SiftError(E_BAD_REQUEST, "settings patch must be an object")
    for k, v in patch.items():
        if k not in DEFAULTS:
            raise SiftError(E_BAD_REQUEST, f"unknown setting {k!r}", {"key": k})
        if not VALIDATORS[k](v):
            raise SiftError(E_BAD_REQUEST, f"invalid value for {k!r}", {"key": k})
    return dict(patch)


class Settings:
    """Settings backed by a key/value store.

    `load(key) -> json|None` and `store(dict)` default to settings.json only; sift.app wires them to the
    index `settings` table through the writer (`attach_db`). `bus` receives a `settings` event per change.
    """

    def __init__(self, bus=None, json_path=None) -> None:
        self._lock = threading.RLock()
        self._bus = bus
        self._json_path = json_path or paths.settings_json()
        self._values: dict[str, Any] = dict(DEFAULTS)
        self._values["reading.ocrLanguages"] = _default_ocr_languages()
        self._boot: dict[str, Any] = self._read_json()
        for k in BOOT_KEYS:
            if k in self._boot and VALIDATORS[k](self._boot[k]):
                self._values[k] = self._boot[k]
        self._persist: Callable[[dict[str, Any]], None] | None = None

    # -- settings.json (boot keys) --------------------------------------------------------------
    def _read_json(self) -> dict[str, Any]:
        try:
            with open(self._json_path, encoding="utf-8") as fh:
                d = json.load(fh)
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write_json(self) -> None:
        paths.ensure_private_file(self._json_path)
        tmp = str(self._json_path) + ".tmp"
        paths.ensure_private_file(tmp)
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self._boot, fh, indent=1)
        os.replace(tmp, self._json_path)

    def boot(self, key: str, default: Any = None) -> Any:
        """settings.json-only values (e.g. 'port')."""
        with self._lock:
            return self._boot.get(key, default)

    def set_boot(self, key: str, value: Any) -> None:
        with self._lock:
            self._boot[key] = value
            self._write_json()

    # -- database ------------------------------------------------------------------------------
    def attach_db(self, rows: dict[str, Any], persist: Callable[[dict[str, Any]], None]) -> None:
        """rows: current settings-table values (parsed JSON); persist(patch) writes changed keys."""
        with self._lock:
            for k, v in rows.items():
                if k in DEFAULTS and VALIDATORS[k](v):
                    self._values[k] = v
            self._persist = persist

    # -- public API ----------------------------------------------------------------------------
    def get(self, key: str) -> Any:
        with self._lock:
            if key not in self._values:
                raise KeyError(key)
            v = self._values[key]
            return json.loads(json.dumps(v))

    def all(self) -> dict[str, Any]:
        with self._lock:
            return json.loads(json.dumps(self._values))

    def update(self, patch: dict[str, Any]) -> dict[str, Any]:
        patch = validate(patch)
        with self._lock:
            changed = {k: v for k, v in patch.items() if self._values.get(k) != v}
            if changed and self._persist is not None:
                self._persist(changed)          # may raise (read-only index): then nothing changes
            self._values.update(patch)
            if any(k in BOOT_KEYS for k in changed):
                for k in BOOT_KEYS:
                    self._boot[k] = self._values[k]
                try:
                    self._write_json()
                except OSError:
                    pass
            out = self.all()
        if changed and self._bus is not None:
            self._bus.publish("settings", out)
        return out
