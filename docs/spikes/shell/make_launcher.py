#!/usr/bin/env python3
"""Build double-clickable launchers for Sift with only the Xcode Command Line Tools.

    .venv/bin/python make_launcher.py [--out DIR] [--entry run_demo.py] [--name Sift]

Produces in DIR (default: ./dist):

  Sift.app            RECOMMENDED. A ~50 KB native stub (C, compiled with clang) that
                      dlopen()s libpython and runs the app IN-PROCESS, the same trick
                      py2app uses. Because the running process's main executable is
                      Sift.app/Contents/MacOS/Sift:
                        - Dock, Cmd-Tab and the menu bar say "Sift" with Sift's icon
                        - NSBundle.mainBundle() is Sift.app (bundle id local.sift.app)
                        - macOS privacy prompts and System Settings list "Sift"
                      Requires a python built with --enable-shared (pyenv on this
                      machine is: Py_ENABLE_SHARED=1) or a framework build.

  Sift (script).app   Fallback when clang or libpython*.dylib is missing: the bundle
                      executable is a shell script that exec's the venv python. Works,
                      but the process identity becomes python3.10 (Dock/menu say
                      "python", privacy prompts name python3.10).

  Sift.command        Simplest possible: double-click opens Terminal and runs the app.
                      Terminal window stays visible; privacy prompts name Terminal.

Nothing is installed; drag Sift.app to /Applications or the Dock if wanted. The
paths to the project and venv are baked in, so re-run this after moving the project.
"""
from __future__ import annotations

import argparse
import os
import plistlib
import shutil
import subprocess
import sys
import sysconfig
from pathlib import Path

HERE = Path(__file__).resolve().parent

STUB_C = r"""
// Sift launcher stub: run CPython inside THIS process so the app's identity is the bundle.
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifndef LIBPYTHON
#error "define LIBPYTHON, VENV_PYTHON, ENTRY, WORKDIR"
#endif

int main(int argc, char **argv) {
    void *h = dlopen(LIBPYTHON, RTLD_NOW | RTLD_GLOBAL);
    if (!h) { fprintf(stderr, "Sift: cannot load %s: %s\n", LIBPYTHON, dlerror()); return 111; }
    int (*py_main)(int, char **) = (int (*)(int, char **))dlsym(h, "Py_BytesMain");
    if (!py_main) { fprintf(stderr, "Sift: Py_BytesMain not found\n"); return 112; }

    // Finder starts apps with cwd=/ and a minimal PATH; give the app a sane world.
    chdir(WORKDIR);
    setenv("PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", 1);
    setenv("PYTHONUNBUFFERED", "1", 1);
    unsetenv("PYTHONHOME"); unsetenv("PYTHONPATH");

    // argv[0] = the venv's python: CPython derives sys.executable from it, finds
    // pyvenv.cfg next to it and activates the venv - no activation script needed.
    char **args = calloc((size_t)argc + 3, sizeof(char *));
    int n = 0;
    args[n++] = VENV_PYTHON;
    args[n++] = ENTRY;
    for (int i = 1; i < argc; i++) {
        if (strncmp(argv[i], "-psn_", 5) == 0) continue;   // legacy Finder process-serial arg
        args[n++] = argv[i];
    }
    return py_main(n, args);
}
"""


def info_plist(name: str, bundle_id: str, executable: str) -> dict:
    return {
        "CFBundleName": name,
        "CFBundleDisplayName": name,
        "CFBundleIdentifier": bundle_id,
        "CFBundleExecutable": executable,
        "CFBundlePackageType": "APPL",
        "CFBundleVersion": "0.1.0",
        "CFBundleShortVersionString": "0.1.0",
        "CFBundleInfoDictionaryVersion": "6.0",
        "LSMinimumSystemVersion": "13.0",
        "NSHighResolutionCapable": True,
        "NSRequiresAquaSystemAppearance": False,      # follow light/dark
        "LSApplicationCategoryType": "public.app-category.productivity",
        # Shown inside the macOS consent prompts ("Sift would like to access files in your Documents folder").
        "NSDocumentsFolderUsageDescription": "Sift reads the files in folders you add so you can search inside them. Nothing leaves this Mac.",
        "NSDesktopFolderUsageDescription": "Sift reads the files in folders you add so you can search inside them. Nothing leaves this Mac.",
        "NSDownloadsFolderUsageDescription": "Sift reads the files in folders you add so you can search inside them. Nothing leaves this Mac.",
        "NSRemovableVolumesUsageDescription": "Sift reads the files on drives you add so you can search inside them. Nothing leaves this Mac.",
        "NSNetworkVolumesUsageDescription": "Sift reads the files on network folders you add so you can search inside them.",
        # The app only ever talks to 127.0.0.1 over plain http.
        "NSAppTransportSecurity": {"NSAllowsLocalNetworking": True},
    }


def libpython_path() -> Path | None:
    libdir = sysconfig.get_config_var("LIBDIR") or ""
    for key in ("LDLIBRARY", "INSTSONAME"):
        n = sysconfig.get_config_var(key)
        if n and n.endswith(".dylib") and (Path(libdir) / n).exists():
            return (Path(libdir) / n).resolve()
    fw = sysconfig.get_config_var("PYTHONFRAMEWORKPREFIX")
    if fw and sysconfig.get_config_var("PYTHONFRAMEWORK"):
        cand = Path(fw) / "Python.framework" / "Versions" / sysconfig.get_python_version() / "Python"
        if cand.exists():
            return cand
    return None


def make_bundle(app: Path, name: str, bundle_id: str) -> Path:
    shutil.rmtree(app, ignore_errors=True)
    (app / "Contents" / "MacOS").mkdir(parents=True)
    (app / "Contents" / "Resources").mkdir()
    with open(app / "Contents" / "Info.plist", "wb") as f:
        plistlib.dump(info_plist(name, bundle_id, name), f)
    (app / "Contents" / "PkgInfo").write_text("APPL????")
    return app / "Contents" / "MacOS" / name


def build_native_app(out: Path, name: str, entry: Path, venv_python: Path) -> Path | None:
    lib = libpython_path()
    clang = shutil.which("clang")
    if not lib or not clang:
        print(f"  skip native stub (libpython: {lib}, clang: {clang})")
        return None
    app = out / f"{name}.app"
    exe = make_bundle(app, name, "local.sift.app")
    src = out / "_stub.c"
    src.write_text(STUB_C)

    def D(k, v):
        return f'-D{k}="{v}"'
    r = subprocess.run([clang, "-O2", "-arch", "arm64" if os.uname().machine == "arm64" else "x86_64",
                        "-mmacosx-version-min=13.0", D("LIBPYTHON", lib), D("VENV_PYTHON", venv_python),
                        D("ENTRY", entry), D("WORKDIR", entry.parent), "-o", str(exe), str(src)],
                       capture_output=True, text=True)
    src.unlink()
    if r.returncode != 0:
        print("  clang failed:", r.stderr.strip()[:400])
        shutil.rmtree(app, ignore_errors=True)
        return None
    # Ad-hoc signature over the whole bundle (seals Info.plist). No Apple ID needed.
    # TCC keys its grants to this signature: rebuilding the stub = macOS asks again.
    s = subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", str(app)], capture_output=True, text=True)
    print(f"  {app.name}: stub {exe.stat().st_size} bytes, codesign rc={s.returncode} {s.stderr.strip()}")
    return app


def build_script_app(out: Path, name: str, entry: Path, venv_python: Path) -> Path:
    app = out / f"{name} (script).app"
    exe = make_bundle(app, name, "local.sift.app.script")
    exe.write_text(f"""#!/bin/sh
# exec: no extra shell process; but the process image becomes python (see docstring).
cd "{entry.parent}" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
exec "{venv_python}" "{entry}" "$@"
""")
    os.chmod(exe, 0o755)
    return app


def build_command(out: Path, name: str, entry: Path, venv_python: Path) -> Path:
    cmd = out / f"{name}.command"
    cmd.write_text(f"""#!/bin/sh
cd "{entry.parent}" || exit 1
exec "{venv_python}" "{entry}" "$@"
""")
    os.chmod(cmd, 0o755)
    return cmd


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(HERE / "dist"))
    ap.add_argument("--entry", default=str(HERE / "run_demo.py"))
    ap.add_argument("--name", default="Sift")
    a = ap.parse_args()
    out = Path(a.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    entry = Path(a.entry).resolve()
    # NOT `python3`: under pyenv the shim resolves per-directory (.python-version),
    # so a launcher must always name the venv interpreter by absolute path.
    venv_python = Path(sys.prefix) / "bin" / "python"
    if sys.prefix == sys.base_prefix:
        print("warning: not running inside a venv; the launcher will use", venv_python)
    print("building launchers in", out)
    build_native_app(out, a.name, entry, venv_python)
    print(" ", build_script_app(out, a.name, entry, venv_python).name)
    print(" ", build_command(out, a.name, entry, venv_python).name)
    return 0


if __name__ == "__main__":
    sys.exit(main())
