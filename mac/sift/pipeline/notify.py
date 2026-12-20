"""Event rate limiting for the pipeline (docs/SPEC.md §6.3). Owner: P02.

- `library`: {added, changed, removed, ids?} aggregated and sent at most once per second (ids only if <= 200).
- `queue`: QueueStatus at most twice per second (plus immediately on pause/resume: `force=True`).
"""
from __future__ import annotations

import threading
import time
from typing import Any, Callable, Optional

LIBRARY_DEBOUNCE_S = 1.0
QUEUE_MIN_INTERVAL_S = 0.5
MAX_IDS = 200


class Notifier:
    def __init__(self, bus: Any, queue_status: Optional[Callable[[], dict]] = None) -> None:
        self.bus = bus
        self.queue_status = queue_status
        self._lock = threading.Lock()
        self._lib = {"added": 0, "changed": 0, "removed": 0}
        self._ids: set[int] = set()
        self._too_many = False
        self._lib_timer: Optional[threading.Timer] = None
        self._q_last = 0.0
        self._q_timer: Optional[threading.Timer] = None
        self._closed = False

    def _publish(self, type_: str, data: Any) -> None:
        if self.bus is not None:
            self.bus.publish(type_, data)

    # ------------------------------------------------------------------ library
    def library(self, added: int = 0, changed: int = 0, removed: int = 0, ids: Any = ()) -> None:
        if not (added or changed or removed):
            return
        with self._lock:
            if self._closed:
                return
            self._lib["added"] += int(added)
            self._lib["changed"] += int(changed)
            self._lib["removed"] += int(removed)
            if not self._too_many:
                self._ids.update(int(i) for i in ids)
                if len(self._ids) > MAX_IDS:
                    self._too_many = True
                    self._ids.clear()
            if self._lib_timer is None:
                self._lib_timer = threading.Timer(LIBRARY_DEBOUNCE_S, self.flush_library)
                self._lib_timer.daemon = True
                self._lib_timer.start()

    def flush_library(self) -> None:
        with self._lock:
            self._lib_timer = None
            data: dict = dict(self._lib)
            if not any(data.values()):
                return
            if not self._too_many and self._ids:
                data["ids"] = sorted(self._ids)
            self._lib = {"added": 0, "changed": 0, "removed": 0}
            self._ids = set()
            self._too_many = False
        self._publish("library", data)

    # ------------------------------------------------------------------ queue
    def queue(self, force: bool = False) -> None:
        if self.queue_status is None:
            return
        with self._lock:
            if self._closed:
                return
            now = time.monotonic()
            wait = QUEUE_MIN_INTERVAL_S - (now - self._q_last)
            if not force and wait > 0:
                if self._q_timer is None:
                    self._q_timer = threading.Timer(wait, self._send_queue)
                    self._q_timer.daemon = True
                    self._q_timer.start()
                return
            self._q_last = now
        self._send_queue(from_timer=False)

    def _send_queue(self, from_timer: bool = True) -> None:
        with self._lock:
            if from_timer:
                self._q_timer = None
                self._q_last = time.monotonic()
            if self._closed:
                return
        try:
            data = self.queue_status() if self.queue_status else None
        except Exception:  # noqa: BLE001 - the DB may be closing
            return
        if data is not None:
            self._publish("queue", data)

    def roots(self, roots: list) -> None:
        self._publish("roots", roots)

    def close(self) -> None:
        with self._lock:
            self._closed = True
            for t in (self._lib_timer, self._q_timer):
                if t is not None:
                    t.cancel()
            self._lib_timer = self._q_timer = None
