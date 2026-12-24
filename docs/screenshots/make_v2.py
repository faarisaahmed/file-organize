"""The review set docs/screenshots/v2/ from the CI screenshots: what Sift looks like now, light and dark, wide and narrow.

    gh workflow run ci.yml --ref main -f sets=all -f shots_only=true
    gh run download <run id> -n screenshots -D <new empty dir>
    .venv/bin/python -I docs/screenshots/make_v2.py <that dir>

Every picture is at most 1440 px wide and under 400 KB (fewer colours when it has to be). A picture that is missing is an
error, so the set never mixes two versions of the app.
"""
import re
import sys
from pathlib import Path

from PIL import Image

OUT = Path(__file__).resolve().parent / "v2"
LIMIT = 400_000
BOTH = ("light", "dark")
LIGHT = ("light",)
# name in v2/ -> (set, shot, themes)
PICTURES = {
    "landing-top": ("landing", "page-top", BOTH),
    "landing-phone": ("landing", "page-390", BOTH),
    "landing-full": ("landing", "page", ("dark",)),   # the light one can be taken before two pictures are drawn
    "first-run-1-welcome": ("firstrun", "welcome-1-intro", BOTH),
    "first-run-2-understand": ("firstrun", "welcome-2-understand", LIGHT),
    "first-run-3-doing": ("firstrun", "welcome-3-doing", LIGHT),
    "first-run-4-home-indexing": ("firstrun", "home-indexing-later", BOTH),
    "first-run-phone": ("firstrun", "phone-welcome", LIGHT),
    "home": ("landing", "home", BOTH),
    "home-phone": ("firstrun", "phone-home", LIGHT),
    "results-list": ("landing", "hero-pelican", BOTH),
    "results-grid": ("landing", "hero-photos", BOTH),
    "results-grid-code": ("results", "grid-code", BOTH),
    "results-grid-documents": ("results", "grid-documents", LIGHT),
    "results-phone": ("results", "grid-photos-390", LIGHT),
    "results-nothing": ("results", "nothing", LIGHT),
    "photo-search": ("photos", "dog-inspector", BOTH),
    "preview-photo": ("preview", "text-in-photo", BOTH),
    "preview-recording": ("preview", "said-in-recording", BOTH),
    "preview-video": ("preview", "on-screen-in-video", BOTH),
    "preview-code": ("preview", "code", BOTH),
    "preview-pdf": ("preview", "pdf-hit-boxes", LIGHT),
    "preview-narrow": ("preview", "narrow-slide-over", LIGHT),
    "quicklook-video": ("preview", "quicklook-video", LIGHT),
    "quicklook-photo": ("preview", "quicklook-photo", LIGHT),
    "search-suggestions": ("search", "palette-empty", LIGHT),
    "filters-type": ("search", "type-menu", LIGHT),
    "filters-date": ("search", "date-menu", LIGHT),
    "organize-rename": ("actions", "rename-preview", LIGHT),
    "organize-duplicates": ("actions", "dedupe", LIGHT),
    "organize-move": ("folders", "move-sheet", BOTH),
    "organize-rule": ("folders", "rules-edit", LIGHT),
    "folders": ("folders", "folder-top", BOTH),
    "folders-phone": ("folders", "folder-phone", LIGHT),
    "settings-helpers": ("sheets", "settings-helpers", BOTH),
    "settings-phone": ("sheets", "phone-settings", LIGHT),
    "activity": ("sheets", "activity-idle", LIGHT),
}


def find(shots: Path, group: str, name: str, theme: str) -> Path:
    hits = [p for p in (shots / group).glob(f"*-{name}-{theme}.png") if re.fullmatch(rf"\d+-{re.escape(name)}-{theme}\.png", p.name)]
    if len(hits) != 1:
        raise SystemExit(f"{group}: expected one picture {name}-{theme}, found {len(hits)}")
    return hits[0]


def reduce(im: Image.Image, colours: int) -> Image.Image:
    """Fewer colours, chosen by the root of how often each is there: small coloured things (the lights of a window, a badge)
    keep their colour next to a large plain background."""
    counts = im.resize((im.width // 2, im.height // 2), Image.NEAREST).getcolors(1 << 24)
    flat = b"".join(bytes(c) * max(1, round(n ** 0.5)) for n, c in counts)
    n = len(flat) // 3
    side = max(1, int(n ** 0.5))
    palette = Image.frombytes("RGB", (side, side), flat[:side * side * 3]).quantize(colours - 1, kmeans=4)
    known = palette.getpalette()[:3 * (colours - 1)]
    palette.putpalette(known + list(max(counts)[1]))   # the background keeps its exact colour
    return im.quantize(palette=palette, dither=Image.Dither.NONE)


def main(shots: Path) -> None:
    work = {f"{out}-{theme}.png": find(shots, group, name, theme) for out, (group, name, themes) in PICTURES.items() for theme in themes}
    OUT.mkdir(exist_ok=True)
    for old in OUT.glob("*.png"):
        old.unlink()
    for name, src in work.items():
        im = Image.open(src).convert("RGB")
        widest = 390 if "phone" in name else 1440 if im.height <= im.width else 860
        if im.width > widest:
            im = im.resize((widest, round(im.height * widest / im.width)), Image.LANCZOS)
        out = OUT / name
        im.save(out, optimize=True)
        for colours in (256, 192, 128, 96, 64):
            if out.stat().st_size < LIMIT:
                break
            reduce(im, colours).save(out, optimize=True)
        if out.stat().st_size >= LIMIT:
            raise SystemExit(f"{name} is {out.stat().st_size} bytes")
    sizes = [p.stat().st_size for p in OUT.glob("*.png")]
    print(f"{len(sizes)} pictures, {sum(sizes) // 1024} KB, largest {max(sizes) // 1024} KB")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
