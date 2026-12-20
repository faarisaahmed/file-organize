"""Streaming ffmpeg output through `sift.ffmpeg.run` (owner: P04).

`sift.ffmpeg` is the only module allowed to start ffmpeg (§6.6, §12) and its `run()` waits for the process to
exit. Speech (16 kHz PCM, up to 3 h = 345 MB) and video text (raw RGB frames, 6 MB each) must not be buffered
whole, so `FFStream` hands `run()` the write end of an `os.pipe()` as stdout and runs it on a helper thread;
the caller reads the other end while ffmpeg decodes. Every safety rule of `sift.ffmpeg` still applies
(`-protocol_whitelist file,pipe`, argument lists, fsutil check of the input, stderr to a temp file).

Closing the stream early (cancel, enough data) closes the read end: ffmpeg's next write fails with EPIPE and it
exits; `run()`'s own timeout bounds a decoder that hangs without writing.

SPEC-GAP (recorded in docs/progress/P04.md): `sift.ffmpeg` has no streaming entry point; this wrapper is how P04
streams without starting ffmpeg itself.
"""
from __future__ import annotations

import os
import subprocess
import threading
from typing import Optional

from sift import ffmpeg


class FFStream:
    """`ffmpeg <pre_input> -i <input_path> <args>` with stdout readable from this object.

    `args` must end with the output `pipe:1`. After EOF, `returncode` and `stderr_tail` describe the run and
    `error` holds an exception raised by `sift.ffmpeg.run` (E_TIMEOUT, ffmpeg missing, refused input)."""

    def __init__(self, args: list[str], *, input_path: str, timeout: float,
                 pre_input: Optional[list[str]] = None) -> None:
        r, w = os.pipe()
        self._r = os.fdopen(r, "rb", buffering=0)
        self._w: Optional[int] = w
        self.result: Optional[subprocess.CompletedProcess] = None
        self.error: Optional[BaseException] = None
        self._closed = False
        self._thread = threading.Thread(target=self._run, args=(list(args), input_path, float(timeout),
                                                                 list(pre_input or [])),
                                        name="sift-ffstream", daemon=True)
        self._thread.start()

    def _run(self, args: list[str], input_path: str, timeout: float, pre: list[str]) -> None:
        try:
            self.result = ffmpeg.run(args, input_path=input_path, timeout=timeout, stdout=self._w, pre_input=pre)
        except BaseException as e:  # noqa: BLE001 - surfaced through .error after EOF
            self.error = e
        finally:
            w, self._w = self._w, None
            if w is not None:
                try:
                    os.close(w)
                except OSError:
                    pass

    def read(self, n: int) -> bytes:
        """Up to n bytes; fewer only at EOF."""
        parts, left = [], n
        while left > 0:
            b = self._r.read(min(left, 1 << 20))
            if not b:
                break
            parts.append(b)
            left -= len(b)
        return b"".join(parts)

    def readinto(self, mv: memoryview) -> int:
        """Fill `mv` completely unless EOF comes first; returns the number of bytes read."""
        got, total = 0, len(mv)
        while got < total:
            k = self._r.readinto(mv[got:])
            if not k:
                break
            got += k
        return got

    def close(self, wait: float = 10.0) -> None:
        if not self._closed:
            self._closed = True
            try:
                self._r.close()
            except OSError:
                pass
        self._thread.join(wait)

    def wait(self, timeout: Optional[float] = None) -> None:
        self._thread.join(timeout)

    @property
    def returncode(self) -> Optional[int]:
        return self.result.returncode if self.result is not None else None

    @property
    def stderr_tail(self) -> str:
        if self.result is None or not self.result.stderr:
            return ""
        return self.result.stderr.decode("utf-8", "replace").strip()[-300:]

    def __enter__(self) -> "FFStream":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
