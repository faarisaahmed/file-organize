"""The parts of sift.win that are plain Python: they run on every system."""
from __future__ import annotations

import json
import struct
import subprocess
import sys

import numpy as np
import pytest

from engine_helper import ROOT
from sift.win import msdoc, ppocr, wpath


@pytest.mark.parametrize("native, internal", [
    ("C:\\Users\\me\\a.txt", "/C:/Users/me/a.txt"), ("d:\\", "/D:"), ("C:/x/y", "/C:/x/y"),
    ("\\\\srv\\share\\x", "/UNC/srv/share/x"), ("\\\\?\\C:\\a b\\con.txt", "/C:/a b/con.txt"),
    ("\\\\?\\UNC\\srv\\share\\q", "/UNC/srv/share/q")])
def test_paths_go_both_ways(native, internal):
    assert wpath.internal(native) == internal
    assert wpath.internal(internal) == internal
    assert wpath.internal(wpath.native(internal)) == internal
    assert wpath.internal(wpath.native(internal, long=True)) == internal


def test_path_functions():
    assert wpath.native("/D:") == "D:\\"
    assert wpath.native("/C:/a/../b/./c") == "C:\\b\\c"
    assert wpath.native("/UNC/s/h/a", long=True) == "\\\\?\\UNC\\s\\h\\a"
    with pytest.raises(FileNotFoundError):
        wpath.native("/etc/passwd")
    p, seen = "/C:/a/b", []
    while p != "/":                                  # the loops of the shared code end
        seen.append(p)
        p = wpath.dirname(p)
    assert seen == ["/C:/a/b", "/C:/a", "/C:"]
    assert wpath.isabs("/C:/a") and wpath.isabs("C:\\a") and not wpath.isabs("/a") and not wpath.isabs("a\\b")
    assert wpath.join("/C:/a", "b") == "/C:/a/b" and wpath.basename("/C:/a/x.TXT") == "x.TXT"


def test_ctc_and_regions():
    chars = ["", "a", "b", " "]
    p = np.full((6, 4), 0.01, np.float32)
    for t, c in enumerate([1, 1, 0, 1, 2, 2]):
        p[t, c] = 0.9
    text, score = ppocr.ctc_decode(p, chars)
    assert text == "aab" and score == pytest.approx(0.9)
    m = np.zeros((40, 80), np.float32)
    m[5:12, 10:60] = 0.9
    m[20:30, 5:20] = 0.8
    m[30:35, 20:25] = 0.8                            # touches the second one at a corner only
    assert len(ppocr.regions(m, 0.3)) == 2
    boxes = ppocr.boxes_from_prob(m, 2.0, 2.0)
    top = min(boxes, key=lambda b: b["pts"][0][1])
    xs, ys = [q[0] for q in top["pts"]], [q[1] for q in top["pts"]]
    assert min(xs) < 20 and max(xs) > 120 and min(ys) < 10 and max(ys) > 24


def test_line_is_read_out_upright():
    img = np.zeros((200, 200, 3), np.uint8)
    img[50:98, 20:116] = 200
    f = ppocr.line_frame([(20, 50), (116, 50), (116, 98), (20, 98)])
    c = ppocr.crop_line(img, f)
    assert c.shape == (48, 96, 3) and int(c.min()) == 200
    g = ppocr.flip_frame(ppocr.flip_frame(f))
    assert g["o"] == pytest.approx(f["o"])


class _Ole:
    def __init__(self, streams):
        self.s = streams

    def exists(self, n):
        return n in self.s

    def openstream(self, n):
        import io
        return io.BytesIO(self.s[n])


def test_ppt_text():
    def rec(kind, body, container=False):
        return struct.pack("<HHI", 0xF if container else 0, kind, len(body)) + body
    slide = rec(1006, rec(4000, "Harbour budget".encode("utf-16-le")) + rec(4008, b"Second line\rThird"), True)
    data = rec(1000, slide + rec(4008, b"Click to edit Master title style"), True) + rec(4008, b"Notes")
    assert msdoc.ppt_text(_Ole({"PowerPoint Document": data})) == "Harbour budget\n\nSecond line\nThird\n\nNotes"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS textutil writes the .doc file")
def test_doc_text_matches_textutil(tmp_path):
    import olefile
    want = "Quarterly report\nCafé Ünal owes 42 € – see “notes”.\nΑθήνα"
    (tmp_path / "a.txt").write_text(want, "utf-8")
    subprocess.run(["/usr/bin/textutil", "-convert", "doc", "-inputencoding", "UTF-8", str(tmp_path / "a.txt")], check=True)
    with olefile.OleFileIO(str(tmp_path / "a.doc")) as ole:
        assert msdoc.doc_text(ole).strip() == want


def test_palmdoc():
    assert msdoc._palmdoc(b"abc" + bytes(((0x8000 | 3 << 3 | 0) >> 8, (3 << 3 | 0) & 0xFF)) + b"\xe1") == b"abcabc a"


def test_field_codes_are_dropped():
    assert msdoc.tidy('see \x13 HYPERLINK "http://x" \x14the site\x15 now\x07end\r') == "see the site now\tend\n"


def test_every_twin_has_the_functions_of_its_mac_module():
    """A twin that misses a public function fails on Windows only when it is called; find it here."""
    import ast
    from sift.win import hook

    def names(mod):
        tree = ast.parse((ROOT / "mac" / (mod.replace(".", "/") + ".py")).read_text("utf-8"))
        return {n.name for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef)) and not n.name.startswith("_")}
    not_needed = {"sift.shell.window": {"run_on_main", "vibrancy_supported", "apply_vibrancy", "allow_fullscreen"},
                  "sift.stages.labels": {"map_labels"},                       # Apple's taxonomy
                  "sift.pipeline.sandbox_exec": names("sift.pipeline.sandbox_exec") - {"available"}}
    for mac, win in hook.TWINS.items():
        missing = names(mac) - names(win) - not_needed.get(mac, set())
        assert not missing, f"{win} lacks {sorted(missing)}"


def test_model_files_are_the_browser_ones():
    d = json.loads((ROOT / "site/app/shared/models-web.json").read_text())
    m = next(m for m in d["models"] if m["id"] == "ppocr-v5")
    assert {f["name"] for f in m["files"]} == {"det.onnx", "rec.onnx", "cls.onnx", "rec.chars.json"}


def test_messages_in_windows_words():
    from sift.words import say
    assert say("Move 2 files to Trash", True) == "Move 2 files to Recycle Bin" and say("Trash", True) == "Recycle Bin"
    assert say("This file is in the Trash.", True) == "This file is in the Recycle Bin."
    assert say("Move 2 files to Trash", False) == "Move 2 files to Trash"


def test_a_sliver_between_two_words_is_dropped():
    from sift.win import ppocr
    assert ppocr._inside([0.299, 0.27, 0.321, 0.30], [0.308, 0.25, 0.787, 0.32]) is True
    assert ppocr._inside([0.10, 0.27, 0.20, 0.30], [0.308, 0.25, 0.787, 0.32]) is False


def test_tiles_cover_the_picture():
    from sift.win import ppocr
    for w, h in ((3600, 3000), (5120, 2880), (100, 9000), (1920, 1920)):
        t = ppocr.tiles(w, h)
        assert min(x[0] for x in t) == 0 and max(x[2] for x in t) == w and max(x[3] for x in t) == h
        assert all(x1 - x0 <= ppocr.TILE and y1 - y0 <= ppocr.TILE for x0, y0, x1, y1 in t)
        xs = sorted({(x[0], x[2]) for x in t})
        assert all(a[1] - b[0] >= ppocr.TILE_EDGE for a, b in zip(xs, xs[1:]))


def test_photo_labels_hold_back_weak_answers():
    import numpy as np
    from sift.win import clip
    labels = ["dog", "dog", "invoice", "beach"]
    top = clip.rank(np.array([0.30, 0.29, 0.10, 0.12]), labels)
    assert top[0]["label"] == "dog" and top[0]["confidence"] > 0.99
    weak = clip.rank(np.array([0.16, 0.10, 0.10, 0.10]), labels)
    assert weak[0]["confidence"] == 0                                                  # nothing matches: no label
    inv = {x["label"]: x["confidence"] for x in clip.rank(np.array([0.1, 0.1, 0.35, 0.1]), labels)}
    assert inv["invoice"] == inv["document"] > 0.99
    assert clip.describes("dog on a beach") and not clip.describes("IMG_4821 12")


def test_photo_model_is_the_browsers():
    import json
    get = lambda f: {m["id"]: m for m in json.loads((ROOT / f).read_text("utf-8"))["models"]}["tinyclip-39m"]  # noqa: E731
    win, web = get("mac/sift/win/models-win.json"), get("site/app/shared/models-web.json")
    pins = {f["sha256"]: f["bytes"] for f in web["files"]}
    for f in win["files"]:
        assert pins[f["sha256"]] == f["bytes"] and f["url"].startswith(web["base"])


def test_photo_model_is_one_file():
    """The model service hands out the file itself for a model of one file, a folder otherwise; sift.win.clip expects the file."""
    import json
    m = json.loads((ROOT / "mac/sift/win/models-win.json").read_text("utf-8"))["models"]
    assert [len(x["files"]) for x in m if x["id"] == "tinyclip-39m"] == [1]


def test_a_backslash_never_leads_out_of_a_folder():
    """The shared code looks for '..' between '/' only; Windows also takes '\\' as a separator."""
    for p in ("/C:/Users/me/docs/..\\..\\other", "/C:/Users/me/a\\b", "/UNC/server/share/..\\x"):
        with pytest.raises(FileNotFoundError):
            wpath.native(p)
        assert not wpath.isdir(p) and not wpath.lexists(p)
    assert wpath.native("/C:/Users/me/a.txt") == "C:\\Users\\me\\a.txt" and wpath.native("C:\\Users\\me") == "C:\\Users\\me"
