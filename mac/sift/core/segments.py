"""Locating hits inside segmented columns (docs/SPEC.md §8.6, §6.8). Twin: engine/core/segments.js.
All offsets are Unicode code points (Python str indexes are code points already)."""
from __future__ import annotations

import bisect
from typing import Any, Optional

OPEN, CLOSE = "\x02", "\x03"
_WS = frozenset(" \t\n\r\f\v")       # word separators in the symbols column (same set in segments.js)


def marker_offsets(marked: str) -> list[tuple[int, str]]:
    """[(code point offset in the UNMARKED text, marked token)] for every \\x02."""
    out: list[tuple[int, str]] = []
    pos = 0
    i, n = 0, len(marked or "")
    while i < n:
        ch = marked[i]
        if ch == OPEN:
            j = marked.find(CLOSE, i + 1)
            if j < 0:
                j = n
            tok = marked[i + 1:j].replace(OPEN, "")
            out.append((pos, tok))
            pos += len(tok)
            i = j + 1
            continue
        if ch != CLOSE:
            pos += 1
        i += 1
    return out


def _box(v: Any) -> Optional[list]:
    if v is None:
        return None
    if isinstance(v, str):
        import json
        try:
            v = json.loads(v)
        except ValueError:
            return None
    return list(v) if isinstance(v, (list, tuple)) else None


def locate(marked_full_text: str, col: str, segs: list[dict], kind: Optional[str]) -> list[dict]:
    """-> [{charStart, t?, page?, line?, box?, symbol?}] per marker, in order."""
    hits = marker_offsets(marked_full_text)
    out: list[dict] = []
    if col == "symbols":
        sym_rows = sorted([s for s in segs or [] if s.get("symbol")], key=lambda s: (s.get("line") or 0,
                                                                                      s.get("char_start") or 0))
        text = marked_full_text.replace(OPEN, "").replace(CLOSE, "")
        for off, tok in hits:
            h: dict = {"charStart": off, "symbol": tok}
            # The column holds each name followed by its split words ("parse_invoice parse invoice"), and FTS
            # tokenizes "parse_invoice" as two words: a plain-word query marks only "parse". The whitespace-
            # delimited word around the marker is the symbol name the hit belongs to.
            a = off
            while a > 0 and text[a - 1] not in _WS:
                a -= 1
            b = off + len(tok)
            while b < len(text) and text[b] not in _WS:
                b += 1
            word = text[a:b]
            for want in dict.fromkeys((tok.casefold(), word.casefold())):
                s = next((s for s in sym_rows if str(s["symbol"]).casefold() == want), None)
                if s is not None:
                    h["symbol"] = s["symbol"]
                    if s.get("line") is not None:
                        h["line"] = int(s["line"])
                    break
            out.append(h)
        return out
    if col == "content" and kind == "code":
        text = marked_full_text.replace(OPEN, "").replace(CLOSE, "")
        for off, _tok in hits:
            out.append({"charStart": off, "line": 1 + text.count("\n", 0, off)})
        return out
    use = [s for s in segs or [] if s.get("symbol") is None]
    if col == "content":
        use = [s for s in use if s.get("page") is not None]
    use.sort(key=lambda s: s["char_start"])
    starts = [s["char_start"] for s in use]
    for off, _tok in hits:
        h = {"charStart": off}
        k = bisect.bisect_right(starts, off) - 1
        if k >= 0:
            s = use[k]
            if s.get("t_start") is not None:
                h["t"] = float(s["t_start"])
            if s.get("page") is not None:
                h["page"] = int(s["page"])
            b = _box(s.get("box"))
            if b is not None:
                h["box"] = b
        out.append(h)
    return out
