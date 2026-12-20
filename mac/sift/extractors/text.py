"""Plain text, source code, notebooks, CSV/TSV, subtitles, XML/plist/SVG (owner P03; lifted from
docs/spikes/formats/sift_extract.py x_text / x_code / x_csv / x_ipynb / x_xml / x_plist)."""
from __future__ import annotations

import csv
import html as _html
import io
import json
import plistlib
import re

from sift.core import lang as _lang
from sift.extractors._common import (Base, DetectInfo, TextBase, Extracted, Limits, cap, clean_title, read_text, tidy)
from sift.formats import media_meta, symbols
from sift.formats.detect import decode_text
from sift.formats.safeio import read_bytes

_MD_TITLE = (re.compile(r"^#{1,3}[ \t]+(.+?)[ \t#]*$", re.M), re.compile(r"^(.+)\n=+[ \t]*$", re.M))


def _lines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


class PlainText(TextBase):
    """Any decodable text (txt md rst log json yaml toml ini vcf ics ...): the raw text is indexed."""
    name = "text"
    kinds = frozenset({"text", "data"})
    mimes = frozenset({"text/plain", "text/markdown", "application/json", "application/yaml", "application/toml",
                       "text/vcard", "text/calendar"})
    priority = 0

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        text, _enc, trunc = read_text(path, info, limits)
        out = Extracted(text=_lines(text), truncated=trunc, method="decode")
        if info.lang == "markdown" or info.ext in ("md", "markdown", "mdown", "mkd"):
            for rx in _MD_TITLE:
                m = rx.search(out.text[:20000])
                if m:
                    out.embedded_title = clean_title(m.group(1))
                    break
        return out


class Code(TextBase):
    """Source code: text with '\\n' line ends, symbol definitions (name, line, offsets) from languages.json."""
    name = "code"
    kinds = frozenset({"code"})
    priority = 1

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        text, _enc, trunc = read_text(path, info, limits)
        text = _lines(text)
        language = _lang.display_name(info.lang) if info.lang else None
        defs = symbols.symbol_defs(language, text, max_chars=limits.max_chars) if language else []
        return Extracted(text=text, truncated=trunc, method="decode+symbols", symbol_defs=defs or None,
                         symbols=symbols.symbols_column(defs) if defs else "")


class Notebook(TextBase):
    """Jupyter: markdown + code cell sources + text outputs; base64 images and widgets dropped."""
    name = "ipynb"
    exts = frozenset({"ipynb"})
    mimes = frozenset({"application/x-ipynb+json"})
    priority = 5

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        data, trunc = read_bytes(path, limits.plain_read_bytes)
        nb = json.loads(decode_text(data, info.encoding)[0])
        meta = nb.get("metadata") or {}
        kernel = ((meta.get("kernelspec") or {}).get("language")
                  or (meta.get("language_info") or {}).get("name") or "python")
        cells = nb.get("cells") or [c for ws in nb.get("worksheets", []) for c in ws.get("cells", [])]
        parts: list[str] = []
        code: list[str] = []
        for c in cells:
            if not isinstance(c, dict):
                continue
            src = c.get("source", c.get("input", ""))
            src = "".join(src) if isinstance(src, list) else str(src)
            parts.append(src)
            if c.get("cell_type") == "code":
                code.append(src)
                for o in c.get("outputs", []) or []:
                    if not isinstance(o, dict):
                        continue
                    t = o.get("text") or (o.get("data") or {}).get("text/plain") or ""
                    t = "".join(t) if isinstance(t, list) else str(t)
                    if t:
                        parts.append(t[:20000])
        text, t2 = cap(_lines("\n\n".join(parts)), limits)
        out = Extracted(text=text, truncated=trunc or t2, method="json cells")
        m = _MD_TITLE[0].search(text[:20000])
        if m:
            out.embedded_title = clean_title(m.group(1))
        language = {"python": "Python", "r": "R", "julia": "Julia"}.get(str(kernel).lower())
        if language:
            # symbol offsets are into the code cells, which are substrings of `text`: locate each cell
            defs: list[tuple[str, int, int, int]] = []
            pos = 0
            for src in code:
                at = text.find(src, pos) if src else -1
                if at < 0:
                    continue
                base_line = text.count("\n", 0, at) + 1
                for name, line, cs, ce in symbols.symbol_defs(language, src):
                    defs.append((name, base_line + line - 1, at + cs, at + ce))
                pos = at + len(src)
            if defs:
                out.symbol_defs = defs
                out.symbols = symbols.symbols_column(defs)
        return out


class Delimited(TextBase):
    """CSV / TSV: the text plus the header columns in the meta column."""
    name = "csv"
    exts = frozenset({"csv", "tsv", "tab"})
    mimes = frozenset({"text/csv", "text/tab-separated-values"})
    priority = 5

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        text, _enc, trunc = read_text(path, info, limits)
        text = _lines(text)
        first = text.split("\n", 1)[0]
        delim = "\t" if info.ext in ("tsv", "tab") or first.count("\t") > first.count(",") else \
            (";" if first.count(";") > first.count(",") else ",")
        cols: list[str] = []
        try:
            cols = [c.strip() for c in next(csv.reader(io.StringIO(first), delimiter=delim)) if c.strip()][:200]
        except Exception:
            pass
        return Extracted(text=text, truncated=trunc, method="decode+csv header", meta_text="\n".join(cols))


class Subtitles(TextBase):
    """.srt / .vtt files: cue texts as content and time-coded cues (-> transcript with t segments)."""
    name = "subtitles"
    exts = frozenset({"srt", "vtt"})
    mimes = frozenset({"application/x-subrip", "text/vtt"})
    priority = 6

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        raw, _enc, trunc = read_text(path, info, limits)
        cues = media_meta.parse_subtitles(raw)
        if not cues:
            return Extracted(text=_lines(raw), truncated=trunc, method="decode")
        text, t2 = cap("\n".join(c[2] for c in cues), limits)
        return Extracted(text=text, cues=cues, truncated=trunc or t2, method="subtitle cues")


_XML_JUNK = re.compile(r"<!--.*?-->|<\?.*?\?>|<!DOCTYPE[^>]*>|<!\[CDATA\[|\]\]>", re.S)
_XML_SCRIPT = re.compile(r"<(script|style)\b.*?</\1\s*>", re.S | re.I)
_ATTR = re.compile(r'="([^"<>]{3,200})"')


def xml_to_text(text: str) -> tuple[str, str]:
    """(text nodes + attribute values, <title>) of an XML document. Regex only: no entity expansion, no external
    entities, nothing is ever fetched."""
    body_src = _XML_SCRIPT.sub(" ", text)
    attrs = " ".join(a for a in _ATTR.findall(body_src)
                     if not a.startswith(("http://", "https://", "#", "data:", "file:", "//")) and "://" not in a)
    body = tidy(_html.unescape(re.sub(r"<[^>]+>", " ", _XML_JUNK.sub(" ", body_src))))
    t = re.search(r"<title[^>]*>([^<]+)</title>", text, re.I)
    title = _html.unescape(t.group(1)).strip() if t else ""
    return (body + ("\n" + attrs if attrs else "")), title


class Xml(TextBase):
    name = "xml"
    exts = frozenset({"xml", "rss", "atom", "xsd", "xsl", "xslt", "kml", "gpx", "plist", "fb2", "xliff", "resx"})
    mimes = frozenset({"application/xml", "text/xml", "application/x-plist", "application/rss+xml"})
    priority = 4

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        text, _enc, trunc = read_text(path, info, limits)
        body, title = xml_to_text(text)
        body, t2 = cap(body, limits)
        return Extracted(text=body, embedded_title=clean_title(title), truncated=trunc or t2, method="xml strip tags")


class Svg(Base):
    """SVG text nodes and <title> are real text (no OCR needed); external references are never followed."""
    name = "svg"
    exts = frozenset({"svg", "svgz"})
    mimes = frozenset({"image/svg+xml"})
    priority = 6

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        raw, trunc = read_bytes(path, min(limits.plain_read_bytes, 16 << 20))
        if raw[:2] == b"\x1f\x8b":
            import gzip
            with gzip.GzipFile(fileobj=io.BytesIO(raw)) as g:
                raw = g.read(16 << 20)
        text = decode_text(raw)[0]
        body, title = xml_to_text(text)
        body, t2 = cap(body, limits)
        return Extracted(text=body, embedded_title=clean_title(title), truncated=trunc or t2, method="svg xml text")


class BinaryPlist(Base):
    name = "bplist"
    mimes = frozenset({"application/x-bplist"})
    priority = 5

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        data, _ = read_bytes(path, limits.plain_read_bytes)
        obj = plistlib.loads(data)
        out: list[str] = []

        def walk(o, depth=0):
            if depth > 12 or len(out) > 50_000:
                return
            if isinstance(o, dict):
                for k, v in o.items():
                    out.append(str(k))
                    walk(v, depth + 1)
            elif isinstance(o, (list, tuple)):
                for v in o:
                    walk(v, depth + 1)
            elif isinstance(o, str):
                out.append(o)
            elif isinstance(o, (int, float)) and not isinstance(o, bool):
                out.append(str(o))
        walk(obj)
        text, t = cap("\n".join(out), limits)
        title = ""
        if isinstance(obj, dict):
            title = clean_title(obj.get("CFBundleDisplayName") or obj.get("CFBundleName"))
        return Extracted(text=text, truncated=t, embedded_title=title, method="plistlib")


EXTRACTORS = [PlainText(), Code(), Notebook(), Delimited(), Subtitles(), Xml(), Svg(), BinaryPlist()]
