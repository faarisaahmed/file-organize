#!/usr/bin/env python3
"""Draw the Sift app mark (docs/V2-PLAN.md §3.3) from one geometry.

Writes site/app/icons/icon.svg, site/favicon.svg (the same mark) and site/app/icons/icon-192.png / icon-512.png
(Pillow, 4x supersampling, deterministic for a given Pillow version). Owner: W1-SHELL.

The mark: a continuous-corner square (superellipse, ~22.4 % corner) with a top-to-bottom gradient #3D8BFF -> #0B57D0,
a thin inner top highlight, and a white glyph: a page with a folded corner, overlapped at the lower right by a
magnifier ring with a short handle (the page is cut away around the ring so the two read apart).

Usage: .venv/bin/python tools/make_icons.py [--check]
  --check  exit 1 when a written file would change (CI-friendly; nothing is written)
"""
from __future__ import annotations

import io
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_SVG = [ROOT / "site/app/icons/icon.svg", ROOT / "site/favicon.svg"]
OUT_PNG = {192: ROOT / "site/app/icons/icon-192.png", 512: ROOT / "site/app/icons/icon-512.png"}

# ---------------------------------------------------------------- geometry (64-unit grid)
G = 64.0
TOP, BOTTOM = "#3D8BFF", "#0B57D0"
SQUIRCLE_N = 5.0                 # superellipse exponent: close to Apple's continuous 22.4 % corner
SQUIRCLE_PTS = 96
PAGE = dict(x0=12.0, y0=10.0, x1=38.0, y1=46.0, r=3.0, fold=8.0)
LINES = [(17.0, 22.0, 28.0), (17.0, 27.0, 31.0), (17.0, 32.0, 25.0)]     # (x0, y, x1) text lines on the page
LINE_W = 2.0
RING = dict(cx=39.0, cy=39.0, r=8.5, w=4.5)
GAP = 2.25                       # page cut-away around the ring
HANDLE = dict(x0=45.6, y0=45.6, x1=51.5, y1=51.5, w=5.0)


def squircle_points(n_pts: int = SQUIRCLE_PTS, inset: float = 0.0) -> list[tuple[float, float]]:
    a = G / 2 - inset
    pts = []
    for i in range(n_pts):
        t = 2 * math.pi * i / n_pts
        c, s = math.cos(t), math.sin(t)
        x = G / 2 + a * math.copysign(abs(c) ** (2 / SQUIRCLE_N), c)
        y = G / 2 + a * math.copysign(abs(s) ** (2 / SQUIRCLE_N), s)
        pts.append((x, y))
    return pts


def fmt(v: float) -> str:
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


def squircle_path(inset: float = 0.0) -> str:
    pts = squircle_points(inset=inset)
    return "M" + "L".join(f"{fmt(x)} {fmt(y)}" for x, y in pts) + "Z"


def page_path() -> str:
    p = PAGE
    x0, y0, x1, y1, r, f = p["x0"], p["y0"], p["x1"], p["y1"], p["r"], p["fold"]
    return (f"M{fmt(x0 + r)} {fmt(y0)}H{fmt(x1 - f)}L{fmt(x1)} {fmt(y0 + f)}V{fmt(y1 - r)}"
            f"A{fmt(r)} {fmt(r)} 0 0 1 {fmt(x1 - r)} {fmt(y1)}H{fmt(x0 + r)}A{fmt(r)} {fmt(r)} 0 0 1 {fmt(x0)} {fmt(y1 - r)}"
            f"V{fmt(y0 + r)}A{fmt(r)} {fmt(r)} 0 0 1 {fmt(x0 + r)} {fmt(y0)}Z")


def fold_path() -> str:
    p = PAGE
    x1, y0, f = p["x1"], p["y0"], p["fold"]
    return f"M{fmt(x1 - f)} {fmt(y0)}V{fmt(y0 + f - 2.5)}A2.5 2.5 0 0 0 {fmt(x1 - 2.5)} {fmt(y0 + f)}H{fmt(x1)}Z"


def svg() -> str:
    ring_cut = RING["r"] + RING["w"] / 2 + GAP
    lines = "".join(f'<path d="M{fmt(a)} {fmt(y)}H{fmt(b)}"/>' for a, y, b in LINES)
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
        '<defs>'
        f'<linearGradient id="b" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{TOP}"/>'
        f'<stop offset="1" stop-color="{BOTTOM}"/></linearGradient>'
        '<linearGradient id="h" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".55"/>'
        '<stop offset=".35" stop-color="#fff" stop-opacity="0"/></linearGradient>'
        f'<path id="s" d="{squircle_path()}"/>'
        '<clipPath id="c"><use href="#s"/></clipPath>'
        f'<mask id="m"><rect width="64" height="64" fill="#fff"/><circle cx="{fmt(RING["cx"])}" cy="{fmt(RING["cy"])}" '
        f'r="{fmt(ring_cut)}"/></mask>'
        '</defs>'
        '<use href="#s" fill="url(#b)"/>'
        '<use href="#s" fill="none" stroke="url(#h)" stroke-width="1.2" clip-path="url(#c)"/>'
        '<g mask="url(#m)">'
        f'<path d="{page_path()}" fill="#fff"/>'
        f'<path d="{fold_path()}" fill="{BOTTOM}" fill-opacity=".28"/>'
        f'<g stroke="{BOTTOM}" stroke-opacity=".5" stroke-width="{fmt(LINE_W)}" stroke-linecap="round">{lines}</g>'
        '</g>'
        f'<circle cx="{fmt(RING["cx"])}" cy="{fmt(RING["cy"])}" r="{fmt(RING["r"])}" fill="#fff" fill-opacity=".16" '
        f'stroke="#fff" stroke-width="{fmt(RING["w"])}"/>'
        f'<path d="M{fmt(HANDLE["x0"])} {fmt(HANDLE["y0"])}L{fmt(HANDLE["x1"])} {fmt(HANDLE["y1"])}" stroke="#fff" '
        f'stroke-width="{fmt(HANDLE["w"])}" stroke-linecap="round"/>'
        '</svg>\n'
    )


# ---------------------------------------------------------------- raster (Pillow)
def arc_pts(cx, cy, r, a0, a1, n=12):
    return [(cx + r * math.cos(math.radians(a0 + (a1 - a0) * i / n)), cy + r * math.sin(math.radians(a0 + (a1 - a0) * i / n)))
            for i in range(n + 1)]


def page_points():
    p = PAGE
    x0, y0, x1, y1, r, f = p["x0"], p["y0"], p["x1"], p["y1"], p["r"], p["fold"]
    pts = [(x0 + r, y0), (x1 - f, y0), (x1, y0 + f), (x1, y1 - r)]
    pts += arc_pts(x1 - r, y1 - r, r, 0, 90)
    pts += [(x0 + r, y1)]
    pts += arc_pts(x0 + r, y1 - r, r, 90, 180)
    pts += [(x0, y0 + r)]
    pts += arc_pts(x0 + r, y0 + r, r, 180, 270)
    return pts


def fold_points():
    p = PAGE
    x1, y0, f = p["x1"], p["y0"], p["fold"]
    pts = [(x1 - f, y0), (x1 - f, y0 + f - 2.5)]
    pts += arc_pts(x1 - f + 2.5, y0 + f - 2.5, 2.5, 180, 90)
    pts += [(x1, y0 + f)]
    return pts


def hex_rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def render_png(size: int) -> bytes:
    from PIL import Image, ImageChops, ImageDraw

    ss = 4
    S = size * ss
    k = S / G
    sc = lambda pts: [(x * k, y * k) for x, y in pts]  # noqa: E731

    # background gradient inside the squircle
    top, bot = hex_rgb(TOP), hex_rgb(BOTTOM)
    grad = Image.new("RGBA", (1, S))
    for y in range(S):
        t = y / (S - 1)
        grad.putpixel((0, y), tuple(round(top[i] + (bot[i] - top[i]) * t) for i in range(3)) + (255,))
    grad = grad.resize((S, S))
    shape = Image.new("L", (S, S), 0)
    ImageDraw.Draw(shape).polygon(sc(squircle_points(SQUIRCLE_PTS * 4)), fill=255)
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    img.paste(grad, (0, 0), shape)

    # inner top highlight: a ring inside the edge, fading out by 35 % of the height
    rim = Image.new("L", (S, S), 0)
    ImageDraw.Draw(rim).polygon(sc(squircle_points(SQUIRCLE_PTS * 4)), fill=255)
    inner = Image.new("L", (S, S), 0)
    ImageDraw.Draw(inner).polygon(sc(squircle_points(SQUIRCLE_PTS * 4, inset=0.6)), fill=255)
    rim = ImageChops.subtract(rim, inner)
    fade = Image.new("L", (1, S))
    for y in range(S):
        t = y / (S - 1)
        fade.putpixel((0, y), round(255 * 0.55 * max(0.0, 1 - t / 0.35)))
    rim = ImageChops.multiply(rim, fade.resize((S, S)))
    white = Image.new("RGBA", (S, S), (255, 255, 255, 255))
    img = Image.composite(white, img, rim)

    # page layer (cut away around the ring)
    layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.polygon(sc(page_points()), fill=(255, 255, 255, 255))
    fr, fg, fb = bot
    fold = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(fold).polygon(sc(fold_points()), fill=(fr, fg, fb, round(255 * 0.28)))
    layer = Image.alpha_composite(layer, fold)
    lines = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ld = ImageDraw.Draw(lines)
    lw = LINE_W * k
    for a, y, b in LINES:
        ld.line([(a * k, y * k), (b * k, y * k)], fill=(fr, fg, fb, 128), width=round(lw))
        for x in (a, b):
            ld.ellipse([x * k - lw / 2, y * k - lw / 2, x * k + lw / 2, y * k + lw / 2], fill=(fr, fg, fb, 128))
    layer = Image.alpha_composite(layer, lines)
    cut = Image.new("L", (S, S), 255)
    rc = (RING["r"] + RING["w"] / 2 + GAP) * k
    cx, cy = RING["cx"] * k, RING["cy"] * k
    ImageDraw.Draw(cut).ellipse([cx - rc, cy - rc, cx + rc, cy + rc], fill=0)
    la = ImageChops.multiply(layer.getchannel("A"), cut)
    layer.putalpha(la)
    img = Image.alpha_composite(img, layer)

    # ring, lens tint, handle
    top_layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    td = ImageDraw.Draw(top_layer)
    r = RING["r"] * k
    w = RING["w"] * k
    td.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(255, 255, 255, round(255 * 0.16)))
    td.ellipse([cx - r - w / 2, cy - r - w / 2, cx + r + w / 2, cy + r + w / 2], outline=(255, 255, 255, 255), width=round(w))
    hw = HANDLE["w"] * k
    p0, p1 = (HANDLE["x0"] * k, HANDLE["y0"] * k), (HANDLE["x1"] * k, HANDLE["y1"] * k)
    td.line([p0, p1], fill=(255, 255, 255, 255), width=round(hw))
    for px, py in (p0, p1):
        td.ellipse([px - hw / 2, py - hw / 2, px + hw / 2, py + hw / 2], fill=(255, 255, 255, 255))
    img = Image.alpha_composite(img, top_layer)

    img = img.resize((size, size), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def main(argv: list[str]) -> int:
    check = "--check" in argv
    outputs: dict[Path, bytes] = {p: svg().encode() for p in OUT_SVG}
    for size, path in OUT_PNG.items():
        outputs[path] = render_png(size)
    changed = [p for p, data in outputs.items() if not p.exists() or p.read_bytes() != data]
    if check:
        for p in changed:
            print(f"would change: {p.relative_to(ROOT)}")
        return 1 if changed else 0
    for p in changed:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(outputs[p])
        print(f"wrote {p.relative_to(ROOT)} ({len(outputs[p])} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
