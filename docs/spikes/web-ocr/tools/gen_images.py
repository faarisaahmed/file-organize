#!/usr/bin/env python3
"""Generate OCR test images + ground truth for the web-ocr spike.

Outputs into site/fixtures/ocr/:  *.png|*.jpg  and  truth.json  {name: "ground truth text"}
All text is synthetic; fonts are macOS system fonts.
"""
import json, os, random, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

OUT = sys.argv[1]
os.makedirs(OUT, exist_ok=True)
random.seed(7); np.random.seed(7)
F = "/System/Library/Fonts/"
def font(name, size, index=0):
    return ImageFont.truetype(name if name.startswith("/") else F + name, size, index=index)

truth = {}

def wrap(draw, text, fnt, width):
    lines, cur = [], ""
    for w in text.split():
        t = (cur + " " + w).strip()
        if draw.textlength(t, font=fnt) <= width: cur = t
        else: lines.append(cur); cur = w
    if cur: lines.append(cur)
    return lines

# ---------- 1. clean document page (A4 @150dpi) ----------
DOC_TITLE = "Quarterly Maintenance Report"
DOC_PARAS = [
 "The harbour authority inspected 42 mooring points between 3 March and 17 April. Nineteen were replaced outright, eleven were repaired on site, and the remaining twelve passed without comment.",
 "Total expenditure reached 18,450.75 dollars, which is 6.2 percent below the approved budget. Invoice number INV-2024-00917 covers the galvanised chain supplied by Northwind Marine Limited.",
 "Volunteers logged 312 hours across seven weekends. Special thanks go to Priya Raman, Tomasz Kowalski and Eleanor Whitfield for coordinating the dive team during unusually cold weather.",
 "Next steps: publish the revised tide tables, renew the insurance certificate before 30 June, and schedule the autumn survey of the breakwater lighting circuit.",
]
def make_doc(w=1240, h=1754, size=24):
    im = Image.new("RGB", (w, h), "white"); d = ImageDraw.Draw(im)
    tf = font("Supplemental/Georgia Bold.ttf", 44); bf = font("Times.ttc", size)
    y = 140; d.text((120, y), DOC_TITLE, font=tf, fill="black"); y += 100
    for p in DOC_PARAS:
        for ln in wrap(d, p, bf, w - 240):
            d.text((120, y), ln, font=bf, fill=(20, 20, 20)); y += int(size * 1.5)
        y += 30
    return im
doc = make_doc(); doc.save(f"{OUT}/doc_clean.png")
truth["doc_clean.png"] = DOC_TITLE + "\n" + "\n".join(DOC_PARAS)

# ---------- 2. small-font 1x screenshot (dark editor + light sidebar) ----------
SIDE = ["invoice_march.pdf", "tax-return-2023.xlsx", "passport_scan.jpg", "meeting notes.md",
        "server_backup.tar.gz", "holiday-budget.numbers", "wifi password.txt", "lease agreement.docx"]
CODE = [
 "def parse_receipt(path, currency='EUR'):",
 "    total = Decimal('0.00')",
 "    for line in open(path, encoding='utf-8'):",
 "        if line.startswith('#'): continue",
 "        name, price = line.rsplit(';', 1)",
 "        total += Decimal(price.strip())",
 "    return {'currency': currency, 'total': total}",
 "",
 "if __name__ == '__main__':",
 "    print(parse_receipt('groceries_0412.csv'))",
]
STATUS = "main  Ln 42, Col 17  Spaces: 4  UTF-8  Python 3.10.13  0 errors  2 warnings"
MENU = "File  Edit  Selection  View  Go  Run  Terminal  Window  Help"
def make_shot():
    w, h = 1440, 900
    im = Image.new("RGB", (w, h), (30, 30, 34)); d = ImageDraw.Draw(im)
    d.rectangle([0, 0, w, 28], fill=(236, 236, 236)); d.text((14, 7), MENU, font=font("SFNS.ttf", 13), fill=(30, 30, 30))
    d.rectangle([0, 28, 280, h - 24], fill=(246, 246, 248))
    sf = font("SFNS.ttf", 13)
    d.text((16, 44), "RECENT FILES", font=font("SFNS.ttf", 11), fill=(120, 120, 128))
    for i, s in enumerate(SIDE): d.text((16, 70 + i * 26), s, font=sf, fill=(40, 40, 46))
    cf = font("Menlo.ttc", 12)
    cols = [(197, 134, 192), (220, 220, 170), (156, 220, 254), (206, 145, 120), (212, 212, 212)]
    for i, s in enumerate(CODE):
        d.text((300, 60 + i * 19), f"{i+1:>3}", font=cf, fill=(110, 110, 120))
        d.text((340, 60 + i * 19), s, font=cf, fill=cols[i % len(cols)])
    d.rectangle([0, h - 24, w, h], fill=(0, 122, 204)); d.text((12, h - 19), STATUS, font=font("SFNS.ttf", 11), fill="white")
    return im
make_shot().save(f"{OUT}/screenshot_small.png")
truth["screenshot_small.png"] = "\n".join([MENU, "RECENT FILES"] + SIDE + [c for c in CODE if c] + [STATUS])

# ---------- 3. text on a noisy photo-like background (JPEG) ----------
SIGN = ["FARMERS MARKET", "Open Saturday 8am to 1pm", "Fresh bread, honey and eggs", "Parking behind the library"]
RECEIPT = ["CORNER BAKERY", "Sourdough loaf 4.50", "Oat flat white 3.80", "Cinnamon bun 2.95", "TOTAL 11.25", "Card ending 4417", "Thank you"]
def photo_bg(w, h):
    # smooth multi-colour blobs + grain: looks like an out-of-focus photo
    small = np.random.rand(12, 16, 3) * 255
    bg = Image.fromarray(small.astype("uint8")).resize((w, h), Image.BICUBIC).filter(ImageFilter.GaussianBlur(30))
    a = np.asarray(bg).astype("float32") * 0.75 + 30
    a += np.random.randn(h, w, 1) * 14 + np.random.randn(h, w, 3) * 6
    return Image.fromarray(np.clip(a, 0, 255).astype("uint8"))
def make_photo():
    w, h = 1600, 1200
    im = photo_bg(w, h)
    # sign: light text with dark outline, drawn on a layer rotated 4 degrees
    layer = Image.new("RGBA", (1000, 420), (0, 0, 0, 0)); d = ImageDraw.Draw(layer)
    d.rounded_rectangle([0, 0, 999, 419], 24, fill=(34, 70, 52, 215))
    d.text((40, 30), SIGN[0], font=font("Supplemental/Arial Black.ttf", 84), fill=(250, 240, 200))
    for i, s in enumerate(SIGN[1:]):
        d.text((44, 160 + i * 78), s, font=font("HelveticaNeue.ttc", 54), fill=(245, 245, 235))
    layer = layer.rotate(4, expand=True, resample=Image.BICUBIC)
    im.paste(layer, (80, 60), layer)
    # receipt: off-white paper, small dark mono text, rotated -6 degrees
    rc = Image.new("RGBA", (520, 560), (0, 0, 0, 0)); d = ImageDraw.Draw(rc)
    d.rectangle([0, 0, 519, 559], fill=(232, 228, 218, 255))
    for i, s in enumerate(RECEIPT):
        d.text((36, 40 + i * 68), s, font=font("Supplemental/Courier New Bold.ttf", 36), fill=(50, 48, 46))
    rc = rc.rotate(-6, expand=True, resample=Image.BICUBIC)
    im.paste(rc, (980, 520), rc)
    im = im.filter(ImageFilter.GaussianBlur(1.1))
    a = np.asarray(im).astype("float32") + np.random.randn(h, w, 3) * 9   # sensor noise over the text too
    return Image.fromarray(np.clip(a, 0, 255).astype("uint8"))
make_photo().save(f"{OUT}/photo_noisy.jpg", quality=62)
truth["photo_noisy.jpg"] = "\n".join(SIGN + RECEIPT)

# ---------- 4. rotated variants of a (smaller) document ----------
small = make_doc(1000, 900, 24).crop((60, 100, 1000, 900))
ROT_TRUTH = truth["doc_clean.png"]
small_truth = DOC_TITLE + "\n" + "\n".join(DOC_PARAS)
# the 1000px wide crop holds all four paragraphs? compute what is visible instead of guessing
def visible_text(w=1000, h=900, size=24):
    d = ImageDraw.Draw(Image.new("RGB", (w, h))); bf = font("Times.ttc", size)
    out = [DOC_TITLE]; y = 240
    for p in DOC_PARAS:
        for ln in wrap(d, p, bf, w - 240):
            if y + size < h: out.append(ln)
            y += int(size * 1.5)
        y += 30
    return "\n".join(out)
vt = visible_text()
small.save(f"{OUT}/rot0.png"); truth["rot0.png"] = vt
for ang, name in [(90, "rot90.png"), (180, "rot180.png"), (270, "rot270.png")]:
    small.rotate(ang, expand=True).save(f"{OUT}/{name}"); truth[name] = vt
for ang, name in [(7, "skew7.png"), (20, "skew20.png")]:
    small.rotate(ang, expand=True, resample=Image.BICUBIC, fillcolor="white").save(f"{OUT}/{name}"); truth[name] = vt

# ---------- 5. phone-photo of a page: low contrast, uneven lighting, 12MP-ish ----------
def make_phone():
    page = make_doc(1240, 1754, 24)
    big = page.resize((2480, 3508), Image.LANCZOS)
    a = np.asarray(big).astype("float32")
    yy, xx = np.mgrid[0:a.shape[0], 0:a.shape[1]]
    shade = 0.55 + 0.4 * (xx / a.shape[1]) * (1 - 0.5 * yy / a.shape[0])     # lighting falloff
    a = a * shade[..., None] * np.array([1.0, 0.97, 0.9]) + np.random.randn(*a.shape[:2], 1) * 7
    im = Image.fromarray(np.clip(a, 0, 255).astype("uint8")).filter(ImageFilter.GaussianBlur(1.4))
    return im.rotate(2.5, expand=True, resample=Image.BICUBIC, fillcolor=(40, 36, 30))
make_phone().save(f"{OUT}/phone_page.jpg", quality=80)
truth["phone_page.jpg"] = truth["doc_clean.png"]

json.dump(truth, open(f"{OUT}/truth.json", "w"), indent=1)
for n in sorted(os.listdir(OUT)):
    p = f"{OUT}/{n}"; print(f"{os.path.getsize(p)/1e3:9.1f} kB  {n}", Image.open(p).size if not n.endswith("json") else "")
