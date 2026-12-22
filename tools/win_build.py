#!/usr/bin/env python3
"""Everything around the Windows program that is not the program (docs/WINDOWS-APP.md §7). Runs on Windows (build) or anywhere (fetch).

    python tools/win_build.py fetch       models/ppocr-v5 and build/win/ffmpeg: pinned files, checked by SHA-256
    python tools/win_build.py icon        build/win/Sift.ico from site/app/icons/icon-512.png (the one source of the icon)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "build" / "win"
MODEL = "ppocr-v5"
# FFmpeg 9.1, LGPL v2.1+ build with shared libraries (month-end build: its maker keeps those for two years)
FFMPEG = {
    "url": "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/"
           "ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-shared-9.1.zip",
    "bytes": 82792900,
    "sha256": "6a8af335105d39a89a4314b03d913e5e2d37a54301ba3c88e9d4a02b04fdced7",
}


def sha(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as fh:
        for b in iter(lambda: fh.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def download(url: str, dest: Path, size: int, digest: str) -> None:
    if dest.is_file() and sha(dest) == digest:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "sift-build"}), timeout=120) as r, open(part, "wb") as fh:
        while b := r.read(1 << 20):
            fh.write(b)
    if part.stat().st_size != size or sha(part) != digest:
        part.unlink()
        raise SystemExit(f"{dest.name}: not the pinned file")
    part.replace(dest)
    print(f"{dest.relative_to(ROOT)}  {size:,} bytes")


def fetch_model() -> None:
    spec = next(m for m in json.loads((ROOT / "site/app/shared/models-web.json").read_text("utf-8"))["models"] if m["id"] == MODEL)
    d = ROOT / "models" / MODEL
    for f in spec["files"]:
        if "derive" not in f:
            download(spec["base"] + f["src"], d / f["name"], f["bytes"], f["sha256"])
    chars = next(f for f in spec["files"] if "derive" in f)
    dest = d / chars["name"]
    if not (dest.is_file() and sha(dest) == chars["sha256"]):
        import onnxruntime as ort                                    # the same bytes as tools/derive_model.py, without the onnx package
        meta = ort.InferenceSession(str(d / chars["derive"]["from"]), providers=["CPUExecutionProvider"]).get_modelmeta()
        names = meta.custom_metadata_map["character"].split("\n")
        names = names[:-1] if names[-1] == "" else names
        dest.write_bytes(json.dumps(["", *names, " "], ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if sha(dest) != chars["sha256"]:
            raise SystemExit(f"{dest.name}: not the pinned content")
    print("models/ppocr-v5 ready")


def fetch_ffmpeg() -> None:
    """build/win/ffmpeg: ffmpeg.exe, ffprobe.exe, their DLLs and the licence."""
    import zipfile
    z = OUT / "cache" / FFMPEG["url"].rsplit("/", 1)[1]
    download(FFMPEG["url"], z, FFMPEG["bytes"], FFMPEG["sha256"])
    d = OUT / "ffmpeg"
    d.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(z) as a:
        for i in a.infolist():
            name = i.filename.rsplit("/", 1)[-1]
            if name and ("/bin/" in i.filename and name != "ffplay.exe" or name == "LICENSE.txt"):
                (d / name).write_bytes(a.read(i))
    print("build/win/ffmpeg ready:", sorted(p.name for p in d.iterdir()))


def icon() -> Path:
    from PIL import Image
    dest = OUT / "Sift.ico"
    dest.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(ROOT / "site/app/icons/icon-512.png") as im:
        im.convert("RGBA").save(dest, sizes=[(s, s) for s in (16, 20, 24, 32, 40, 48, 64, 128, 256)])
    return dest


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("what", nargs="+", choices=("fetch", "icon"))
    for w in ap.parse_args().what:
        if w == "fetch":
            fetch_model()
            fetch_ffmpeg()
        else:
            print(icon())
    return 0


if __name__ == "__main__":
    sys.exit(main())
