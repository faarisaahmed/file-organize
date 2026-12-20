"""tools/lint_mutations.py (docs/SPEC.md §12 G1/G3). Owner: P15.

The real repo is clean, and every forbidden pattern is caught in a scratch tree (an audit that can't fail proves
nothing)."""
from __future__ import annotations

import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("lint_mutations", ROOT / "tools" / "lint_mutations.py")
lint = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lint)  # type: ignore[union-attr]


def _tree(tmp: Path, files: dict[str, str]) -> Path:
    for rel, text in files.items():
        p = tmp / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, "utf-8")
    (tmp / "mac").mkdir(exist_ok=True)
    (tmp / "site/app").mkdir(parents=True, exist_ok=True)
    return tmp


def test_repo_is_clean():
    assert lint.run(ROOT) == []
    r = subprocess.run([sys.executable, str(ROOT / "tools/lint_mutations.py")], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


@pytest.mark.parametrize("code,call", [
    ("import os\nos.remove(p)\n", "os.remove"),
    ("import os\nos.unlink(p)\n", "os.unlink"),
    ("import os\nos.rmdir(p)\n", "os.rmdir"),
    ("import os\nos.rename(a, b)\n", "os.rename"),
    ("import os\nos.replace(a, b)\n", "os.replace"),
    ("import os\nos.removedirs(p)\n", "os.removedirs"),
    ("import shutil\nshutil.rmtree(p)\n", "shutil.rmtree"),
    ("import shutil\nshutil.move(a, b)\n", "shutil.move"),
    ("from os import remove as rm\nrm(p)\n", "os.remove"),
    ("from shutil import move\nmove(a, b)\n", "shutil.move"),
    ("from pathlib import Path\nPath(p).unlink()\n", ".unlink()"),
    ("from pathlib import Path\nPath(p).unlink(missing_ok=True)\n", ".unlink()"),
    ("from pathlib import Path\nPath(p).rmdir()\n", ".rmdir()"),
    ("from pathlib import Path\nPath(p).rename(q)\n", ".rename(x)"),
    ("from pathlib import Path\nPath(p).replace(q)\n", ".replace(x)"),
])
def test_python_mutations_are_caught(tmp_path, code, call):
    root = _tree(tmp_path, {"mac/sift/search/thing.py": code})
    hits = lint.run(root)
    assert [h["call"] for h in hits] == [call], hits
    assert hits[0]["file"] == "mac/sift/search/thing.py" and hits[0]["line"] == 2


def test_python_lookalikes_are_not_mutations(tmp_path):
    code = ("s = 'a'.replace('a', 'b')\nb = b'x'.replace(b'x', b'y')\nd = dt.replace(tzinfo=None)\n"
            "path = os.path.join(a, b)\n# os.remove(p) in a comment\nx = 'os.unlink(p) in a string'\n")
    assert lint.run(_tree(tmp_path, {"mac/sift/core/x.py": code})) == []


def test_organize_dir_may_mutate(tmp_path):
    root = _tree(tmp_path, {"mac/sift/organize/executor.py": "import os\nos.rename(a, b)\nos.remove(c)\n"})
    assert lint.run(root) == []


def test_allowlist_is_per_function(tmp_path):
    ok = "import os\ndef clear_tmp():\n    os.unlink(p)\ndef remove_thumbs_of(ids):\n    os.unlink(p)\n"
    assert lint.run(_tree(tmp_path / "a", {"mac/sift/paths.py": ok})) == []
    bad = ok + "def data_dir():\n    os.unlink(user_file)\n"
    hits = lint.run(_tree(tmp_path / "b", {"mac/sift/paths.py": bad}))
    assert [(h["function"], h["line"]) for h in hits] == [("data_dir", 7)]


def test_ffmpeg_only_through_sift_ffmpeg(tmp_path):
    files = {
        "mac/sift/media/a.py": "import subprocess\nsubprocess.run(['ffmpeg', '-i', p])\n",
        "mac/sift/media/b.py": "import subprocess\nsubprocess.Popen([FFPROBE, p])\n",
        "mac/sift/media/c.py": "import subprocess\nsubprocess.run([cfg.ffmpeg_path, p])\n",
        "mac/sift/media/d.py": "import os\nos.system('ffmpeg -i x')\n",
        "mac/sift/media/e.py": "import subprocess\nsubprocess.run(['/usr/bin/pmset', '-g'])\n",
        "mac/sift/ffmpeg.py": "import subprocess\nsubprocess.run(['ffmpeg', '-protocol_whitelist', 'file,pipe'])\n",
    }
    hits = lint.run(_tree(tmp_path, files))
    assert sorted((h["file"], h["kind"]) for h in hits) == [
        ("mac/sift/media/a.py", "ffmpeg"), ("mac/sift/media/b.py", "ffmpeg"),
        ("mac/sift/media/c.py", "ffmpeg"), ("mac/sift/media/d.py", "ffmpeg")]


def test_js_mutations_are_caught(tmp_path):
    js = ("// handle.removeEntry('x') in a comment is fine\n"
          "await dir.removeEntry(name);\n"
          "await fileHandle.move(newDir, newName);\n"
          "const w = await fh.createWritable();\n"
          "/* fh.createWritable() */\n"
          "actions.move(selected());\n"
          "await h?.move(d);\n")
    hits = lint.run(_tree(tmp_path, {"site/app/engine/web/scheduler.js": js}))
    assert [(h["call"], h["line"]) for h in hits] == [(".removeEntry(", 2), (".move(", 3), (".createWritable(", 4),
                                                      (".move(", 7)]


def test_js_organize_and_vendor_are_exempt(tmp_path):
    files = {
        "site/app/engine/web/organize/executor.js": "await f.move(d, n); await d.removeEntry(n);\n",
        "site/app/vendor/lib.js": "x.removeEntry(y)\n",
        "site/app/engine/web/storage.js": "const w = await h.createWritable(); await root.removeEntry('sift');\n",
    }
    assert lint.run(_tree(tmp_path, files)) == []
    hits = lint.run(_tree(tmp_path / "b", {"site/app/engine/web/storage.js": "await f.move(d);\n"}))
    assert [h["call"] for h in hits] == [".move("]


def test_cli_reports_and_fails(tmp_path):
    root = _tree(tmp_path, {"mac/sift/x.py": "import shutil\nshutil.rmtree(p)\n"})
    r = subprocess.run([sys.executable, str(ROOT / "tools/lint_mutations.py"), "--root", str(root)],
                       capture_output=True, text=True)
    assert r.returncode == 1
    assert "mac/sift/x.py:2" in r.stderr and "shutil.rmtree" in r.stderr
