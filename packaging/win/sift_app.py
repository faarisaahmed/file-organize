"""Start of Sift.exe. The program itself lies next to it as in the repository (_internal/app/mac/sift, _internal/app/site/app)."""
import io
import os
import sys

APP = os.path.join(sys._MEIPASS, "app")  # type: ignore[attr-defined]
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(APP, "mac"))


class Nowhere(io.TextIOBase):
    encoding = "utf-8"

    def writable(self) -> bool:
        return True

    def write(self, s: str) -> int:
        return len(s)


for name in ("stdout", "stderr"):                            # a program with a window has none, unless somebody listens
    if getattr(sys, name) is None:
        setattr(sys, name, Nowhere())                        # not the NUL device: a reader's container may not open it
    else:
        getattr(sys, name).reconfigure(encoding="utf-8")
try:
    with open(os.path.join(APP, "COMMIT"), encoding="ascii") as fh:
        os.environ.setdefault("SIFT_COMMIT", fh.read().strip())
except OSError:
    pass


def run() -> int:
    try:
        from sift.win.main import main
        return main(sys.argv[1:])
    except Exception:
        if not (len(sys.argv) > 1 and sys.argv[1] in ("--sift-reader", "--quit", "--remove-sandbox", "--check")):
            raise                                            # the program itself: Windows shows what went wrong
        import traceback                                     # a helper: nobody is there to close a message box
        try:
            with open(os.path.join(os.environ.get("SIFT_READER_TMP") or os.environ["TEMP"], "reader-start.log"), "w", encoding="utf-8") as fh:
                fh.write(traceback.format_exc())
        finally:
            os._exit(3)


if __name__ == "__main__":
    sys.exit(run())
