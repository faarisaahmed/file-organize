"""Generate the spike's test corpus under ./samples (documents, media, archives, odd encodings).

Everything is synthetic. The only non-generated inputs are three iWork files copied read-only out of
the Pages/Keynote/Numbers app bundles (templates use the same container format as user documents).
Run:  .venv/bin/python make_samples.py
"""
import csv, io, json, mailbox, os, shutil, subprocess, sys, tarfile, zipfile
from email.message import EmailMessage
from pathlib import Path

HERE = Path(__file__).parent
S = HERE / "samples"
S.mkdir(exist_ok=True)
NEEDLE = "zebracorn"  # a made-up word planted in every sample so we can assert extraction found it

LOREM = (
    "Quarterly budget review for the Lighthouse project. The {needle} milestone slipped by two weeks "
    "because the vendor invoice 4471 was disputed. Action items: renew the insurance policy, "
    "book flights to Lisbon, and email Priya about the kitchen renovation quote. "
).format(needle=NEEDLE)


def run(cmd, **kw):
    return subprocess.run(cmd, check=True, capture_output=True, **kw)


# ---------------------------------------------------------------- plain text + encodings
def make_text():
    (S / "notes.txt").write_text(LOREM * 3, encoding="utf-8")
    (S / "notes.md").write_text(f"# Trip plan\n\n*Lisbon* in May. {LOREM}\n\n- [ ] passports\n- [x] hotel\n", encoding="utf-8")
    uni = "Résumé für Zoë — naïve café, 北京市 東京都, Привет мир. " + LOREM
    (S / "enc_utf8_bom.txt").write_bytes(b"\xef\xbb\xbf" + uni.encode("utf-8"))
    (S / "enc_utf16le_bom.txt").write_bytes(b"\xff\xfe" + uni.encode("utf-16-le"))
    (S / "enc_utf16be_nobom.txt").write_bytes((LOREM * 2).encode("utf-16-be"))
    (S / "enc_latin1.txt").write_bytes(("Résumé für Zoë, naïve café, señor, 25 °C. " * 6 + LOREM).encode("latin-1"))
    (S / "enc_cp1252.txt").write_bytes(("“Smart quotes” — and the € sign, naïve café. " * 6 + LOREM).encode("cp1252"))
    (S / "enc_shiftjis.txt").write_bytes(("これは日本語のテキストです。東京都の予算レビュー。" * 8 + NEEDLE).encode("shift_jis"))
    (S / "enc_gb18030.txt").write_bytes(("这是一个中文文本文件。北京市的预算审查。" * 8 + NEEDLE).encode("gb18030"))
    (S / "enc_koi8r.txt").write_bytes(("Это русский текст о бюджете проекта. " * 8 + NEEDLE).encode("koi8-r"))
    (S / "enc_macroman.txt").write_bytes(("Résumé für Zoë — naïve café • ƒunction ≈ π. " * 6 + LOREM).encode("mac_roman"))
    (S / "no_extension_text").write_text(LOREM, encoding="utf-8")
    (S / "binary_blob.dat").write_bytes(os.urandom(4096))
    (S / "empty.txt").write_bytes(b"")
    (S / "server.log").write_text("\n".join(f"2026-03-0{i%9+1} 12:00:0{i%10} INFO request {i} ok {NEEDLE}" for i in range(200)))


# ---------------------------------------------------------------- structured data
def make_data():
    with open(S / "people.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["name", "city", "note"])
        for i in range(50):
            w.writerow([f"Person {i}", "Lisbon", NEEDLE if i == 7 else "ok"])
    (S / "people.tsv").write_text("name\tcity\tnote\nAda\tLondon\t" + NEEDLE + "\n")
    (S / "config.json").write_text(json.dumps({"service": "lighthouse", "codename": NEEDLE, "ports": [80, 443], "nested": {"owner": "Priya"}}, indent=2))
    (S / "config.yaml").write_text(f"service: lighthouse\ncodename: {NEEDLE}\nports:\n  - 80\n  - 443\nowner:\n  name: Priya\n")
    (S / "pyproject.toml").write_text(f'[project]\nname = "lighthouse"\ndescription = "{NEEDLE} service"\n\n[tool.ruff]\nline-length = 100\n')
    (S / "feed.xml").write_text(f'<?xml version="1.0"?>\n<rss><channel><title>Lighthouse news</title><item><title>{NEEDLE} shipped</title><description>Budget &amp; plans</description></item></channel></rss>\n')
    (S / "settings.ini").write_text(f"[general]\ncodename = {NEEDLE}\n")
    (S / "Info.plist").write_text(f'<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleName</key><string>{NEEDLE}</string></dict></plist>\n')
    run(["plutil", "-convert", "binary1", "-o", str(S / "binary.plist"), str(S / "Info.plist")])
    (S / "page.html").write_text(
        f"<!doctype html><html><head><title>Lighthouse status page</title><style>body{{color:red}}</style>"
        f"<script>var hidden='SHOULD_NOT_APPEAR';</script></head><body><h1>Status</h1><p>{LOREM}</p>"
        f"<p>Caf&eacute; &amp; bar</p></body></html>")
    nb = {"cells": [
        {"cell_type": "markdown", "metadata": {}, "source": ["# Sales analysis\n", f"Looking at the {NEEDLE} cohort."]},
        {"cell_type": "code", "execution_count": 1, "metadata": {}, "source": ["import pandas as pd\n", "df = pd.read_csv('sales.csv')\n", "df.describe()"],
         "outputs": [{"output_type": "stream", "name": "stdout", "text": ["rows: 1200\n"]},
                     {"output_type": "display_data", "data": {"image/png": "iVBORw0KGgo" + "A" * 20000}, "metadata": {}}]}],
        "metadata": {"kernelspec": {"name": "python3", "language": "python", "display_name": "Python 3"}}, "nbformat": 4, "nbformat_minor": 5}
    (S / "analysis.ipynb").write_text(json.dumps(nb))
    (S / "contact.vcf").write_text(f"BEGIN:VCARD\nVERSION:3.0\nFN:Priya {NEEDLE.title()}\nEMAIL:priya@example.com\nEND:VCARD\n")
    (S / "meeting.ics").write_text(f"BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nSUMMARY:{NEEDLE} planning\nDTSTART:20260504T100000Z\nLOCATION:Lisbon\nEND:VEVENT\nEND:VCALENDAR\n")
    (S / "drawing.svg").write_text(f'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><title>Org chart</title><rect width="200" height="80" fill="#eee"/><text x="10" y="40">{NEEDLE} team</text></svg>')
    import sqlite3
    p = S / "app.sqlite"
    p.unlink(missing_ok=True)
    c = sqlite3.connect(p)
    c.execute("create table invoices(id integer primary key, customer text, amount real)")
    c.execute("insert into invoices values (1, ?, 99.5)", (NEEDLE,))
    c.commit(); c.close()


# ---------------------------------------------------------------- email
def make_email():
    def msg(i, html=False):
        m = EmailMessage()
        m["From"] = "Priya Raman <priya@example.com>"
        m["To"] = "me@example.com"
        m["Subject"] = f"Kitchen quote #{i} – {NEEDLE} tiles"
        m["Date"] = "Mon, 04 May 2026 10:00:00 +0000"
        m.set_content(f"Hi,\nThe quote for the {NEEDLE} tiles is 4,300 EUR.\nMessage number {i}.\n")
        if html:
            m.add_alternative(f"<html><body><p>The quote for the <b>{NEEDLE}</b> tiles is 4,300 EUR.</p></body></html>", subtype="html")
            m.add_attachment(b"%PDF-1.4 fake", maintype="application", subtype="pdf", filename="quote-4471.pdf")
        return m
    (S / "message.eml").write_bytes(bytes(msg(1, html=True)))
    p = S / "archive.mbox"
    p.unlink(missing_ok=True)
    mb = mailbox.mbox(p)
    for i in range(25):
        mb.add(msg(i))
    mb.flush(); mb.close()


# ---------------------------------------------------------------- office
def make_office():
    import docx
    d = docx.Document()
    d.core_properties.title = "Lighthouse budget memo"
    d.core_properties.author = "Priya Raman"
    d.add_heading("Budget memo", 1)
    for _ in range(20):
        d.add_paragraph(LOREM)
    t = d.add_table(rows=2, cols=2)
    t.cell(0, 0).text = "Item"; t.cell(0, 1).text = "Cost"
    t.cell(1, 0).text = "tablecellword"; t.cell(1, 1).text = "4300"
    d.sections[0].header.paragraphs[0].text = "headerword confidential"
    d.save(S / "memo.docx")

    import openpyxl
    wb = openpyxl.Workbook()
    ws = wb.active; ws.title = "Budget2026"
    ws.append(["Item", "Cost", "Note"])
    for i in range(2000):
        ws.append([f"Line {i}", i * 1.5, NEEDLE if i == 1234 else "ok"])
    ws["E1"] = "=SUM(B2:B2001)"
    ws2 = wb.create_sheet("Vendors"); ws2.append(["Vendor", "Acme Tiles"])
    wb.properties.title = "Lighthouse budget sheet"
    wb.save(S / "budget.xlsx")

    from pptx import Presentation
    pr = Presentation()
    for i in range(10):
        s = pr.slides.add_slide(pr.slide_layouts[1])
        s.shapes.title.text = f"Roadmap slide {i}"
        s.placeholders[1].text = LOREM
        s.notes_slide.notes_text_frame.text = f"speakernoteword {i}"
    pr.core_properties.title = "Lighthouse roadmap deck"
    pr.save(S / "roadmap.pptx")

    # legacy / other word-processor formats via textutil (ships with macOS)
    src = S / "_src.html"
    src.write_text(f"<html><head><title>Legacy letter</title></head><body><h1>Legacy letter</h1><p>{LOREM * 5}</p></body></html>")
    for fmt, ext in [("doc", "doc"), ("rtf", "rtf"), ("odt", "odt"), ("wordml", "xml.wordml"), ("webarchive", "webarchive"), ("docx", "textutil.docx")]:
        run(["textutil", "-convert", fmt, "-output", str(S / f"legacy.{ext}"), str(src)])
    run(["textutil", "-convert", "rtfd", "-output", str(S / "legacy.rtfd"), str(src)])
    src.unlink()
    # legacy xls: xlrd reads it; we need a writer -> convert not available. Copy the tiny one shipped in Pages.app.
    xls = Path("/Applications/Pages.app/Contents/Resources/BlankDelimited.xls")
    if xls.exists():
        shutil.copy(xls, S / "legacy.xls")

    # iWork: copy shipped templates/sample (same IWA container as user docs), read-only source
    def first(globroot, pattern):
        r = sorted(Path(globroot).glob(pattern))
        return r[0] if r else None
    for src, dst in [
        (first("/Applications/Pages.app/Contents/SharedSupport/Templates", "*Newsletter*/Traditional.template"), "iwork.pages"),
        (first("/Applications/Keynote.app/Contents/SharedSupport/Templates", "*/Wide.kth"), "iwork.key"),
        (first("/Applications/Numbers.app/Contents/SharedSupport/Templates", "*Invoice*/Traditional.nmbtemplate"), "iwork_template.numbers"),
    ]:
        if src and src.exists():
            if src.is_dir():
                shutil.copytree(src, S / dst, dirs_exist_ok=True)
            else:
                shutil.copy(src, S / dst)
    try:
        from numbers_parser import Document
        nd = Document()
        tb = nd.sheets[0].tables[0]
        tb.write(0, 0, "Item"); tb.write(0, 1, "Cost"); tb.write(1, 0, NEEDLE); tb.write(1, 1, 4300)
        nd.save(S / "generated.numbers")
    except Exception as e:  # noqa
        print("numbers-parser create failed:", e)


# ---------------------------------------------------------------- pdf
def make_pdf():
    import fitz  # pymupdf
    from PIL import Image, ImageDraw, ImageFont

    def text_pdf(path, pages):
        doc = fitz.open()
        for i in range(pages):
            pg = doc.new_page()
            pg.insert_textbox(fitz.Rect(50, 50, 545, 790), f"Page {i+1}. " + LOREM * 6 + f" pagemarker{i+1}", fontsize=11)
        doc.set_metadata({"title": "Lighthouse annual report", "author": "Priya Raman", "subject": "budget", "keywords": "lisbon, tiles"})
        doc.save(path); doc.close()

    text_pdf(S / "report.pdf", 5)
    text_pdf(S / "report_300p.pdf", 300)

    # scanned PDF: pages are pure images (no text layer)
    font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 44)
    doc = fitz.open()
    for i in range(3):
        im = Image.new("RGB", (1654, 2339), "white")  # A4 @ 200dpi
        dr = ImageDraw.Draw(im)
        dr.text((120, 200), f"SCANNED INVOICE {4471+i}", font=font, fill="black")
        dr.text((120, 300), f"{NEEDLE} tiles  4,300 EUR", font=font, fill="black")
        buf = io.BytesIO(); im.save(buf, "JPEG", quality=80)
        pg = doc.new_page(width=595, height=842)
        pg.insert_image(pg.rect, stream=buf.getvalue())
    doc.save(S / "scanned.pdf"); doc.close()

    # mixed: page 1 text, page 2 scan
    doc = fitz.open()
    pg = doc.new_page(); pg.insert_textbox(fitz.Rect(50, 50, 545, 790), LOREM * 4, fontsize=11)
    pg = doc.new_page(); pg.insert_image(pg.rect, stream=buf.getvalue())
    doc.save(S / "mixed.pdf"); doc.close()

    # encrypted + corrupt
    doc = fitz.open(S / "report.pdf")
    doc.save(S / "encrypted.pdf", encryption=fitz.PDF_ENCRYPT_AES_256, user_pw="secret", owner_pw="owner")
    doc.close()
    b = (S / "report.pdf").read_bytes()
    (S / "corrupt.pdf").write_bytes(b[: len(b) // 3] + os.urandom(500))
    (S / "fake_pdf_is_text.pdf").write_text("this is not really a pdf, just text " + NEEDLE)


# ---------------------------------------------------------------- epub
def make_epub():
    from ebooklib import epub
    b = epub.EpubBook()
    b.set_identifier("id123"); b.set_title("The Lighthouse Keeper"); b.set_language("en"); b.add_author("Ada Marlowe")
    chs = []
    for i in range(12):
        c = epub.EpubHtml(title=f"Chapter {i+1}", file_name=f"ch{i+1}.xhtml", lang="en")
        c.content = f"<h1>Chapter {i+1}</h1>" + f"<p>{LOREM}</p>" * 30
        b.add_item(c); chs.append(c)
    b.toc = chs; b.add_item(epub.EpubNcx()); b.add_item(epub.EpubNav()); b.spine = ["nav"] + chs
    epub.write_epub(str(S / "book.epub"), b)


# ---------------------------------------------------------------- images
def make_images():
    from PIL import Image, ImageDraw, ImageFont
    font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 60)
    im = Image.new("RGB", (1600, 1200), (40, 90, 160))
    dr = ImageDraw.Draw(im)
    dr.text((100, 500), "Harbour at sunset", font=font, fill="white")
    exif = Image.Exif()
    exif[0x010F] = "FUJIFILM"            # Make
    exif[0x0110] = "X-T5"                # Model
    exif[0x0132] = "2026:05:04 18:22:10"  # DateTime
    exif[0x0112] = 6                     # Orientation: rotated 90 CW
    ifd = exif.get_ifd(0x8769)
    ifd[0x9003] = "2026:05:04 18:22:10"  # DateTimeOriginal
    ifd[0xA434] = "XF 23mm F1.4"         # LensModel
    ifd[0x829A] = (1, 250)               # ExposureTime
    ifd[0x8827] = 400                    # ISO
    gps = exif.get_ifd(0x8825)
    gps[1] = "N"; gps[2] = (38.0, 42.0, 26.0)   # Lisbon 38.7072, -9.1355
    gps[3] = "W"; gps[4] = (9.0, 8.0, 7.8)
    gps[5] = b"\x00"; gps[6] = 12.0
    im.save(S / "photo_exif.jpg", "JPEG", quality=85, exif=exif)
    im.save(S / "photo.png"); im.save(S / "photo.webp"); im.save(S / "photo.tiff", exif=exif); im.save(S / "photo.bmp"); im.save(S / "photo.gif")
    im.convert("RGBA").save(S / "icon.ico", sizes=[(64, 64)])
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
        im.save(S / "photo_exif.heic", quality=80, exif=exif.tobytes())
        try:
            im.save(S / "photo.avif", quality=60)
        except Exception as e:
            print("avif save failed:", repr(e)[:100])
    except Exception as e:
        print("pillow-heif encode failed:", repr(e)[:200])
    # Apple-encoded HEIC via sips, to test a "real" encoder path as well
    try:
        run(["sips", "-s", "format", "heic", str(S / "photo_exif.jpg"), "--out", str(S / "photo_sips.heic")])
    except Exception as e:
        print("sips heic failed:", e)
    # extension lies: a JPEG named .png, a PNG with no extension
    shutil.copy(S / "photo_exif.jpg", S / "lying_extension.png")
    shutil.copy(S / "photo.png", S / "no_extension_png")
    big = Image.effect_noise((6000, 4000), 60).convert("RGB")
    big.save(S / "big_24mp.jpg", quality=85)


# ---------------------------------------------------------------- audio / video
def make_media():
    aiff = S / "speech.aiff"
    run(["say", "-o", str(aiff), "The lighthouse budget meeting is on Monday. Remember the tiles."])
    tags = ["-metadata", "title=Budget voice memo", "-metadata", "artist=Priya Raman", "-metadata", "album=Lighthouse Memos",
            "-metadata", "genre=Speech", "-metadata", "date=2026", "-metadata", f"comment={NEEDLE}"]
    ff = ["ffmpeg", "-y", "-loglevel", "error", "-i", str(aiff)]
    run(ff + tags + ["-codec:a", "libmp3lame", "-q:a", "5", str(S / "memo.mp3")])
    run(ff + tags + ["-codec:a", "aac", str(S / "memo.m4a")])
    run(ff + tags + [str(S / "memo.flac")])
    run(ff + tags + ["-codec:a", "vorbis", "-strict", "-2", "-ac", "2", str(S / "memo.ogg")])
    run(ff + tags + ["-codec:a", "libopus", str(S / "memo.opus")])
    run(ff + tags + [str(S / "memo.wav")])
    # NOTE: this Homebrew ffmpeg build has NO drawtext filter (no libfreetype) -> burn text in with a PIL overlay PNG.
    from PIL import Image, ImageDraw, ImageFont
    ov = Image.new("RGBA", (640, 360), (0, 0, 0, 0))
    ImageDraw.Draw(ov).text((40, 200), "Lighthouse demo", font=ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 48), fill="white")
    ov.save(S / "_overlay.png")
    base = ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=4:size=640x360:rate=24", "-i", str(aiff), "-i", str(S / "_overlay.png"),
            "-filter_complex", "[0:v][2:v]overlay[v]", "-map", "[v]", "-map", "1:a", "-shortest",
            "-metadata", "title=Lighthouse demo clip", "-metadata", f"comment={NEEDLE}"]
    run(base + ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-metadata", "creation_time=2026-05-04T18:22:10Z",
                "-metadata", "location=+38.7072-009.1355/", str(S / "clip.mp4")])
    run(base + ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(S / "clip.mov")])
    run(base + ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(S / "clip.mkv")])
    try:
        run(base + ["-c:v", "libvpx-vp9", "-b:v", "300k", "-c:a", "libopus", str(S / "clip.webm")])
    except Exception as e:
        print("webm failed", e)
    (S / "_overlay.png").unlink()
    # silent video (no audio stream) -> needs_transcription must be False
    run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=12", "-pix_fmt", "yuv420p", str(S / "silent.mp4")])


# ---------------------------------------------------------------- archives
def make_archives():
    tree = S / "_tree"
    if tree.exists():
        shutil.rmtree(tree)
    (tree / "src").mkdir(parents=True)
    (tree / "docs").mkdir()
    (tree / "src" / "main.py").write_text("print('hi')\n")
    (tree / "docs" / f"{NEEDLE}_contract_final.txt").write_text(LOREM)
    (tree / "docs" / "ünïcødé name.txt").write_text("x")
    with zipfile.ZipFile(S / "bundle.zip", "w", zipfile.ZIP_DEFLATED) as z:
        for p in tree.rglob("*"):
            if p.is_file():
                z.write(p, p.relative_to(tree))
    with tarfile.open(S / "bundle.tar.gz", "w:gz") as t:
        t.add(tree, arcname="bundle")
    with tarfile.open(S / "bundle.tar.xz", "w:xz") as t:
        t.add(tree, arcname="bundle")
    with tarfile.open(S / "bundle.tar", "w") as t:
        t.add(tree, arcname="bundle")
    import gzip, bz2
    (S / "single.txt.gz").write_bytes(gzip.compress(LOREM.encode()))
    (S / "single.txt.bz2").write_bytes(bz2.compress(LOREM.encode()))
    import py7zr
    with py7zr.SevenZipFile(S / "bundle.7z", "w") as z:
        z.writeall(tree, "bundle")
    with py7zr.SevenZipFile(S / "encrypted.7z", "w", password="secret", header_encryption=True) as z:
        z.writeall(tree, "bundle")
    # big zip: 20k members, to measure listing cost
    with zipfile.ZipFile(S / "many_members.zip", "w", zipfile.ZIP_STORED) as z:
        for i in range(20000):
            z.writestr(f"dir{i%200}/file_{i}.txt", b"x")
    with tarfile.open(S / "many_members.tar.gz", "w:gz") as t:
        data = b"x" * 10
        for i in range(20000):
            ti = tarfile.TarInfo(f"dir{i%200}/file_{i}.txt"); ti.size = len(data)
            t.addfile(ti, io.BytesIO(data))
    # zip bomb-ish: 1 GB of zeros compresses to ~1 MB; listing must not inflate it
    with zipfile.ZipFile(S / "bomb.zip", "w", zipfile.ZIP_DEFLATED) as z:
        with z.open("zeros.bin", "w", force_zip64=True) as f:
            chunk = b"\0" * (1 << 20)
            for _ in range(1024):
                f.write(chunk)
    # other zip-container formats: jar / apk-like / docx are all zips
    shutil.copy(S / "bundle.zip", S / "library.jar")
    shutil.rmtree(tree)
    # a dmg + font + app binary for kind detection
    try:
        shutil.copy("/System/Library/Fonts/Supplemental/Arial.ttf", S / "font.ttf")
    except Exception as e:
        print("font copy failed", e)
    shutil.copy("/bin/echo", S / "macho_binary")
    try:
        d = S / "_dmgsrc"; d.mkdir(exist_ok=True); (d / "readme.txt").write_text("x")
        run(["hdiutil", "create", "-ov", "-srcfolder", str(d), "-format", "UDZO", str(S / "disk.dmg")])
        shutil.rmtree(d)
    except Exception as e:
        print("dmg failed", repr(e)[:200])


if __name__ == "__main__":
    steps = [make_text, make_data, make_email, make_office, make_pdf, make_epub, make_images, make_media, make_archives]
    only = set(sys.argv[1:])
    for fn in steps:
        if only and fn.__name__ not in only:
            continue
        try:
            fn(); print("ok  ", fn.__name__)
        except Exception as e:
            import traceback; traceback.print_exc()
            print("FAIL", fn.__name__, repr(e)[:300])
    print(len(list(S.iterdir())), "sample files")
