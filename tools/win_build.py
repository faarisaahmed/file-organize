#!/usr/bin/env python3
"""Everything around the Windows program that is not the program (docs/WINDOWS-APP.md §7). Runs on Windows (build) or anywhere (fetch).

    python tools/win_build.py fetch       models/ppocr-v5, models/clip-words and build/win/ffmpeg: pinned files, checked by SHA-256
    python tools/win_build.py icon        build/win/Sift.ico from site/app/icons/icon-512.png (the one source of the icon)
    python tools/win_build.py app         build/win/dist/Sift: the program (PyInstaller, one folder)
    python tools/win_build.py check       the readers of the built program work in the sandbox
    python tools/win_build.py installer   build/win/Sift-Setup-<version>-x64.exe (Inno Setup, on the PC already)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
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


def fetch_words() -> None:
    """models/clip-words: the word list of the photo model. It comes with the program because its host answers with a redirect to
    itself, which the program's own download rule refuses (docs/SPEC.md §6.10.5); the model is a download with consent."""
    spec = next(m for m in json.loads((ROOT / "site/app/shared/models-web.json").read_text("utf-8"))["models"] if m["id"] == "tinyclip-39m")
    f = next(f for f in spec["files"] if f["name"] == "tokenizer.json")
    download(spec["base"] + f["name"], ROOT / "models/clip-words/tokenizer.json", f["bytes"], f["sha256"])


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


def version() -> str:
    import re
    return re.search(r'__version__ = "([\d.]+)"', (ROOT / "mac/sift/__init__.py").read_text("utf-8")).group(1)


VERSION_INFO = """VSVersionInfo(
  ffi=FixedFileInfo(filevers=({n}), prodvers=({n}), mask=0x3f, flags=0x0, OS=0x40004, fileType=0x1, subtype=0x0, date=(0, 0)),
  kids=[StringFileInfo([StringTable('040904B0', [StringStruct('FileDescription', 'Sift'), StringStruct('ProductName', 'Sift'),
    StringStruct('FileVersion', '{v}'), StringStruct('ProductVersion', '{v}'), StringStruct('OriginalFilename', 'Sift.exe'),
    StringStruct('LegalCopyright', 'MIT licence')])]), VarFileInfo([VarStruct('Translation', [1033, 1200])])])
"""


def licences(dest: Path) -> None:
    """The licence of everything that is in the program."""
    from importlib.metadata import distributions
    build_only = {"pyinstaller", "pyinstaller-hooks-contrib", "altgraph", "pefile", "pywin32-ctypes", "setuptools", "pip", "wheel", "sympy", "mpmath"}
    dest.mkdir(parents=True, exist_ok=True)
    rows, bare = [], []
    for d in sorted(distributions(), key=lambda d: d.metadata["Name"].lower()):
        name = d.metadata["Name"]
        if name.lower() in build_only:
            continue
        texts = [f for f in d.files or [] if ".dist-info" in str(f) and any(w in f.name.upper() for w in ("LICEN", "NOTICE", "COPYING"))]
        for i, f in enumerate(texts):
            shutil.copyfile(d.locate_file(f), dest / f"{name}-{d.version}{f'-{i}' if i else ''}.txt")
        kind = d.metadata.get("License-Expression") or next((c.rsplit(" :: ", 1)[1] for c in d.metadata.get_all("Classifier") or []
                                                            if c.startswith("License ::")), "") or (d.metadata.get("License") or "").split("\n")[0]
        rows.append(f"{name} {d.version}: {kind}  {d.metadata.get('Home-page') or ''}".rstrip())
        if not texts:
            bare.append(name)
    shutil.copyfile(Path(sys.base_prefix) / "LICENSE.txt", dest / "Python.txt")
    shutil.copyfile(OUT / "ffmpeg" / "LICENSE.txt", dest / "FFmpeg.txt")
    for f in (ROOT / "LICENSE", *(ROOT / "LICENSES").glob("*-MIT.txt"), ROOT / "LICENSES/models/ppocr-v5.txt", ROOT / "LICENSES/models/tinyclip-39m.txt", ROOT / "LICENSES/models/silero-vad.txt"):
        shutil.copyfile(f, dest / (f.name if f.suffix else "Sift.txt"))
    (dest / "README.txt").write_text(
        "Sift's own source is MIT licensed (Sift.txt). It comes with these programs and packages; their licences are in this folder.\n"
        "Two of them are under the GNU General Public License, so its terms apply when you pass on this program as a whole.\n"
        "They are not changed; their source:\n"
        "  mutagen (GPL-2.0-or-later): https://github.com/quodlibet/mutagen\n"
        "  pillow_heif, with libheif, libde265 and x265 (GPL-2.0 as a whole): https://github.com/bigcat88/pillow_heif,\n"
        "    https://github.com/strukturag/libheif, https://github.com/strukturag/libde265, https://bitbucket.org/multicoreware/x265_git\n"
        "Sift's source: https://github.com/faarisaahmed/file-organize\n\n"
        f"Python {sys.version.split()[0]} (Python.txt)\n"
        "FFmpeg 9.1, a separate program in the folder ffmpeg, under the LGPL (FFmpeg.txt). It is not changed and can be replaced by another build.\n"
        f"  Build: {FFMPEG['url']}\n  Source: https://github.com/FFmpeg/FFmpeg (commit b19b76de55), build scripts: https://github.com/BtbN/FFmpeg-Builds\n"
        "PP-OCRv5 (text in photos), Apache 2.0 (ppocr-v5.txt)\nWord list of TinyCLIP (photo search), MIT (tinyclip-39m.txt)\n\n" + "\n".join(rows)
        + (f"\n\nNo licence file in the package itself: {', '.join(bare)}" if bare else "") + "\n", "utf-8")


def check(exe: Path) -> None:
    """The readers of the built program answer from inside the sandbox."""
    import tempfile
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as t:
        out = Path(t) / "check.json"
        subprocess.run([str(exe), "--check", str(out)], env={**os.environ, "SIFT_DATA_DIR": str(Path(t) / "data")}, timeout=600)
        note = Path(os.environ.get("TEMP", t)) / "reader-start.log"
        text = out.read_text("utf-8") if out.is_file() else "no answer\n" + (note.read_text("utf-8") if note.is_file() else "")
        print(text)
        if not out.is_file() or not json.loads(text)["ok"]:
            raise SystemExit("the readers do not work in the sandbox")


def file_list(d: Path) -> None:
    """sift-files.txt: what an update may delete (packaging/win/Sift.iss)."""
    app_id = (ROOT / "packaging/win/Sift.iss").read_text("utf-8").split("AppId={{", 1)[1].split("}", 1)[0]
    names = sorted(str(f.relative_to(d)) for f in d.rglob("*") if f.is_file())
    if not all(n.isascii() and ".." not in n for n in names):
        raise SystemExit("a file name the installer would not delete")
    (d / "sift-files.txt").write_text("\n".join([f"Sift {app_id}", *names, "sift-files.txt"]) + "\n", "ascii")


def app() -> Path:
    import compileall
    from py_compile import PycInvalidationMode
    v = version()
    icon()
    commit = os.environ.get("GITHUB_SHA") or subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True).stdout
    (OUT / "COMMIT").write_text(commit.strip()[:12], "ascii")
    (OUT / "version.txt").write_text(VERSION_INFO.format(v=v, n=", ".join((v.split(".") + ["0"] * 4)[:4])), "utf-8")
    shutil.rmtree(OUT / "dist", ignore_errors=True)
    subprocess.run([sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--log-level", "WARN", "--distpath", str(OUT / "dist"),
                    "--workpath", str(OUT / "work"), str(ROOT / "packaging/win/Sift.spec")], check=True)
    d = OUT / "dist" / "Sift"
    if not compileall.compile_dir(d / "_internal/app/mac", quiet=1, invalidation_mode=PycInvalidationMode.UNCHECKED_HASH, stripdir=str(d / "_internal/app")):
        raise SystemExit("a module does not compile")
    shutil.copytree(OUT / "ffmpeg", d / "ffmpeg")
    for m in (MODEL, "clip-words"):
        shutil.copytree(ROOT / "models" / m, d / "models" / m)
    licences(d / "licenses")
    file_list(d)
    sizes: dict = {}
    for f in d.rglob("*"):
        if f.is_file():
            top = f.relative_to(d).parts
            k = "/".join(top[:2] if top[0] == "_internal" and len(top) > 2 else top[:1])
            sizes[k] = sizes.get(k, 0) + f.stat().st_size
    for k, n in sorted(sizes.items(), key=lambda x: -x[1])[:25]:
        print(f"{n / 1e6:8.1f} MB  {k}")
    print(f"{sum(sizes.values()) / 1e6:8.1f} MB  in all")
    return d


def installer() -> Path:
    exe = shutil.which("iscc") or r"C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
    subprocess.run([exe, "/Qp", f"/DVersion={version()}", f"/DRoot={ROOT}", str(ROOT / "packaging/win/Sift.iss")], check=True)
    out = OUT / f"Sift-Setup-{version()}-x64.exe"
    print(f"{out.name}  {out.stat().st_size:,} bytes  sha256 {sha(out)}")
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("what", nargs="+", choices=("fetch", "icon", "app", "check", "installer"))
    for w in ap.parse_args().what:
        if w == "fetch":
            fetch_model()
            fetch_words()
            fetch_ffmpeg()
        else:
            print({"icon": icon, "app": app, "check": lambda: check(OUT / "dist/Sift/Sift.exe"), "installer": installer}[w]())
    return 0


if __name__ == "__main__":
    sys.exit(main())
