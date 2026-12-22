"""In-process event bus feeding the SSE stream (docs/SPEC.md §6.3, §6.6).

Thread-safe. Each subscriber has a bounded queue; when it is full the oldest `queue` event is dropped
first (queue status is superseded by the next one anyway), then the oldest event of any type.
"""
from __future__ import annotations

import threading
from collections import deque
from typing import Any

# "capabilities" is sent by the browser engine only (contract.js EVENTS)
EVENT_TYPES = ("queue", "library", "roots", "models", "batch", "notice", "settings", "storage", "update", "bye",
               "capabilities")


class Subscription:
    def __init__(self, bus: "EventBus", maxsize: int) -> None:
        self._bus = bus
        self._maxsize = maxsize
        self._q: deque[tuple[str, Any]] = deque()
        self._cv = threading.Condition()
        self.closed = False
        self.dropped = 0

    def _put(self, item: tuple[str, Any]) -> None:
        with self._cv:
            if self.closed:
                return
            if len(self._q) >= self._maxsize:
                self.dropped += 1
                for i, (t, _) in enumerate(self._q):
                    if t == "queue":
                        del self._q[i]
                        break
                else:
                    self._q.popleft()
            self._q.append(item)
            self._cv.notify()

    def get(self, timeout: float | None = None) -> tuple[str, Any] | None:
        """Next (type, data), or None on timeout / after close."""
        with self._cv:
            if not self._q and not self.closed:
                self._cv.wait(timeout)
            if self._q:
                return self._q.popleft()
            return None

    def pending(self) -> int:
        with self._cv:
            return len(self._q)

    def close(self) -> None:
        with self._cv:
            self.closed = True
            self._cv.notify_all()
        self._bus._remove(self)


class EventBus:
    def __init__(self) -> None:
        self._subs: list[Subscription] = []
        self._lock = threading.Lock()
        self.published = 0

    def publish(self, type: str, data: Any) -> None:
        with self._lock:
            subs = list(self._subs)
            self.published += 1
        for s in subs:
            s._put((type, data))

    def subscribe(self, maxsize: int = 256) -> Subscription:
        s = Subscription(self, maxsize)
        with self._lock:
            self._subs.append(s)
        return s

    def _remove(self, s: Subscription) -> None:
        with self._lock:
            if s in self._subs:
                self._subs.remove(s)

    def subscriber_count(self) -> int:
        with self._lock:
            return len(self._subs)


bus = EventBus()
