"""make_samples.py - the test inputs that are easiest to make from Python (PIL images, scanned PDF, encodings, archives).

    python3 tools/make_samples.py <samples_dir>

Called by tools/make_samples.mjs.  Only needs Pillow (already on this machine); everything else is stdlib.
Every file carries a unique NEEDLE word so the browser test can assert that extraction really found the content.
"""
import gzip
import io
import os
import plistlib
import sqlite3
import sys
import tarfile
import zipfile

from PIL import Image, ImageDraw, ImageFont

S = sys.argv[1]
os.makedirs(S, exist_ok=True)
P = lambda n: os.path.join(S, n)


def font(size):
    for f in ("/System/Library/Fonts/Helvetica.ttc", "/System/Library/Fonts/Supplemental/Arial.ttf"):
        try:
            return ImageFont.truetype(f, size)
        except OSError:
            pass
    return ImageFont.load_default()


def text_image(lines, size=(1240, 1754), fs=44, bg="white"):
    im = Image.new("RGB", size, bg)
    d = ImageDraw.Draw(im)
    y = 120
    for ln in lines:
        d.text((100, y), ln, fill="black", font=font(fs))
        y += int(fs * 1.6)
    return im


# ---------------------------------------------------------------- images
im = text_image(["PHOTONEEDLE receipt", "Total due: 42.50 EUR", "Thank you for shopping"], size=(1200, 800))
im.save(P("photo.png"))
im.save(P("photo.jpg"), quality=88)
im.save(P("photo.webp"), quality=85)
im.save(P("photo.bmp"))
im.save(P("photo.tiff"))
im.convert("P").save(P("photo.gif"))
im.resize((64, 64)).save(P("icon.ico"))
big = Image.effect_mandelbrot((6000, 4000), (-2, -1.3, 1, 1.3), 60).convert("RGB")   # 24 MP, not trivially compressible
ImageDraw.Draw(big).text((300, 300), "BIGNEEDLE 24 megapixel", fill="white", font=font(220))
big.save(P("big_24mp.jpg"), quality=90)
open(P("drawing.svg"), "w").write(
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><title>SVGNEEDLE logo</title>'
    '<rect width="320" height="120" fill="#246"/><text x="20" y="70" font-size="32" fill="#fff">Sift vector text</text>'
    "<script>alert(1)</script></svg>")
im.save(P("no_extension_png"), format="PNG")
open(P("lying_extension.png"), "w").write("LYINGNEEDLE this is really a plain text file with a .png name\n")

# ---------------------------------------------------------------- scanned PDF (image-only pages, no text layer)
pages = [text_image([f"SCANNEEDLE page {i + 1}", "This page is a picture of text.", "It has no text layer at all."]) for i in range(3)]
pages[0].save(P("scanned.pdf"), save_all=True, append_images=pages[1:], resolution=150)
pages[0].save(P("_scan_page.png"))   # used by make_samples.mjs to build mixed.pdf

# ---------------------------------------------------------------- encodings
RU = "Привет, мир! Это проверка кодировки. Быстрая коричневая лиса прыгает через ленивую собаку.\n" * 3
JA = "これは日本語のテキストです。文字コードの判定を確認します。東京都渋谷区。\n" * 3
ZH = "这是一个中文文本文件，用来测试字符编码检测。北京市朝阳区。\n" * 3
KO = "이것은 한국어 텍스트 파일입니다. 문자 인코딩 감지를 테스트합니다.\n" * 3
WE = "Zürich café déjà vu — naïve façade, señor, smörgåsbord, “quotes” and €uro prices: 12,50 €.\n" * 3
PL = "Zażółć gęślą jaźń. Pchnąć w tę łódź jeża lub ośm skrzyń fig.\n" * 3
for name, text, enc in [
    ("enc_utf8.txt", WE + RU + JA, "utf-8"), ("enc_utf8_bom.txt", WE, "utf-8-sig"),
    ("enc_utf16le_bom.txt", WE + JA, "utf-16"), ("enc_utf16be_nobom.txt", WE, "utf-16-be"), ("enc_utf16le_nobom.txt", WE, "utf-16-le"),
    ("enc_cp1252.txt", WE, "cp1252"), ("enc_latin1.txt", WE.replace("—", "-").replace("“", '"').replace("”", '"').replace("€", "EUR"), "latin-1"),
    ("enc_macroman.txt", WE, "mac_roman"), ("enc_cp1251.txt", RU, "cp1251"), ("enc_koi8r.txt", RU, "koi8-r"),
    ("enc_cp1250.txt", PL, "cp1250"), ("enc_shiftjis.txt", JA, "shift_jis"), ("enc_eucjp.txt", JA, "euc-jp"),
    ("enc_gb18030.txt", ZH, "gb18030"), ("enc_big5.txt", "這是一個繁體中文文字檔，用來測試字元編碼偵測。臺北市信義區。\n" * 3, "big5"),
    ("enc_euckr.txt", KO, "euc-kr"), ("enc_ascii.txt", "Plain ASCII only. Nothing to see here.\n" * 3, "ascii"),
]:
    open(P(name), "wb").write(text.encode(enc))
open(P("empty.txt"), "w").close()
open(P("binary_blob.dat"), "wb").write(os.urandom(4096))

# ---------------------------------------------------------------- archives
members = {"docs/readme.txt": b"ZIPNEEDLE hello\n", "src/main.py": b"print('hi')\n", "img/logo.png": open(P("photo.png"), "rb").read(),
           "docs/\u65e5\u672c\u8a9e.txt": "unicode name".encode()}
with zipfile.ZipFile(P("bundle.zip"), "w", zipfile.ZIP_DEFLATED) as z:
    for n, b in members.items():
        z.writestr(n, b)
    z.comment = b"archive comment"
with zipfile.ZipFile(P("many_members.zip"), "w", zipfile.ZIP_DEFLATED) as z:
    for i in range(20000):
        z.writestr(f"dir{i % 50:02d}/file{i:05d}.txt", b"x")
with zipfile.ZipFile(P("zip64.zip"), "w", zipfile.ZIP_STORED, allowZip64=True) as z:   # force zip64 records on small data
    for i in range(3):
        with z.open(zipfile.ZipInfo(f"z64/file{i}.txt"), "w", force_zip64=True) as f:
            f.write(b"ZIP64NEEDLE\n")
# zip bomb: 1 GiB of zeros -> ~1 MB.  Listing must NOT inflate it.
with zipfile.ZipFile(P("bomb.zip"), "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    with z.open("zeros.bin", "w", force_zip64=True) as f:
        chunk = b"\0" * (1 << 20)
        for _ in range(1024):
            f.write(chunk)
with tarfile.open(P("bundle.tar"), "w") as t:
    for n, b in members.items():
        ti = tarfile.TarInfo(n); ti.size = len(b); t.addfile(ti, io.BytesIO(b))
    long = "very/long/path/" + "x" * 120 + "/file.txt"          # forces a pax/GNU long-name record
    ti = tarfile.TarInfo(long); ti.size = 3; t.addfile(ti, io.BytesIO(b"abc"))
with tarfile.open(P("bundle.tar.gz"), "w:gz") as t:
    for n, b in members.items():
        ti = tarfile.TarInfo(n); ti.size = len(b); t.addfile(ti, io.BytesIO(b))
with tarfile.open(P("many_members.tgz"), "w:gz") as t:
    for i in range(5000):
        ti = tarfile.TarInfo(f"d/f{i:05d}.txt"); ti.size = 1; t.addfile(ti, io.BytesIO(b"x"))
with gzip.open(P("single.txt.gz"), "wb") as g:
    g.write(b"GZNEEDLE a gzip compressed text file\n" * 10)
with gzip.open(P("bomb.tar.gz"), "wb", compresslevel=9) as g:   # 1 GiB tar member of zeros
    ti = tarfile.TarInfo("zeros.bin"); ti.size = 1 << 30
    g.write(ti.tobuf())
    for _ in range(1024):
        g.write(b"\0" * (1 << 20))
    g.write(b"\0" * 1024)

# ---------------------------------------------------------------- misc binary formats for detection
db = sqlite3.connect(P("app.sqlite")); db.execute("create table t(a text)"); db.execute("insert into t values('SQLITENEEDLE')"); db.commit(); db.close()
plistlib.dump({"name": "PLISTNEEDLE", "n": 3}, open(P("binary.plist"), "wb"), fmt=plistlib.FMT_BINARY)
plistlib.dump({"CFBundleName": "XMLPLISTNEEDLE"}, open(P("Info.plist"), "wb"), fmt=plistlib.FMT_XML)
print("python samples done")
