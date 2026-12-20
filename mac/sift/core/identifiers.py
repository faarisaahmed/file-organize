"""Identifier and name splitting for the search document (docs/SPEC.md §5.1, §6.8)."""
from __future__ import annotations

import re

_PARTS = re.compile(r"[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+")
_SEP = re.compile(r"[^0-9A-Za-z\u00C0-\uFFFF]+")


def split_identifier(s: str) -> list[str]:
    """'getUserName' -> ['get', 'user', 'name']; 'parse_http_response' -> ['parse', 'http', 'response'];
    'HTTPServer2' -> ['http', 'server', '2']. Lower-cased; ASCII letter/digit runs only."""
    out: list[str] = []
    for chunk in _SEP.split(s or ""):
        if not chunk:
            continue
        parts = _PARTS.findall(chunk)
        if not parts:
            out.append(chunk.lower())
        else:
            out.extend(p.lower() for p in parts)
    return out


def symbols_text(names: list[str]) -> str:
    """'getUserName' -> 'getUserName get user name' for every distinct name (the doc_text.symbols column)."""
    out: list[str] = []
    seen: set[str] = set()
    for n in names:
        if not n or n in seen:
            continue
        seen.add(n)
        parts = split_identifier(n)
        out.append(n)
        if len(parts) > 1:
            out.extend(parts)
    return " ".join(out)


def name_text(filename: str) -> str:
    """'IMG_4821.jpg' -> 'IMG_4821.jpg IMG 4821 jpg'; 'parseInvoice.py' -> 'parseInvoice.py parseInvoice py parse
    invoice' (the doc_text.name column: the name plus its separator pieces plus camelCase parts)."""
    name = filename or ""
    pieces = [p for p in re.split(r"[\s_.\-()\[\]{},;:+&#@!~'\"]+", name) if p]
    out = [name]
    if pieces != [name]:
        out.extend(pieces)
    camel: list[str] = []
    for p in pieces:
        parts = _PARTS.findall(p)
        if len(parts) > 1 and "".join(parts) == p:
            camel.extend(x.lower() for x in parts)
    out.extend(camel)
    return " ".join(out)


def path_text(rel_folder: str) -> str:
    """'Taxes/2023' -> 'Taxes 2023' (the doc_text.path column: folder path relative to the root)."""
    return " ".join(p for p in (rel_folder or "").split("/") if p)
