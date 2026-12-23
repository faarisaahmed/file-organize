"""File changes on Windows (ReadDirectoryChangesW) for sift.pipeline.watch, which only needs to know which folder to list again.

watchdog's own Windows part walks every new folder itself, and would follow a junction round in circles; here a new or renamed folder is
one event ("created": the watcher lists its whole tree). When Windows' buffer overflows, everything under the folder is listed again.
"""
from __future__ import annotations

import ctypes
import threading
import time
from typing import Any, Optional

from watchdog.events import DirCreatedEvent, FileCreatedEvent, FileDeletedEvent, FileModifiedEvent
from watchdog.observers import winapi
from watchdog.observers.api import BaseObserver, EventEmitter

from sift.win import eject, wos, wpath

# names of files and folders, attributes (online only or not), size, last write, creation; not "last access": reading is no change
WHAT = 0x1 | 0x2 | 0x4 | 0x8 | 0x10 | 0x40
OVERFLOW = object()


def parse(raw: bytes, n: int) -> list[tuple[int, str]]:
    """FILE_NOTIFY_INFORMATION records: [(action, name relative to the watched folder)]."""
    out, at = [], 0
    while at + 12 <= n:
        step, action, size = (int.from_bytes(raw[at + i:at + i + 4], "little") for i in (0, 4, 8))
        out.append((action, raw[at + 12:at + 12 + size].decode("utf-16-le", "surrogatepass")))
        if step <= 0:
            break
        at += step
    return out


class Emitter(EventEmitter):
    _h: Any = None
    _bell: Any = None
    MIN_LIFE = 60.0                                                 # a drive that never tells anything is not asked again and again

    def on_thread_start(self) -> None:
        self._since, self._gate = time.monotonic(), threading.Lock()
        self._h = winapi.get_directory_handle(wpath.native(wos.real(self.watch.path), long=True))
        self._bell = eject.on_remove(self._h, self._let_go)

    def _let_go(self) -> None:
        with self._gate:
            h, self._h = self._h, None
        if h:
            winapi.close_directory_handle(h)

    def on_thread_stop(self) -> None:
        bell, self._bell = self._bell, None
        self._let_go()
        if bell is not None:
            bell.close()

    def _read(self) -> Optional[list]:
        h = self._h
        if not h:
            return None
        buf, n = ctypes.create_string_buffer(winapi.BUFFER_SIZE), winapi.DWORD()
        try:
            winapi.ReadDirectoryChangesW(h, ctypes.byref(buf), len(buf), True, WHAT, ctypes.byref(n), None, None)
        except OSError:                                             # closed, folder deleted, drive gone: the periodic check goes on
            return None
        return parse(buf.raw, n.value) if n.value else [OVERFLOW]

    def queue_events(self, timeout: float) -> None:
        events = self._read()
        if events is None:
            # ended by Windows: drive or folder gone, or about to be ejected. One last event has the folder looked at again
            if self.should_keep_running() and time.monotonic() - self._since >= self.MIN_LIFE:
                self.queue_event(DirCreatedEvent(self.watch.path))
            self.stop()
            return
        top = self.watch.path.rstrip("/")
        for ev in events:
            if ev is OVERFLOW:
                self.queue_event(DirCreatedEvent(self.watch.path))
                continue
            action, name = ev
            path = wos.storable(f"{top}/{name}".replace("\\", "/"))
            if "~" in name:                                         # a short name of an old program
                try:
                    path = wpath.internal(wos.final_path(path))
                except OSError:
                    pass
            fresh = action in (1, 5)                                # added, new name
            if fresh and wpath.isdir(path) and not wpath.islink(path):
                self.queue_event(DirCreatedEvent(path))
            else:
                kind = FileCreatedEvent if fresh else FileDeletedEvent if action in (2, 4) else FileModifiedEvent      # removed, old name
                self.queue_event(kind(path))


class Observer(BaseObserver):
    def __init__(self) -> None:
        super().__init__(Emitter)

    def alive(self, watch: Any) -> bool:
        e = self._emitter_for_watch.get(watch)
        return e is not None and e.is_alive() and e._h is not None
