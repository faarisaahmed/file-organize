#!/usr/bin/env python3
"""Deterministic fixture generator (docs/SPEC.md §14.3). Owner: P00.

    python tools/make_fixtures.py [--out tests/_generated/fixtures] [--no-speech] [--net-port 8765]

Writes real files plus manifest.json:
    [{file, kind, query, expect:{reasonKind, t?, page?}, engines:["mac","web"], needs?:"ocr"|"speech"|"video"|"model:whisper"}]
Entries with no expected hit (privacy fixtures) have "expect": null and "mustNotMatch": true where a query must
find nothing. Fixtures that could not be produced on this machine (no ffmpeg, no `say`, no symlinks, a
case-insensitive file system) are listed in manifest "skipped" with the reason, never silently dropped.

Deterministic: fixed seeds, fixed EXIF/zip dates, `os.utime` to fixed mtimes, ffmpeg with bitexact flags.
Dependencies: Pillow, pillow_heif, mutagen (pinned), ffmpeg (Homebrew), `say` (macOS) or `espeak-ng`.
`write_net_fixtures(dir, port)` is importable: tests/py G1 (`test_no_fetch.py`) regenerates the `net/` files with
the port of its listening socket.
"""
from __future__ import annotations

import argparse
import io
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "tests" / "_generated" / "fixtures"
BOTH, MAC, WEB = ["mac", "web"], ["mac"], ["web"]
ZIP_DATE = (2024, 3, 3, 10, 11, 12)
FONT_CANDIDATES = ["/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/Helvetica.ttc",
                   "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]
SPEECH_TEXT = "The passport is in the blue drawer next to the lighthouse photo"
VIDEO_SPEECH = "deploy the staging server"


def ts(y, mo, d, h=12, mi=0, s=0) -> float:
    import calendar
    return float(calendar.timegm((y, mo, d, h, mi, s, 0, 0, 0)))


T_DEFAULT = ts(2024, 6, 1)


# ---------------------------------------------------------------------------------------------------- helpers
def font(size: int):
    from PIL import ImageFont
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # Pillow < 10.1
        return ImageFont.load_default()


def ffmpeg_bin(name: str = "ffmpeg") -> str | None:
    for p in (shutil.which(name), f"/opt/homebrew/bin/{name}", f"/usr/local/bin/{name}"):
        if p and os.path.exists(p):
            return p
    return None


def run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL)


def ff(args: list[str]) -> None:
    exe = ffmpeg_bin()
    if not exe:
        raise RuntimeError("ffmpeg not found")
    run([exe, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", *args])


BITEXACT = ["-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact", "-map_metadata", "-1"]


def tts(text: str, out_aiff: Path) -> bool:
    if shutil.which("say"):
        run(["say", "-v", "Samantha", "-o", str(out_aiff), text])
        return True
    if shutil.which("espeak-ng"):
        run(["espeak-ng", "-w", str(out_aiff.with_suffix(".wav")), text])
        out_aiff.with_suffix(".wav").rename(out_aiff)
        return True
    return False


def write_zip(path: Path, members: list[tuple[str, bytes | str]], stored_first: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as z:
        for i, (name, data) in enumerate(members):
            info = zipfile.ZipInfo(name, date_time=ZIP_DATE)
            info.compress_type = zipfile.ZIP_STORED if (stored_first and i == 0) else zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, data.encode("utf-8") if isinstance(data, str) else data)


def text_image(lines: list[tuple[str, int]], size=(1600, 900), bg="white", fg="black", y0=None):
    from PIL import Image, ImageDraw
    im = Image.new("RGB", size, bg)
    d = ImageDraw.Draw(im)
    y = y0 if y0 is not None else size[1] // 3
    for text, fs in lines:
        f = font(fs)
        d.text((size[0] // 12, y), text, fill=fg, font=f)
        y += int(fs * 1.6)
    return im


def exif_bytes(make: str, model: str, when: str) -> bytes:
    from PIL import Image
    ex = Image.Exif()
    ex[0x010F] = make
    ex[0x0110] = model
    ex[0x0132] = when
    ifd = ex.get_ifd(0x8769)
    ifd[0x9003] = when          # DateTimeOriginal
    ifd[0x9004] = when          # DateTimeDigitized
    return ex.tobytes()


# ------------------------------------------------------------------------------------------------ minimal PDF
def pdf_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def make_pdf(pages: list[list[str]], title: str | None = None) -> bytes:
    """A small, valid PDF with a real text layer (Helvetica, WinAnsi), one content stream per page."""
    objs: list[bytes] = []

    def add(b: bytes) -> int:
        objs.append(b)
        return len(objs)

    font_id = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    pages_id = len(objs) + 1 + 2 * len(pages)   # placeholder computed below
    page_ids = []
    for lines in pages:
        ops = ["BT", "/F1 14 Tf", "72 720 Td", "18 TL"]
        for ln in lines:
            ops.append(f"({pdf_escape(ln)}) Tj T*")
        ops.append("ET")
        stream = "\n".join(ops).encode("latin-1")
        cid = add(b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream")
        pid = add(b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 %d 0 R >> >> "
                  b"/Contents %d 0 R >>" % (pages_id, font_id, cid))
        page_ids.append(pid)
    kids = " ".join(f"{p} 0 R" for p in page_ids).encode()
    real_pages = add(b"<< /Type /Pages /Kids [" + kids + b"] /Count %d >>" % len(page_ids))
    assert real_pages == pages_id
    catalog = add(b"<< /Type /Catalog /Pages %d 0 R >>" % pages_id)
    info = add(b"<< /Producer (Sift fixtures)" + (b" /Title (" + pdf_escape(title).encode("latin-1") + b")" if title else b"") + b" >>")
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(out.tell())
        out.write(b"%d 0 obj\n" % i + body + b"\nendobj\n")
    xref = out.tell()
    out.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1))
    for off in offsets:
        out.write(b"%010d 00000 n \n" % off)
    out.write(b"trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, catalog, info, xref))
    return out.getvalue()


# --------------------------------------------------------------------------------------------- office formats
CT_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'


def make_docx(paragraphs: list[str]) -> list[tuple[str, str]]:
    body = "".join(f"<w:p><w:r><w:t xml:space=\"preserve\">{p}</w:t></w:r></w:p>" for p in paragraphs)
    return [
        ("[Content_Types].xml", CT_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
         '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
         '<Default Extension="xml" ContentType="application/xml"/>'
         '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
         '</Types>'),
        ("_rels/.rels", CT_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
         '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
         '</Relationships>'),
        ("word/document.xml", CT_HEAD + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
         f'<w:body>{body}</w:body></w:document>'),
    ]


def make_xlsx(rows: list[list[str]]) -> list[tuple[str, str]]:
    strings: list[str] = []
    cells = []
    for r, row in enumerate(rows, 1):
        cs = []
        for c, v in enumerate(row):
            strings.append(v)
            cs.append(f'<c r="{chr(65 + c)}{r}" t="s"><v>{len(strings) - 1}</v></c>')
        cells.append(f'<row r="{r}">{"".join(cs)}</row>')
    sst = "".join(f"<si><t>{s}</t></si>" for s in strings)
    return [
        ("[Content_Types].xml", CT_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
         '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
         '<Default Extension="xml" ContentType="application/xml"/>'
         '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
         '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
         '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
         '</Types>'),
        ("_rels/.rels", CT_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
         '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
         '</Relationships>'),
        ("xl/workbook.xml", CT_HEAD + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
         'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
         '<sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>'),
        ("xl/_rels/workbook.xml.rels", CT_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
         '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
         '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>'
         '</Relationships>'),
        ("xl/sharedStrings.xml", CT_HEAD + f'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="{len(strings)}" uniqueCount="{len(strings)}">{sst}</sst>'),
        ("xl/worksheets/sheet1.xml", CT_HEAD + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
         f'<sheetData>{"".join(cells)}</sheetData></worksheet>'),
    ]


def make_pptx(slides: list[str], external_image: str | None = None) -> list[tuple[str, str]]:
    ns = ('xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
          'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
          'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"')
    members = [
        ("[Content_Types].xml", CT_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
         '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
         '<Default Extension="xml" ContentType="application/xml"/>'
         '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
         + "".join(f'<Override PartName="/ppt/slides/slide{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
                   for i in range(1, len(slides) + 1)) + '</Types>'),
        ("_rels/.rels", CT_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
         '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
         '</Relationships>'),
        ("ppt/presentation.xml", CT_HEAD + f'<p:presentation {ns}><p:sldIdLst>'
         + "".join(f'<p:sldId id="{255 + i}" r:id="rId{i}"/>' for i in range(1, len(slides) + 1)) + '</p:sldIdLst></p:presentation>'),
        ("ppt/_rels/presentation.xml.rels", CT_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
         + "".join(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{i}.xml"/>'
                   for i in range(1, len(slides) + 1)) + '</Relationships>'),
    ]
    for i, text in enumerate(slides, 1):
        pic = ""
        if external_image and i == 1:
            pic = ('<p:pic><p:nvPicPr><p:cNvPr id="3" name="Remote"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>'
                   '<p:blipFill><a:blip r:link="rIdImg"/></p:blipFill><p:spPr/></p:pic>')
            members.append((f"ppt/slides/_rels/slide{i}.xml.rels", CT_HEAD +
                            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                            f'<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" '
                            f'Target="{external_image}" TargetMode="External"/></Relationships>'))
        members.append((f"ppt/slides/slide{i}.xml", CT_HEAD + f'<p:sld {ns}><p:cSld><p:spTree>'
                        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/>'
                        f'<p:txBody><a:bodyPr/><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>{pic}'
                        '</p:spTree></p:cSld></p:sld>'))
    return members


def make_odt(paragraphs: list[str]) -> list[tuple[str, str]]:
    body = "".join(f"<text:p>{p}</text:p>" for p in paragraphs)
    return [
        ("mimetype", "application/vnd.oasis.opendocument.text"),
        ("META-INF/manifest.xml", CT_HEAD + '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">'
         '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>'
         '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>'),
        ("content.xml", CT_HEAD + '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
         'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2">'
         f'<office:body><office:text>{body}</office:text></office:body></office:document-content>'),
    ]


def make_epub(title: str, paragraphs: list[str]) -> list[tuple[str, str]]:
    body = "".join(f"<p>{p}</p>" for p in paragraphs)
    return [
        ("mimetype", "application/epub+zip"),
        ("META-INF/container.xml", CT_HEAD + '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
         '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
        ("OEBPS/content.opf", CT_HEAD + '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">'
         f'<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">sift-fixture-book</dc:identifier><dc:title>{title}</dc:title>'
         '<dc:language>en</dc:language></metadata><manifest><item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/></manifest>'
         '<spine><itemref idref="c1"/></spine></package>'),
        ("OEBPS/chapter1.xhtml", CT_HEAD + '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter 1</title></head>'
         f'<body><h1>Chapter 1</h1>{body}</body></html>'),
    ]


# ------------------------------------------------------------------------------------------------- code files
CODE = {
    "parse_invoice.py": "import json\n\n\ndef parse_invoice(path):\n    \"\"\"Read an invoice file.\"\"\"\n    with open(path) as f:\n        return json.load(f)\n\n\nclass InvoiceTotals:\n    def grand_total(self, items):\n        return sum(i['amount'] for i in items)\n",
    "kestrel.ts": "export interface Kestrel { wings: number }\n\nexport function render_kestrel(k: Kestrel): string {\n  return `kestrel with ${k.wings} wings`;\n}\n",
    "cart.js": "export function addToCartPelican(item) {\n  return { item, qty: 1 };\n}\n",
    "main.go": "package main\n\nimport \"fmt\"\n\nfunc lighthouseBeacon(n int) int {\n\treturn n * 2\n}\n\nfunc main() {\n\tfmt.Println(lighthouseBeacon(2))\n}\n",
    "lib.rs": "pub struct Harbour;\n\npub fn ferry_timetable_rs(stops: u32) -> u32 {\n    stops + 1\n}\n",
    "ledger.rb": "class Ledger\n  def reconcile_ledger_rb(entries)\n    entries.sum\n  end\nend\n",
    "Invoice.java": "public class Invoice {\n    public double totalInvoiceJava() { return 0.0; }\n}\n",
    "Route.kt": "fun planRouteKotlin(a: Int, b: Int): Int = a + b\n\nclass Route(val name: String)\n",
    "Album.swift": "import Foundation\n\nstruct Album {\n    func shufflePhotosSwift() -> [String] { return [] }\n}\n",
    "quota.c": "#include <stdio.h>\n\nint check_quota_c(long used, long limit) {\n    return used > limit;\n}\n",
    "observer.cpp": "#include <vector>\n\nclass Observatory {\npublic:\n    int countStarsCpp() const { return 42; }\n};\n",
    "Budget.cs": "namespace Sift {\n    public class Budget {\n        public decimal ForecastBudgetCs() { return 0m; }\n    }\n}\n",
    "receipt.php": "<?php\nfunction print_receipt_php($total) {\n    return \"Total: \" . $total;\n}\n",
    "deploy.sh": "#!/bin/sh\ndeploy_staging_sh() {\n  echo \"deploying\"\n}\ndeploy_staging_sh\n",
    "report.sql": "CREATE TABLE quarterly_report_sql (id INTEGER PRIMARY KEY, revenue REAL);\nSELECT sum(revenue) FROM quarterly_report_sql;\n",
    "tide.lua": "local function tide_table_lua(port)\n  return port .. ' tides'\nend\nreturn tide_table_lua\n",
    "stats.r": "summarise_harvest_r <- function(df) {\n  mean(df$yield)\n}\n",
    "Voyage.scala": "object Voyage {\n  def chartCourseScala(from: String, to: String): String = from + to\n}\n",
    "Parser.hs": "module Parser where\n\nparseManifestHs :: String -> [String]\nparseManifestHs = lines\n",
    "server.ex": "defmodule Server do\n  def start_beacon_ex(port) do\n    {:ok, port}\n  end\nend\n",
    "run-backup": "#!/usr/bin/env python3\nprint('backup done')\n",
    "Makefile": "all: build\n\nbuild:\n\t@echo building kestrel\n",
}
CODE_SYMBOL = {"parse_invoice.py": "parse_invoice", "kestrel.ts": "render_kestrel", "main.go": "lighthouseBeacon",
               "lib.rs": "ferry_timetable_rs", "quota.c": "check_quota_c", "Budget.cs": "ForecastBudgetCs"}


# ---------------------------------------------------------------------------------------------- net fixtures
def write_net_fixtures(out_dir: Path, port: int) -> list[str]:
    """G1 fixtures: every file points at http://127.0.0.1:<port>/; a correct pipeline makes zero requests."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    base = f"http://127.0.0.1:{port}"
    (out_dir / "clip.mp4").write_text(f"#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\n{base}/seg0.ts\n#EXT-X-ENDLIST\n")
    (out_dir / "list.ffconcat").write_text(f"ffconcat version 1.0\nfile '{base}/a.mp4'\nfile '{base}/b.mp4'\n")
    (out_dir / "remote.svg").write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="200" height="100">'
        f'<image href="{base}/x.png" width="100" height="100"/><image xlink:href="{base}/y.png" x="100" width="100" height="100"/>'
        f'<style>@import url("{base}/s.css");</style><text x="10" y="50">remote svg</text></svg>\n')
    write_zip(out_dir / "remote.pptx", make_pptx(["Remote image slide"], external_image=f"{base}/img.png"))
    return ["net/clip.mp4", "net/list.ffconcat", "net/remote.svg", "net/remote.pptx"]


# ------------------------------------------------------------------------------------------------------ main
class Builder:
    def __init__(self, out: Path, speech: bool, net_port: int):
        self.out = out
        self.speech = speech
        self.net_port = net_port
        self.manifest: list[dict] = []
        self.skipped: list[dict] = []
        self.files: list[str] = []
        self.tmp = Path(tempfile.mkdtemp(prefix="sift-fixtures-"))

    def path(self, rel: str) -> Path:
        p = self.out / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        return p

    def done(self, rel: str, mtime: float = T_DEFAULT) -> None:
        p = self.out / rel
        if p.is_symlink():
            os.utime(p, (mtime, mtime), follow_symlinks=False)
        else:
            os.utime(p, (mtime, mtime))
        self.files.append(rel)

    def entry(self, rel: str, kind: str, query: str, reason: str | None, engines=BOTH, needs: str | None = None, **expect):
        e = {"file": rel, "kind": kind, "query": query, "engines": engines,
             "expect": ({"reasonKind": reason, **expect} if reason is not None or expect else {"reasonKind": None})}
        if needs:
            e["needs"] = needs
        self.manifest.append(e)

    def skip(self, rel: str, reason: str) -> None:
        self.skipped.append({"file": rel, "reason": reason})

    # -- images
    def images(self):
        from PIL import Image
        rel = "photos/IMG_4821.jpg"
        im = text_image([("WiFi Password: lighthouse4821", 72), ("Network: Harbour-5G", 48)], size=(1600, 1000), bg=(235, 235, 230))
        im.save(self.path(rel), "JPEG", quality=90, exif=exif_bytes("Apple", "iPhone 13", "2024:03:03 10:11:12"))
        self.done(rel, ts(2024, 3, 3, 10, 11, 12))
        self.entry(rel, "image", "wifi password", "photo_text", needs="ocr")
        self.entry(rel, "image", "date:2024-03-03", None)

        rel = "Screenshots/Screenshot 2024-05-01 at 10.00.00.png"
        im = Image.new("RGB", (2560, 1600), (246, 246, 248))
        from PIL import ImageDraw
        d = ImageDraw.Draw(im)
        d.rectangle([0, 0, 2560, 90], fill=(40, 44, 52))
        d.rectangle([0, 90, 420, 1600], fill=(230, 230, 235))
        d.text((520, 400), "Quota exceeded for project pelican", fill=(180, 30, 30), font=font(96))
        d.text((520, 560), "Your storage limit was reached at 09:58.", fill=(60, 60, 60), font=font(48))
        im.save(self.path(rel), "PNG", optimize=False)
        self.done(rel, ts(2024, 5, 1, 9, 0, 0))
        self.entry(rel, "image", "quota exceeded", "screenshot_text", needs="ocr")
        self.entry(rel, "image", "is:screenshot", None)

        rel = "photos/IMG_5520.heic"
        try:
            import pillow_heif
            pillow_heif.register_heif_opener()
            im = text_image([("Harbour ferry timetable", 80), ("Departures 08:00 10:30 13:15", 48)], size=(1600, 1000))
            im.save(self.path(rel), "HEIF", quality=85)
            self.done(rel, ts(2024, 4, 2, 9, 0, 0))
            self.entry(rel, "image", "ferry timetable", "photo_text", needs="ocr")
        except Exception as e:  # pragma: no cover - depends on pillow_heif build
            self.skip(rel, f"pillow_heif unavailable: {e}")

        rel = "scans/scan0007.pdf"
        im = Image.new("RGB", (1240, 1754), "white")
        d = ImageDraw.Draw(im)
        y = 200
        for line, fs in [("CORNER CAFE", 72), ("Espresso      2.50", 48), ("Croissant     3.00", 48),
                         ("TOTAL 42.50 VAT CARD", 64), ("Thank you", 40)]:
            d.text((160, y), line, fill="black", font=font(fs))
            y += int(fs * 2)
        import time as _time
        fixed = _time.gmtime(ts(2024, 2, 10))
        im.save(self.path(rel), "PDF", resolution=150.0, creationDate=fixed, modDate=fixed, producer="Sift fixtures")
        self.done(rel, ts(2024, 2, 10))
        self.entry(rel, "pdf", "total vat", "scan_page", needs="ocr", page=1)
        self.entry(rel, "pdf", "is:receipt", None, needs="ocr")

        rel = "misc/WhatsApp Image 2024-03-03 at 10.11.12.jpeg"
        im = Image.new("RGB", (1200, 900), (90, 140, 200))
        d = ImageDraw.Draw(im)
        d.ellipse([400, 250, 800, 650], fill=(250, 210, 60))
        im.save(self.path(rel), "JPEG", quality=88, exif=exif_bytes("Apple", "iPhone 13", "2024:03:03 10:11:12"))
        self.done(rel, ts(2024, 3, 3, 10, 11, 12))
        self.entry(rel, "image", "is:unnamed", None)

        # case-variant names (only on case-sensitive file systems)
        a, b = self.path("misc/IMG_0001.JPG"), self.path("misc/img_0001.jpg")
        Image.new("RGB", (64, 64), "red").save(a, "JPEG")
        if (self.out / "misc" / "img_0001.jpg").exists():
            self.skip("misc/img_0001.jpg", "case-insensitive file system")
        else:
            Image.new("RGB", (64, 64), "blue").save(b, "JPEG")
            self.done("misc/img_0001.jpg")
        self.done("misc/IMG_0001.JPG")

    # -- documents
    def documents(self):
        rel = "docs/Lease agreement - Draft 2.pdf"
        pages = [["Residential lease agreement", "Between the landlord and the tenant named below.", "Term: twelve months."],
                 ["Payment terms", "The tenant pays a security deposit of two months rent.", "The deposit is returned within 30 days."],
                 ["Signatures", "Landlord ____________", "Tenant ____________"]]
        self.path(rel).write_bytes(make_pdf(pages, title="Lease agreement - Draft 2"))
        self.done(rel, ts(2024, 1, 15))
        self.entry(rel, "pdf", "security deposit", "page", page=2)

        canary = {
            "docs/Untitled 3.docx": ("document", "Quarterly harbour planning notes. Canary docx sentence about the zebracorn lighthouse."),
            "docs/budget.xlsx": ("spreadsheet", "Canary xlsx sentence about the marmalade budget"),
            "docs/deck.pptx": ("presentation", "Canary pptx sentence about the kestrel launch"),
            "docs/notes.odt": ("document", "Canary odt sentence about the pelican garden"),
            "docs/memo.rtf": ("document", "Canary rtf sentence about the observatory roof"),
            "docs/page.html": ("document", "Canary html sentence about the ferry timetable change"),
            "docs/book.epub": ("ebook", "Canary epub sentence about the harbour lantern"),
            "docs/mail.eml": ("email", "Canary eml sentence about the lease renewal"),
        }
        for rel, (kind, text) in canary.items():
            p = self.path(rel)
            ext = rel.rsplit(".", 1)[1]
            if ext == "docx":
                first, second = text.split(". ", 1)
                write_zip(p, make_docx([first + ".", second]))
            elif ext == "xlsx":
                write_zip(p, make_xlsx([["Month", "Amount"], ["January", "1200"], [text, "42"]]))
            elif ext == "pptx":
                write_zip(p, make_pptx(["Kestrel launch review", text]))
            elif ext == "odt":
                write_zip(p, make_odt(["Pelican garden", text]), stored_first=True)
            elif ext == "rtf":
                p.write_text("{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Helvetica;}}\\f0\\fs24 Observatory memo\\par " + text + "\\par }\n")
            elif ext == "html":
                p.write_text(f"<!doctype html><html><head><meta charset=\"utf-8\"><title>Ferry update</title></head>"
                             f"<body><h1>Ferry update</h1><p>{text}</p><script>document.title='x'</script></body></html>\n")
            elif ext == "epub":
                write_zip(p, make_epub("Harbour Lantern", [text]), stored_first=True)
            elif ext == "eml":
                p.write_text("From: Landlord <landlord@example.invalid>\r\nTo: Tenant <tenant@example.invalid>\r\n"
                             "Subject: Lease renewal\r\nDate: Mon, 03 Jun 2024 10:00:00 +0000\r\nMIME-Version: 1.0\r\n"
                             "Content-Type: text/plain; charset=utf-8\r\n\r\n" + text + "\r\n")
            self.done(rel, ts(2024, 6, 3))
            self.entry(rel, kind, f"canary {ext}", "text")
        self.entry("docs/Untitled 3.docx", "document", "harbour planning", "text")

        for rel in ("dupes/a.pdf", "dupes/copy of a.pdf"):
            self.path(rel).write_bytes(make_pdf([["Duplicate document", "Identical bytes in two files."]]))
            self.done(rel, ts(2024, 5, 5))
        self.entry("dupes/a.pdf", "pdf", "is:duplicate", None)
        self.entry("dupes/copy of a.pdf", "pdf", "is:duplicate", None)

        rel = "archives/bundle.zip"
        write_zip(self.path(rel), [("invoices/march-kestrel.pdf", make_pdf([["March invoice", "Kestrel services"]])),
                                   ("readme.txt", "Bundle of invoices.\n")])
        self.done(rel, ts(2024, 3, 31))
        self.entry(rel, "archive", "march kestrel", "meta")

    # -- code
    def code(self):
        for name, text in CODE.items():
            rel = f"code/{name}"
            p = self.path(rel)
            p.write_text(text)
            if name in ("deploy.sh", "run-backup"):
                p.chmod(0o755)
            self.done(rel, ts(2024, 6, 10))
        self.entry("code/parse_invoice.py", "code", "lang:python parse invoice", "code")
        self.entry("code/kestrel.ts", "code", "symbol:render_kestrel", "code", line=3)
        self.entry("code/main.go", "code", "lang:go", None)
        self.entry("code/lib.rs", "code", "symbol:ferry_timetable_rs", "code", line=3)
        self.entry("code/quota.c", "code", "symbol:check_quota_c", "code", line=3)
        self.entry("code/run-backup", "code", "lang:python backup", "code")

    # -- audio / video
    def media(self):
        exe = ffmpeg_bin()
        if not exe:
            for rel in ("audio/New Recording 12.m4a", "audio/voice note.webm", "audio/song.mp3",
                        "video/Screen Recording 2024-06-02.mov", "video/clip.webm", "subs/movie.mkv"):
                self.skip(rel, "ffmpeg not found")
            return
        speech_wav = None
        if self.speech:
            aiff = self.tmp / "speech.aiff"
            if tts(SPEECH_TEXT, aiff):
                speech_wav = aiff
            else:
                self.skip("audio/New Recording 12.m4a", "no say/espeak-ng")
                self.skip("audio/voice note.webm", "no say/espeak-ng")
        else:
            self.skip("audio/New Recording 12.m4a", "--no-speech")
            self.skip("audio/voice note.webm", "--no-speech")
        if speech_wav:
            rel = "audio/New Recording 12.m4a"
            ff(["-i", str(speech_wav), "-ac", "1", "-ar", "44100", "-c:a", "aac", "-b:a", "96k", *BITEXACT, str(self.path(rel))])
            self.done(rel, ts(2024, 6, 2, 8, 0, 0))
            self.entry(rel, "audio", "passport drawer", "speech", engines=MAC, needs="speech", t=0.0)
            self.entry(rel, "audio", "is:recording", None)
            rel = "audio/voice note.webm"
            ff(["-i", str(speech_wav), "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "48k", *BITEXACT, str(self.path(rel))])
            self.done(rel, ts(2024, 6, 2, 8, 5, 0))
            self.entry(rel, "audio", "passport drawer", "speech", engines=WEB, needs="model:whisper", t=0.0)

        rel = "audio/song.mp3"
        ff(["-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "128k",
            *BITEXACT, str(self.path(rel))])
        from mutagen.id3 import ID3, TALB, TIT2, TPE1, TYER
        tags = ID3()
        tags.add(TPE1(encoding=3, text="Pelican Brass"))
        tags.add(TALB(encoding=3, text="Harbour Nights"))
        tags.add(TIT2(encoding=3, text="Lantern Waltz"))
        tags.add(TYER(encoding=3, text="2021"))
        tags.save(str(self.path(rel)), v2_version=3)
        self.done(rel, ts(2021, 9, 1))
        self.entry(rel, "audio", "pelican brass", "meta")
        self.entry(rel, "audio", "is:music", None)

        # frames: 0-10 s blank, 10-20 s on-screen text
        from PIL import Image
        blank = Image.new("RGB", (1280, 720), (250, 250, 250))
        texty = text_image([("Error: disk quota exceeded", 64), ("Free some space and retry", 36)], size=(1280, 720), bg=(250, 250, 250))
        fdir = self.tmp / "frames"
        fdir.mkdir(exist_ok=True)
        blank.save(fdir / "blank.png")
        texty.save(fdir / "text.png")
        concat = self.tmp / "frames.txt"
        concat.write_text(f"file '{fdir / 'blank.png'}'\nduration 10\nfile '{fdir / 'text.png'}'\nduration 10\nfile '{fdir / 'text.png'}'\n")
        silent_video = self.tmp / "video.mp4"
        ff(["-f", "concat", "-safe", "0", "-i", str(concat), "-vf", "fps=10,format=yuv420p", "-c:v", "libx264",
            "-preset", "veryfast", "-tune", "stillimage", "-threads", "1", "-t", "20", *BITEXACT, str(silent_video)])
        rel = "video/Screen Recording 2024-06-02.mov"
        vs = self.tmp / "video_speech.aiff"
        if self.speech and tts(VIDEO_SPEECH, vs):
            ff(["-i", str(silent_video), "-i", str(vs), "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac",
                "-b:a", "96k", "-af", "apad", "-t", "20", *BITEXACT, str(self.path(rel))])
            self.entry(rel, "video", "staging server", "speech", engines=MAC, needs="speech", t=0.0)
        else:
            ff(["-i", str(silent_video), "-c:v", "copy", *BITEXACT, str(self.path(rel))])
        self.done(rel, ts(2024, 6, 2, 10, 0, 0))
        self.entry(rel, "video", "disk quota", "video_text", engines=MAC, needs="video", t=10.0)
        self.entry(rel, "video", "is:screen-recording", None)

        rel = "video/clip.webm"
        ff(["-f", "concat", "-safe", "0", "-i", str(concat), "-vf", "fps=5,scale=640:360,format=yuv420p", "-c:v", "libvpx-vp9",
            "-b:v", "200k", "-deadline", "realtime", "-cpu-used", "8", "-threads", "1", "-an", "-t", "20", *BITEXACT,
            str(self.path(rel))])
        self.done(rel, ts(2024, 6, 2, 10, 30, 0))
        self.entry(rel, "video", "disk quota", "video_text", engines=WEB, needs="video", t=10.0)

        srt = self.path("subs/movie.srt")
        srt.write_text("1\n00:00:01,000 --> 00:00:04,000\nmeet me at the old observatory\n\n"
                       "2\n00:00:05,000 --> 00:00:07,000\nbring the lantern\n")
        self.done("subs/movie.srt", ts(2024, 1, 1))
        rel = "subs/movie.mkv"
        ff(["-f", "lavfi", "-i", "color=c=gray:s=320x240:d=8:r=5", "-f", "lavfi", "-i", "sine=frequency=220:duration=8",
            "-i", str(srt), "-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:v", "libx264", "-preset", "veryfast",
            "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-c:s", "srt", "-t", "8", *BITEXACT, str(self.path(rel))])
        self.done(rel, ts(2024, 1, 1))
        self.entry(rel, "video", "observatory", "speech", t=1.0)

    # -- privacy fixtures
    def privacy(self):
        header = "-----BEGIN " + "OPENSSH PRIVATE KEY-----"
        footer = "-----END " + "OPENSSH PRIVATE KEY-----"
        self.path("private/id_ed25519").write_text(f"{header}\nTHIS-IS-A-FAKE-TEST-KEY-NOT-A-SECRET-0000000000000000\n{footer}\n")
        self.path("private/id_ed25519").chmod(0o600)
        self.done("private/id_ed25519")
        self.path("private/.env").write_text("FAKE_API_TOKEN=not-a-real-token\nDATABASE_URL=sqlite:///tmp/fake.db\n")
        self.done("private/.env")
        self.manifest.append({"file": "private/id_ed25519", "kind": "other", "query": "PRIVATE KEY", "engines": BOTH,
                              "expect": None, "mustNotMatch": True})
        self.entry("private/id_ed25519", "other", "name:id_ed25519", "filename")
        links = self.out / "links"
        links.mkdir(parents=True, exist_ok=True)
        try:
            for name, target in (("key-link", "../private/id_ed25519"), ("loop", ".")):
                lp = links / name
                if lp.is_symlink() or lp.exists():
                    lp.unlink()
                os.symlink(target, lp)
                self.done(f"links/{name}")
            self.entry("links/key-link", "other", "name:key-link", "filename", engines=MAC)
        except (OSError, NotImplementedError) as e:
            self.skip("links/", f"symlinks unsupported: {e}")

    def net(self):
        for rel in write_net_fixtures(self.out / "net", self.net_port):
            self.done(rel, ts(2024, 1, 1))

    def build(self) -> dict:
        if self.out.exists():
            shutil.rmtree(self.out)
        self.out.mkdir(parents=True)
        try:
            self.images()
            self.documents()
            self.code()
            self.media()
            self.privacy()
            self.net()
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)
        manifest = {"schema": 1, "netPort": self.net_port, "entries": self.manifest, "files": sorted(self.files),
                    "skipped": self.skipped}
        (self.out / "manifest.json").write_text(json.dumps(manifest, indent=1, ensure_ascii=False, sort_keys=True) + "\n")
        return manifest


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--no-speech", action="store_true")
    ap.add_argument("--net-port", type=int, default=8765)
    a = ap.parse_args(argv)
    m = Builder(Path(a.out), not a.no_speech, a.net_port).build()
    print(f"{len(m['files'])} files, {len(m['entries'])} manifest entries, {len(m['skipped'])} skipped -> {a.out}")
    for s in m["skipped"]:
        print(f"  skipped {s['file']}: {s['reason']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
