#!/usr/bin/env python3
"""Build Sift.app, the double-clickable launcher, with only the Xcode Command Line Tools (docs/SPEC.md §13.3).

    python3 mac/launcher/make_launcher.py [--out DIR] [--check]
    python3 mac/launcher/make_launcher.py --make-icon      # Sift.icns from icon-512.png; sharper: tools/make_icons.py --mac

Produces DIR/Sift.app (default: mac/launcher/Sift.app, which is gitignored):

  Contents/MacOS/Sift          stub.m compiled for arm64 / macOS 13 (clang from the Command Line Tools)
  Contents/Info.plist          this directory's Info.plist, unchanged (bundle id local.sift.app)
  Contents/Resources/Sift.icns this directory's Sift.icns
  Contents/_CodeSignature/     ad-hoc signature (codesign -s -), no Apple ID needed

The stub contains no paths: it reads ~/Library/Application Support/Sift/launch-target (written by
scripts/setup.sh) and starts that install. So one signed bundle serves every install and survives updates: macOS
keys folder-access grants to the bundle's signature, and scripts/setup.sh replaces ~/Applications/Sift.app only
when the cdhash changes. Release builds come from CI (release.yml); developers without a release run this.

Standard library only; runs with any Python 3 (including the CLT's /usr/bin/python3 or the venv's).
--check prints what is missing (clang, codesign, iconutil) and exits 1 instead of building.
"""
from __future__ import annotations

import argparse
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
STUB = HERE / "stub.m"
PLIST = HERE / "Info.plist"
ICON = HERE / "Sift.icns"
ICON_SOURCE = ROOT / "site" / "app" / "icons" / "icon-512.png"
NAME = "Sift"
BUNDLE_ID = "local.sift.app"


def clt_clang() -> str | None:
    """clang from the active developer directory, or None. Never runs /usr/bin/clang blindly: without the Command
    Line Tools that shim opens Apple's "install the developer tools" dialog."""
    try:
        r = subprocess.run(["/usr/bin/xcode-select", "-p"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    dev = r.stdout.strip()
    if r.returncode != 0 or not dev:
        return None
    for cand in (Path(dev) / "usr" / "bin" / "clang",
                 Path(dev) / "Toolchains" / "XcodeDefault.xctoolchain" / "usr" / "bin" / "clang"):
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    return None


def sdk_path() -> str | None:
    """The macOS SDK of the active developer directory (clang run by path does not find it by itself)."""
    try:
        r = subprocess.run(["/usr/bin/xcrun", "--sdk", "macosx", "--show-sdk-path"], capture_output=True, text=True,
                           timeout=30)
        if r.returncode == 0 and r.stdout.strip() and Path(r.stdout.strip()).is_dir():
            return r.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        pass
    try:
        dev = subprocess.run(["/usr/bin/xcode-select", "-p"], capture_output=True, text=True, timeout=10).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return None
    for cand in (Path(dev) / "SDKs" / "MacOSX.sdk",
                 Path(dev) / "Platforms" / "MacOSX.platform" / "Developer" / "SDKs" / "MacOSX.sdk"):
        if cand.is_dir():
            return str(cand)
    return None


def missing_tools() -> list[str]:
    out = []
    if clt_clang() is None:
        out.append("clang (install the Command Line Tools: xcode-select --install)")
    elif sdk_path() is None:
        out.append("the macOS SDK (reinstall the Command Line Tools: xcode-select --install)")
    if not os.access("/usr/bin/codesign", os.X_OK):
        out.append("/usr/bin/codesign")
    return out


def make_icon(src: Path = ICON_SOURCE, dst: Path = ICON) -> Path:
    """Sift.icns from a square PNG with sips + iconutil (both part of macOS). The artwork is inset to 80 % of the
    canvas, like other macOS app icons. Committed, so release builds do not depend on these tools' versions."""
    hires = int.from_bytes(src.read_bytes()[16:20], "big") >= 1024     # PNG header: width
    with tempfile.TemporaryDirectory() as tmp:
        iconset = Path(tmp) / "Sift.iconset"
        iconset.mkdir()
        for size in (16, 32, 128, 256, 512):
            for scale in (1, 2):
                px = size * scale
                if px > 512 and not hires:             # never blown up from a small drawing
                    continue
                name = f"icon_{size}x{size}{'@2x' if scale == 2 else ''}.png"
                inner = max(1, round(px * 0.8))
                out = iconset / name
                subprocess.run(["/usr/bin/sips", "-s", "format", "png", "-z", str(inner), str(inner), str(src),
                                "--out", str(out)], check=True, capture_output=True)
                subprocess.run(["/usr/bin/sips", "-p", str(px), str(px), str(out)], check=True, capture_output=True)
        subprocess.run(["/usr/bin/iconutil", "-c", "icns", str(iconset), "-o", str(dst)], check=True)
    return dst


def cdhash(app: Path) -> str | None:
    """The bundle's code-directory hash as codesign reports it, or None when unsigned / not a bundle."""
    r = subprocess.run(["/usr/bin/codesign", "-dvvv", str(app)], capture_output=True, text=True)
    for line in r.stderr.splitlines():
        if line.startswith("CDHash="):
            return line.split("=", 1)[1].strip()
    return None


def build(out_dir: Path) -> Path:
    clang = clt_clang()
    if clang is None:
        raise SystemExit("make_launcher: clang not found. Install the Command Line Tools (xcode-select --install), "
                         "or use the Sift.app shipped in the release.")
    out_dir.mkdir(parents=True, exist_ok=True)
    app = out_dir / f"{NAME}.app"
    with tempfile.TemporaryDirectory(dir=out_dir) as tmp:
        stage = Path(tmp) / f"{NAME}.app"
        macos = stage / "Contents" / "MacOS"
        res = stage / "Contents" / "Resources"
        macos.mkdir(parents=True)
        res.mkdir()
        shutil.copyfile(PLIST, stage / "Contents" / "Info.plist")
        (stage / "Contents" / "PkgInfo").write_text("APPL????")
        if ICON.is_file():
            shutil.copyfile(ICON, res / "Sift.icns")
        exe = macos / NAME
        sdk = sdk_path()
        if sdk is None:
            raise SystemExit("make_launcher: the macOS SDK was not found (xcode-select --install).")
        r = subprocess.run([clang, "-isysroot", sdk, "-O2", "-Wall", "-Wextra", "-Werror", "-arch", "arm64",
                            "-mmacosx-version-min=13.0", "-framework", "CoreFoundation",
                            "-o", str(exe), str(STUB)], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit(f"make_launcher: clang failed:\n{r.stderr.strip()}")
        os.chmod(exe, 0o755)
        # Ad-hoc signature over the whole bundle (seals Info.plist and Resources). TCC keys grants to it.
        s = subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", "--identifier", BUNDLE_ID, str(stage)],
                           capture_output=True, text=True)
        if s.returncode != 0:
            raise SystemExit(f"make_launcher: codesign failed: {s.stderr.strip()}")
        v = subprocess.run(["/usr/bin/codesign", "--verify", "--strict", str(stage)], capture_output=True, text=True)
        if v.returncode != 0:
            raise SystemExit(f"make_launcher: signature does not verify: {v.stderr.strip()}")
        if app.exists():
            shutil.rmtree(app)
        os.replace(stage, app)
    return app


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Build Sift.app (needs the Xcode Command Line Tools).")
    ap.add_argument("--out", default=str(HERE), help="output directory (default: mac/launcher)")
    ap.add_argument("--check", action="store_true", help="only report missing tools")
    ap.add_argument("--make-icon", action="store_true", help="regenerate Sift.icns from site/app/icons/icon-512.png")
    a = ap.parse_args(argv)
    if a.make_icon:
        print(make_icon())
        return 0
    miss = missing_tools()
    if a.check:
        for m in miss:
            print(f"missing: {m}")
        return 1 if miss else 0
    if miss:
        print("make_launcher: missing " + "; ".join(miss), file=sys.stderr)
        return 1
    app = build(Path(a.out).resolve())
    with open(app / "Contents" / "Info.plist", "rb") as f:
        bid = plistlib.load(f)["CFBundleIdentifier"]
    print(f"built {app} ({bid}, cdhash {cdhash(app)})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
