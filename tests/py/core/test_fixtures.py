"""tools/make_fixtures.py (docs/SPEC.md §14.3, §14.1 P00): every manifest entry exists and is byte-deterministic."""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "tools" / "make_fixtures.py"


def _digest(d: Path) -> dict:
    return {str(p.relative_to(d)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(d.rglob("*")) if p.is_file() and not p.is_symlink()}


@pytest.mark.slow
def test_fixtures_generate_and_are_deterministic(tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    for out in (a, b):
        subprocess.run([sys.executable, str(SCRIPT), "--out", str(out)], check=True, capture_output=True, timeout=600)
    man = json.loads((a / "manifest.json").read_text())
    assert man["schema"] == 1 and len(man["entries"]) >= 30
    for e in man["entries"]:
        p = a / e["file"]
        assert p.exists() or p.is_symlink(), e["file"]
        assert set(e["engines"]) <= {"mac", "web"} and e["engines"]
        assert e["expect"] is None or "reasonKind" in e["expect"]
    for s in man.get("skipped", []):
        assert s.get("reason")
    kinds = {e["kind"] for e in man["entries"]}
    assert {"pdf", "image", "code", "audio", "video", "doc"} & kinds
    # manifest kinds agree with filetypes.json (docs/page.html is a 'document', like both engines detect); only
    # files whose kind comes from content differ: a shebang without extension, an audio-only .webm
    from sift.core import filetypes
    by_ext = {e["file"]: (e["kind"], filetypes.classify(Path(e["file"]).name)["kind"]) for e in man["entries"]}
    assert by_ext["docs/page.html"] == ("document", "document")
    assert by_ext["private/id_ed25519"][0] == "other"
    assert {f for f, (k, want) in by_ext.items() if k != want} <= {"code/run-backup", "audio/voice note.webm"}
    assert _digest(a) == _digest(b)


def test_net_fixtures_use_the_given_port(tmp_path):
    sys.path.insert(0, str(ROOT / "tools"))
    import make_fixtures
    make_fixtures.write_net_fixtures(tmp_path, 54321)
    text = "".join(p.read_text(errors="replace") for p in tmp_path.rglob("*") if p.is_file())
    assert "127.0.0.1:54321" in text
    assert "8765" not in text
