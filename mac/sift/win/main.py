"""Sift.exe (packaging/win/sift_app.py starts this).

    Sift.exe [the options of python -m sift]
    Sift.exe --sift-reader <pipe handle> <lane> <nice>     a reader process (launcher.py)
    Sift.exe --quit                                        ask the running Sift to quit and wait for it (installer, uninstaller)
    Sift.exe --remove-sandbox                              forget the readers' container (uninstaller)
"""
from __future__ import annotations

import sys


def main(argv: list[str]) -> int:
    if argv[:1] == ["--sift-reader"]:
        from sift.win import child
        return child.main(argv[1:])
    if argv[:1] == ["--quit"]:
        return _quit()
    if argv[:1] == ["--remove-sandbox"]:
        from sift.win import sandbox
        sandbox.remove()
        return 0
    from sift.app import main as app
    return app(argv)


def _quit(seconds: float = 30.0) -> int:
    import time
    from sift.shell import single_instance
    single_instance.ask_to_quit()
    end = time.monotonic() + seconds
    while single_instance.running():
        if time.monotonic() > end:
            return 1
        time.sleep(0.1)
    return 0
