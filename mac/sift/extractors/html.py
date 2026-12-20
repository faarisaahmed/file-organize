"""HTML (owner P03; lifted from docs/spikes/formats/sift_extract.py html_to_text / x_html).

selectolax 1.0.2 (lexbor): 67 ms CPU for a 2.3 MB page vs 1,116 ms for html.parser. Scripts, styles, templates and
<head> are dropped; nothing referenced by the page (images, stylesheets, frames) is ever loaded.
"""
from __future__ import annotations

import html as _html
import re
from typing import Optional

from sift.extractors._common import TextBase, DetectInfo, Extracted, Limits, cap, clean_title, meta_lines, read_text, tidy

_TAG = re.compile(r"<[^>]+>")


def html_to_text(s: str) -> tuple[str, Optional[str]]:
    """(text, <title>)."""
    try:
        from selectolax.lexbor import LexborHTMLParser
    except ImportError:          # pragma: no cover - selectolax is pinned
        LexborHTMLParser = None  # type: ignore[assignment]
    if LexborHTMLParser is not None:
        t = LexborHTMLParser(s)
        tn = t.css_first("title")
        title = tn.text(strip=True) if tn else None
        for n in t.css("script,style,noscript,template,head,iframe,object,embed"):
            n.decompose()
        body = t.body
        text = body.text(separator="\n", strip=True) if body else (t.text(separator="\n") or "")
        return tidy(text), (title or None)
    title_m = re.search(r"<title[^>]*>(.*?)</title>", s, re.S | re.I)
    s2 = re.sub(r"<(script|style|noscript|template|head)\b.*?</\1>", " ", s, flags=re.S | re.I)
    s2 = re.sub(r"<!--.*?-->", " ", s2, flags=re.S)
    s2 = re.sub(r"</?(p|div|br|li|tr|h[1-6]|td|th|section|article|blockquote|pre)\b[^>]*>", "\n", s2, flags=re.I)
    return tidy(_html.unescape(_TAG.sub("", s2))), (_html.unescape(title_m.group(1).strip()) if title_m else None)


class Html(TextBase):
    name = "html"
    exts = frozenset({"html", "htm", "xhtml", "shtml"})
    mimes = frozenset({"text/html", "application/xhtml+xml"})
    priority = 5

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        raw, _enc, trunc = read_text(path, info, limits)
        text, title = html_to_text(raw)
        text, t2 = cap(text, limits)
        metas = []
        for name in ("description", "author", "keywords"):
            m = re.search(rf'<meta[^>]+name=["\']{name}["\'][^>]+content=["\']([^"\']+)', raw[:20000], re.I)
            if m:
                metas.append(_html.unescape(m.group(1))[:1000])
        return Extracted(text=text, embedded_title=clean_title(title), meta_text=meta_lines(metas),
                         truncated=trunc or t2, method="selectolax")


EXTRACTORS = [Html()]
