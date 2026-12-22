#!/usr/bin/env python3
"""Draw the Sift app mark (docs/V2-PLAN.md §3.3) from one geometry.

Writes site/app/icons/icon.svg, site/favicon.svg (the same mark), site/app/icons/icon-192.png / icon-512.png and
icon-maskable-512.png (the mark's colours to every edge, for launchers that cut their own shape). With --mac also
mac/launcher/Sift.icns, from a 1024 px drawing (needs macOS). Pillow, 4x supersampling, deterministic for a given
Pillow version. Owner: W1-SHELL.

The mark, chosen by the user on 2026-12-22: a file being sifted. A white page with a folded corner on top, below it the
page goes on as slices that fade, and the last slice is yellow: the match, in the colour of the search highlight. It
sits on a continuous-corner square with a blue gradient, a soft light from the top and a thin inner highlight.

Usage: .venv/bin/python tools/make_icons.py [--check | --mac]
  --check  exit 1 when a written file would change (CI-friendly; nothing is written)
"""
from __future__ import annotations

import io
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_SVG = [ROOT / "site/app/icons/icon.svg", ROOT / "site/favicon.svg"]
OUT_PNG = {192: ROOT / "site/app/icons/icon-192.png", 512: ROOT / "site/app/icons/icon-512.png"}
OUT_MASKABLE = ROOT / "site/app/icons/icon-maskable-512.png"

# ---------------------------------------------------------------- geometry (64-unit grid)
G = 64.0
BLUE = ((0.0, "#5B9BFF"), (0.55, "#2563F0"), (1.0, "#1537B8"))
PAPER = ((0.0, "#FFFFFF"), (1.0, "#E6EDFF"))
YELLOW = ((0.0, "#FFE071"), (1.0, "#FFB703"))
FOLD_FILL = "#9DB9F8"
SHADE = "#06103A"
GLOW = 0.30                      # white light from the top edge, gone at 0.9 of the height
CORNER = 0.2245                  # corner radius as a share of the side, eased into the sides like macOS icons
X0, X1 = 16.5, 47.5              # page and slices
PAGE = dict(y0=8.5, y1=29.5, r=3.2, foot=1.6, fold=9.8, lip=2.6)
SLICES = [(32.8, 0.84), (41.4, 0.52)]                                    # (y, white opacity)
FOUND = 50.0
SLICE_H, SLICE_R = 5.6, 1.7
MASKABLE_SCALE = 0.86            # the glyph stays inside the safe circle of maskable icons


def fmt(v: float) -> str:
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


# A path is a list of ("M"|"L", x, y) and ("C", x1, y1, x2, y2, x, y): one source for the SVG and the PNGs.
def squircle(inset: float = 0.0) -> list[tuple]:
    a, b = inset, G - inset
    e = (b - a) * CORNER * 1.28                    # where the corner starts
    k = e * 0.28125                                # control points: a curve that starts flat
    return [("M", a + e, a), ("L", b - e, a), ("C", b - k, a, b, a + k, b, a + e), ("L", b, b - e),
            ("C", b, b - k, b - k, b, b - e, b), ("L", a + e, b), ("C", a + k, b, a, b - k, a, b - e),
            ("L", a, a + e), ("C", a, a + k, a + k, a, a + e, a)]


Q = 0.5523                       # circle arc as a cubic


def rounded(x0: float, y0: float, x1: float, y1: float, r: float) -> list[tuple]:
    c = r * (1 - Q)
    return [("M", x0 + r, y0), ("L", x1 - r, y0), ("C", x1 - c, y0, x1, y0 + c, x1, y0 + r), ("L", x1, y1 - r),
            ("C", x1, y1 - c, x1 - c, y1, x1 - r, y1), ("L", x0 + r, y1), ("C", x0 + c, y1, x0, y1 - c, x0, y1 - r),
            ("L", x0, y0 + r), ("C", x0, y0 + c, x0 + c, y0, x0 + r, y0)]


def page() -> list[tuple]:
    y0, y1, r, t, f = (PAGE[k] for k in ("y0", "y1", "r", "foot", "fold"))
    c, d = r * (1 - Q), t * (1 - Q)
    return [("M", X0 + r, y0), ("L", X1 - f, y0), ("L", X1, y0 + f), ("L", X1, y1 - t),
            ("C", X1, y1 - d, X1 - d, y1, X1 - t, y1), ("L", X0 + t, y1), ("C", X0 + d, y1, X0, y1 - d, X0, y1 - t),
            ("L", X0, y0 + r), ("C", X0, y0 + c, X0 + c, y0, X0 + r, y0)]


def fold() -> list[tuple]:
    y0, f, r = PAGE["y0"], PAGE["fold"], PAGE["lip"]
    x, y, c = X1 - f, y0 + f, r * (1 - Q)
    return [("M", x, y0), ("L", x, y - r), ("C", x, y - c, x + c, y, x + r, y), ("L", X1, y), ("L", x, y0)]


def slice_(y: float) -> list[tuple]:
    return rounded(X0, y, X1, y + SLICE_H, SLICE_R)


def d(path: list[tuple]) -> str:
    return "".join(cmd + " ".join(fmt(v) for v in vals) for cmd, *vals in path) + "Z"


def svg() -> str:
    def grad(i: str, stops: tuple) -> str:
        return (f'<linearGradient id="{i}" x1="0" y1="0" x2="0" y2="1">'
                + "".join(f'<stop offset="{fmt(o)}" stop-color="{c}"/>' for o, c in stops) + "</linearGradient>")

    slices = "".join(f'<path d="{d(slice_(y))}" fill="#fff" fill-opacity="{fmt(o)}"/>' for y, o in SLICES)
    shades = "".join(f'<path d="{d(p)}"/>' for p in (page(), slice_(FOUND)))
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs>'
        + grad("b", BLUE) + grad("w", PAPER) + grad("y", YELLOW)
        + '<radialGradient id="g" cx=".5" cy="0" r=".9">'
        f'<stop offset="0" stop-color="#fff" stop-opacity="{fmt(GLOW)}"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>'
        '<linearGradient id="h" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".55"/>'
        '<stop offset=".4" stop-color="#fff" stop-opacity="0"/></linearGradient>'
        '</defs>'                                  # plain paths, no <use> or clip: every SVG renderer draws them alike
        f'<path d="{d(squircle())}" fill="url(#b)"/><path d="{d(squircle())}" fill="url(#g)"/>'
        f'<path d="{d(squircle(0.25))}" fill="none" stroke="url(#h)" stroke-width=".5"/>'
        f'<g fill="{SHADE}" fill-opacity=".16" transform="translate(0 .9)">{shades}</g>'
        f'<path d="{d(page())}" fill="url(#w)"/><path d="{d(fold())}" fill="{FOLD_FILL}"/>{slices}'
        f'<path d="{d(slice_(FOUND))}" fill="url(#y)"/></svg>\n'
    )


# ---------------------------------------------------------------- raster (Pillow)
def flat(path: list[tuple], n: int = 24) -> list[tuple[float, float]]:
    pts: list[tuple[float, float]] = []
    for cmd, *v in path:
        if cmd in "ML":
            pts.append((v[0], v[1]))
            continue
        x0, y0 = pts[-1]
        for i in range(1, n + 1):
            t, u = i / n, 1 - i / n
            pts.append(tuple(u ** 3 * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t ** 3 * p3
                             for p0, p1, p2, p3 in ((x0, v[0], v[2], v[4]), (y0, v[1], v[3], v[5]))))
    return pts


def rgb(h: str) -> tuple[int, int, int]:
    return tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))


def render_png(size: int, maskable: bool = False) -> bytes:
    from PIL import Image, ImageChops, ImageDraw, ImageFilter

    S = size * 4
    k = S / G
    z = MASKABLE_SCALE if maskable else 1.0

    def place(path: list[tuple], glyph: bool = True) -> list[tuple[float, float]]:
        s = z if glyph else 1.0
        return [((G / 2 + (x - G / 2) * s) * k, (G / 2 + (y - G / 2) * s) * k) for x, y in flat(path)]

    def mask(pts: list[tuple[float, float]]) -> Image.Image:
        m = Image.new("L", (S, S), 0)
        ImageDraw.Draw(m).polygon(pts, fill=255)
        return m

    def ramp(stops: tuple, y0: float, y1: float) -> Image.Image:
        col = Image.new("RGB", (1, S))
        for y in range(S):
            t = min(1.0, max(0.0, (y + 0.5 - y0) / max(1e-6, y1 - y0)))
            for (o0, c0), (o1, c1) in zip(stops, stops[1:]):
                if t <= o1:
                    break
            u = min(1.0, max(0.0, (t - o0) / (o1 - o0)))
            col.putpixel((0, y), tuple(round(a + (b - a) * u) for a, b in zip(rgb(c0), rgb(c1))))
        return col.resize((S, S))

    def fill(img: Image.Image, colour: Image.Image, m: Image.Image, op: float = 1.0) -> Image.Image:
        return Image.composite(colour, img, m if op >= 1 else m.point(lambda v: round(v * op)))

    white = Image.new("RGB", (S, S), "#FFFFFF")
    img = ramp(BLUE, 0, S)
    # light from the top: the SVG's radial gradient, drawn small and scaled (it is smooth)
    n = 256
    glow = Image.new("L", (n, n))
    glow.putdata([round(255 * GLOW * max(0.0, 1 - (((x + .5) / n - .5) ** 2 + ((y + .5) / n) ** 2) ** .5 / 0.9))
                  for y in range(n) for x in range(n)])
    img = fill(img, white, glow.resize((S, S), Image.BICUBIC))
    shape = mask(place(squircle(), False))
    if not maskable:
        rim = ImageChops.subtract(shape, mask(place(squircle(0.5), False)))
        fade = Image.new("L", (1, S))
        for y in range(S):
            fade.putpixel((0, y), round(255 * 0.55 * max(0.0, 1 - y / S / 0.4)))
        img = fill(img, white, ImageChops.multiply(rim, fade.resize((S, S))))

    shade = Image.new("RGB", (S, S), SHADE)
    for path in (page(), slice_(FOUND)):
        m = ImageChops.offset(mask(place(path)), 0, round(1.1 * k * z)).filter(ImageFilter.GaussianBlur(1.1 * k * z))
        img = fill(img, shade, m, 0.30)

    def paint(img: Image.Image, path: list[tuple], stops: tuple, op: float = 1.0) -> Image.Image:
        pts = place(path)
        ys = [y for _, y in pts]
        return fill(img, ramp(stops, min(ys), max(ys)), mask(pts), op)

    img = paint(img, page(), PAPER)
    img = paint(img, fold(), ((0.0, FOLD_FILL), (1.0, FOLD_FILL)))
    for y, op in SLICES:
        img = paint(img, slice_(y), ((0.0, "#FFFFFF"), (1.0, "#FFFFFF")), op)
    img = paint(img, slice_(FOUND), YELLOW)
    if not maskable:
        img.putalpha(shape)
    img = img.resize((size, size), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def make_mac() -> None:
    sys.path.insert(0, str(ROOT / "mac" / "launcher"))
    import make_launcher
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "icon-1024.png"
        src.write_bytes(render_png(1024))
        print(f"wrote {make_launcher.make_icon(src).relative_to(ROOT)}")


def main(argv: list[str]) -> int:
    outputs: dict[Path, bytes] = {p: svg().encode() for p in OUT_SVG}
    for size, path in OUT_PNG.items():
        outputs[path] = render_png(size)
    outputs[OUT_MASKABLE] = render_png(512, maskable=True)
    changed = [p for p, data in outputs.items() if not p.exists() or p.read_bytes() != data]
    if "--check" in argv:
        for p in changed:
            print(f"would change: {p.relative_to(ROOT)}")
        return 1 if changed else 0
    for p in changed:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(outputs[p])
        print(f"wrote {p.relative_to(ROOT)} ({len(outputs[p])} bytes)")
    if "--mac" in argv:
        make_mac()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
