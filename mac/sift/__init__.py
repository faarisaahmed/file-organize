"""Sift Mac engine (docs/SPEC.md). `python -m sift` starts the app."""
from __future__ import annotations

import sys

__version__ = "0.1.0"

if sys.platform == "win32":                     # the same engine on Windows (docs/WINDOWS-APP.md)
    from sift.win import hook
    hook.install()
