"""Start of Sift.exe. The program itself lies next to it as in the repository (_internal/app/mac/sift, _internal/app/site/app)."""
import os
import sys

APP = os.path.join(sys._MEIPASS, "app")  # type: ignore[attr-defined]
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(APP, "mac"))
for name in ("stdout", "stderr"):                            # a program with a window has none, unless somebody listens
    if getattr(sys, name) is None:
        setattr(sys, name, open(os.devnull, "w", encoding="utf-8"))
    else:
        getattr(sys, name).reconfigure(encoding="utf-8")
try:
    with open(os.path.join(APP, "COMMIT"), encoding="ascii") as fh:
        os.environ.setdefault("SIFT_COMMIT", fh.read().strip())
except OSError:
    pass

from sift.win.main import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
