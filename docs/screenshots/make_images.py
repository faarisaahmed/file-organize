"""Pictures of the landing page and the README from the CI screenshots. Owner: W3-SHOWCASE.

    gh workflow run ci.yml --ref main -f sets=landing,final -f shots_only=true
    gh run download <run id> -n screenshots -D <new empty dir>
    .venv/bin/python -I docs/screenshots/make_images.py <that dir>

Writes site/assets/landing/<name>-{light,dark}.webp (set `landing`, 2x) and docs/screenshots/<name>.webp (set `final`), and
puts the sizes into the width/height of site/index.html. Fails when a picture is over its budget at the lowest quality.
"""
import re
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
# name on the page -> (screenshot, widest pixel width, budget in bytes)
LANDING = {
    "hero": ("hero-pelican", 2240, 350_000),
    "photo-text": ("crop-photo-text", 880, 80_000),
    "said": ("crop-said", 880, 80_000),
    "on-screen": ("crop-on-screen", 880, 80_000),
    "code": ("crop-code", 880, 80_000),
    "rename": ("crop-rename", 1280, 80_000),
    "meaning": ("crop-meaning", 880, 80_000),
    "photo-search": ("crop-photo-search", 880, 80_000),
}


def save(src: Path, out: Path, width: int, budget: int) -> tuple:
    im = Image.open(src).convert("RGB")
    if im.width > width:
        im = im.resize((width, round(im.height * width / im.width)), Image.LANCZOS)
    for quality in (92, 88, 84, 80, 74, 68, 60):
        im.save(out, "WEBP", quality=quality, method=6)
        if out.stat().st_size <= budget:
            print(f"{out.relative_to(ROOT)}  {im.width}x{im.height}  {out.stat().st_size // 1024} KB  q{quality}")
            return im.size
    raise SystemExit(f"{out.name} is over {budget} bytes")


def main(shots: Path) -> None:
    def find(set_name: str, name: str) -> Path:
        hits = sorted((shots / set_name).glob(f"*-{name}.png"))
        hits = [p for p in hits if re.fullmatch(r"\d+-" + re.escape(name) + r"\.png", p.name)]
        if len(hits) != 1:
            raise SystemExit(f"{set_name}: expected one picture {name}, found {len(hits)}")
        return hits[0]

    if (shots / "landing").is_dir():
        out = ROOT / "site/assets/landing"
        out.mkdir(parents=True, exist_ok=True)
        html = (ROOT / "site/index.html").read_text()
        for name, (shot, width, budget) in LANDING.items():
            sizes = {theme: save(find("landing", f"{shot}-{theme}"), out / f"{name}-{theme}.webp", width, budget) for theme in ("light", "dark")}
            if len(set(sizes.values())) != 1:
                raise SystemExit(f"{name}: light and dark differ in size {sizes}")
            w, h = sizes["light"]
            html, n = re.subn(rf'(landing/{name}-light\.webp") width="[^"]*" height="[^"]*"', rf'\1 width="{w}" height="{h}"', html)
            if n != 1:
                raise SystemExit(f"site/index.html does not use {name}")
        (ROOT / "site/index.html").write_text(html)
    if (shots / "final").is_dir():
        for p in sorted((shots / "final").glob("*-light.png")):
            name = re.sub(r"^\d+-|-light$", "", p.stem)
            save(p, ROOT / "docs/screenshots" / f"{name}.webp", 1280, 160_000)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
