"""Trash backends for organize (docs/SPEC.md §9.7, §11.7, §11.8). Owner: P06.

`NativeTrash` is the real one: `NSFileManager trashItemAtURL:resultingItemURL:` (through `sift.shell.native`),
which returns where the item went (needed for undo; there is deliberately no Send2Trash fallback). Its
`supported(path)` probes the volume for a Trash (`URLForDirectory:NSTrashDirectory … create:NO`); its
`dirs(path)` lists where Finder puts trashed items of that volume, searched by inode when Sift crashed between
the trash call and writing the result into the journal ("crash between trash and record", §11.8).

`DirTrash` is a stand-in with the same interface used by tests (a plain directory; same-name items get a
Finder-like " <n>" suffix). Selecting it in production is impossible: `register()` always uses `NativeTrash`.
"""
from __future__ import annotations

import os
import sys
import threading
from typing import Optional

from sift.organize import fsops


class NativeTrash:
    name = "native"

    def __init__(self) -> None:
        self._supported: dict[int, bool] = {}
        self._lock = threading.Lock()

    def to_trash(self, path: str) -> str:
        from sift.shell import native
        return native.to_trash(path)

    def supported(self, path: str) -> bool:
        dev = fsops.device_of(path)
        with self._lock:
            if dev is not None and dev in self._supported:
                return self._supported[dev]
        from sift.shell import native
        ok = bool(native.trash_supported(fsops.existing_ancestor(path)))
        with self._lock:
            if dev is not None:
                self._supported[dev] = ok
        return ok

    def dirs(self, path: str) -> list[str]:
        """~/.Trash for the boot volume; /Volumes/<vol>/.Trashes/<uid> for other volumes (top level only)."""
        if sys.platform == "win32":
            from sift.win import recycle
            return recycle.dirs(path)
        out = [os.path.expanduser("~/.Trash")]
        mp = fsops.mount_point(path)
        if mp not in ("/", ""):
            out.insert(0, os.path.join(mp, ".Trashes", str(os.getuid())))
        return out


class DirTrash:
    """A directory acting as the Trash (tests). `unsupported` = path prefixes whose volume 'has no Trash'."""
    name = "dir"

    def __init__(self, folder: str, unsupported: tuple[str, ...] = ()) -> None:
        self.folder = folder
        self.unsupported = tuple(unsupported)
        self.fail: Optional[set] = None          # basenames whose trash call fails (tests)
        os.makedirs(folder, exist_ok=True)

    def to_trash(self, path: str) -> str:
        name = os.path.basename(path)
        if self.fail and name in self.fail:
            raise OSError(5, "could not move to Trash")
        stem, ext = os.path.splitext(name)
        cand, n = name, 1
        while True:
            dst = os.path.join(self.folder, cand)
            try:
                fsops.rename_excl(path, dst)
                return dst
            except FileExistsError:
                n += 1
                cand = f"{stem} {n}{ext}"

    def supported(self, path: str) -> bool:
        return not any(path == p or path.startswith(p.rstrip("/") + "/") for p in self.unsupported)

    def dirs(self, path: str) -> list[str]:
        return [self.folder]
