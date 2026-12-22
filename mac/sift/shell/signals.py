"""SIGINT/SIGTERM -> orderly shutdown (docs/SPEC.md §9.8). With a Cocoa run loop on the main thread, plain
signal.signal handlers never run, so PyObjCTools.MachSignals is used when available; otherwise (headless,
browser mode, tests) the standard signal module."""
from __future__ import annotations

import signal
from typing import Callable


def install(on_quit: Callable[[], None], cocoa: bool = False) -> None:
    def handler(*_a: object) -> None:
        on_quit()

    if cocoa:
        try:
            from PyObjCTools import MachSignals  # type: ignore
            MachSignals.signal(signal.SIGTERM, lambda signum: on_quit())
            MachSignals.signal(signal.SIGINT, lambda signum: on_quit())
            return
        except ImportError:
            pass
    signal.signal(signal.SIGTERM, handler)
    signal.signal(signal.SIGINT, handler)
    if hasattr(signal, "SIGBREAK"):                  # Windows: Ctrl+Break, and what test runners can send
        signal.signal(signal.SIGBREAK, handler)
