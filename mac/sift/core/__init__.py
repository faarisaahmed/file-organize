"""Shared pure logic (docs/SPEC.md §6.8). Python is the source of truth; engine/core/*.js are ports that must
reproduce tests/vectors/*.json exactly. No I/O except loading the shared JSON once (shared.py)."""
from __future__ import annotations
