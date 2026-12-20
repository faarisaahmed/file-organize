#!/usr/bin/env python3
"""Generate site/app/shared/labels.json (docs/SPEC.md §6.10.4). P00, dev-time only.

Inputs:
  docs/spikes/ocr/results/classify_labels_macos13.txt   1,303 Vision classifier labels (macOS 13); each maps to itself
  docs/spikes/web-ocr/site/lib/label-vocab.js           176 MobileCLIP prompts, mapped to the same canonical ids
Output keys: schema, canonical{id: {words, cats, suggestTag}}, vision{label: id}, mobileclip{prompt: id}.
Only canonical ids are ever stored in file_labels. `suggestTag` is HAND-CURATED below (exactly 40 labels).

    python tools/gen_labels.py [--check]
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VISION_TXT = ROOT / "docs/spikes/ocr/results/classify_labels_macos13.txt"
CLIP_JS = ROOT / "docs/spikes/web-ocr/site/lib/label-vocab.js"
OUT = ROOT / "site/app/shared/labels.json"

# Hand-curated tag suggestions (§6.10.4): canonical label -> suggested tag name. Exactly these 40.
SUGGEST_TAG = {
    "receipt": "receipts", "document": "documents", "invoice": "invoices", "whiteboard": "whiteboard",
    "handwriting": "notes", "menu": "menus", "ticket": "tickets", "map": "maps", "diagram": "diagrams",
    "chart": "charts", "book": "books", "poster": "posters", "sign": "signs", "dog": "dogs", "cat": "cats",
    "bird": "birds", "horse": "horses", "food": "food", "cake": "food", "drink": "drinks", "car": "cars",
    "bicycle": "bikes", "airplane": "travel", "train": "travel", "beach": "beach", "mountain": "mountains",
    "snow": "snow", "sunset": "sunsets", "forest": "nature", "flower": "flowers", "garden": "garden",
    "building": "architecture", "church": "architecture", "bridge": "architecture", "city": "city",
    "concert": "concerts", "sport": "sports", "baby": "family", "wedding": "wedding", "birthday": "birthday",
}
assert len(SUGGEST_TAG) == 40

# Category bits implied by a label (§11.3 uses label ids directly; these are informational for the UI/maps).
CATS = {"screenshot": 1, "receipt": 8}

# Extra words indexed with a label (doc_text.labels), beyond the id itself.
EXTRA_WORDS = {"document": "document paper", "people": "people person", "airplane": "airplane plane",
               "bicycle": "bicycle bike", "automobile": "automobile car"}

# MobileCLIP prompt (article stripped) -> canonical id, where the prompt names something Vision already has
# under another id, or a broader canonical label is the better search word.
CLIP_RENAME = {
    "person": "people", "man": "people", "woman": "people", "child": "child", "group of people": "people",
    "crowd": "crowd", "selfie": "selfie", "portrait": "portrait",
    "sports game": "sport", "football match": "sport", "basketball game": "sport", "tennis match": "sport",
    "people running": "sport", "swimmer": "sport", "cyclist": "bicycle",
    "the ocean": "ocean", "the night sky": "sky", "clouds": "sky", "city skyline": "city", "street": "street",
    "house": "house", "skyscraper": "building", "train station": "train", "harbor": "harbor",
    "fruit": "fruit", "vegetables": "vegetable", "cup of coffee": "coffee", "flowers": "flower",
    "handwritten note": "handwriting", "book cover": "book", "scientific paper": "document", "letter": "document",
    "form": "document", "table of data": "spreadsheet", "presentation slide": "presentation",
    "screenshot of a website": "screenshot", "screenshot of code": "screenshot",
    "screenshot of a chat conversation": "screenshot", "phone": "phone", "television": "television",
    "christmas tree": "christmas_tree", "medicine bottle": "medicine", "tools": "tool", "clothes": "clothing",
    "shoes": "shoe", "jewelry": "jewelry", "furniture": "furniture", "fireworks": "fireworks", "money": "money",
    "id card": "id_card", "qr code": "qr_code", "business card": "business_card",
}


def vision_labels() -> list[str]:
    return [ln.strip() for ln in VISION_TXT.read_text("utf-8").splitlines() if ln.strip()]


def clip_prompts() -> list[str]:
    src = CLIP_JS.read_text("utf-8")
    m = re.search(r"LABELS = `([^`]*)`", src, re.S)
    if not m:
        raise SystemExit("label-vocab.js: LABELS not found")
    return [s.strip() for s in m.group(1).split(",") if s.strip()]


def plain(prompt: str) -> str:
    return re.sub(r"^(a|an|the) ", "", prompt).strip()


def canon_id(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", s.lower()).strip("_")


def build() -> dict:
    canonical: dict[str, dict] = {}

    def ensure(cid: str) -> None:
        if cid not in canonical:
            words = EXTRA_WORDS.get(cid, cid.replace("_", " "))
            canonical[cid] = {"words": words, "cats": CATS.get(cid, 0), "suggestTag": SUGGEST_TAG.get(cid)}

    vision = {}
    for lab in vision_labels():
        cid = canon_id(lab)
        ensure(cid)
        vision[lab] = cid
    mobileclip = {}
    for prompt in clip_prompts():
        p = plain(prompt)
        cid = CLIP_RENAME.get(p.lower()) or canon_id(p)
        ensure(cid)
        mobileclip[prompt] = cid
    for cid in SUGGEST_TAG:        # every curated label exists even if neither engine produces it yet
        ensure(cid)
    canonical = dict(sorted(canonical.items()))
    return {"schema": 1, "canonical": canonical, "vision": dict(sorted(vision.items())),
            "mobileclip": mobileclip}


def main(argv: list[str]) -> int:
    doc = build()
    text = json.dumps(doc, ensure_ascii=False, indent=0, sort_keys=False) + "\n"
    if "--check" in argv:
        if not OUT.exists() or OUT.read_text("utf-8") != text:
            print("labels.json is out of date: run python tools/gen_labels.py", file=sys.stderr)
            return 1
        return 0
    OUT.write_text(text, "utf-8")
    print(f"labels.json: {len(doc['canonical'])} canonical, {len(doc['vision'])} vision, {len(doc['mobileclip'])} mobileclip")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
