"""Extractors + the text stage (docs/SPEC.md §6.7 Extracted -> StageResult, §7.1, §14.1 P03): canaries, titles,
pages, OCR hand-off, encrypted/corrupt error codes, caps, private-key drop."""
from __future__ import annotations

import dataclasses
import os
import zipfile

import pytest

from formats_helpers import columns, file_row, run_stages
from sift import extractors
from sift.extractors.base import Extracted, Limits
from sift.formats.detect import detect
from sift.stages import discover
from sift.stages.text import STAGE as TEXT
from sift.stages.text import contains_private_key, to_result


def _all(corpus):
    root, samples = corpus
    return root, sorted(samples.items())


def test_stages_discovered():
    st = discover()
    assert st["meta"].lane == "io" and st["text"].lane == "io"
    assert st["text"].requires == ("meta",)


def test_extractor_names_unique():
    names = [e.name for e in extractors.discover(refresh=True)]
    assert len(names) == len(set(names)) >= 25


def test_every_sample(corpus):
    """Each sample: expected error / skip, canary in its column, title, extra expectations."""
    root, samples = _all(corpus)
    problems = []
    for rel, s in samples:
        m, t, kind = run_stages(root / rel)
        if m.error:
            problems.append((rel, "meta error", m.error))
            continue
        got_err = None
        if t is not None and t.error:
            got_err = t.error["code"]
        elif t is not None and t.skip:
            got_err = t.skip
        if got_err != s.error:
            problems.append((rel, "error", got_err, s.error))
            continue
        cols = columns(m, t)
        if s.canary and s.canary not in cols.get(s.where, ""):
            problems.append((rel, "canary", s.where, sorted(cols)))
        files = {**(m.files or {}), **((t.files or {}) if t else {})}
        if s.title and files.get("embedded_title") != s.title:
            problems.append((rel, "title", files.get("embedded_title"), s.title))
        if "also" in s.extra and s.extra["also"] not in cols.get("content", "") + cols.get("meta", ""):
            problems.append((rel, "also", s.extra["also"]))
        if "absent" in s.extra and any(s.extra["absent"] in v for v in cols.values()):
            problems.append((rel, "absent", s.extra["absent"]))
        if "meta" in s.extra and s.extra["meta"] not in cols.get("meta", ""):
            problems.append((rel, "meta", s.extra["meta"], cols.get("meta", "")[:200]))
        if s.extra.get("nonempty") and not (cols.get("content") or "").strip():
            problems.append((rel, "empty content"))
        if "method" in s.extra and (t is None or s.extra["method"] not in (t.producer or "")):
            problems.append((rel, "method", t.producer if t else None, s.extra["method"]))
        for r in (m, t):
            if r is not None:
                r.validate()
    assert not problems, problems


def _fold(s: str) -> str:
    """Lower case without diacritics, like the index (unicode61 remove_diacritics): 'Crème' ~ 'creme'."""
    import unicodedata
    return "".join(c for c in unicodedata.normalize("NFKD", s.lower()) if not unicodedata.combining(c))


def test_canary_documents(fixtures_tree):
    """The fixture tree's canary documents (§14.3): each extractor's text contains its canary sentence."""
    root, manifest = fixtures_tree
    checked = 0
    for e in manifest["entries"]:
        if not e["file"].startswith("docs/") or (e["expect"] or {}).get("reasonKind") not in ("text", "page"):
            continue
        m, t, _ = run_stages(root / e["file"])
        cols = columns(m, t)
        text = _fold(" ".join(cols.values()))
        assert all(w in text for w in _fold(e["query"]).split()), (e["file"], e["query"])
        checked += 1
    assert checked >= 8


def test_archive_member_names_go_to_meta(fixtures_tree):
    root, _ = fixtures_tree
    _m, t, _ = run_stages(root / "archives/bundle.zip")
    assert "invoices/march-kestrel.pdf" in t.doc["meta"]
    assert t.doc["content"] == ""


def test_pdf_pages_and_title(corpus):
    root, samples = corpus
    _m, t, _ = run_stages(root / "report.pdf")
    text = t.doc["content"]
    segs = t.segments["content"]
    assert [s["page"] for s in segs] == [1, 2, 3, 4, 5]
    p3 = segs[2]
    assert "pagemarker3" in text[p3["char_start"]:p3["char_end"]]
    assert t.files["pages"] == 5
    assert t.files["embedded_title"] == "Lighthouse annual report"
    assert t.enqueue is None


def test_pdf_lease_fixture_page(fixtures_tree):
    root, _ = fixtures_tree
    _m, t, _ = run_stages(root / "docs/Lease agreement - Draft 2.pdf")
    text = t.doc["content"]
    seg = next(s for s in t.segments["content"] if "security deposit" in text[s["char_start"]:s["char_end"]])
    assert seg["page"] == 2


def test_scanned_pdf_enqueues_ocr(corpus, fixtures_tree):
    root, _ = corpus
    _m, t, _ = run_stages(root / "scanned.pdf")
    assert t.enqueue == {"ocr": 2}
    assert t.enqueue_args == {"ocr": {"pages": [1, 2, 3]}}
    _m, t, _ = run_stages(root / "mixed.pdf")
    assert t.enqueue_args == {"ocr": {"pages": [2]}}
    assert "zebracorn" in t.doc["content"]
    froot, _ = fixtures_tree
    _m, t, _ = run_stages(froot / "scans/scan0007.pdf")
    assert t.enqueue_args["ocr"]["pages"] == [1]
    assert t.files.get("embedded_title") is None          # 'scan0007' is a junk title


def test_long_pdf(corpus):
    root, _ = corpus
    _m, t, _ = run_stages(root / "report_300p.pdf")
    assert t.files["pages"] == 300
    assert len(t.segments["content"]) == 300
    assert t.segments["content"][-1]["page"] == 300


@pytest.mark.parametrize("rel,code", [("encrypted.pdf", "E_ENCRYPTED"), ("corrupt.pdf", "E_CORRUPT"),
                                      ("secret.docx", "E_ENCRYPTED"), ("corrupt.docx", "E_CORRUPT"),
                                      ("drm.epub", "E_ENCRYPTED"), ("secret.dmg", "E_ENCRYPTED"),
                                      ("protected.doc", "E_ENCRYPTED")])
def test_error_codes(corpus, rel, code):
    root, samples = corpus
    if rel not in samples:
        pytest.skip(f"{rel} could not be generated on this Mac")
    _m, t, _ = run_stages(root / rel)
    assert t.error["code"] == code
    assert t.error["retry"] is False
    assert not t.doc


def test_unsupported_skips(tmp_path):
    p = tmp_path / "model.parquet"
    p.write_bytes(b"PAR1" + bytes(range(256)) * 8 + b"PAR1")
    f = file_row(p)
    assert TEXT.applies(f)
    r = TEXT.run(f, None, None)
    assert r.skip == "E_UNSUPPORTED_FORMAT" and not r.error


def test_dataless_and_missing(tmp_path):
    f = file_row(tmp_path / "x.txt") if (tmp_path / "x.txt").write_text("x") else None
    os.unlink(tmp_path / "x.txt")
    r = TEXT.run(f, None, None)
    assert r.error and r.error["code"] in ("E_IO", "E_NOT_FOUND", "E_GONE") and r.error["retry"] in (True, False)


def test_code_symbols(fixtures_tree):
    root, _ = fixtures_tree
    _m, t, _ = run_stages(root / "code/parse_invoice.py")
    syms = {s["symbol"]: s for s in t.segments["symbol"]}
    assert {"parse_invoice", "InvoiceTotals", "grand_total"} <= set(syms)
    assert syms["parse_invoice"]["line"] == 4
    text = t.doc["content"]
    s = syms["parse_invoice"]
    assert text[s["char_start"]:s["char_end"]] == "parse_invoice"
    assert "parse_invoice" in t.doc["symbols"]
    assert "parse invoice" in t.doc["symbols"]                # identifier splitting (core.identifiers)


def test_subtitle_file_becomes_transcript(corpus):
    root, _ = corpus
    _m, t, _ = run_stages(root / "subs.srt")
    assert "zebracorn" in t.doc["transcript"]
    segs = t.segments["transcript"]
    assert segs[0]["t_start"] == 1.0 and segs[0]["t_end"] == 4.0
    assert t.doc["transcript"][segs[1]["char_start"]:segs[1]["char_end"]] == "Bring the charts"
    assert t.files["subtitles"] == 1


def test_private_key_dropped(fixtures_tree):
    root, _ = fixtures_tree
    _m, t, _ = run_stages(root / "private/id_ed25519")
    assert t.skip == "private"
    assert t.doc["content"] == "" and t.doc["meta"] == ""
    assert contains_private_key("-----BEGIN OPENSSH PRIVATE KEY-----\nabc")
    assert not contains_private_key("-----BEGIN PUBLIC KEY-----")


def test_markers_never_reach_the_index():
    ex = Extracted(text="a\x02b\x03c\x00d", pages=[(1, 0, 7)], method="t")
    r = to_result(ex)
    assert r.doc["content"] == "a b c d"
    assert r.segments["content"] == [{"char_start": 0, "char_end": 7, "page": 1}]


def test_to_result_mapping():
    ex = Extracted(text="def foo():\n  pass\n", symbols="foo", meta_text="m", embedded_title="  T  ",
                   symbol_defs=[("foo", 1, 4, 7), ("foo", 1, 4, 7), ("bad", 9, 50, 60)],
                   pages=[(1, 0, 10), (2, 10, 99)], ocr_pages=[3, 1, 1],
                   fields={"pages": 3, "sensitivity": 1, "kind": "x"}, method="t")
    r = to_result(ex)
    assert r.doc == {"content": "def foo():\n  pass\n", "symbols": "foo", "meta": "m"}
    assert r.files == {"embedded_title": "T", "pages": 3}
    assert r.segments["symbol"] == [{"char_start": 4, "char_end": 7, "line": 1, "symbol": "foo"}]
    assert r.segments["content"] == [{"char_start": 0, "char_end": 10, "page": 1}]
    assert r.enqueue == {"ocr": 2} and r.enqueue_args == {"ocr": {"pages": [1, 3]}}


def test_caps_max_chars(corpus):
    root, _ = corpus
    lim = Limits.from_constants()
    small = dataclasses.replace(lim, max_chars=100)
    for rel in ("notes.txt", "report_300p.pdf", "budget.xlsx", "roadmap.pptx", "archive.mbox", "book.epub",
                "many_members.zip"):
        d = detect(str(root / rel))
        ex = extractors.extract(str(root / rel), d.info(), small)
        assert not ex.error, rel
        assert len(ex.text) <= 100 and len(ex.meta_text) <= 100, rel
        assert ex.truncated, rel


@pytest.mark.parametrize("rel", ["many_members.zip", "many_members.tar.gz"])
def test_caps_archive_members(corpus, rel):
    root, _ = corpus
    lim = Limits.from_constants()
    d = detect(str(root / rel))
    ex = extractors.extract(str(root / rel), d.info(), lim)
    assert not ex.error
    names = [n for n in ex.meta_text.split("\n") if n and not n.endswith("/")]
    assert len(names) <= lim.archive_members and ex.truncated


def test_mbox_cap(corpus):
    root, _ = corpus
    lim = Limits.from_constants()
    few = dataclasses.replace(lim, mbox_messages=3)
    d = detect(str(root / "archive.mbox"))
    ex = extractors.extract(str(root / "archive.mbox"), d.info(), few)
    assert "Message number 2." in ex.text and "Message number 3." not in ex.text and ex.truncated


def test_zip_bomb_is_listed_not_inflated(corpus):
    root, _ = corpus
    import time
    t0 = time.process_time()
    _m, t, _ = run_stages(root / "bomb.zip")
    assert "zeros.bin" in t.doc["meta"]
    assert time.process_time() - t0 < 1.0


def test_office_member_inflate_cap(tmp_path):
    """A docx whose document.xml inflates past zip_member_bytes is read up to the cap and marked truncated."""
    p = tmp_path / "huge.docx"
    body = "<w:p><w:r><w:t>zebracorn</w:t></w:r></w:p>" * 2000
    with zipfile.ZipFile(p, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("word/document.xml", f"<w:document><w:body>{body}</w:body></w:document>")
    lim = Limits.from_constants()
    tiny = dataclasses.replace(lim, zip_member_bytes=4096)
    d = detect(str(p))
    ex = extractors.extract(str(p), d.info(), tiny)
    assert "zebracorn" in ex.text and ex.truncated
    assert ex.text.count("zebracorn") < 2000


def test_html_does_not_index_scripts(corpus):
    root, _ = corpus
    _m, t, _ = run_stages(root / "page.html")
    assert "SHOULD_NOT_APPEAR" not in t.doc["content"]
    assert t.files["embedded_title"] == "Lighthouse status page"


def test_sqlite_schema_only_and_untouched(corpus):
    root, _ = corpus
    p = root / "app.sqlite"
    before = sorted(os.listdir(root))
    st = os.stat(p)
    _m, t, _ = run_stages(p)
    assert "invoices_zebracorn" in t.doc["content"] and "secret row value" not in t.doc["content"]
    assert sorted(os.listdir(root)) == before              # no -wal / -shm / -journal created
    assert os.stat(p).st_mtime == st.st_mtime


def test_symlinks_are_never_followed(tmp_path):
    (tmp_path / "real.txt").write_text("secret zebracorn")
    for n in ("a.txt", "b.pdf", "c.docx"):
        (tmp_path / n).symlink_to("real.txt")
        m, t, kind = run_stages(tmp_path / n)
        assert kind == "other"
        assert t is None or (t.skip == "E_UNSUPPORTED_FORMAT" and not t.doc)
        assert "zebracorn" not in repr(m) + repr(t)
        f = file_row(tmp_path / n, kind="text")
        r = TEXT.run(f, None, None)
        assert r.skip == "E_UNSUPPORTED_FORMAT" and not r.doc


# ------------------------------------------------------------------------------------- fix batch B2 (P03 review)
def test_encrypted_dmg_answers_at_once_without_imageinfo(corpus, monkeypatch):
    """An AES-128 disk image: E_ENCRYPTED in well under the 30 s budget, and `hdiutil imageinfo` (which would wait
    for a passphrase / show a password prompt) never runs."""
    import time
    from sift.formats import textutil as tu
    root, samples = corpus
    if "secret.dmg" not in samples:
        pytest.skip("hdiutil could not create an encrypted image here")
    calls = []
    real = tu._run

    def spy(cmd, timeout, input=None):
        calls.append(list(cmd))
        return real(cmd, timeout, input)
    monkeypatch.setattr(tu, "_run", spy)
    p = str(root / "secret.dmg")
    t0 = time.monotonic()
    ex = extractors.extract(p, detect(p).info(), Limits.from_constants())
    assert ex.error == "E_ENCRYPTED"
    assert time.monotonic() - t0 < 5.0
    assert not any("imageinfo" in c for c in calls)
    # the marker check alone is enough; hdiutil isencrypted agrees (when it can open the image)
    assert tu.dmg_header_encrypted(p)
    assert tu.hdiutil_isencrypted(p, 10.0) in (True, None)
    # an unencrypted image still gets its format from imageinfo
    if "disk.dmg" in samples:
        q = str(root / "disk.dmg")
        assert tu.hdiutil_isencrypted(q, 10.0) is False
        ok = extractors.extract(q, detect(q).info(), Limits.from_constants())
        assert not ok.error and ok.method == "hdiutil imageinfo"


def test_extract_never_raises_when_the_registry_is_broken(monkeypatch, tmp_path):
    p = tmp_path / "a.txt"
    p.write_text("hello")
    info = detect(str(p)).info()

    def broken(refresh=False):
        raise ImportError("an extractor module failed to import")
    monkeypatch.setattr(extractors, "discover", broken)
    ex = extractors.extract(str(p), info, Limits.from_constants())
    assert ex.error == "E_INTERNAL" and ex.method == ""
    monkeypatch.setattr(extractors, "discover", lambda refresh=False: (_ for _ in ()).throw(TypeError("bad")))
    assert extractors.extract(str(p), info, Limits.from_constants()).error == "E_INTERNAL"
    # through the text stage: an error result, not an exception
    r = TEXT.run(file_row(p), None, None)
    assert r.error and r.error["code"] == "E_INTERNAL"


def test_xls_reads_at_most_plain_read_bytes(monkeypatch, tmp_path):
    from sift.extractors import office
    p = tmp_path / "big.xls"
    p.write_bytes(b"\0" * 10)
    info = extractors.DetectInfo(kind="spreadsheet", mime="application/vnd.ms-excel", ext="xls", lang=None,
                                 encoding=None, size=300 << 20)
    lim = Limits.from_constants()
    assert lim.plain_read_bytes == 32 << 20
    seen = []

    def fake_read(path, limit):
        seen.append(limit)
        return b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 1000, True         # the first 32 MiB of a bigger (cut-off) workbook
    monkeypatch.setattr(office, "read_bytes", fake_read)
    ex = office.Xls().extract(str(p), info, lim)
    assert seen == [32 << 20]
    assert ex.truncated and not ex.error
    # a small damaged workbook (not cut off) is still E_CORRUPT through the registry
    monkeypatch.setattr(office, "read_bytes", lambda path, limit: (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 1000, False))
    assert extractors.extract(str(p), info, lim).error == "E_CORRUPT"


def test_bsdtar_drains_stderr_while_listing(monkeypatch, tmp_path):
    """A damaged archive whose bsdtar writes > 64 KB of warnings before the names: stderr is drained while names
    stream in, so the listing does not stall until the kill timer."""
    import time
    from sift.formats import textutil as tu
    fake = tmp_path / "bsdtar"
    fake.write_text("#!/bin/sh\n/usr/bin/head -c 300000 /dev/zero | /usr/bin/tr '\\0' 'w' >&2\n"
                    "echo first.txt\necho second.txt\nexit 1\n")
    fake.chmod(0o755)
    monkeypatch.setattr(tu, "BSDTAR", str(fake))
    arc = tmp_path / "damaged.tar"
    arc.write_bytes(b"x" * 1024)
    t0 = time.monotonic()
    names, truncated, err, rc = tu.bsdtar_list(str(arc), 100, 10.0)
    assert time.monotonic() - t0 < 5.0
    assert names == ["first.txt", "second.txt"] and not truncated and rc == 1
    assert err.startswith("www") and len(err) == 8192


def test_wordml_goes_through_textutil(corpus):
    root, samples = corpus
    if "legacy.wordml.xml" not in samples:
        pytest.skip("textutil could not write WordML here")
    m, t, kind = run_stages(root / "legacy.wordml.xml")
    assert kind == "data"                                  # the .xml name decides the kind (browser parity)
    assert t.producer.endswith(":textutil")
    assert "zebracorn" in t.doc["content"] and "w:defaultTabStop" not in t.doc["content"]


def test_protected_doc_is_encrypted_not_corrupt(corpus):
    from sift.formats.detect import word_encrypted
    root, samples = corpus
    if "protected.doc" not in samples:
        pytest.skip("the protected .doc sample could not be generated")
    p = str(root / "protected.doc")
    assert word_encrypted(p) and not word_encrypted(str(root / "legacy.doc"))
    info = extractors.DetectInfo(kind="document", mime="application/msword", ext="doc", lang=None, encoding=None,
                                 size=os.path.getsize(p))
    assert extractors.extract(p, info, Limits.from_constants()).error == "E_ENCRYPTED"   # the extractor alone too


def test_doclike_kinds_are_text_stage_kinds():
    from sift.stages.meta import TEXT_STAGE_KINDS
    from sift.stages.text import _DOCLIKE
    assert _DOCLIKE <= TEXT_STAGE_KINDS and "design" not in _DOCLIKE


class _Ctx:
    def __init__(self, seconds_left):
        import time
        self.deadline = time.time() + seconds_left


def test_limits_deadline():
    import time
    from sift.errors import SiftError
    lim = Limits.from_constants()
    assert lim.deadline is None and lim.remaining() == lim.timeout_s == 30.0
    soon = Limits.from_constants(deadline=time.monotonic() + 5)
    assert 4.5 < soon.remaining() <= 5 and 4.5 < soon.call_timeout() <= 5
    late = Limits.from_constants(deadline=time.monotonic() - 1)
    with pytest.raises(SiftError) as ei:
        late.call_timeout()
    assert ei.value.code == "E_TIMEOUT"


def test_text_stage_subprocesses_get_the_remaining_time(corpus, monkeypatch):
    """textutil gets what is left of the run's deadline (stage budget - 10%), not a fresh 30 s."""
    from sift.formats import textutil as tu
    root, samples = corpus
    if "legacy.doc" not in samples:
        pytest.skip("textutil could not write .doc here")
    seen = []
    real = tu._run

    def spy(cmd, timeout, input=None):
        seen.append((cmd[0], timeout))
        return real(cmd, timeout, input)
    monkeypatch.setattr(tu, "_run", spy)
    f = file_row(root / "legacy.doc")
    r = TEXT.run(f, _Ctx(10.0), None)                    # 10 s left: deadline = 10 - 3 = 7 s
    assert not r.error and "Legacy letter" in r.doc["content"]
    (tool, t), = seen
    assert tool.endswith("textutil") and 6.0 < t <= 7.01
    seen.clear()
    r = TEXT.run(f, _Ctx(2.0), None)                     # less than the margin left: the extractor's own timeout
    assert r.error["code"] == "E_TIMEOUT" and r.error["retry"] is True and seen == []


def test_spotlight_fallback_only_with_time_left(monkeypatch, tmp_path):
    import sift.stages.text as T
    p = tmp_path / "empty.docx"
    with zipfile.ZipFile(p, "w") as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("word/document.xml", "<w:document><w:body></w:body></w:document>")
    calls = []

    def fake_spotlight(path, timeout):
        calls.append(timeout)
        return {"importer": "Office.mdimporter", "text": "spotlight kestrel text", "meta": {}}
    monkeypatch.setattr(T._tu, "spotlight_import", fake_spotlight)
    f = file_row(p)
    r = TEXT.run(f, _Ctx(25.0), None)                     # plenty left: the fallback runs within the deadline
    assert r.doc["content"] == "spotlight kestrel text" and len(calls) == 1 and calls[0] <= 25.0 - 3.0 + 0.01
    calls.clear()
    r = TEXT.run(f, _Ctx(5.0), None)                      # 5 - 3 = 2 s left < FALLBACK_MIN_S: not started
    assert calls == []
    assert r.error["code"] == "E_TIMEOUT" and r.error["retry"] is True   # not stored as an empty document


def test_spotlight_import_shares_one_budget(monkeypatch, tmp_path):
    """mdimport + plutil together stay within the timeout they were given."""
    import subprocess
    import time
    from sift.formats import textutil as tu
    p = tmp_path / "x.ppt"
    p.write_bytes(b"x" * 100)
    seen = []

    def fake_run(cmd, timeout, input=None):
        seen.append((cmd[0], timeout))
        if cmd[0] == tu.MDIMPORT:
            time.sleep(0.4)
            return subprocess.CompletedProcess(cmd, 0, b"with plugIn /x/Office.mdimporter.\n{\n}\n", b"")
        return subprocess.CompletedProcess(cmd, 0, b"<plist><dict/></plist>", b"")
    monkeypatch.setattr(tu, "_run", fake_run)
    monkeypatch.setattr(tu, "available", lambda tool: True)
    tu.spotlight_import(str(p), 2.0)
    (_, t1), (tool2, t2) = seen
    assert t1 == 2.0 and tool2 == tu.PLUTIL and t2 <= 2.0 - 0.35


def test_dmg_marker_and_unclassifiable_image(monkeypatch, tmp_path):
    from sift.formats import textutil as tu
    v1 = tmp_path / "old.dmg"
    v1.write_bytes(b"\x00" * 4096 + b"cdsaencr")            # v1 encrypted images carry the marker at the end
    v2 = tmp_path / "new.dmg"
    v2.write_bytes(b"encrcdsa" + b"\x00" * 4096)
    tiny = tmp_path / "tiny.dmg"
    tiny.write_bytes(b"abc")
    assert tu.dmg_header_encrypted(str(v1)) and tu.dmg_header_encrypted(str(v2))
    assert not tu.dmg_header_encrypted(str(tiny))
    ran = []
    monkeypatch.setattr(tu, "_run", lambda cmd, timeout, input=None: ran.append(cmd) or (_ for _ in ()).throw(AssertionError))
    assert tu.hdiutil_info(str(v1), 5.0) == {"encrypted": True} and ran == []     # no hdiutil at all
    # isencrypted could not open the image (damaged / held by another process): no imageinfo, no error
    monkeypatch.setattr(tu, "hdiutil_isencrypted", lambda path, timeout, busy_wait=None: None)
    assert tu.hdiutil_info(str(tiny), 5.0) == {} and ran == []
    info = extractors.DetectInfo(kind="archive", mime="application/x-apple-diskimage", ext="dmg", lang=None,
                                 encoding=None, size=3)
    ex = extractors.extract(str(tiny), info, Limits.from_constants())
    assert not ex.error and ex.meta_text == ""


def test_busy_disk_image_is_tried_again(corpus, tmp_path):
    """hdiutil refuses an image another process holds ("Resource temporarily unavailable"): it is asked again until the
    lock goes away, for a bounded time, instead of losing the format (or guessing) at the first refusal."""
    import fcntl
    import shutil
    import threading
    import time
    from sift.formats import textutil as tu
    root, samples = corpus
    if "disk.dmg" not in samples:
        pytest.skip("hdiutil could not create an image here")
    p = tmp_path / "busy.dmg"
    shutil.copy(root / "disk.dmg", p)
    with open(p, "r+b") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        t0 = time.monotonic()
        assert tu.hdiutil_isencrypted(str(p), 10.0, busy_wait=0.3) is None       # still held: gives up, bounded
        assert time.monotonic() - t0 < 5.0
        release = threading.Timer(0.6, lambda: fcntl.flock(fh, fcntl.LOCK_UN))
        release.start()
        try:
            assert tu.hdiutil_isencrypted(str(p), 10.0) is False
        finally:
            release.join()
    assert tu.hdiutil_info(str(p), 10.0)["format"] == "UDZO"


def test_only_a_busy_disk_image_is_tried_again(monkeypatch, tmp_path):
    import subprocess
    from sift.formats import textutil as tu
    p = tmp_path / "x.dmg"
    p.write_bytes(b"x" * 64)
    ran = []

    def fake(stderr):
        def run(cmd, timeout, input=None):
            ran.append(cmd[1])
            return subprocess.CompletedProcess(cmd, 1, b"", stderr)
        return run
    monkeypatch.setattr(tu, "_run", fake(b"hdiutil: isencrypted failed - image not recognized\n"))
    assert tu.hdiutil_isencrypted(str(p), 5.0) is None and ran == ["isencrypted"]
    ran.clear()
    monkeypatch.setattr(tu, "_run", fake(b"hdiutil: isencrypted failed - Resource temporarily unavailable\n"))
    assert tu.hdiutil_isencrypted(str(p), 5.0, busy_wait=0.5) is None and 2 <= len(ran) <= 5
