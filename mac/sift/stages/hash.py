"""The `hash` stage: whole-file SHA-256 for duplicate detection (docs/SPEC.md §7.1, §11.4). Owner: P02.

Enqueued by the writer for size collisions (`pipeline.apply.hash_rule`), never by `applies()`. Streams the file
through `sift.fsutil.open_regular` (no symlinks, no iCloud placeholders) at ~677 MB/s; budget 10 s per GB
(`timeouts.hashSecPerGB`); runs in the io lane's runner thread (no worker round trip needed: it only reads).
Also fills `quick_hash` from the same open file descriptor.
"""
from __future__ import annotations

from sift import constants
from sift.errors import SiftError
from sift.pipeline import identity
from sift.stages.base import FileRow, Stage, StageContext, StageResult

GB = 1_000_000_000


class HashStage(Stage):
    name = "hash"
    lane = "io"
    version = int(constants.get("stageVersions.hash", 1))
    priority = int(constants.get("priorities.hashLabels", 3))
    requires = ()
    isolated = False

    def applies(self, f: FileRow) -> bool:
        return False                    # enqueued by the writer's size-collision rule only (§6.7)

    def cost(self, f: FileRow) -> float:
        return max(0.01, float(f.size or 0) / 677e6)

    def timeout(self, f: FileRow) -> float:
        per_gb = float(constants.get("timeouts.hashSecPerGB", 10))
        return max(per_gb, per_gb * float(f.size or 0) / GB)

    def run(self, f: FileRow, ctx: StageContext, args: dict | None) -> StageResult:
        try:
            digest, qh = identity.content_hash(f.abspath or f.path, expect_size=f.size, expect_mtime=f.mtime,
                                               deadline=ctx.deadline, cancelled=ctx.cancelled, with_quick=True)
        except SiftError as e:
            return StageResult(error={"code": e.code, "message": e.message,
                                      "retry": e.code in ("E_IO", "E_TIMEOUT")})
        files: dict = {"content_hash": digest}
        if qh and not f.quick_hash:
            files["quick_hash"] = qh
        return StageResult(files=files, producer="sha256")


STAGE = HashStage()
