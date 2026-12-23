# PyInstaller 6 (python tools/win_build.py app). One folder: _internal has Python, the packages and, as in the repository, the program.
import subprocess
from pathlib import Path

ROOT = Path(SPECPATH).resolve().parents[1]                     # noqa: F821
MAC = ROOT / "mac"
files = subprocess.run(["git", "ls-files", "-z", "mac/sift", "mac/vendor", "site/app"], cwd=ROOT, capture_output=True, check=True,
                       text=True, encoding="utf-8").stdout.split("\0")
ours = [f for f in files if f]
modules = [str(Path(f).relative_to("mac").with_suffix("")).replace("\\", ".").replace("/", ".") for f in ours
           if f.startswith("mac/sift/") and f.endswith(".py")]
modules = [m.removesuffix(".__init__") for m in modules]

a = Analysis(                                                  # noqa: F821
    [str(ROOT / "packaging/win/sift_app.py")],
    pathex=[str(MAC)],
    hiddenimports=[*modules, "clr", "webview.platforms.edgechromium", "webview.platforms.winforms", "tzdata"],
    datas=[(str(ROOT / f), "app/" + str(Path(f).parent).replace("\\", "/")) for f in ours] + [(str(ROOT / "build/win/COMMIT"), "app")],
    excludes=["tkinter", "pytest", "_pytest", "PyInstaller", "setuptools", "pip", "pkg_resources", "sympy", "mpmath", "IPython", "matplotlib",
              "onnxruntime.quantization", "onnxruntime.transformers", "onnxruntime.tools", "onnxruntime.training", "objc", "readline",
              "pyreadline3", "webview.platforms.cocoa", "webview.platforms.gtk", "webview.platforms.qt", "webview.platforms.android"],
    noarchive=False,
)
a.pure = [x for x in a.pure if x[0] != "sift" and not x[0].startswith("sift.")]          # read from _internal/app, as from source
exe = EXE(PYZ(a.pure), a.scripts, [], exclude_binaries=True, name="Sift", console=False, icon=str(ROOT / "build/win/Sift.ico"),          # noqa: F821
          version=str(ROOT / "build/win/version.txt"), upx=False, uac_admin=False)
COLLECT(exe, a.binaries, a.datas, name="Sift", upx=False)      # noqa: F821
