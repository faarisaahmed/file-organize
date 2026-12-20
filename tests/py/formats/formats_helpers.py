"""Helpers shared by the P03 tests (not fixtures)."""
from __future__ import annotations

import os
from pathlib import Path


def file_row(path: str | Path, **kw):
    """A FileRow for a file on disk with the detection result filled in (what the writer stores after meta)."""
    from sift.formats.detect import detect
    from sift.stages.base import FileRow
    path = str(path)
    d = detect(path)
    name = os.path.basename(path)
    size = os.path.getsize(path) if os.path.isfile(path) else 0
    base = dict(id=1, root_id=1, rel_path=name, path=path, folder=os.path.dirname(path), name=name,
                name_key=name.lower(), ext=d.ext, kind=d.kind, mime=d.mime, abspath=path, size=size)
    base.update(kw)
    return FileRow(**base)


def run_stages(path: str | Path):
    """(meta_result, text_result_or_None, final_kind) as the engine would run them: meta, then text if it applies."""
    from sift.stages.meta import STAGE as META
    from sift.stages.text import STAGE as TEXT
    f = file_row(path)
    m = META.run(f, None, None)
    if m.files and m.files.get("kind"):
        f.kind = m.files["kind"]
        f.mime = m.files.get("mime")
    t = TEXT.run(f, None, None) if TEXT.applies(f) else None
    return m, t, f.kind


def columns(*results) -> dict:
    out: dict = {}
    for r in results:
        if r is not None and r.doc:
            out.update({k: v for k, v in r.doc.items() if v})
    return out
