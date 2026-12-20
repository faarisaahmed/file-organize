"""Generate small OCR / barcode / EXIF test inputs into ./inputs (spike-only helper).

Every image has a ground-truth text file next to it (<name>.gt.txt) so the
benchmark can compute a character error rate instead of eyeballing output.
"""
import json
import os
import random
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = Path(__file__).parent
OUT = HERE / "inputs"
OUT.mkdir(exist_ok=True)

HELV = "/System/Library/Fonts/Helvetica.ttc"
MENLO = "/System/Library/Fonts/Menlo.ttc"
UI = "/System/Library/Fonts/LucidaGrande.ttc"  # SFNS.ttf is a variable font PIL spaces badly
TIMES = "/System/Library/Fonts/Supplemental/Times New Roman.ttf"

random.seed(7)


def save(img, name, gt, **kw):
    p = OUT / name
    img.save(p, **kw)
    (OUT / (name + ".gt.txt")).write_text(gt)
    return p


# 1. Clean document page (PNG): black serif text on white, ~US-letter at 150dpi.
DOC_LINES = [
    "Quarterly Budget Review",
    "Prepared for the finance committee on 14 March 2024.",
    "Total revenue rose to $482,300 while operating costs fell by 6.5 percent.",
    "The largest single expense was cloud hosting, invoice number INV-20417.",
    "Headcount remained flat at 37 full-time employees across three offices.",
    "Please send questions to accounts@example.org before the next meeting.",
    "Action items: renew the insurance policy, audit travel receipts,",
    "and schedule the vendor negotiation for the second week of April.",
]
img = Image.new("RGB", (1275, 1650), "white")
d = ImageDraw.Draw(img)
y = 120
d.text((110, y), DOC_LINES[0], font=ImageFont.truetype(TIMES, 54), fill="black")
y += 110
f = ImageFont.truetype(TIMES, 30)
for line in DOC_LINES[1:]:
    d.text((110, y), line, font=f, fill="black")
    y += 52
save(img, "doc_clean.png", "\n".join(DOC_LINES))

# 2. Screenshot-like image, small UI font (11-13 px), light + dark regions, mono code.
SHOT_LINES = [
    "File  Edit  View  History  Bookmarks  Window  Help",
    "Downloads",
    "invoice_2024_03.pdf    214 KB    Yesterday at 16:42",
    "IMG_4471.HEIC    3.1 MB    12 Feb 2024 at 09:15",
    "meeting-notes-final-v2.docx    48 KB    3 Jan 2024",
    "def parse_config(path: str) -> dict:",
    "    with open(path, encoding='utf-8') as fh:",
    "        return json.load(fh)",
    "Error: connection refused on port 8080 (ECONNREFUSED)",
    "12 items, 82.4 GB available",
]
def screenshot(scale, name):
    """Finder/editor-like screenshot. scale=1 is a non-Retina capture (11-13 px
    glyphs, the hard case); scale=2 is what a Retina Mac actually produces."""
    S = scale
    img = Image.new("RGB", (900 * S, 420 * S), (246, 246, 246))
    d = ImageDraw.Draw(img)
    ui = ImageFont.truetype(UI, 13 * S)
    ui_small = ImageFont.truetype(UI, 11 * S)
    mono = ImageFont.truetype(MENLO, 12 * S)
    d.rectangle([0, 0, 900 * S, 24 * S], fill=(232, 232, 232))
    d.text((12 * S, 5 * S), SHOT_LINES[0], font=ui, fill=(30, 30, 30))
    d.text((16 * S, 40 * S), SHOT_LINES[1], font=ui, fill=(20, 20, 20))
    yy = 66
    for line in SHOT_LINES[2:5]:
        d.text((16 * S, yy * S), line, font=ui_small, fill=(60, 60, 60))
        yy += 22
    d.rectangle([0, 150 * S, 900 * S, 300 * S], fill=(30, 31, 34))  # dark "editor" pane
    yy = 164
    for line in SHOT_LINES[5:8]:
        d.text((16 * S, yy * S), line, font=mono, fill=(212, 212, 212))
        yy += 20
    d.text((16 * S, 250 * S), SHOT_LINES[8], font=mono, fill=(255, 107, 104))
    d.text((16 * S, 395 * S), SHOT_LINES[9], font=ui_small, fill=(110, 110, 110))
    save(img, name, "\n".join(SHOT_LINES))


screenshot(1, "screenshot_small.png")
screenshot(2, "screenshot_retina.png")

# 3. Photo-like: noisy gradient background, rotated sign text, JPEG q=80.
PHOTO_LINES = ["FARMERS MARKET", "Open Saturday 8am - 1pm", "Fresh bread and local honey"]
W, H = 1600, 1200
bg = Image.new("RGB", (W, H))
px = bg.load()
for yy in range(H):
    for xx in range(0, W):
        px[xx, yy] = (
            60 + (xx * 90) // W + random.randint(-25, 25),
            90 + (yy * 80) // H + random.randint(-25, 25),
            70 + ((xx + yy) * 40) // (W + H) + random.randint(-25, 25),
        )
bg = bg.filter(ImageFilter.GaussianBlur(1.2))
# random blobs so the background has "scene" structure
bd = ImageDraw.Draw(bg)
for _ in range(60):
    x0, y0 = random.randint(0, W), random.randint(0, H)
    r = random.randint(20, 140)
    bd.ellipse([x0 - r, y0 - r, x0 + r, y0 + r],
               fill=tuple(random.randint(30, 200) for _ in range(3)))
bg = bg.filter(ImageFilter.GaussianBlur(6))
sign = Image.new("RGBA", (1000, 420), (250, 240, 200, 235))
sd = ImageDraw.Draw(sign)
sd.text((60, 40), PHOTO_LINES[0], font=ImageFont.truetype(HELV, 96), fill=(120, 20, 20))
sd.text((60, 190), PHOTO_LINES[1], font=ImageFont.truetype(HELV, 60), fill=(20, 20, 20))
sd.text((60, 290), PHOTO_LINES[2], font=ImageFont.truetype(HELV, 52), fill=(20, 60, 20))
sign = sign.rotate(14, expand=True, resample=Image.BICUBIC)
bg.paste(sign, (280, 300), sign)
# sensor-ish noise on top
noise = Image.effect_noise((W, H), 18).convert("RGB")
bg = Image.blend(bg, noise, 0.12)
save(bg, "photo_rotated_noisy.jpg", "\n".join(PHOTO_LINES), quality=80)

# 3b. Same sign rotated 90 degrees (sideways phone photo WITHOUT an EXIF orientation tag).
save(bg.rotate(90, expand=True), "photo_sideways90.jpg", "\n".join(PHOTO_LINES), quality=80)

# 3c. Sideways pixels + EXIF Orientation=6 (what an iPhone portrait shot looks like).
ex = Image.Exif()
ex[0x0112] = 6  # Orientation: rotate 90 CW to display
save(bg.rotate(90, expand=True), "photo_exif_orient6.jpg", "\n".join(PHOTO_LINES), quality=80, exif=ex)

# 4. JPEG version of the clean doc (heavier compression) + HEIC via sips.
save(Image.open(OUT / "doc_clean.png"), "doc_clean_q60.jpg", "\n".join(DOC_LINES), quality=60)
subprocess.run(["sips", "-s", "format", "heic", str(OUT / "doc_clean.png"),
                "--out", str(OUT / "doc_clean.heic")], check=True, capture_output=True)
(OUT / "doc_clean.heic.gt.txt").write_text("\n".join(DOC_LINES))

# 5. Multi-language line (accents) to probe language handling.
ML_LINES = ["Café déjà vu: señor Müller naïve façade",
            "Der schnelle braune Fuchs springt über den faulen Hund",
            "El niño comió jamón y bebió agua"]
img = Image.new("RGB", (1300, 300), "white")
d = ImageDraw.Draw(img)
f = ImageFont.truetype(HELV, 40)
for i, line in enumerate(ML_LINES):
    d.text((40, 40 + i * 80), line, font=f, fill="black")
save(img, "multilang.png", "\n".join(ML_LINES))

# 6. Blank image + tiny image (edge cases: no text, 1x1-ish).
Image.new("RGB", (800, 600), (200, 210, 220)).save(OUT / "blank.png")
Image.new("RGB", (2, 2), "white").save(OUT / "tiny_2x2.png")
(OUT / "not_an_image.jpg").write_bytes(b"this is not a jpeg")

# 7. Large image (12 MP "phone photo" of the document) to measure scaling cost.
big = Image.open(OUT / "doc_clean.png").resize((3024, 4032), Image.LANCZOS)
save(big, "doc_12mp.jpg", "\n".join(DOC_LINES), quality=85)

# 8. JPEG carrying EXIF date/camera/GPS for the metadata probe.
ex = Image.Exif()
ex[0x010F] = "SiftCam"            # Make
ex[0x0110] = "Spike 1"            # Model
ex[0x0132] = "2024:03:14 09:26:53"  # DateTime
exif_ifd = ex.get_ifd(0x8769)
exif_ifd[0x9003] = "2024:03:14 09:26:53"  # DateTimeOriginal
exif_ifd[0x920A] = (26, 1)        # FocalLength
gps = ex.get_ifd(0x8825)
gps[1] = "N"; gps[2] = (37.0, 46.0, 29.64)     # 37.7749 N
gps[3] = "W"; gps[4] = (122.0, 25.0, 9.84)     # 122.4194 W
gps[5] = b"\x00"; gps[6] = 16.0
Image.open(OUT / "photo_rotated_noisy.jpg").save(OUT / "exif_gps.jpg", quality=80, exif=ex)

print(json.dumps(sorted(p.name for p in OUT.iterdir()), indent=1))
