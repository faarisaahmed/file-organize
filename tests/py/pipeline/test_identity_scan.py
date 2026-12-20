"""quick_hash vs tests/vectors/quickhash.json; scan of user excludes, unlistable folders, NFC names, subfolders
(§7.6). Exclusions, bundles, symlinks and names-only rules are in test_exclusions.py (§12 G6)."""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path

import pytest

from pl_helpers import write
from sift.core import shared as sh
from sift.errors import SiftError
from sift.pipeline import identity, scan


def _vectors():
    p = sh.shared_dir().parent / "tests" / "vectors" / "quickhash.json"
    if not p.exists():
        p = Path(__file__).resolve().parents[2] / "vectors" / "quickhash.json"
    return json.loads(p.read_text())["entries"]


def _bytes(e) -> bytes:
    if "bytesB64" in e:
        return base64.b64decode(e["bytesB64"])
    g = e["gen"]
    x = int(g["lcg"]) & 0x7FFFFFFF
    out = bytearray(g["size"])
    for i in range(g["size"]):
        x = (x * 1103515245 + 12345) & 0x7FFFFFFF
        out[i] = (x >> 16) & 0xFF
    return bytes(out)


def test_quick_hash_vectors(tmp_path):
    entries = _vectors()
    assert entries
    for i, e in enumerate(entries):
        data = _bytes(e)
        assert len(data) == e["size"]
        assert identity.quick_hash_bytes(data) == e["out"], e["size"]
        f = tmp_path / f"v{i}"
        f.write_bytes(data)
        assert identity.quick_hash(str(f)) == e["out"]


def test_content_hash_and_change_detection(tmp_path):
    f = write(tmp_path / "a.bin", os.urandom(300_000))
    st = f.stat()
    h, qh = identity.content_hash(str(f), expect_size=st.st_size, expect_mtime=st.st_mtime, with_quick=True)
    assert h == hashlib.sha256(f.read_bytes()).hexdigest()
    assert qh == identity.quick_hash(str(f))
    with pytest.raises(SiftError) as ei:
        identity.content_hash(str(f), expect_size=st.st_size + 1)
    assert ei.value.code in ("E_IO", "E_NOT_FOUND", "E_CHANGED") or ei.value.code.startswith("E_")
    with pytest.raises(SiftError) as ei:
        identity.content_hash(str(f), cancelled=lambda: True)
    assert ei.value.code == "E_CANCELLED"


def test_content_hash_refuses_symlink(tmp_path):
    t = write(tmp_path / "t.txt", "x")
    (tmp_path / "l.txt").symlink_to(t)
    with pytest.raises(SiftError):
        identity.content_hash(str(tmp_path / "l.txt"))


def _names(res):
    return {e.rel: e for e in res.entries}


def test_walk_user_exclude_and_unlistable(tmp_path):
    root = Path(os.path.realpath(tmp_path)) / "root"
    write(root / "keep" / "a.txt", "a")
    write(root / "drop" / "b.txt", "b")
    write(root / "locked" / "c.txt", "c")
    os.chmod(root / "locked", 0)
    try:
        res = scan.walk(str(root), {"exclude": ["drop"], "namesOnly": []}, True)
    finally:
        os.chmod(root / "locked", 0o755)
    by = _names(res)
    assert "keep/a.txt" in by and "drop/b.txt" not in by
    assert "locked" in res.unlisted
    assert res.skipped_dirs >= 1 and "drop" not in res.listed


def test_walk_nfc_names(tmp_path):
    root = Path(os.path.realpath(tmp_path)) / "root"
    nfd = "Cafe\u0301.txt"
    write(root / nfd, "x")
    res = scan.walk(str(root), None, True)
    assert [e.rel for e in res.entries] == ["Caf\u00e9.txt"]


def test_list_subfolders(tmp_path):
    root = Path(os.path.realpath(tmp_path)) / "root"
    for d in ("b", "A", "node_modules", "x.app", "A/inner"):
        (root / d).mkdir(parents=True, exist_ok=True)
    write(root / "file.txt", "x")
    out = scan.list_subfolders(str(root), "", scan.effective_settings(str(root), None), True)
    assert [d["name"] for d in out] == ["A", "b"]
    assert scan.list_subfolders(str(root), "A", scan.effective_settings(str(root), None), True) == [
        {"name": "inner", "rel": "A/inner"}]
