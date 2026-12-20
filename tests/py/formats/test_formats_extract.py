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
        for r in (m, t):
            if r is not None:
                r.validate()
    assert not problems, problems


def test_canary_documents(fixtures_tree):
    """The fixture tree's canary documents (§14.3): each extractor's text contains its canary sentence."""
    root, manifest = fixtures_tree
    checked = 0
    for e in manifest["entries"]:
        if not e["file"].startswith("docs/") or e["expect"].get("reasonKind") not in ("text", "page"):
            continue
        m, t, _ = run_stages(root / e["file"])
        cols = columns(m, t)
        text = " ".join(cols.values()).lower()
        assert all(w in text for w in e["query"].lower().split()), (e["file"], e["query"])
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
                                      ("drm.epub", "E_ENCRYPTED")])
def test_error_codes(corpus, rel, code):
    root, _ = corpus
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
