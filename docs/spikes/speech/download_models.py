"""
The ONE place Sift goes online: an explicit, opt-in, one-time download of a Whisper model file.

    python download_models.py <model_dir> base            # CLI
    from download_models import download, is_installed    # app

Design (so the privacy claim is easy to audit):
  * Python standard library only (urllib) -- no huggingface_hub, no requests, no telemetry, no token, no cookies.
  * Exactly one GET per model, to a URL pinned to an immutable git revision:
        https://huggingface.co/ggerganov/whisper.cpp/resolve/<REVISION>/ggml-<size>.bin
    which answers 302 -> an HF CDN host (seen here: us.aws.cdn.hf.co; it varies by region).  Nothing about the
    user or their files is sent: only the request itself (IP address + the User-Agent below).
  * Size and SHA-256 are pinned below; a mismatch deletes the file and raises.  (The hashes equal the Git-LFS
    oids published by the repo, and were re-computed locally in this spike.)
  * Written to <model_dir>/.<name>.part and renamed only after verification -> never a half model on disk.
  * Resumable (HTTP Range), cancellable, with a progress callback.
After this, transcribe.py needs no network at all (see prove_offline.py).
"""
from __future__ import annotations

import hashlib
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Optional

REPO = "ggerganov/whisper.cpp"                               # MIT-licensed conversions of OpenAI Whisper
REVISION = "5359861c739e955e79d9a303bcbc70fb988958b1"        # pinned commit (repo last changed 2024-10-29)
MODELS = {  # name: (bytes, sha256)
    "tiny":  (77_691_713,  "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21"),
    "base":  (147_951_465, "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe"),
    "small": (487_601_967, "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"),
    # not benchmarked in the spike; listed so the UI can offer a "best accuracy" tier later
    "large-v3-turbo-q5_0": (574_041_195, "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"),
}
USER_AGENT = "sift-model-downloader"                         # generic on purpose: no version, no machine info


class DownloadError(Exception):
    pass


def url_for(size: str) -> str:
    return f"https://huggingface.co/{REPO}/resolve/{REVISION}/ggml-{size}.bin"


def model_path(model_dir, size: str) -> Path:
    return Path(model_dir) / f"ggml-{size}.bin"


def is_installed(model_dir, size: str) -> bool:
    """Cheap check (size only).  Use verify() for the full hash."""
    p = model_path(model_dir, size)
    return p.is_file() and p.stat().st_size == MODELS[size][0]


def verify(model_dir, size: str) -> bool:
    p = model_path(model_dir, size)
    return p.is_file() and _sha256(p) == MODELS[size][1]


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download(model_dir, size: str, on_progress: Optional[Callable[[int, int], None]] = None,
             cancel: Optional[threading.Event] = None, timeout: float = 30.0) -> Path:
    """Download ggml-<size>.bin into model_dir.  on_progress(bytes_done, bytes_total).  Returns the path."""
    if size not in MODELS:
        raise DownloadError(f"unknown model {size!r}")
    total, sha = MODELS[size]
    final = model_path(model_dir, size)
    if is_installed(model_dir, size):
        return final
    Path(model_dir).mkdir(parents=True, exist_ok=True)
    part = final.with_name(f".{final.name}.part")
    have = part.stat().st_size if part.exists() else 0
    if have > total:
        part.unlink()
        have = 0
    if have < total:
        req = urllib.request.Request(url_for(size), headers={"User-Agent": USER_AGENT})
        if have:
            req.add_header("Range", f"bytes={have}-")            # resume an interrupted download
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if have and resp.status != 206:                 # server ignored Range: start over
                    have = 0
                with open(part, "ab" if have else "wb") as f:
                    while True:
                        if cancel is not None and cancel.is_set():
                            raise DownloadError("cancelled")     # the .part file stays, so it can resume
                        chunk = resp.read(1 << 18)
                        if not chunk:
                            break
                        f.write(chunk)
                        have += len(chunk)
                        if on_progress:
                            on_progress(have, total)
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise DownloadError(f"download failed: {e}") from e
    if part.stat().st_size != total or _sha256(part) != sha:
        part.unlink(missing_ok=True)
        raise DownloadError("downloaded file failed verification (wrong size or SHA-256); deleted")
    os.replace(part, final)
    return final


if __name__ == "__main__":
    md = Path(sys.argv[1]).resolve()
    for size in sys.argv[2:]:
        t = time.time()
        last = [0.0]

        def show(done, tot):
            if time.time() - last[0] > 0.5 or done == tot:
                last[0] = time.time()
                print(f"\r{size}: {done / 1e6:7.1f} / {tot / 1e6:.1f} MB", end="", file=sys.stderr)

        p = download(md, size, show)
        print(f"\n{size}: {p} ({p.stat().st_size:,} bytes, sha256 ok) in {time.time() - t:.1f}s")
