"""EPUB and iWork (owner P03; lifted from docs/spikes/formats/sift_extract.py x_epub / x_iwork).

EPUB: OPF metadata + spine order, each XHTML chapter through selectolax (~9 ms for 12 chapters). DRM-encrypted
books (META-INF/encryption.xml with no readable text) report E_ENCRYPTED.
iWork (.pages/.numbers/.key, zip or directory package): the IWA reader in sift.formats.iwork; password-protected
documents report E_ENCRYPTED.
"""
from __future__ import annotations

import html as _html
import os
import re

from sift.errors import E_ENCRYPTED
from sift.extractors._common import Base, DetectInfo, Extracted, Limits, cap, clean_title, meta_lines, zread
from sift.extractors.html import html_to_text
from sift.formats import iwork as _iwork
from sift.formats.safeio import check_bundle, open_zip


class Epub(Base):
    name = "epub"
    exts = frozenset({"epub"})
    mimes = frozenset({"application/epub+zip"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        meta: dict = {}
        parts: list[str] = []
        trunc = False
        with open_zip(path) as z:
            names = z.namelist()
            nset = set(names)
            opf = None
            if "META-INF/container.xml" in nset:
                m = re.search(r'full-path="([^"]+)"', zread(z, "META-INF/container.xml", 1 << 20)[0].decode("utf-8", "replace"))
                opf = m.group(1) if m else None
            opf = opf if opf in nset else next((n for n in names if n.endswith(".opf")), None)
            order: list[str] = []
            if opf:
                x = zread(z, opf, 8 << 20)[0].decode("utf-8", "replace")
                for k in ("title", "creator", "language", "publisher", "date", "description", "subject"):
                    m = re.search(rf"<dc:{k}[^>]*>([^<]+)<", x)
                    if m:
                        meta[{"creator": "author"}.get(k, k)] = _html.unescape(m.group(1)).strip()
                items = {}
                for tag in re.findall(r"<item\b[^>]*>", x):
                    i = re.search(r'\bid="([^"]+)"', tag)
                    h = re.search(r'\bhref="([^"]+)"', tag)
                    if i and h:
                        items[i.group(1)] = h.group(1)
                base = os.path.dirname(opf)
                for idref in re.findall(r'<itemref\b[^>]*\bidref="([^"]+)"', x):
                    href = items.get(idref)
                    if href and "://" not in href:
                        order.append(os.path.normpath(os.path.join(base, href.split("#")[0])).replace("\\", "/"))
            if not order:
                order = sorted(n for n in names if n.lower().endswith((".xhtml", ".html", ".htm")))
            total = 0
            for name in order:
                if name not in nset:
                    continue
                data, tr = zread(z, name, limits.zip_member_bytes)
                trunc |= tr
                t = html_to_text(data.decode("utf-8", "replace"))[0]
                parts.append(t)
                total += len(t)
                if total > limits.max_chars:
                    trunc = True
                    break
            drm = _drm_protected(z, nset)
        text, t2 = cap("\n\n".join(p for p in parts if p), limits)
        if drm:
            return Extracted(error=E_ENCRYPTED, embedded_title=clean_title(meta.get("title")), method="zip+opf")
        return Extracted(text=text, embedded_title=clean_title(meta.get("title")),
                         meta_text=meta_lines([meta.get("author"), meta.get("publisher"), meta.get("subject"),
                                               meta.get("description")]),
                         truncated=trunc or t2, method="zip+opf spine")


_FONT_OBFUSCATION = ("http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC")


def _drm_protected(z, nset: set) -> bool:
    """True when META-INF/encryption.xml encrypts content documents. Font obfuscation (IDPF / Adobe algorithms on
    font files) also lives in encryption.xml and is not DRM."""
    if "META-INF/encryption.xml" not in nset:
        return False
    x = zread(z, "META-INF/encryption.xml", 4 << 20)[0].decode("utf-8", "replace")
    for block in re.findall(r"<(?:\w+:)?EncryptedData\b.*?</(?:\w+:)?EncryptedData>", x, re.S):
        alg = re.search(r'EncryptionMethod\b[^>]*Algorithm="([^"]+)"', block)
        uri = re.search(r'CipherReference\b[^>]*URI="([^"]+)"', block)
        if alg and alg.group(1) in _FONT_OBFUSCATION:
            continue
        if uri and uri.group(1).lower().endswith((".otf", ".ttf", ".woff", ".woff2")):
            continue
        return True
    return False


class Iwork(Base):
    name = "iwork"
    exts = frozenset({"pages", "numbers", "key"})
    mimes = frozenset({"application/x-iwork-pages-sffpages", "application/x-iwork-numbers-sffnumbers",
                       "application/x-iwork-keynote-sffkey", "application/x-iwork"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        if os.path.isdir(path):
            check_bundle(path)
        res = _iwork.extract_iwork(path, limits.zip_member_bytes, limits.max_chars)
        text = res["text"]
        if not text.strip() and _password_protected(path):
            return Extracted(error=E_ENCRYPTED, method="iwa")
        return Extracted(text=text, truncated=res.get("truncated", False), method=f"iwa ({res['format']})")


def _password_protected(path: str) -> bool:
    markers = (".iwpv2", ".iwph", ".iwpv")
    try:
        if os.path.isdir(path):
            return any(n.endswith(markers) for n in os.listdir(path))
        with open_zip(path) as z:
            return any(n.endswith(markers) for n in z.namelist())
    except Exception:
        return False


EXTRACTORS = [Epub(), Iwork()]
