"""Twin of sift.stages.labels: what a photo shows, with the "Photo search" helper (TinyCLIP) instead of Apple's classifier.
Without the helper its tasks wait as `needs_model:tinyclip-39m`. One run gives the labels and the photo's vector (sift.win.photos)."""
from __future__ import annotations

import re
from typing import Any, Optional

import numpy as np

from sift.media import stagekit as K
from sift.stages.base import FileRow, Stage, StageResult
from sift.stages.embed import EmbedResult
from sift.win import clip

PRODUCER = clip.TAG
SOURCE = "mobileclip"                            # the stored name of "labels made by a CLIP model"
DECODE_SIDE, MIN_SIDE = 768, 16
CAMERA_NAME = re.compile(r"^(?:IMG|DSC[NF]?|PXL|MVIMG)[_-]?\d.*\.(?:jpe?g|heic|heif)$", re.I)


class LabelsStage(Stage):
    name = "labels"
    lane = "vision"
    version = int(K.const("stageVersions.labels", 1))
    priority = int(K.const("priorities.hashLabels", 3))
    requires = ("meta",)
    needs_model = clip.MODEL_ID
    isolated = True

    def applies(self, f: FileRow) -> bool:
        return K.eligible(f) and K.is_vision_image(f)

    def timeout(self, f: FileRow) -> float:
        return 2 * float(K.const("timeouts.labelsSec", 30))      # the first photo also waits for the model

    def cost(self, f: FileRow) -> float:
        return 0.2

    def run(self, f: FileRow, ctx: Any, args: Optional[dict]) -> StageResult:
        from sift.errors import E_CORRUPT, E_UNSUPPORTED_FORMAT
        from sift.win import vision as V
        try:
            try:
                img = V.load_image(f.abspath or f.path, max_side=DECODE_SIDE)
            except V.VisionError as e:
                if "too small" in str(e):
                    return EmbedResult(labels=[], embeddings=[], embedding_model=clip.TAG, producer=PRODUCER)
                if "not a readable" in str(e):
                    return StageResult(skip=E_UNSUPPORTED_FORMAT, producer=PRODUCER)
                return StageResult(skip=E_CORRUPT, producer=PRODUCER)      # the ocr stage reports the damage
            if min(img.width, img.height) < MIN_SIDE:
                return EmbedResult(labels=[], embeddings=[], embedding_model=clip.TAG, producer=PRODUCER)
            model, table = clip.get(ctx.model_path(clip.MODEL_ID))
            v = model.image(img.rgb)
        except Exception as e:  # noqa: BLE001
            return K.from_exception(e, ctx, PRODUCER)
        low = float(K.const("labels.minIndexConfidence", 0.3))
        photo = bool(f.camera) or img.camera or bool(CAMERA_NAME.match(f.name or ""))
        labels = [{**x, "source": SOURCE} for x in clip.rank(table.emb @ v, table.labels)
                  if x["confidence"] >= low and not (photo and x["label"] == "screenshot")]
        return EmbedResult(labels=labels[:int(K.const("labels.maxPerFile", 8))], embedding_model=clip.TAG, producer=PRODUCER,
                           embeddings=[{"col": "image", "charStart": 0, "charEnd": 0, "vec": v.astype("<f2").tobytes()}])


STAGE = LabelsStage()
