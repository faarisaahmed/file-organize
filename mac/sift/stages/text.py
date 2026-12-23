"""The `text` stage (docs/SPEC.md §7.1, §6.7 "Extracted -> StageResult"; owner P03).

Runs the extractor registry (sift.extractors) in the io worker for documents, PDFs, text, code, data, email,
ebooks, spreadsheets, presentations and archives (member names) (§7.1 table), and maps the result:
    text -> doc.content          symbols -> doc.symbols        meta_text -> doc.meta
    embedded_title -> files.embedded_title                  fields -> files (whitelist)
    symbol_defs -> segments['symbol'] {char_start, char_end, line, symbol}
    pages -> segments['content'] {char_start, char_end, page}
    cues -> doc.transcript (joined by '\\n') + segments['transcript'] {t_start, t_end} + files.subtitles = 1
    ocr_pages -> enqueue {'ocr': priorities.ocrScreens} + enqueue_args {'ocr': {'pages': [...]}} (1-based pages)
Errors: no reader -> skip E_UNSUPPORTED_FORMAT (the file stays findable by name, folder, date, tags);
E_ENCRYPTED / E_CORRUPT fail without retry; E_TIMEOUT / E_IO are retried; E_DATALESS is reported to the writer.
Time: the run gets a deadline (the stage budget, or what is left of ctx.deadline, minus a 10% margin) carried in
Limits.deadline; every system tool an extractor starts gets the remaining time as its limit, and the Spotlight
fallback only runs when at least FALLBACK_MIN_S are left, so a slow file ends with the extractor's own E_TIMEOUT
(or its partial result) instead of the worker being killed at the budget.
Generated code (core.exclusions.sniff_generated: a generator's header, minified or data-table lines): empty text columns
and skip='generated' | 'longline', so the file is found by name only, like a lockfile, unless the folder's `include`
globs name it (ctx.settings['root.include'], from the scheduler).
Private keys: extracted text containing '-----BEGIN' + 'PRIVATE KEY-----' is dropped (§7.7) and the result is
skip='private' with empty text columns (SPEC-GAP: the writer turns that into files.sensitivity = 1).
"""
from __future__ import annotations

from typing import Any, Optional

from sift import constants
from sift import extractors as _registry
from sift.core import exclusions
from sift.errors import (E_CORRUPT, E_DATALESS, E_ENCRYPTED, E_IO, E_TIMEOUT, E_UNSUPPORTED_FORMAT, SiftError)
from sift.extractors.base import Extracted, Limits
from sift.formats import textutil as _tu
from sift.formats.detect import detect
from sift.stages.base import FILES_WHITELIST, FileRow, Stage, StageResult, run_deadline
from sift.stages.meta import TEXT_STAGE_KINDS, cues_to_transcript

PRODUCER = "sift-formats-text"
PRIVATE_SKIP = "private"
_DOCLIKE = {"document", "presentation", "spreadsheet", "ebook", "email"}
SNIFF_CHARS = 65536
FALLBACK_MIN_S = 3.0        # mdimport takes up to 2.5 s cold (spike): not worth starting with less time left
_RETRY = {E_TIMEOUT: True, E_IO: True, E_DATALESS: False, E_ENCRYPTED: False, E_CORRUPT: False}
_EXTRACTED_FIELDS = {"pages", "width", "height", "duration", "taken_at", "gps", "ctime", "camera", "audio_tags",
                     "subtitles"}


def contains_private_key(text: str) -> bool:
    if not text:
        return False
    i = text.find("-----BEGIN")
    return i >= 0 and text.find("PRIVATE KEY-----", i) >= 0


class TextStage(Stage):
    name = "text"
    lane = "io"
    version = int(constants.get("stageVersions.text", 1) or 1)
    priority = int(constants.get("priorities.metaText", 1) or 1)
    requires = ("meta",)
    isolated = True

    def applies(self, f: FileRow) -> bool:
        if int(f.sensitivity or 0) != 0 or (f.status or "ok") != "ok":
            return False
        return f.kind in TEXT_STAGE_KINDS

    def timeout(self, f: FileRow) -> float:
        return float(constants.get("timeouts.textSec", 30) or 30)

    def cost(self, f: FileRow) -> float:
        return max(0.01, float(f.size or 0) / 50e6)

    def run(self, f: FileRow, ctx: Any, args: Optional[dict]) -> StageResult:
        path = f.abspath or f.path
        limits = Limits.from_constants(deadline=run_deadline(self.timeout(f), ctx))
        try:
            det = detect(path)
        except SiftError as e:
            return _error(e.code, e.message)
        if det.source == "error":
            return _error(E_IO, "couldn't open")
        if det.source == "special":          # symlink / fifo / device: never opened, never followed
            return StageResult(skip=E_UNSUPPORTED_FORMAT, producer=PRODUCER)
        if det.subtype == "encrypted":
            return _error(E_ENCRYPTED, "password-protected")
        info = det.info()
        if det.subtype == "wordml":
            # Word 2003 XML keeps the kind its .xml name gives it (both engines agree), but is read by textutil
            info.mime = "application/msword"
        ex = _registry.extract(path, info, limits)
        if (not ex.error or ex.error == E_UNSUPPORTED_FORMAT) and not ex.text and not ex.meta_text \
                and not ex.needs_ocr and info.kind in _DOCLIKE and ex.method != "spotlight" \
                and not ex.method.startswith("mdimport"):
            if limits.remaining() >= FALLBACK_MIN_S:
                ex = _spotlight_fallback(path, ex, limits)
            elif not ex.error:
                # the reader found nothing and there is no time left to ask Spotlight: retry later rather than
                # store the document as empty
                ex = Extracted(error=E_TIMEOUT, method=ex.method)
        if ex.error:
            if ex.error == E_UNSUPPORTED_FORMAT:
                return StageResult(skip=E_UNSUPPORTED_FORMAT, producer=_producer(ex))
            return _error(ex.error, f"{ex.method or 'extractor'} failed")
        gen = exclusions.sniff_generated(f.name, (ex.text or "")[:SNIFF_CHARS])
        if gen and not contains_private_key(ex.text) and not exclusions.is_included(
                f.rel_path, {"include": (getattr(ctx, "settings", None) or {}).get("root.include")}):
            return StageResult(skip=gen, doc={"content": "", "symbols": "", "meta": ""},
                               segments={"content": [], "symbol": []}, producer=_producer(ex)).validate()
        return to_result(ex, det.ext, producer=_producer(ex))


def _producer(ex: Extracted) -> str:
    return f"{PRODUCER}:{ex.method}" if ex.method else PRODUCER


def _error(code: str, message: str) -> StageResult:
    return StageResult(error={"code": code, "message": message, "retry": _RETRY.get(code, False)},
                       producer=PRODUCER)


def _spotlight_fallback(path: str, ex: Extracted, limits: Limits) -> Extracted:
    try:
        sp = _tu.spotlight_import(path, limits.call_timeout())
    except SiftError:
        return ex
    text = (sp.get("text") or "").replace("\r\n", "\n")
    if not text.strip():
        return ex
    return Extracted(text=text[:limits.max_chars], truncated=len(text) > limits.max_chars,
                     method=f"mdimport ({sp.get('importer')})", embedded_title=ex.embedded_title,
                     meta_text=ex.meta_text, fields=ex.fields)


def to_result(ex: Extracted, ext: str = "", producer: str = PRODUCER) -> StageResult:
    """Extracted -> StageResult (§6.7). Exposed for tests and for the writer-side checks."""
    if contains_private_key(ex.text) or contains_private_key(ex.meta_text) or contains_private_key(ex.symbols):
        doc = {"content": "", "symbols": "", "meta": ""}
        return StageResult(doc=doc, segments={"content": [], "symbol": []}, files={"embedded_title": None},
                           skip=PRIVATE_SKIP, producer=producer).validate()
    text = _clean(ex.text)
    doc: dict[str, str] = {"content": text, "symbols": _clean(ex.symbols), "meta": _clean(ex.meta_text)}
    files: dict[str, Any] = {"embedded_title": (_clean(ex.embedded_title).strip() or None)}
    for k, v in (ex.fields or {}).items():
        if k in _EXTRACTED_FIELDS and k in FILES_WHITELIST and v is not None:
            files[k] = v
    segments: dict[str, list[dict]] = {"content": [], "symbol": []}
    n = len(text)
    for page, a, b in ex.pages or []:
        if 0 <= a < b <= n:
            segments["content"].append({"char_start": int(a), "char_end": int(b), "page": int(page)})
    seen: set[int] = set()
    for name, line, a, b in ex.symbol_defs or []:
        if 0 <= a < b <= n and a not in seen:
            seen.add(a)
            segments["symbol"].append({"char_start": int(a), "char_end": int(b), "line": int(line),
                                       "symbol": str(name)})
    if ex.cues:
        transcript, segs = cues_to_transcript(ex.cues)
        doc["transcript"] = transcript
        segments["transcript"] = segs
        files["subtitles"] = 1
    elif ext in ("srt", "vtt"):
        doc["transcript"] = ""
        segments["transcript"] = []
    enqueue = enqueue_args = None
    if ex.ocr_pages:
        pages = sorted({int(p) for p in ex.ocr_pages if int(p) >= 1})
        pages = pages[:int(constants.get("limits.ocrMaxPagesPerPdf", 200) or 200)]
        if pages:
            enqueue = {"ocr": int(constants.get("priorities.ocrScreens", 2) or 2)}
            enqueue_args = {"ocr": {"pages": pages}}
    return StageResult(doc=doc, files=files, segments=segments, enqueue=enqueue, enqueue_args=enqueue_args,
                       producer=producer).validate()


_BLANK = str.maketrans({"\x00": " ", "\x02": " ", "\x03": " "})


def _clean(s: Optional[str]) -> str:
    """NUL and the FTS highlight markers \\x02/\\x03 never reach the index; they become spaces so code-point offsets
    (pages, symbols) stay valid."""
    if not s:
        return ""
    return s.translate(_BLANK)


STAGE = TextStage()
