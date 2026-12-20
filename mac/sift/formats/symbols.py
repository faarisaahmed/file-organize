"""Code symbols for the text stage (docs/SPEC.md §6.7 "Extracted.symbol_defs", §8.6; owner P03).

The definitions come from the per-language regex families in site/app/shared/languages.json (`symbols`), applied
by sift.core.lang.Detector.symbols - the same rules as the browser's lang.js - so both engines index the same
names. This module adds what the index needs on top:

    defs = symbol_defs("Python", text)   -> [(name, line, char_start, char_end), ...]   code points into `text`
    symbols_column(defs)                 -> "parse_invoice parse invoice InvoiceTotals invoice totals ..."

`text` must already have '\\n' line ends (the code extractor normalises CR/CRLF before storing content), so line
numbers and code-point offsets agree with what `doc_text.content` holds and with core.segments.locate.
"""
from __future__ import annotations

import re
from typing import Optional

from sift.core import identifiers as _ids
from sift.core import lang as _lang

MAX_SYMBOLS = 1000


def _line_starts(text: str) -> list[int]:
    starts = [0]
    i = text.find("\n")
    while i >= 0:
        starts.append(i + 1)
        i = text.find("\n", i + 1)
    return starts


def symbol_defs(language: Optional[str], text: str, max_chars: int = 2_000_000,
                max_symbols: int = MAX_SYMBOLS) -> list[tuple[str, int, int, int]]:
    """(name, line, char_start, char_end) of every definition, in source order. char_* are code points into
    `text` (the first word-bounded occurrence of the name on its line)."""
    if not language or not text:
        return []
    try:
        found = _lang.detector().symbols(language, text, max_chars=max_chars, max_symbols=max_symbols)
    except Exception:
        return []
    if not found:
        return []
    starts = _line_starts(text)
    out: list[tuple[str, int, int, int]] = []
    seen_start: set[int] = set()
    for s in found:
        name, line = s["name"], int(s["line"])
        if line < 1 or line > len(starts):
            continue
        a = starts[line - 1]
        b = starts[line] - 1 if line < len(starts) else len(text)
        seg = text[a:b]
        m = re.search(r"(?<![\w$])" + re.escape(name) + r"(?![\w$])", seg)
        idx = m.start() if m else seg.find(name)
        if idx < 0:
            continue
        cs = a + idx
        if cs in seen_start:          # segments are keyed (file_id, col, char_start)
            continue
        seen_start.add(cs)
        out.append((name, line, cs, cs + len(name)))
    return out


def symbols_column(defs: list[tuple[str, int, int, int]]) -> str:
    """doc_text.symbols: each distinct name followed by its split parts (core.identifiers.symbols_text)."""
    names: list[str] = []
    seen: set[str] = set()
    for name, *_ in defs:
        if name not in seen:
            seen.add(name)
            names.append(name)
    return _ids.symbols_text(names)


__all__ = ["symbol_defs", "symbols_column", "MAX_SYMBOLS"]
