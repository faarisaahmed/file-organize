"""The `labels` stage (docs/SPEC.md §7.1, §6.10.4; owner P04): Apple Vision image classification -> canonical
labels of `labels.json`.

Vision returns independent scores for its 1,303-label taxonomy (hierarchy parents included). Labels with
confidence >= labels.minIndexConfidence (0.3, the ocr spike's measured sweet spot) are mapped through
`labels.json["vision"]` to canonical ids (only canonical ids are stored), de-duplicated (highest confidence
wins) and capped at labels.maxPerFile (8). `repo.set_flags` then writes `doc_text.labels` and the categories.
"""
from __future__ import annotations

from typing import Any, Optional

from sift.media import stagekit as K
from sift.stages.base import FileRow, Stage, StageResult

PRODUCER = "apple-vision-classify"
SOURCE = "vision"
MIN_SIDE = 16                                  # icons this small carry no meaningful label


def map_labels(raw: list[dict], shared_labels: dict, min_conf: float, max_n: int) -> list[dict]:
    """Vision identifiers -> [{label, confidence, source:'vision'}] (canonical ids, best first)."""
    vmap = shared_labels.get("vision") or {}
    canonical = shared_labels.get("canonical") or {}
    best: dict[str, float] = {}
    for item in raw:
        conf = float(item.get("confidence") or 0.0)
        if conf < min_conf:
            continue
        cid = vmap.get(str(item.get("label")))
        if not cid or cid not in canonical:
            continue
        best[cid] = max(best.get(cid, 0.0), round(conf, 3))
    top = sorted(best.items(), key=lambda kv: (-kv[1], kv[0]))[:max_n]
    return [{"label": k, "confidence": v, "source": SOURCE} for k, v in top]


class LabelsStage(Stage):
    name = "labels"
    lane = "vision"
    version = int(K.const("stageVersions.labels", 1))
    priority = int(K.const("priorities.hashLabels", 3))
    requires = ("meta",)
    isolated = True

    def applies(self, f: FileRow) -> bool:
        return K.eligible(f) and K.is_vision_image(f)

    def timeout(self, f: FileRow) -> float:
        return float(K.const("timeouts.labelsSec", 30))

    def cost(self, f: FileRow) -> float:
        return 0.2

    def run(self, f: FileRow, ctx: Any, args: Optional[dict]) -> StageResult:
        from sift.core import shared as _shared
        from sift.errors import E_CORRUPT, E_UNSUPPORTED_FORMAT
        try:
            from sift.media import vision as V
            try:
                img = V.load_image(f.abspath or f.path, max_side=1024)
            except V.VisionError as e:
                msg = str(e)
                if "too small" in msg:
                    return StageResult(labels=[], producer=PRODUCER)
                if "not a readable" in msg:
                    return StageResult(skip=E_UNSUPPORTED_FORMAT, producer=PRODUCER)
                return K.error(E_CORRUPT, "damaged image", False, PRODUCER)
            if min(img.width, img.height) < MIN_SIDE:
                return StageResult(labels=[], producer=PRODUCER)
            min_conf = float(K.const("labels.minIndexConfidence", 0.3))
            raw = V.classify(img, min_conf=min_conf, max_labels=64)
        except Exception as e:  # noqa: BLE001
            return K.from_exception(e, ctx, PRODUCER)
        labels = map_labels(raw, _shared.load()["labels"], min_conf, int(K.const("labels.maxPerFile", 8)))
        return StageResult(labels=labels, producer=PRODUCER)


STAGE = LabelsStage()
