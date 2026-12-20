#!/usr/bin/env python3
"""Generate image-format test inputs for part (4) of the web-ocr spike (decoding breadth + EXIF).

Usage: .venv/bin/python tools/gen_formats.py site/fixtures/formats
Writes one 2400x1600 "photo" (gradient + shapes + a text label) in many containers, plus truth.json with the
EXIF values we embedded (date, camera, GPS) so the browser side can check what exifr reads back.

  photo.jpg            baseline JPEG with full EXIF (DateTimeOriginal, Make/Model, GPS) + EXIF orientation=1
  photo_rot6.jpg       same pixels stored sideways with EXIF Orientation=6 (browsers must auto-rotate)
  photo.png / .webp / .avif / .gif(animated, 3 frames) / .bmp
  photo_lzw.tif        8-bit RGB TIFF, LZW         photo_16bit.tif   16-bit RGB TIFF, deflate
  photo.heic           HEIC made by macOS `sips` from photo.jpg (EXIF carried over)
  photo.svg            plain SVG with text
  photo.dng            synthetic Bayer-CFA DNG (RGGB, 12-bit) written with tifffile - a real RAW that LibRaw must demosaic
"""
import json, os, subprocess, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFont
import tifffile

OUT = sys.argv[1]; os.makedirs(OUT, exist_ok=True)
W, H = 2400, 1600
truth = {"label": "SIFT FORMAT TEST", "width": W, "height": H,
         "DateTimeOriginal": "2024:07:14 16:32:05", "Make": "SiftCam", "Model": "Spike One",
         "lat": 51.5007, "lon": -0.1246}

# ---- base picture -------------------------------------------------------------------------------------------
y, x = np.mgrid[0:H, 0:W]
rgb = np.stack([(x / W * 255), (y / H * 255), (128 + 127 * np.sin(x / 90.0))], -1).astype(np.uint8)
img = Image.fromarray(rgb, "RGB")
d = ImageDraw.Draw(img)
d.ellipse([200, 300, 900, 1000], fill=(250, 220, 40)); d.rectangle([1500, 200, 2200, 900], fill=(30, 60, 200))
d.text((300, 1150), truth["label"], fill=(255, 255, 255), font=ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 140))
rgb = np.asarray(img)                       # final pixels (with shapes + text) for the 16-bit TIFF and the DNG

# ---- EXIF (date, camera, GPS) ------------------------------------------------------------------------------
def dms(v):
    v = abs(v); deg = int(v); m = int((v - deg) * 60); s = round(((v - deg) * 60 - m) * 60 * 100)
    return ((deg, 1), (m, 1), (s, 100))
ex = Image.Exif()
ex[0x010F] = truth["Make"]; ex[0x0110] = truth["Model"]; ex[0x0112] = 1; ex[0x0132] = truth["DateTimeOriginal"]
exif_ifd = ex.get_ifd(0x8769); exif_ifd[0x9003] = truth["DateTimeOriginal"]
gps = ex.get_ifd(0x8825)
gps[1] = "N"; gps[2] = tuple(a / b for a, b in dms(truth["lat"])); gps[3] = "W"; gps[4] = tuple(a / b for a, b in dms(truth["lon"]))
img.save(f"{OUT}/photo.jpg", quality=90, exif=ex)

# sideways storage + Orientation=6 ("rotate 90 CW to display")
ex6 = Image.Exif(); ex6.update(ex); ex6[0x0112] = 6
ex6.get_ifd(0x8769).update(exif_ifd); ex6.get_ifd(0x8825).update(gps)   # update() copies IFD0 only
img.transpose(Image.Transpose.ROTATE_90).save(f"{OUT}/photo_rot6.jpg", quality=90, exif=ex6)

img.save(f"{OUT}/photo.png")
img.save(f"{OUT}/photo.webp", quality=85)
img.save(f"{OUT}/photo.avif", quality=60)
img.save(f"{OUT}/photo.bmp")
frames = [img.resize((600, 400)).quantize(64)] + [img.resize((600, 400)).rotate(a).quantize(64) for a in (10, 20)]
frames[0].save(f"{OUT}/photo.gif", save_all=True, append_images=frames[1:], duration=300, loop=0)
img.save(f"{OUT}/photo_lzw.tif", compression="tiff_lzw")
tifffile.imwrite(f"{OUT}/photo_16bit.tif", (rgb.astype(np.uint16) * 257), photometric="rgb", compression="zlib")

# HEIC via macOS ImageIO (sips) - the same encoder an iPhone-to-Mac export uses
subprocess.run(["sips", "-s", "format", "heic", f"{OUT}/photo.jpg", "--out", f"{OUT}/photo.heic"], check=True, capture_output=True)

with open(f"{OUT}/photo.svg", "w") as f:
    f.write(f'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800">'
            f'<rect width="1200" height="800" fill="#2a6"/><circle cx="300" cy="300" r="200" fill="#fd2"/>'
            f'<text x="80" y="700" font-size="90" font-family="Helvetica" fill="#fff">{truth["label"]}</text></svg>')

# ---- synthetic DNG: mosaic the picture through an RGGB Bayer filter, 12-bit ---------------------------------
lin = (rgb.astype(np.float32) / 255.0) ** 2.2 * 4095
cfa = np.zeros((H, W), np.uint16)
cfa[0::2, 0::2] = lin[0::2, 0::2, 0]; cfa[0::2, 1::2] = lin[0::2, 1::2, 1]
cfa[1::2, 0::2] = lin[1::2, 0::2, 1]; cfa[1::2, 1::2] = lin[1::2, 1::2, 2]
srat = lambda vals: [v for f in vals for v in (int(round(f * 10000)), 10000)]
tags = [  # (code, dtype, count, value, writeonce)
    (33421, 'H', 2, (2, 2), True),            # CFARepeatPatternDim
    (33422, 'B', 4, (0, 1, 1, 2), True),      # CFAPattern RGGB
    (50706, 'B', 4, (1, 4, 0, 0), True),      # DNGVersion 1.4
    (50708, 's', 0, "SiftCam Spike One", True),  # UniqueCameraModel
    (50717, 'I', 1, 4095, True),              # WhiteLevel
    (50721, '2i', 9, srat([1.0, 0, 0, 0, 1.0, 0, 0, 0, 1.0]), True),  # ColorMatrix1 (identity-ish)
    (50728, '2I', 3, (10000, 10000, 10000, 10000, 10000, 10000), True),  # AsShotNeutral
    (50778, 'H', 1, 21, True),                # CalibrationIlluminant1 = D65
    (271, 's', 0, truth["Make"], True),       # Make  (plain TIFF tags so exifr can read camera/date from the DNG too)
    (272, 's', 0, truth["Model"], True),      # Model
]
tifffile.imwrite(f"{OUT}/photo.dng", cfa, photometric=32803, bitspersample=16, extratags=tags,
                 metadata=None, subfiletype=0, software="sift-spike",
                 datetime=truth["DateTimeOriginal"])

json.dump(truth, open(f"{OUT}/truth.json", "w"), indent=1)
for n in sorted(os.listdir(OUT)):
    print(f"{os.path.getsize(f'{OUT}/{n}'):>10}  {n}")
