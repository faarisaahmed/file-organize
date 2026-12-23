"""Sample corpus for the P03 format tests (docs/SPEC.md §14.1 P03: "the formats spike's 102 samples + fixtures").

A re-implementation of docs/spikes/formats/make_samples.py that needs only pinned dependencies and macOS tools:
the spike's generator used python-docx, openpyxl, python-pptx, pymupdf, ebooklib and py7zr, none of which are in
requirements.lock.txt. Office/PDF/EPUB files are written with the minimal writers in tools/make_fixtures.py,
archives with zipfile/tarfile/bsdtar, media with ffmpeg + Pillow + pillow-heif, legacy Word formats with
/usr/bin/textutil. Every sample carries the made-up word NEEDLE where the format has searchable text.

build(out) -> {rel: Sample}; samples whose source is unavailable on this Mac (e.g. no ffmpeg, no Pages.app) are
simply absent from the dict.
"""
from __future__ import annotations

import bz2
import csv
import gzip
import io
import json
import mailbox
import os
import shutil
import sqlite3
import struct
import subprocess
import sys
import tarfile
import zipfile
from dataclasses import dataclass, field
from email.message import EmailMessage
from pathlib import Path
from typing import Optional

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "tools"))
import make_fixtures as mf  # noqa: E402

NEEDLE = "zebracorn"
LOREM = ("Quarterly budget review for the Lighthouse project. The zebracorn milestone slipped by two weeks "
         "because the vendor invoice 4471 was disputed. Action items: renew the insurance policy, "
         "book flights to Lisbon, and email Priya about the kitchen renovation quote. ")
FONT = "/System/Library/Fonts/Supplemental/Arial.ttf" if os.path.exists("/System") else "C:/Windows/Fonts/arial.ttf"


@dataclass
class Sample:
    rel: str
    kind: str                       # expected files.kind after detection
    canary: Optional[str] = None    # must appear in the extracted column `where`
    where: str = "content"          # content | meta | symbols | transcript
    error: Optional[str] = None     # expected text-stage error code / skip
    content_override: bool = False  # content beats the extension: kind differs from filetypes.json on purpose
    title: Optional[str] = None     # expected embedded_title
    extra: dict = field(default_factory=dict)


class Corpus:
    def __init__(self, out: Path):
        self.out = Path(out)
        self.samples: dict[str, Sample] = {}

    def p(self, rel: str) -> Path:
        q = self.out / rel
        q.parent.mkdir(parents=True, exist_ok=True)
        return q

    def add(self, rel: str, kind: str, canary: Optional[str] = NEEDLE, **kw) -> None:
        if (self.out / rel).exists() or (self.out / rel).is_dir():
            self.samples[rel] = Sample(rel, kind, canary, **kw)


def run(cmd: list[str], **kw) -> bool:
    try:
        subprocess.run(cmd, check=True, capture_output=True, timeout=120, **kw)
        return True
    except (OSError, subprocess.SubprocessError):
        return False


def ffmpeg() -> Optional[str]:
    return mf.ffmpeg_bin("ffmpeg")


# --------------------------------------------------------------------------------------------- text + encodings
def make_text(c: Corpus) -> None:
    c.p("notes.txt").write_text(LOREM * 3, encoding="utf-8")
    c.add("notes.txt", "text")
    c.p("notes.md").write_text(f"# Trip plan\n\n*Lisbon* in May. {LOREM}\n\n- [ ] passports\n- [x] hotel\n")
    c.add("notes.md", "text", title="Trip plan")
    uni = "Résumé für Zoë — naïve café, 北京市 東京都, Привет мир. " + LOREM
    c.p("enc_utf8_bom.txt").write_bytes(b"\xef\xbb\xbf" + uni.encode("utf-8"))
    c.add("enc_utf8_bom.txt", "text", extra={"also": "Résumé"})
    c.p("enc_utf16le_bom.txt").write_bytes(b"\xff\xfe" + uni.encode("utf-16-le"))
    c.add("enc_utf16le_bom.txt", "text", extra={"also": "北京市"})
    c.p("enc_utf16be_nobom.txt").write_bytes((LOREM * 2).encode("utf-16-be"))
    c.add("enc_utf16be_nobom.txt", "text")
    c.p("enc_latin1.txt").write_bytes(("Résumé für Zoë, naïve café, señor, 25 °C. " * 6 + LOREM).encode("latin-1"))
    c.add("enc_latin1.txt", "text", extra={"also": "señor"})
    c.p("enc_cp1252.txt").write_bytes(("“Smart quotes” — and the € sign, naïve café. " * 6 + LOREM).encode("cp1252"))
    c.add("enc_cp1252.txt", "text", extra={"also": "€"})
    c.p("enc_shiftjis.txt").write_bytes(("これは日本語のテキストです。東京都の予算レビュー。" * 8 + NEEDLE).encode("shift_jis"))
    c.add("enc_shiftjis.txt", "text", extra={"also": "東京都"})
    c.p("enc_gb18030.txt").write_bytes(("这是一个中文文本文件。北京市的预算审查。" * 8 + NEEDLE).encode("gb18030"))
    c.add("enc_gb18030.txt", "text", extra={"also": "北京市"})
    c.p("enc_koi8r.txt").write_bytes(("Это русский текст о бюджете проекта. " * 8 + NEEDLE).encode("koi8-r"))
    c.add("enc_koi8r.txt", "text", extra={"also": "русский"})
    c.p("enc_macroman.txt").write_bytes(("Résumé für Zoë — naïve café • π. " * 6 + LOREM).encode("mac_roman"))
    c.add("enc_macroman.txt", "text")
    c.p("no_extension_text").write_text(LOREM)
    c.add("no_extension_text", "text", content_override=True)
    c.p("binary_blob.dat").write_bytes(bytes((i * 151 + 7) % 256 for i in range(4096)))
    c.add("binary_blob.dat", "other", None, content_override=True)     # no stage reads 'other': name-only
    c.p("empty.txt").write_bytes(b"")
    c.add("empty.txt", "text", None)
    c.p("server.log").write_text("\n".join(f"2026-03-0{i % 9 + 1} 12:00:0{i % 10} INFO request {i} ok {NEEDLE}"
                                           for i in range(200)))
    c.add("server.log", "text")


# ---------------------------------------------------------------------------------------------- structured data
def make_data(c: Corpus) -> None:
    with open(c.p("people.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["name", "city", "note"])
        for i in range(50):
            w.writerow([f"Person {i}", "Lisbon", NEEDLE if i == 7 else "ok"])
    c.add("people.csv", "spreadsheet", extra={"meta": "city"})
    c.p("people.tsv").write_text("name\tcity\tnote\nAda\tLondon\t" + NEEDLE + "\n")
    c.add("people.tsv", "spreadsheet")
    c.p("config.json").write_text(json.dumps({"service": "lighthouse", "codename": NEEDLE, "ports": [80, 443]}, indent=2))
    c.add("config.json", "data")
    c.p("config.yaml").write_text(f"service: lighthouse\ncodename: {NEEDLE}\nports:\n  - 80\n")
    c.add("config.yaml", "data")
    c.p("pyproject.toml").write_text(f'[project]\nname = "lighthouse"\ndescription = "{NEEDLE} service"\n')
    c.add("pyproject.toml", "data")
    c.p("feed.xml").write_text(f'<?xml version="1.0"?>\n<rss><channel><title>Lighthouse news</title><item><title>{NEEDLE} '
                               'shipped</title><description>Budget &amp; plans</description></item></channel></rss>\n')
    c.add("feed.xml", "data")
    c.p("settings.ini").write_text(f"[general]\ncodename = {NEEDLE}\n")
    c.add("settings.ini", "data")
    c.p("Info.plist").write_text('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
                                 '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>'
                                 f'<key>CFBundleName</key><string>{NEEDLE}</string></dict></plist>\n')
    c.add("Info.plist", "data")
    if run(["/usr/bin/plutil", "-convert", "binary1", "-o", str(c.p("binary.plist")), str(c.p("Info.plist"))]):
        c.add("binary.plist", "data")
    c.p("page.html").write_text(
        "<!doctype html><html><head><title>Lighthouse status page</title><style>body{color:red}</style>"
        "<script>var hidden='SHOULD_NOT_APPEAR';</script></head><body><h1>Status</h1>"
        f"<p>{LOREM}</p><p>Caf&eacute; &amp; bar</p></body></html>")
    c.add("page.html", "document", title="Lighthouse status page", extra={"absent": "SHOULD_NOT_APPEAR", "also": "Café"})
    nb = {"cells": [
        {"cell_type": "markdown", "metadata": {}, "source": ["# Sales analysis\n", f"Looking at the {NEEDLE} cohort."]},
        {"cell_type": "code", "execution_count": 1, "metadata": {},
         "source": ["import pandas as pd\n", "def load_sales(p):\n", "    return pd.read_csv(p)\n"],
         "outputs": [{"output_type": "display_data", "data": {"image/png": "iVBORw0KGgo" + "A" * 20000}, "metadata": {}}]}],
        "metadata": {"kernelspec": {"name": "python3", "language": "python"}}, "nbformat": 4, "nbformat_minor": 5}
    c.p("analysis.ipynb").write_text(json.dumps(nb))
    c.add("analysis.ipynb", "code", extra={"absent": "iVBORw0KGgoAAAA"})
    c.p("contact.vcf").write_text(f"BEGIN:VCARD\nVERSION:3.0\nFN:Priya {NEEDLE.title()}\nEMAIL:priya@example.com\nEND:VCARD\n")
    c.add("contact.vcf", "data", NEEDLE.title())
    c.p("meeting.ics").write_text(f"BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nSUMMARY:{NEEDLE} planning\n"
                                  "DTSTART:20260504T100000Z\nEND:VEVENT\nEND:VCALENDAR\n")
    c.add("meeting.ics", "data")
    c.p("drawing.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><title>Org chart</title>'
                                  f'<rect width="200" height="80" fill="#eee"/><text x="10" y="40">{NEEDLE} team</text></svg>')
    c.add("drawing.svg", "image", "Org chart", where="meta", title="Org chart")   # images: meta only (§7.1)
    q = c.p("app.sqlite")
    q.unlink(missing_ok=True)
    con = sqlite3.connect(q)
    con.execute(f"create table invoices_{NEEDLE}(id integer primary key, customer text, amount real)")
    con.execute(f"insert into invoices_{NEEDLE} values (1, 'secret row value', 99.5)")
    con.commit()
    con.close()
    c.add("app.sqlite", "data", extra={"absent": "secret row value"})
    c.p("subs.srt").write_text(f"1\n00:00:01,000 --> 00:00:04,000\nThe {NEEDLE} sails at dawn\n\n"
                               "2\n00:00:05,500 --> 00:00:07,000\nBring the charts\n")
    c.add("subs.srt", "text", where="transcript")
    c.p("captions.vtt").write_text(f"WEBVTT\n\n00:01.000 --> 00:03.500\n<v Ada>The {NEEDLE} flies</v>\n")
    c.add("captions.vtt", "text", where="transcript")


# ------------------------------------------------------------------------------------------------------ email
def make_email(c: Corpus) -> None:
    def msg(i: int, html: bool = False) -> EmailMessage:
        m = EmailMessage()
        m["From"] = "Priya Raman <priya@example.com>"
        m["To"] = "me@example.com"
        m["Subject"] = f"Kitchen quote #{i} - {NEEDLE} tiles"
        m["Date"] = "Mon, 04 May 2026 10:00:00 +0000"
        m.set_content(f"Hi,\nThe quote for the {NEEDLE} tiles is 4,300 EUR.\nMessage number {i}.\n")
        if html:
            m.add_alternative(f"<html><body><p>The quote for the <b>{NEEDLE}</b> tiles.</p>"
                              "<img src=\"http://127.0.0.1:9/pixel.gif\"></body></html>", subtype="html")
            m.add_attachment(b"%PDF-1.4 fake", maintype="application", subtype="pdf", filename="quote-4471.pdf")
        return m
    c.p("message.eml").write_bytes(bytes(msg(1, html=True)))
    c.add("message.eml", "email", title=f"Kitchen quote #1 - {NEEDLE} tiles", extra={"also": "quote-4471.pdf",
                                                                                     "meta": "Priya Raman"})
    raw = bytes(msg(2))
    c.p("Mail/12345.emlx").write_bytes(b"%d\n" % len(raw) + raw + b"<?xml version=\"1.0\"?><plist></plist>")
    c.add("Mail/12345.emlx", "email")
    q = c.p("archive.mbox")
    q.unlink(missing_ok=True)
    mb = mailbox.mbox(q)
    for i in range(25):
        mb.add(msg(i))
    mb.flush()
    mb.close()
    c.add("archive.mbox", "email", extra={"also": "Message number 24"})


# ------------------------------------------------------------------------------------------------------ office
def _cfb(streams: dict[str, bytes]) -> bytes:
    """A minimal OLE2 compound file (v3, 512-byte sectors) holding streams of >= 4096 bytes each (no mini stream).
    Used for the password-protected OOXML sample (an OLE container with EncryptedPackage/EncryptionInfo)."""
    names = sorted(streams, key=lambda n: (len(n), n.upper()))
    data_sectors: list[bytes] = []
    starts = []
    fat = [0xFFFFFFFD, 0xFFFFFFFE]          # sector 0 = FAT, sector 1 = directory
    for n in names:
        b = streams[n]
        b = b + b"\0" * ((-len(b)) % 512)
        k = len(b) // 512
        first = 2 + len(data_sectors)
        starts.append(first)
        for j in range(k):
            data_sectors.append(b[j * 512:(j + 1) * 512])
            fat.append(first + j + 1 if j < k - 1 else 0xFFFFFFFE)
    assert len(fat) <= 128
    fat += [0xFFFFFFFF] * (128 - len(fat))

    def entry(name: str, typ: int, left: int, right: int, child: int, start: int, size: int) -> bytes:
        nm = name.encode("utf-16-le") + b"\0\0"
        return (nm.ljust(64, b"\0") + struct.pack("<HBBIII", len(nm) if name else 0, typ, 1, left, right, child)
                + b"\0" * 16 + struct.pack("<IQQIQ", 0, 0, 0, start, size))
    NOS = 0xFFFFFFFF
    dirs = [entry("Root Entry", 5, NOS, NOS, 1, 0xFFFFFFFE, 0)]
    # a degenerate tree: each stream's right sibling is the next one (valid for readers; sorted by length/name)
    for i, n in enumerate(names):
        dirs.append(entry(n, 2, NOS, i + 2 if i + 1 < len(names) else NOS, NOS, starts[i], len(streams[n])))
    while len(dirs) < 4:
        dirs.append(entry("", 0, NOS, NOS, NOS, 0, 0))
    header = (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 16 + struct.pack("<HHHHH", 0x3E, 3, 0xFFFE, 9, 6)
              + b"\0" * 6 + struct.pack("<IIIIIIIII", 0, 1, 1, 0, 4096, 0xFFFFFFFE, 0, 0xFFFFFFFE, 0)
              + struct.pack("<I", 0) + struct.pack("<I", 0xFFFFFFFF) * 108)
    assert len(header) == 512
    return header + struct.pack("<128I", *fat) + b"".join(dirs) + b"".join(data_sectors)


def _encrypt_doc(src: Path, dst: Path) -> bool:
    """A password-protected Word 97-2003 file as Word writes it (MS-DOC 2.2.6): FIB flag fEncrypted (0x0100) and
    lKey set, everything after the 68-byte FIB base of WordDocument and the table stream scrambled (as RC4 leaves
    them), the table stream starting with an RC4 EncryptionHeader (version 1.1, salt, verifier). No pinned package
    or macOS tool can *encrypt* a .doc, so the bytes are produced directly with olefile (pinned); the content is not
    decryptable, which is what the extractor must cope with."""
    try:
        import random
        import olefile
        shutil.copy(src, dst)
        rnd = random.Random(1997)
        with olefile.OleFileIO(str(dst), write_mode=True) as ole:
            wd = bytearray(ole.openstream("WordDocument").read())
            flags = int.from_bytes(wd[10:12], "little") | 0x0100 | 0x0200     # fEncrypted | fWhichTblStm (1Table)
            wd[10:12] = flags.to_bytes(2, "little")
            wd[14:18] = (0x34).to_bytes(4, "little")                          # lKey = EncryptionHeader size
            wd[68:] = bytes(rnd.getrandbits(8) for _ in range(len(wd) - 68))
            ole.write_stream("WordDocument", bytes(wd))
            tbl = "1Table" if ole.exists("1Table") else "0Table"
            t = bytearray(ole.openstream(tbl).read())
            hdr = b"\x01\x00\x01\x00" + bytes(rnd.getrandbits(8) for _ in range(48))
            t[:len(hdr)] = hdr[:len(t)]
            t[len(hdr):] = bytes(rnd.getrandbits(8) for _ in range(max(0, len(t) - len(hdr))))
            ole.write_stream(tbl, bytes(t))
        return True
    except Exception:
        try:
            dst.unlink()
        except OSError:
            pass
        return False


def make_office(c: Corpus) -> None:
    docx = mf.make_docx(["Budget memo", LOREM * 3, f"tablecellword {NEEDLE}"])
    docx.append(("docProps/core.xml", mf.CT_HEAD + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/'
                 'metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Lighthouse budget memo'
                 '</dc:title><dc:creator>Priya Raman</dc:creator></cp:coreProperties>'))
    docx.append(("word/header1.xml", mf.CT_HEAD + '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                 '<w:p><w:r><w:t>headerword confidential</w:t></w:r></w:p></w:hdr>'))
    mf.write_zip(c.p("memo.docx"), docx)
    c.add("memo.docx", "document", title="Lighthouse budget memo", extra={"also": "headerword", "meta": "Priya Raman"})
    rows = [["Item", "Cost", "Note"]] + [[f"Line {i}", str(i), NEEDLE if i == 1234 else "ok"] for i in range(2000)]
    mf.write_zip(c.p("budget.xlsx"), mf.make_xlsx(rows))
    c.add("budget.xlsx", "spreadsheet", extra={"meta": "Budget"})
    mf.write_zip(c.p("roadmap.pptx"), mf.make_pptx([f"Roadmap slide {i}" for i in range(10)] + [f"The {NEEDLE} plan"]))
    c.add("roadmap.pptx", "presentation", extra={"also": "Roadmap slide 9"})
    mf.write_zip(c.p("notes.odt"), mf.make_odt(["Garden notes", f"The {NEEDLE} pelican garden"]))
    c.add("notes.odt", "document")
    c.p("secret.docx").write_bytes(_cfb({"EncryptionInfo": b"\x04\x00\x04\x00" + b"\x01" * 5000,
                                         "EncryptedPackage": os.urandom(4100)}))
    c.add("secret.docx", "document", None, error="E_ENCRYPTED")
    good = (c.out / "memo.docx").read_bytes()
    c.p("corrupt.docx").write_bytes(good[:len(good) // 2])
    c.add("corrupt.docx", "document", None, error="E_CORRUPT")

    src = c.p("_src.html")
    src.write_text(f"<html><head><title>Legacy letter</title></head><body><h1>Legacy letter</h1><p>{LOREM * 3}</p></body></html>")
    for fmt, rel, kind in [("doc", "legacy.doc", "document"), ("rtf", "legacy.rtf", "document"),
                           ("webarchive", "legacy.webarchive", "document"), ("docx", "legacy.textutil.docx", "document"),
                           ("odt", "legacy.textutil.odt", "document")]:
        if run(["/usr/bin/textutil", "-convert", fmt, "-output", str(c.p(rel)), str(src)]):
            c.add(rel, kind)
    if run(["/usr/bin/textutil", "-convert", "rtfd", "-output", str(c.p("legacy.rtfd")), str(src)]):
        c.add("legacy.rtfd", "document")
    # Word 2003 XML (WordML): kind 'data' from its .xml name (both engines agree), text read by textutil
    if run(["/usr/bin/textutil", "-convert", "wordml", "-output", str(c.p("legacy.wordml.xml")), str(src)]):
        c.add("legacy.wordml.xml", "data", extra={"also": "Legacy letter", "method": "textutil"})
    src.unlink()
    if (c.out / "legacy.doc").exists() and _encrypt_doc(c.out / "legacy.doc", c.p("protected.doc")):
        c.add("protected.doc", "document", None, error="E_ENCRYPTED", extra={"absent": NEEDLE})
    xls = Path("/Applications/Pages.app/Contents/Resources/BlankDelimited.xls")
    if xls.exists():
        shutil.copy(xls, c.p("legacy.xls"))
        c.add("legacy.xls", "spreadsheet", None)
    for pattern, rel in [("/Applications/Pages.app/Contents/SharedSupport/Templates/*/Traditional.template", "iwork.pages"),
                         ("/Applications/Keynote.app/Contents/SharedSupport/Templates/*/Wide.kth", "iwork.key"),
                         ("/Applications/Numbers.app/Contents/SharedSupport/Templates/*/Traditional.nmbtemplate",
                          "iwork.numbers")]:
        import glob
        hits = sorted(glob.glob(pattern))
        if hits:
            s = Path(hits[0])
            if s.is_dir():
                shutil.copytree(s, c.p(rel), dirs_exist_ok=True)
            else:
                shutil.copy(s, c.p(rel))
            kind = {"pages": "document", "key": "presentation", "numbers": "spreadsheet"}[rel.split(".")[1]]
            c.add(rel, kind, None, extra={"nonempty": True})


# --------------------------------------------------------------------------------------------------------- pdf
def _image_pdf(jpegs: list[tuple[bytes, int, int]], text_pages: dict[int, list[str]] | None = None) -> bytes:
    """A PDF whose pages are JPEG images (scans); pages listed in text_pages carry a text layer instead."""
    objs: list[bytes] = []

    def add(b: bytes) -> int:
        objs.append(b)
        return len(objs)
    text_pages = text_pages or {}
    font_id = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    n = len(jpegs)
    pages_id = 1 + 1 + 3 * n
    kids = []
    for i, (jpg, w, h) in enumerate(jpegs):
        if i in text_pages:
            ops = ["BT", "/F1 12 Tf", "72 720 Td", "16 TL"] + [f"({mf.pdf_escape(x)}) Tj T*" for x in text_pages[i]] + ["ET"]
            s = "\n".join(ops).encode("latin-1")
            add(b"<< /Length 0 >>\nstream\n\nendstream")
            cid = add(b"<< /Length %d >>\nstream\n" % len(s) + s + b"\nendstream")
            kids.append(add(b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 %d 0 R >> >> "
                            b"/Contents %d 0 R >>" % (pages_id, font_id, cid)))
            continue
        img = add(b"<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB /BitsPerComponent 8 "
                  b"/Filter /DCTDecode /Length %d >>\nstream\n" % (w, h, len(jpg)) + jpg + b"\nendstream")
        s = b"q 595 0 0 842 0 0 cm /Im0 Do Q"
        cid = add(b"<< /Length %d >>\nstream\n" % len(s) + s + b"\nendstream")
        kids.append(add(b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 %d 0 R >> >> "
                        b"/Contents %d 0 R >>" % (pages_id, img, cid)))
    pid = add(b"<< /Type /Pages /Kids [" + " ".join(f"{k} 0 R" for k in kids).encode() + b"] /Count %d >>" % n)
    assert pid == pages_id
    cat = add(b"<< /Type /Catalog /Pages %d 0 R >>" % pid)
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offs = []
    for i, body in enumerate(objs, 1):
        offs.append(out.tell())
        out.write(b"%d 0 obj\n" % i + body + b"\nendobj\n")
    x = out.tell()
    out.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offs))
    out.write(b"trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, cat, x))
    return out.getvalue()


def make_pdf(c: Corpus) -> None:
    from PIL import Image, ImageDraw, ImageFont
    pages = [[f"Page {i + 1}.", LOREM[:90], LOREM[90:180], f"pagemarker{i + 1}"] for i in range(5)]
    c.p("report.pdf").write_bytes(mf.make_pdf(pages, title="Lighthouse annual report"))
    c.add("report.pdf", "pdf", "pagemarker3", title="Lighthouse annual report", extra={"pages": 5, "page_of": ("pagemarker3", 3)})
    c.p("report_300p.pdf").write_bytes(mf.make_pdf([[f"Page {i + 1} of the long report", NEEDLE] for i in range(300)]))
    c.add("report_300p.pdf", "pdf", extra={"pages": 300})
    fnt = ImageFont.truetype(FONT, 44)
    jpgs = []
    for i in range(3):
        im = Image.new("RGB", (827, 1170), "white")
        d = ImageDraw.Draw(im)
        d.text((60, 100), f"SCANNED INVOICE {4471 + i}", font=fnt, fill="black")
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=70)
        jpgs.append((buf.getvalue(), 827, 1170))
    c.p("scanned.pdf").write_bytes(_image_pdf(jpgs))
    c.add("scanned.pdf", "pdf", None, extra={"ocr_pages": [1, 2, 3]})
    c.p("mixed.pdf").write_bytes(_image_pdf(jpgs[:2], {0: [LOREM[:80], LOREM[80:160]]}))
    c.add("mixed.pdf", "pdf", "zebracorn", extra={"ocr_pages": [2]})
    from pypdf import PdfReader, PdfWriter
    w = PdfWriter(clone_from=PdfReader(c.p("report.pdf")))
    w.encrypt("secret", owner_password="owner", algorithm="RC4-128")
    with open(c.p("encrypted.pdf"), "wb") as f:
        w.write(f)
    c.add("encrypted.pdf", "pdf", None, error="E_ENCRYPTED")
    b = (c.out / "report.pdf").read_bytes()
    c.p("corrupt.pdf").write_bytes(b[:9] + bytes((i * 37) % 256 for i in range(800)))
    c.add("corrupt.pdf", "pdf", None, error="E_CORRUPT")
    c.p("fake_pdf_is_text.pdf").write_text("this is not really a pdf, just text " + NEEDLE)
    c.add("fake_pdf_is_text.pdf", "text", content_override=True)


def make_epub(c: Corpus) -> None:
    m = mf.make_epub("The Lighthouse Keeper", [LOREM] * 5)
    m = [(n, d.replace("<dc:language>", "<dc:creator>Ada Marlowe</dc:creator><dc:language>")) for n, d in m]
    mf.write_zip(c.p("book.epub"), m)
    c.add("book.epub", "ebook", title="The Lighthouse Keeper", extra={"meta": "Ada Marlowe"})
    drm = [x for x in m if not x[0].endswith(".xhtml")] + [
        ("META-INF/encryption.xml", '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" '
         'xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod '
         'Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><enc:CipherData><enc:CipherReference '
         'URI="OEBPS/chapter1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>'),
        ("OEBPS/chapter1.xhtml", bytes((i * 89 + 3) % 256 for i in range(300)))]
    mf.write_zip(c.p("drm.epub"), drm)
    c.add("drm.epub", "ebook", None, error="E_ENCRYPTED")


# ------------------------------------------------------------------------------------------------------ images
def make_images(c: Corpus) -> None:
    from PIL import Image, ImageDraw, ImageFont
    im = Image.new("RGB", (1600, 1200), (40, 90, 160))
    ImageDraw.Draw(im).text((100, 500), "Harbour at sunset", font=ImageFont.truetype(FONT, 60), fill="white")
    exif = Image.Exif()
    exif[0x010F] = "FUJIFILM"
    exif[0x0110] = "X-T5"
    exif[0x0132] = "2026:05:04 18:22:10"
    exif[0x0112] = 6                                 # rotated 90 CW: width/height swap
    exif[0x010E] = "Harbour at sunset"               # ImageDescription
    ifd = exif.get_ifd(0x8769)
    ifd[0x9003] = "2026:05:04 18:22:10"
    gps = exif.get_ifd(0x8825)
    gps[1] = "N"
    gps[2] = (38.0, 42.0, 26.0)
    gps[3] = "W"
    gps[4] = (9.0, 8.0, 7.8)
    meta = {"camera": "FUJIFILM X-T5", "gps": 1, "width": 1200, "height": 1600, "date": "2026:05:04 18:22:10"}
    im.save(c.p("photo_exif.jpg"), "JPEG", quality=85, exif=exif)
    c.add("photo_exif.jpg", "image", None, extra=meta)
    for ext in ("png", "webp", "bmp", "gif"):
        im.save(c.p(f"photo.{ext}"))
        c.add(f"photo.{ext}", "image", None, extra={"width": 1600, "height": 1200})
    im.save(c.p("photo.tiff"), exif=exif)
    c.add("photo.tiff", "image", None, extra={"camera": "FUJIFILM X-T5"})
    im.convert("RGBA").save(c.p("icon.ico"), sizes=[(64, 64)])
    c.add("icon.ico", "image", None)
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
        im.save(c.p("photo_exif.heic"), quality=60, exif=exif.tobytes())
        c.add("photo_exif.heic", "image", None, extra={"camera": "FUJIFILM X-T5", "gps": 1})
    except Exception:
        pass
    try:
        im.save(c.p("photo.avif"), quality=50)
        c.add("photo.avif", "image", None)
    except Exception:
        pass
    if run(["/usr/bin/sips", "-s", "format", "heic", str(c.p("photo_exif.jpg")), "--out", str(c.p("photo_sips.heic"))]):
        c.add("photo_sips.heic", "image", None)
    shutil.copy(c.out / "photo_exif.jpg", c.p("lying_extension.png"))
    c.add("lying_extension.png", "image", None, extra={"mime": "image/jpeg"})
    shutil.copy(c.out / "photo.png", c.p("no_extension_png"))
    c.add("no_extension_png", "image", None, content_override=True, extra={"mime": "image/png"})
    Image.effect_noise((3000, 2000), 60).convert("RGB").save(c.p("big_6mp.jpg"), quality=80)
    c.add("big_6mp.jpg", "image", None, extra={"width": 3000})


# ------------------------------------------------------------------------------------------------- audio/video
def make_media(c: Corpus) -> None:
    ff = ffmpeg()
    if not ff:
        return
    q = ["-y", "-loglevel", "error"]
    tags = ["-metadata", "title=Budget voice memo", "-metadata", "artist=Priya Raman", "-metadata", "album=Lighthouse Memos",
            "-metadata", f"comment={NEEDLE}"]
    sine = ["-f", "lavfi", "-i", "sine=frequency=440:duration=3:sample_rate=22050"]
    for ext, codec in [("mp3", ["-c:a", "libmp3lame", "-q:a", "7"]), ("m4a", ["-c:a", "aac"]), ("flac", []),
                       ("ogg", ["-c:a", "libvorbis"] if True else []), ("opus", ["-c:a", "libopus"]), ("wav", []),
                       ("aiff", [])]:
        if run([ff, *q, *sine, *tags, *codec, str(c.p(f"memo.{ext}"))]):
            c.add(f"memo.{ext}", "audio", None,
                  extra={"title": "Budget voice memo", "audio_tags": 1, "meta": "Priya Raman"} if ext not in ("wav", "aiff")
                  else {"duration": 3.0})
    if not (c.out / "memo.ogg").exists() and run([ff, *q, *sine, *tags, "-c:a", "vorbis", "-strict", "-2", "-ac", "2",
                                                  str(c.p("memo.ogg"))]):
        c.add("memo.ogg", "audio", None, extra={"title": "Budget voice memo"})
    v = ["-f", "lavfi", "-i", "testsrc=duration=4:size=640x360:rate=24", "-f", "lavfi", "-i",
         "sine=frequency=330:duration=4", "-shortest", "-metadata", "title=Lighthouse demo clip"]
    x264 = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"]
    if sys.platform == "win32":                                          # the LGPL FFmpeg there has no x264
        x264 = ["-c:v", "mpeg4", "-q:v", "4", "-c:a", "aac"]
    if run([ff, *q, *v, *x264, "-metadata", "creation_time=2026-05-04T18:22:10Z", "-metadata",
            "location=+38.7072-009.1355/", "-movflags", "+use_metadata_tags", str(c.p("clip.mp4"))]):
        c.add("clip.mp4", "video", None, extra={"title": "Lighthouse demo clip", "audio_track": 1, "width": 640,
                                                "duration": 4.0, "gps": 1})
    for ext in ("mov", "mkv"):
        if run([ff, *q, *v, *x264, str(c.p(f"clip.{ext}"))]):
            c.add(f"clip.{ext}", "video", None, extra={"audio_track": 1})
    if run([ff, *q, *v, "-c:v", "libvpx-vp9", "-b:v", "200k", "-deadline", "realtime", "-c:a", "libopus",
            str(c.p("clip.webm"))]):
        c.add("clip.webm", "video", None, extra={"audio_track": 1})
    if run([ff, *q, "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=12", "-c:v", "libx264", "-preset",
            "ultrafast", "-pix_fmt", "yuv420p", str(c.p("silent.mp4"))]):
        c.add("silent.mp4", "video", None, extra={"audio_track": 0})
    srt = c.p("_subs.srt")
    srt.write_text(f"1\n00:00:01,000 --> 00:00:03,000\nmeet at the {NEEDLE} pier\n\n")
    if run([ff, *q, "-f", "lavfi", "-i", "testsrc=duration=4:size=320x240:rate=12", "-f", "lavfi", "-i",
            "sine=duration=4", "-i", str(srt), "-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:v", "libx264", "-preset",
            "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-c:s", "srt", "-shortest", str(c.p("subbed.mkv"))]):
        c.add("subbed.mkv", "video", where="transcript", extra={"subtitles": 1})
    srt.unlink()
    if run([ff, *q, "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=12", "-c:v", "libx264", "-preset",
            "ultrafast", "-pix_fmt", "yuv420p", str(c.p("sidecar.mp4"))]):
        c.p("sidecar.srt").write_text(f"1\n00:00:00,500 --> 00:00:01,500\nthe {NEEDLE} sidecar line\n")
        c.add("sidecar.mp4", "video", where="transcript", extra={"subtitles": 1})
        c.add("sidecar.srt", "text", where="transcript")


# ---------------------------------------------------------------------------------------------------- archives
def make_archives(c: Corpus) -> None:
    tree = c.out / "_tree"
    shutil.rmtree(tree, ignore_errors=True)
    (tree / "src").mkdir(parents=True)
    (tree / "docs").mkdir()
    (tree / "src" / "main.py").write_text("print('hi')\n")
    (tree / "docs" / f"{NEEDLE}_contract_final.txt").write_text(LOREM)
    (tree / "docs" / "ünïcødé name.txt").write_text("x")
    with zipfile.ZipFile(c.p("bundle.zip"), "w", zipfile.ZIP_DEFLATED) as z:
        for q in sorted(tree.rglob("*")):
            if q.is_file():
                z.write(q, q.relative_to(tree))
    c.add("bundle.zip", "archive", f"{NEEDLE}_contract_final.txt", where="meta")
    for rel, mode in [("bundle.tar.gz", "w:gz"), ("bundle.tar.xz", "w:xz"), ("bundle.tar", "w"), ("bundle.tar.bz2", "w:bz2")]:
        with tarfile.open(c.p(rel), mode) as t:
            t.add(tree, arcname="bundle")
        c.add(rel, "archive", f"{NEEDLE}_contract_final.txt", where="meta")
    shutil.copy(c.out / "bundle.tar.gz", c.p("bundle.tgz"))
    c.add("bundle.tgz", "archive", f"{NEEDLE}_contract_final.txt", where="meta")
    c.p("single.txt.gz").write_bytes(gzip.compress(LOREM.encode(), mtime=0))
    c.add("single.txt.gz", "archive")
    c.p("single.txt.bz2").write_bytes(bz2.compress(LOREM.encode()))
    c.add("single.txt.bz2", "archive")
    if run(["/usr/bin/bsdtar", "--format", "7zip", "-cf", str(c.p("bundle.7z")), "-C", str(tree), "."]):
        c.add("bundle.7z", "archive", f"{NEEDLE}_contract_final.txt", where="meta")
    if run(["/usr/bin/bsdtar", "--format", "cpio", "-cf", str(c.p("bundle.cpio")), "-C", str(tree), "."]):
        c.add("bundle.cpio", "archive", f"{NEEDLE}_contract_final.txt", where="meta")
    with zipfile.ZipFile(c.p("many_members.zip"), "w", zipfile.ZIP_STORED) as z:
        for i in range(20500):
            z.writestr(f"dir{i % 200}/file_{i}.txt", b"x")
    c.add("many_members.zip", "archive", "file_19999.txt", where="meta", extra={"members": 20500})
    with tarfile.open(c.p("many_members.tar.gz"), "w:gz") as t:
        for i in range(20500):
            ti = tarfile.TarInfo(f"dir{i % 200}/file_{i}.txt")
            ti.size = 1
            t.addfile(ti, io.BytesIO(b"x"))
    c.add("many_members.tar.gz", "archive", "file_19999.txt", where="meta", extra={"members": 20500})
    with zipfile.ZipFile(c.p("bomb.zip"), "w", zipfile.ZIP_DEFLATED) as z:
        with z.open("zeros.bin", "w", force_zip64=True) as f:
            chunk = b"\0" * (1 << 20)
            for _ in range(256):
                f.write(chunk)
    c.add("bomb.zip", "archive", "zeros.bin", where="meta")
    shutil.copy(c.out / "bundle.zip", c.p("library.jar"))
    c.add("library.jar", "archive", "main.py", where="meta")
    shutil.rmtree(tree)
    if Path(FONT).exists():
        shutil.copy(FONT, c.p("font.ttf"))
        c.add("font.ttf", "font", None, extra={"title": "Arial"})
    shutil.copy("/bin/echo" if os.path.exists("/bin/echo") else sys.executable, c.p("macho_binary"))
    c.add("macho_binary", "app", None, content_override=True)
    d = c.out / "_dmgsrc"
    d.mkdir(exist_ok=True)
    (d / "readme.txt").write_text("x")
    if run(["/usr/bin/hdiutil", "create", "-quiet", "-ov", "-srcfolder", str(d), "-format", "UDZO", str(c.p("disk.dmg"))]):
        c.add("disk.dmg", "archive", None)
    # AES-128 encrypted image with a fixed throwaway passphrase (stdin, never a prompt): `hdiutil imageinfo` would
    # wait for the passphrase; the extractor must answer E_ENCRYPTED at once
    if run(["/usr/bin/hdiutil", "create", "-quiet", "-ov", "-encryption", "AES-128", "-stdinpass", "-srcfolder", str(d),
            "-format", "UDZO", str(c.p("secret.dmg"))], input=b"sift-test-throwaway"):
        c.add("secret.dmg", "archive", None, error="E_ENCRYPTED")
    shutil.rmtree(d, ignore_errors=True)


# -------------------------------------------------------------------------------------------------------- code
def make_code(c: Corpus) -> None:
    for name, src in mf.CODE.items():
        c.p(f"code/{name}").write_text(src)
        sym = mf.CODE_SYMBOL.get(name)
        c.add(f"code/{name}", "code", sym, where="symbols" if sym else "content")
    c.p("code/run-backup").write_text("#!/usr/bin/env python3\nprint('backup')\n")
    c.add("code/run-backup", "code", "backup", content_override=True)


def build(out: Path) -> dict[str, Sample]:
    c = Corpus(out)
    c.out.mkdir(parents=True, exist_ok=True)
    for step in (make_text, make_data, make_email, make_office, make_pdf, make_epub, make_images, make_media,
                 make_archives, make_code):
        step(c)
    return c.samples


if __name__ == "__main__":
    s = build(Path(sys.argv[1]))
    print(len(s), "samples")
