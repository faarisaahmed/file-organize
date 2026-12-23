"""Models that come with the Windows program (docs/WINDOWS-APP.md §1): text in photos (PP-OCRv5, 13 MB, Apache-2.0).

The installer brings them (tools/win_build.py fetches them, pinned by SHA-256 in site/app/shared/models-web.json); the program
itself never downloads them.
"""
from __future__ import annotations

import os
import sys
import threading
from pathlib import Path
from typing import Any, Optional

from sift import paths

OCR = "ppocr-v5"
_lock = threading.Lock()
_sessions: dict[str, Any] = {}


def folder(model: str) -> Optional[Path]:
    cands = []
    if os.environ.get("SIFT_BUNDLED_MODELS"):
        cands.append(Path(os.environ["SIFT_BUNDLED_MODELS"]))
    cands.append(Path(sys.executable).parent / "models" if getattr(sys, "frozen", False) else paths.REPO_ROOT / "models")
    for c in cands:
        if (c / model).is_dir():
            return c / model
    return None


def threads() -> int:
    return max(1, min(4, (os.cpu_count() or 2) // 2))


def session(model: str, name: str) -> Any:
    """One ONNX Runtime session per file and process. Its usage events to Windows are switched off first."""
    import onnxruntime as ort
    with _lock:
        key = f"{model}/{name}"
        if key not in _sessions:
            d = folder(model)
            if d is None:
                raise FileNotFoundError(f"model {model} is not installed")
            if hasattr(ort, "disable_telemetry_events"):
                ort.disable_telemetry_events()
            o = ort.SessionOptions()
            o.intra_op_num_threads, o.inter_op_num_threads = threads(), 1
            o.log_severity_level = 3
            # as bytes: with a path ONNX Runtime also asks for the folders above, which a sandboxed reader may not see
            _sessions[key] = ort.InferenceSession((d / name).read_bytes(), o, providers=["CPUExecutionProvider"])
        return _sessions[key]


def run(model: str, name: str) -> Any:
    s = session(model, name)
    first = s.get_inputs()[0].name
    return lambda x: s.run(None, {first: x})[0]
