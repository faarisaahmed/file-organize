"""Plain helper module for the Python tests (docs/SPEC.md §14). Owner: P00.

Names that test modules import directly (Engine, MAC, NOW, ROOT) live here rather than in tests/py/conftest.py:
with no __init__.py and pytest's "prepend" import mode every conftest.py is imported as the top-level module
`conftest`, so `from conftest import X` resolves to whichever conftest loaded last. tests/py is on sys.path
(the rootdir conftest's directory), so `from engine_helper import Engine` always finds this file.
"""
from __future__ import annotations

import os
import signal
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MAC = ROOT / "mac"
if str(MAC) not in sys.path:
    sys.path.insert(0, str(MAC))

NOW = 1797700000.0
WINDOWS = sys.platform == "win32"
NEW_GROUP = subprocess.CREATE_NEW_PROCESS_GROUP if WINDOWS else 0


def own(p) -> str:
    """str(p) the way the engine writes it ('/C:/Users/…' on Windows)."""
    if WINDOWS:
        from sift.win import wpath
        return wpath.internal(str(p))
    return str(p)


def ask_to_end(proc: subprocess.Popen, sig: int = 15) -> None:
    """SIGTERM; on Windows, where that is a hard kill, Ctrl+Break (the process must be started with NEW_GROUP)."""
    proc.send_signal(signal.CTRL_BREAK_EVENT if WINDOWS else sig)


class Engine:
    """A headless `python -m sift` subprocess with its bootstrap URL."""

    def __init__(self, data_dir: Path, extra: tuple = ()):
        env = dict(os.environ, PYTHONUNBUFFERED="1")
        self.data_dir = data_dir
        self.proc = subprocess.Popen([sys.executable, "-m", "sift", "--headless", "--data-dir", str(data_dir), *extra],
                                     cwd=str(MAC), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env,
                                     creationflags=NEW_GROUP)
        line = self.proc.stdout.readline().strip()
        if not line.startswith("http://127.0.0.1:"):
            err = self.proc.stderr.read() if self.proc.poll() is not None else ""
            self.stop()
            raise RuntimeError(f"engine did not start: {line!r} {err}")
        self.url = line
        hostport = line.split("//", 1)[1].split("/", 1)[0]
        self.port = int(hostport.split(":")[1])
        self.nonce = line.split("?t=", 1)[1]

    def stop(self, sig: int = 15, timeout: float = 15) -> int:
        if self.proc.poll() is None:
            ask_to_end(self.proc, sig)
            try:
                self.proc.wait(timeout)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(5)
        return self.proc.returncode
