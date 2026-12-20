"""End-to-end check of the spike modules over ./samples (and ./samples_code).
  1. detect(): expected kind for every sample                       -> accuracy
  2. extract(): planted needle / expected facts are found            -> pass/fail per file
  3. timings: CPU ms (self + children, min of 3) and wall ms          (machine was heavily loaded; CPU is the fair number)
  4. robustness: truncated + bit-flipped copies of every sample through the ExtractWorker (no exception, no hang)
Run:  .venv/bin/python run_all.py            (add --fuzz for step 4)
"""
import os, random, shutil, sys, time
from pathlib import Path
HERE = Path(__file__).parent
sys.path.insert(0, str(HERE / "experiments"))
from bench import bench, calibration
import sift_detect, sift_extract

S = HERE / "samples"
N = "zebracorn"
T = lambda r: N in r["text"]                                   # needle in body text
M = lambda r: N in str(r["meta"]).lower() or N in r["text"].lower()   # needle in metadata
# file -> (expected kind, check(result) -> bool, description of the check)
EXPECT = {
    "notes.txt": ("text", T, "text"), "notes.md": ("text", lambda r: T(r) and r["title"] == "Trip plan", "text+title"),
    "no_extension_text": ("text", T, "text"), "server.log": ("text", T, "text"), "empty.txt": ("text", lambda r: r["text"] == "" and not r["error"], "empty ok"),
    "enc_utf8_bom.txt": ("text", lambda r: "北京市" in r["text"] and "Привет" in r["text"] and not r["text"].startswith("\ufeff"), "decoded, BOM stripped"),
    "enc_utf16le_bom.txt": ("text", lambda r: "北京市" in r["text"], "decoded"), "enc_utf16be_nobom.txt": ("text", T, "decoded"),
    "enc_latin1.txt": ("text", lambda r: "naïve café, señor" in r["text"], "decoded"), "enc_cp1252.txt": ("text", lambda r: "“Smart quotes” — and the € sign" in r["text"], "decoded"),
    "enc_shiftjis.txt": ("text", lambda r: "日本語" in r["text"], "decoded"), "enc_gb18030.txt": ("text", lambda r: "中文文本" in r["text"], "decoded"),
    "enc_koi8r.txt": ("text", lambda r: "русский" in r["text"], "decoded"), "enc_macroman.txt": ("text", lambda r: "Résumé für Zoë — naïve café" in r["text"], "decoded"),
    "binary_blob.dat": ("data", lambda r: r["text"] == "" and not r["error"], "binary skipped"),
    "people.csv": ("spreadsheet", lambda r: T(r) and r["meta"]["columns"] == ["name", "city", "note"], "text+columns"), "people.tsv": ("spreadsheet", T, "text"),
    "config.json": ("data", T, "text"), "config.yaml": ("data", T, "text"), "pyproject.toml": ("data", T, "text"), "settings.ini": ("data", T, "text"),
    "feed.xml": ("data", lambda r: T(r) and "<" not in r["text"], "text, tags stripped"), "Info.plist": ("data", T, "text"), "binary.plist": ("data", T, "plistlib"),
    "page.html": ("document", lambda r: T(r) and r["title"] == "Lighthouse status page" and "SHOULD_NOT_APPEAR" not in r["text"] and "Café" in r["text"], "text+title, no script"),
    "analysis.ipynb": ("code", lambda r: T(r) and "iVBOR" not in r["text"] and "rows: 1200" in r["text"], "cells+outputs, no base64"),
    "contact.vcf": ("data", M, "text"), "meeting.ics": ("data", T, "text"), "drawing.svg": ("image", lambda r: T(r) and r["title"] == "Org chart", "svg text+title"),
    "app.sqlite": ("data", lambda r: "invoices" in r["text"] and "customer" in r["text"], "schema"),
    "message.eml": ("email", lambda r: T(r) and "quote-4471.pdf" in r["text"] and r["title"].startswith("Kitchen quote"), "body+subject+attachment names"),
    "archive.mbox": ("email", lambda r: T(r) and r["meta"]["messages_indexed"] == 25, "25 messages"),
    "memo.docx": ("document", lambda r: T(r) and "tablecellword" in r["text"] and "headerword" in r["text"] and r["title"] == "Lighthouse budget memo", "body+table+header+title"),
    "legacy.textutil.docx": ("document", T, "text"), "budget.xlsx": ("spreadsheet", lambda r: T(r) and "Budget2026" in r["text"] and "Acme Tiles" in r["text"], "strings+sheet names"),
    "roadmap.pptx": ("presentation", lambda r: T(r) and "speakernoteword 9" in r["text"] and r["meta"]["slides"] == 10, "slides+notes"),
    "legacy.doc": ("document", T, "text"), "legacy.rtf": ("document", T, "text"), "legacy.rtfd": ("document", T, "text"), "legacy.odt": ("document", T, "text"),
    "legacy.xml.wordml": ("document", T, "text"), "legacy.webarchive": ("document", T, "text"), "legacy.xls": ("spreadsheet", lambda r: T(r) and "Legacy2003" in r["text"], "strings+sheet"),
    "iwork.pages": ("document", lambda r: "Lorem ipsum" in r["text"] and len(r["text"]) > 1500, "body text"), "iwork.key": ("presentation", lambda r: "Presentation Title" in r["text"], "slide text"),
    "iwork_template.numbers": ("spreadsheet", lambda r: "Invoice" in r["text"], "cells"), "generated.numbers": ("spreadsheet", T, "cells"),
    "report.pdf": ("pdf", lambda r: T(r) and "pagemarker5" in r["text"] and r["title"] == "Lighthouse annual report" and not r["needs_ocr"], "text+title"),
    "report_300p.pdf": ("pdf", lambda r: "pagemarker300" in r["text"] and r["meta"]["pages"] == 300, "300 pages"),
    "real_apple_acknowledgments.pdf": ("pdf", lambda r: len(r["text"].split()) > 3500 and not r["needs_ocr"], ">3500 words"), "cups_text.pdf": ("pdf", T, "text"),
    "scanned.pdf": ("pdf", lambda r: r["needs_ocr"] and r["ocr_pages"] == [0, 1, 2] and r["meta"]["scanned"], "needs_ocr all pages"),
    "mixed.pdf": ("pdf", lambda r: T(r) and r["needs_ocr"] and r["ocr_pages"] == [1], "text + ocr page 2"), "sips_image_only.pdf": ("pdf", lambda r: r["needs_ocr"], "needs_ocr"),
    "encrypted.pdf": ("pdf", lambda r: r["error"] == "encrypted", "reports encrypted"), "corrupt.pdf": ("pdf", lambda r: bool(r["error"]), "error reported, no crash"),
    "fake_pdf_is_text.pdf": ("text", T, "detected as text"), "book.epub": ("ebook", lambda r: T(r) and "Chapter 12" in r["text"] and r["title"] == "The Lighthouse Keeper", "chapters+title"),
    "photo_exif.jpg": ("image", lambda r: r["needs_ocr"] and r["meta"]["camera_model"] == "X-T5" and abs(r["meta"]["gps"]["lat"] - 38.7072) < 1e-3 and r["meta"]["taken_at"].startswith("2026-05-04"), "exif date/camera/gps"),
    "photo_exif.heic": ("image", lambda r: r["meta"]["camera_model"] == "X-T5" and abs(r["meta"]["gps"]["lon"] + 9.1355) < 1e-3, "heic exif+gps"),
    "photo_sips.heic": ("image", lambda r: r["meta"]["camera_model"] == "X-T5" and "gps" in r["meta"], "heic exif+gps"),
    "photo.tiff": ("image", lambda r: r["meta"]["camera_make"] == "FUJIFILM", "exif"), "lying_extension.png": ("image", lambda r: r["mime"] == "image/jpeg" and r["meta"]["format"] == "JPEG", "magic beats ext"),
    "no_extension_png": ("image", lambda r: r["meta"]["format"] == "PNG", "magic"),
    **{f: ("image", lambda r: r["needs_ocr"] and r["meta"]["width"] > 0, "size") for f in ("photo.png", "photo.webp", "photo.gif", "photo.bmp", "photo.avif", "icon.ico", "big_24mp.jpg", "photo_24mp_realistic.jpg")},
    **{f: ("audio", lambda r: r["needs_transcription"] and M(r) and r["title"] == "Budget voice memo" and abs(r["meta"]["duration_s"] - 3.75) < 0.2, "tags+duration") for f in ("memo.mp3", "memo.m4a", "memo.flac", "memo.ogg", "memo.opus", "memo.wav")},
    "memo_with_cover.mp3": ("audio", lambda r: r["meta"]["has_cover"], "cover art flag"), "speech.aiff": ("audio", lambda r: r["needs_transcription"] and r["meta"]["duration_s"] > 3, "duration"),
    **{f: ("video", lambda r: r["needs_transcription"] and r["needs_ocr"] and M(r) and r["meta"]["width"] == 640, "tags+streams") for f in ("clip.mp4", "clip.mov", "clip.mkv", "clip.webm")},
    "clip_with_subs.mkv": ("video", lambda r: "subtitleneedle" in r["text"] and not r["needs_transcription"], "embedded subtitles"),
    "silent.mp4": ("video", lambda r: not r["needs_transcription"] and r["needs_ocr"], "no audio -> no transcription"),
    "video_transport_stream.ts": ("video", lambda r: r["meta"]["has_video"] and r["language"] is None, ".ts is video not TypeScript"),
    "bundle.zip": ("archive", lambda r: N + "_contract_final.txt" in r["text"] and "ünïcødé name.txt" in r["text"], "member names"),
    "library.jar": ("archive", lambda r: "src/main.py" in r["text"], "member names"), "bundle.tar": ("archive", T, "member names"), "bundle.tar.gz": ("archive", T, "member names"),
    "bundle.tar.xz": ("archive", T, "member names"), "bundle.7z": ("archive", T, "member names"), "encrypted.7z": ("archive", lambda r: "encrypted" in (r["error"] or ""), "reports encrypted"),
    "many_members.zip": ("archive", lambda r: r["meta"]["members"] == 20000, "20k members"), "many_members.tar.gz": ("archive", lambda r: r["meta"]["members"] == 20000, "20k members"),
    "bomb.zip": ("archive", lambda r: r["meta"]["uncompressed_bytes"] == 1 << 30 and r["text"] == "zeros.bin", "listed, not inflated"),
    "single.txt.gz": ("archive", T, "inner text"), "single.txt.bz2": ("archive", T, "inner text"), "disk.dmg": ("archive", lambda r: r["meta"].get("format") == "UDZO", "imageinfo"),
    "font.ttf": ("font", lambda r: r["title"] == "Arial" and "Monotype" in r["text"], "name table"), "macho_binary": ("app", lambda r: not r["error"] and r["text"] == "", "skipped"),
}

def main():
    print(calibration())
    files = sorted(p for p in S.iterdir() if not p.name.startswith("_"))
    kind_ok = check_ok = 0; rows = []; missing = [p.name for p in files if p.name not in EXPECT]
    tot_cpu = 0
    for p in files:
        if p.name not in EXPECT: continue
        want_kind, check, desc = EXPECT[p.name]
        n = 1 if p.name in ("corrupt.pdf", "report_300p.pdf", "many_members.zip", "many_members.tar.gz") else 3
        dc, dw, det = bench(lambda: sift_detect.detect(str(p)), n)
        ec, ew, r = bench(lambda: sift_extract.extract(str(p), det), n)
        k = det.kind == want_kind
        try: c = bool(check(r))
        except Exception as e: c = False; desc += f" [check raised {type(e).__name__}: {e}]"
        kind_ok += k; check_ok += c; tot_cpu += dc + ec
        rows.append((p.name, det.kind, "ok" if k else f"WANT {want_kind}", r["method"], "PASS" if c else "FAIL", desc, dc, ec, ew, len(r["text"])))
    print(f"\n{'file':30} {'kind':12} {'':4} {'extract method':34} {'check':5} {'detect cpu':>10} {'extract cpu':>11} {'wall':>8} {'chars':>7}  what was checked")
    for name, kind, k, method, c, desc, dc, ec, ew, chars in rows:
        print(f"{name:30} {kind:12} {k:4} {str(method)[:34]:34} {c:5} {dc:8.2f}ms {ec:9.1f}ms {ew:6.0f}ms {chars:7}  {desc}")
    n = len(rows)
    print(f"\nDETECT kind correct: {kind_ok}/{n}    EXTRACT checks passed: {check_ok}/{n}    total CPU for all {n} samples: {tot_cpu:.0f} ms")
    if missing: print("samples without an expectation:", missing)
    fails = [r[0] for r in rows if r[4] != "PASS" or r[2] != "ok"]
    if fails: print("FAILURES:", fails)

    # code corpus through the same pipeline: kind/language + symbols
    from code_corpus import write_corpus
    items = write_corpus(HERE / "samples_code")
    ok = 0; bad = []
    for p, lang, syms in items:
        d = sift_detect.detect(str(p))
        if d.language == lang or (lang is None and d.language in (None, "Text")): ok += 1
        else: bad.append((p.name, lang, d.language))
    print(f"\ncode corpus via detect(): language correct {ok}/{len(items)}", bad if bad else "")
    kinds = {}
    for p, lang, _ in items:
        kinds.setdefault(sift_detect.detect(str(p)).kind, []).append(p.name)
    print("   kinds:", {k: len(v) for k, v in kinds.items()})

def fuzz():
    """Truncated and corrupted variants of every sample, extracted through the worker with a 20 s timeout."""
    import sift_worker
    random.seed(11)
    fz = HERE / "out" / "fuzz"; shutil.rmtree(fz, ignore_errors=True); fz.mkdir(parents=True)
    variants = []
    for p in sorted(S.iterdir()):
        if p.is_dir() or p.name.startswith("_") or p.stat().st_size > 3_000_000 or p.stat().st_size == 0: continue
        b = p.read_bytes()
        (fz / f"trunc50_{p.name}").write_bytes(b[: len(b) // 2])
        (fz / f"trunc_tail_{p.name}").write_bytes(b[: max(1, len(b) - 37)])
        ba = bytearray(b)
        for _ in range(max(3, len(ba) // 200)):
            ba[random.randrange(len(ba))] = random.randrange(256)
        (fz / f"flip_{p.name}").write_bytes(bytes(ba))
        (fz / f"headonly_{p.name}").write_bytes(b[:64])
        variants += [f"trunc50_{p.name}", f"trunc_tail_{p.name}", f"flip_{p.name}", f"headonly_{p.name}"]
    w = sift_worker.ExtractWorker(timeout=20)
    stats = {"ok": 0, "error_reported": 0, "timeout": 0, "crash": 0}; slow = []; t0 = time.perf_counter()
    for v in variants:
        t = time.perf_counter(); r = w.extract(str(fz / v)); dt = time.perf_counter() - t
        e = r.get("error") or ""
        if e.startswith("timeout after"): stats["timeout"] += 1; slow.append((v, "TIMEOUT"))
        elif e.startswith("worker crashed"): stats["crash"] += 1; slow.append((v, e))
        elif e: stats["error_reported"] += 1
        else: stats["ok"] += 1
        if dt > 5 and not e.startswith("timeout"): slow.append((v, f"{dt:.1f}s"))
    w.close()
    print(f"\nFUZZ: {len(variants)} damaged files in {time.perf_counter()-t0:.0f} s wall -> {stats}; worker respawns={w.respawns}")
    print("   slow/timeout/crash:", slow if slow else "none")
    shutil.rmtree(fz, ignore_errors=True)

if __name__ == "__main__":
    main()
    if "--fuzz" in sys.argv: fuzz()
