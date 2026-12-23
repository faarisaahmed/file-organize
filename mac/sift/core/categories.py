"""Automatic categories and tag suggestions (docs/SPEC.md §11.3, §11.1). Twin: engine/core/categories.js
(vectors: categories.json)."""
from __future__ import annotations

import re
from typing import Any, Optional

from sift.core import shared as _shared

BITS = {"screenshot": 1, "photo": 2, "scan": 4, "receipt": 8, "recording": 16, "music": 32, "screen-recording": 64}
CAT_ORDER = ("screenshot", "photo", "scan", "receipt", "recording", "music", "screen-recording")

SCREENSHOT_NAME = re.compile(
    r"^(?:(?:Screen ?Shot|Screenshot|Screenshot_|Capture d\u2019\u00e9cran|Capture d'\u00e9cran|Bildschirmfoto|"
    r"Schermafbeelding|CleanShot) |Screenshot_\d)")
SCAN_NAME = re.compile(r"^(?:scan|Scan|SCAN|Scanned)")
RECORDING_NAME = re.compile(r"^(?:New Recording|Recording|Voice Memo|REC)")
SCREEN_REC_NAME = re.compile(r"^(?:Screen Recording|Bildschirmaufnahme|Enregistrement de l\u2019\u00e9cran|"
                             r"Enregistrement de l'\u00e9cran)")
RECEIPT_PATTERNS = [re.compile(p, re.I) for p in (
    r"\btotal\b", r"\bsub-?total\b", r"\b(?:tax|vat|iva)\b", r"\b(?:cash|card|visa|mastercard)\b",
    r"\d+[.,]\d{2}\b")]
RECORDING_EXTS = {"m4a", "amr", "3gp", "opus"}

# logical display sizes (points); screenshots are these x1, x2 or x3 in either orientation
_DISPLAYS = [
    (1280, 720), (1280, 800), (1366, 768), (1440, 900), (1536, 864), (1600, 900), (1680, 1050), (1920, 1080),
    (1920, 1200), (2560, 1080), (2560, 1440), (2560, 1600), (3440, 1440), (3840, 2160), (5120, 2880),
    (1512, 982), (1728, 1117), (1470, 956), (1710, 1112), (1496, 967), (1352, 878),
    (320, 568), (375, 667), (414, 736), (375, 812), (414, 896), (390, 844), (428, 926), (393, 852), (430, 932),
    (360, 780), (402, 874), (440, 956), (360, 640), (360, 800), (412, 915),
    (768, 1024), (810, 1080), (820, 1180), (834, 1112), (834, 1194), (744, 1133), (1024, 1366),
]
SCREEN_SIZES = frozenset(
    s for w, h in _DISPLAYS for k in (1, 2, 3) for s in ((w * k, h * k), (h * k, w * k)))


def _conf(labels: list, name: str) -> float:
    best = 0.0
    for l in labels or []:
        if l.get("label") == name and not l.get("dismissed"):
            best = max(best, float(l.get("confidence") or 0.0))
    return best


def compute_cats(file: dict, labels: list, doc: dict, shared: Optional[dict] = None) -> int:
    """file: {kind, ext, name, mime, width, height, camera, taken_at, duration, audio_tags, audio_track};
    labels: [{label, confidence}]; doc: {ocr_len, transcript_words, ocr_text_head, video_ocr_ratio,
    has_text_layer, speech_done?}. SPEC-GAP: `speech_done` (music rule: "the speech task done") is an extra,
    optional doc key filled by repo.set_flags from the tasks table; absent = False."""
    min_c = float(_shared.C(shared, "labels.minSuggestConfidence", 0.6))
    kind = file.get("kind")
    name = str(file.get("name") or "")
    ext = str(file.get("ext") or "").lower()
    doc = doc or {}
    ocr_len = int(doc.get("ocr_len") or 0)
    words = int(doc.get("transcript_words") or 0)
    cats = 0
    if kind == "image":
        w, h = file.get("width"), file.get("height")
        if SCREENSHOT_NAME.search(name):
            cats |= 1
        elif ext == "png" and not file.get("camera") and w and h and (int(w), int(h)) in SCREEN_SIZES:
            cats |= 1
        elif _conf(labels, "screenshot") >= min_c:
            cats |= 1
        if not cats & 1 and (file.get("camera") or file.get("taken_at")):
            cats |= 2
    if kind == "pdf" and not doc.get("has_text_layer") and ocr_len > 0:
        cats |= 4
    elif kind == "image" and _conf(labels, "document") >= min_c and ocr_len >= 200:
        cats |= 4
    elif kind in ("pdf", "image") and SCAN_NAME.search(name):
        cats |= 4
    if _conf(labels, "receipt") >= min_c:
        cats |= 8
    elif cats & (4 | 2):
        head = str(doc.get("ocr_text_head") or "")
        if sum(1 for p in RECEIPT_PATTERNS if p.search(head)) >= 2:
            cats |= 8
    if kind == "audio" and file.get("mime") == "audio/midi":
        cats |= 32                                          # written music, never a recording
    elif kind == "audio":
        if words >= 20 or RECORDING_NAME.search(name) or (ext in RECORDING_EXTS and not file.get("audio_tags")):
            cats |= 16
        dur = file.get("duration")
        if file.get("audio_tags"):
            cats |= 32
        elif dur is not None and 60 <= float(dur) <= 900 and words < 20 and doc.get("speech_done"):
            cats |= 32
    if kind == "video":
        if SCREEN_REC_NAME.search(name) or float(doc.get("video_ocr_ratio") or 0.0) >= 0.5:
            cats |= 64
    return cats


def cat_names(cats: int) -> list[str]:
    return [n for n in CAT_ORDER if int(cats or 0) & BITS[n]]


CAT_TAGS = (("receipt", "receipts"), ("screenshot", "screenshots"), ("scan", "scans"), ("recording", "recordings"))


def suggest_tags(file: dict, labels: list, tags: list, dismissed: list, folder_tags: dict,
                 shared: Optional[dict] = None) -> list[str]:
    """≤ labels.maxSuggestions names in rule order (labels, categories, folder), skipping tagged/dismissed.
    SPEC-GAP: the category rule needs `file.cats` (not in the §6.8 input list); absent = 0."""
    sh = _shared.get(shared)
    C = sh["constants"]["labels"]
    canon = sh["labels"]["canonical"]
    min_c = float(C["minSuggestConfidence"])
    max_n = int(C["maxSuggestions"])
    taken = {str(t).casefold() for t in tags or []}
    gone = {str(d).casefold() for d in dismissed or []}
    out: list[str] = []

    def add(name: Optional[str], source_id: Optional[str] = None) -> None:
        if not name or len(out) >= max_n:
            return
        k = name.casefold()
        if k in taken or k in gone or (source_id and source_id.casefold() in gone):
            return
        if k in {o.casefold() for o in out}:
            return
        out.append(name)

    ranked = sorted([l for l in labels or [] if not l.get("dismissed")],
                    key=lambda l: (-float(l.get("confidence") or 0), str(l.get("label"))))
    for l in ranked:
        if float(l.get("confidence") or 0) < min_c:
            continue
        entry = canon.get(l.get("label"))
        if entry and entry.get("suggestTag"):
            add(entry["suggestTag"], l.get("label"))
    cats = int(file.get("cats") or 0)
    for cat, tag in CAT_TAGS:
        if cats & BITS[cat]:
            add(tag)
    ft = folder_tags or {}
    count = int(ft.get("count") or 0)
    share = float(C["folderTagShare"])
    min_files = int(C["folderTagMinFiles"])
    if count > 0:
        for name, n in sorted((ft.get("tags") or {}).items(), key=lambda kv: (-int(kv[1]), kv[0].casefold())):
            if int(n) >= min_files and int(n) / count >= share:
                add(name)
    return out[:max_n]
