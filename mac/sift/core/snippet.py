"""Safe snippets and reasons (docs/SPEC.md §8.6, §6.8). Twin: engine/core/snippet.js (vectors: snippet.json).

Markers: \\x02 opens and \\x03 closes a match (produced by FTS5 highlight()/snippet() with char(2)/char(3)).
Output HTML only ever contains <mark>…</mark>; everything else is escaped.
"""
from __future__ import annotations

import re
from typing import Any, Optional

from sift.core import segments as _segments
from sift.core import shared as _shared

OPEN, CLOSE = "\x02", "\x03"
_ESC = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}
FULL_COLS = ("content", "ocr", "transcript")


def strip_markers(s: str) -> str:
    return (s or "").replace(OPEN, "").replace(CLOSE, "")


def escape_marked(s: str) -> str:
    """HTML-escape & < > " ' and turn markers into <mark>/</mark>; stray closers are dropped, an unclosed
    <mark> is closed at the end; nested openers are ignored."""
    out: list[str] = []
    open_ = False
    for ch in s or "":
        if ch == OPEN:
            if not open_:
                out.append("<mark>")
                open_ = True
        elif ch == CLOSE:
            if open_:
                out.append("</mark>")
                open_ = False
        else:
            out.append(_ESC.get(ch, ch))
    if open_:
        out.append("</mark>")
    return "".join(out)


_TOKEN = re.compile(r"<mark>|</mark>|&(?:amp|lt|gt|quot|#39);|.", re.S)


def trim_snippet(html: str, max_cp: int = 240) -> str:
    """Cut escaped+marked HTML to at most `max_cp` code points of TEXT (entities count as one), centred on the
    first <mark>; adds '…' at cut ends (the ellipsis is not counted) and keeps <mark> balanced."""
    toks = _TOKEN.findall(html or "")
    text_idx = [i for i, t in enumerate(toks) if t not in ("<mark>", "</mark>")]
    if len(text_idx) <= max_cp:
        return html or ""
    first = next((i for i, t in enumerate(toks) if t == "<mark>"), None)
    if first is None:
        center = 0
    else:
        center = sum(1 for i in text_idx if i < first)
    start = max(0, center - max_cp // 3)
    if start + max_cp > len(text_idx):
        start = len(text_idx) - max_cp
    end = start + max_cp
    # snap start to a word boundary when cheap
    lo, hi = text_idx[start], text_idx[end - 1]
    inside = False
    for i in range(0, lo):
        if toks[i] == "<mark>":
            inside = True
        elif toks[i] == "</mark>":
            inside = False
    out: list[str] = []
    if start > 0:
        out.append("…")
    if inside:
        out.append("<mark>")
    for i in range(lo, hi + 1):
        t = toks[i]
        if t == "<mark>":
            inside = True
        elif t == "</mark>":
            inside = False
        out.append(t)
    if inside:
        out.append("</mark>")
    if end < len(text_idx):
        out.append("…")
    return "".join(out)


def marks_of(marked: str) -> tuple[str, list[list[int]]]:
    """Strip markers; return (text, [[start, end], …]) in code points of the stripped text."""
    out: list[str] = []
    marks: list[list[int]] = []
    pos = 0
    start: Optional[int] = None
    for ch in marked or "":
        if ch == OPEN:
            if start is None:
                start = pos
        elif ch == CLOSE:
            if start is not None:
                if pos > start:
                    marks.append([start, pos])
                start = None
        else:
            out.append(ch)
            pos += 1
    if start is not None and pos > start:
        marks.append([start, pos])
    return "".join(out), marks


def extend_marks(marked: str) -> str:
    """Grow every marked range to whole tokens (letters and digits): a trigram highlight marks 'harb' inside 'Harbour';
    the reason then shows the token that starts with it (docs/V2-PLAN.md §7.3). Overlapping ranges merge."""
    text, marks = marks_of(marked)
    if not marks:
        return marked
    spans: list[list[int]] = []
    n = len(text)
    for a, b in marks:
        while a > 0 and text[a - 1].isalnum():
            a -= 1
        while b < n and text[b].isalnum():
            b += 1
        if spans and a <= spans[-1][1]:
            spans[-1][1] = max(spans[-1][1], b)
        else:
            spans.append([a, b])
    out: list[str] = []
    pos = 0
    for a, b in spans:
        out.append(text[pos:a] + OPEN + text[a:b] + CLOSE)
        pos = b
    out.append(text[pos:])
    return "".join(out)


def _first_marked_token(s: str) -> Optional[str]:
    i = s.find(OPEN)
    if i < 0:
        return None
    j = s.find(CLOSE, i + 1)
    return s[i + 1:(j if j >= 0 else len(s))]


def _reason_kind(col: str, row: dict, loc: dict) -> str:
    kind = row.get("kind")
    if col == "ocr":
        if kind == "video":
            return "video_text"
        if kind == "image":
            return "screenshot_text" if (int(row.get("cats") or 0) & 1) else "photo_text"
        if loc.get("page") is not None or kind == "pdf":
            return "scan_page"
        return "photo_text"
    if col == "transcript":
        return "speech"
    if col == "content":
        if kind == "code":
            return "code"
        if loc.get("page") is not None:
            return "page"
        return "text"
    if col == "symbols":
        return "code"
    return {"tags": "tag", "labels": "label", "path": "folder", "title": "title", "meta": "meta",
            "name": "filename"}.get(col, "text")


def _priority(shared: Optional[dict]) -> list[str]:
    return list(_shared.C(shared, "search.reasonPriority",
                          ["symbols", "content", "ocr", "transcript", "labels", "tags", "title", "meta", "path",
                           "name"]))


def marked_cols(row: dict, shared: Optional[dict] = None) -> list[str]:
    hl = row.get("hl") or {}
    return [c for c in _priority(shared) if OPEN in (hl.get(c) or "")]


def _window_around(full: str, max_cp: int) -> str:
    """For a full highlight(): a ~max_cp window of raw text around the first marker (keeps markers)."""
    i = full.find(OPEN)
    if i < 0:
        return full[:max_cp]
    start = max(0, i - max_cp // 3)
    # do not start inside a marker pair
    end = min(len(full), start + max_cp + 40)
    piece = full[start:end]
    # rebalance: an opener before `start` that is still open
    before = full[:start]
    if before.rfind(OPEN) > before.rfind(CLOSE):
        piece = OPEN + piece
    return ("…" if start > 0 else "") + piece


def make_reason(row: dict, cq: Any = None, shared: Optional[dict] = None) -> Optional[dict]:
    """First column in reasonPriority with a marker -> Reason; None if no column has one."""
    cols = marked_cols(row, shared)
    if not cols:
        return None
    col = cols[0]
    hl = row["hl"][col]
    max_cp = int(_shared.C(shared, "search.snippetMaxChars", 240))
    full = set(row.get("full") or ())
    loc: dict = {}
    segs_all = row.get("segments") or {}
    if col in FULL_COLS and col in full:
        seg_col = col
        hits = _segments.locate(hl, col, segs_all.get(seg_col) or [], row.get("kind"))
        if hits:
            loc = hits[0]
        text = _window_around(hl, max_cp)
    elif col == "symbols":
        sym = _first_marked_token(hl)
        if sym:
            hits = _segments.locate(hl, "symbols", segs_all.get("symbol") or [], row.get("kind"))
            if hits:
                loc = hits[0]
            else:
                loc = {"symbol": sym}
        text = hl
    else:
        text = hl
    html = trim_snippet(escape_marked(text), max_cp)
    reason: dict = {"kind": _reason_kind(col, row, loc), "snippetHtml": html, "col": col}
    for k in ("t", "page", "line", "box", "symbol"):
        if loc.get(k) is not None:
            reason[k] = loc[k]
    if col == "tags":
        tok = _first_marked_token(hl)
        tags = row.get("tags") or []
        match = next((t for t in tags if tok and tok.casefold() in t.casefold()), None)
        reason["tag"] = match or (tok or "")
    elif col == "labels":
        reason["label"] = _first_marked_token(hl) or ""
    elif col == "path":
        reason["folder"] = row.get("folder") or ""
    return reason


def more_reasons(row: dict, shared: Optional[dict] = None) -> int:
    return max(0, len(marked_cols(row, shared)) - 1)
