"""Email: .eml / .emlx / extension-less RFC 822 and mbox (owner P03; lifted from docs/spikes/formats/sift_extract.py
x_eml / x_mbox). Headers (subject, from, to, cc) go to the meta column, the subject is the embedded title, the body
(plain, else HTML through selectolax) and attachment names are the content. Remote images in HTML mail are never
loaded. mbox is capped at limits.mbox_messages messages.
"""
from __future__ import annotations

import email
import mailbox
from email import policy

from sift import fsutil
from sift.extractors._common import Base, DetectInfo, Extracted, Limits, cap, clean_title, meta_lines
from sift.extractors.html import html_to_text
from sift.formats.safeio import read_bytes


def _fields(m) -> tuple[dict, str, list[str]]:
    meta = {}
    for k in ("subject", "from", "to", "cc", "date"):
        try:
            v = m[k]
        except Exception:
            v = None
        if v:
            meta[k] = str(v)
    text = ""
    try:
        body = m.get_body(preferencelist=("plain", "html"))
        if body is not None:
            text = body.get_content()
            if body.get_content_type() == "text/html":
                text = html_to_text(text)[0]
    except Exception:
        text = ""
    atts: list[str] = []
    try:
        atts = [a.get_filename() for a in m.iter_attachments() if a.get_filename()]
    except Exception:
        pass
    return meta, text or "", atts


class Eml(Base):
    name = "eml"
    exts = frozenset({"eml", "emlx"})
    mimes = frozenset({"message/rfc822"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        data, trunc = read_bytes(path, limits.plain_read_bytes)
        if info.ext == "emlx":               # Apple Mail: first line is the message length
            nl = data.find(b"\n")
            if 0 < nl < 16 and data[:nl].strip().isdigit():
                data = data[nl + 1:nl + 1 + int(data[:nl].strip())]
        m = email.message_from_bytes(data, policy=policy.default)
        meta, text, atts = _fields(m)
        body = text.replace("\r\n", "\n").strip()
        if atts:
            body += "\n" + "\n".join(atts)
        body, t2 = cap(body, limits)
        return Extracted(text=body, embedded_title=clean_title(meta.get("subject")),
                         meta_text=meta_lines([meta.get("subject"), meta.get("from"), meta.get("to"), meta.get("cc")]),
                         truncated=trunc or t2, method="stdlib email")


class Mbox(Base):
    name = "mbox"
    exts = frozenset({"mbox", "mbx"})
    mimes = frozenset({"application/mbox"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        fsutil.lstat_ok(path)
        parts: list[str] = []
        senders: list[str] = []
        total, n = 0, 0
        trunc = False
        mb = mailbox.mbox(path, factory=lambda f: email.message_from_binary_file(f, policy=policy.default), create=False)
        try:
            for m in mb:
                n += 1
                meta, text, _atts = _fields(m)
                s = f"{meta.get('subject', '')}\n{text}".replace("\r\n", "\n").strip()
                parts.append(s)
                if meta.get("from") and meta["from"] not in senders and len(senders) < 200:
                    senders.append(meta["from"])
                total += len(s)
                if n >= limits.mbox_messages or total > limits.max_chars:
                    trunc = True
                    break
        finally:
            mb.close()
        text, t2 = cap("\n\n".join(parts), limits)
        return Extracted(text=text, meta_text="\n".join(senders), truncated=trunc or t2, method="stdlib mailbox")


EXTRACTORS = [Eml(), Mbox()]
