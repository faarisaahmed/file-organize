# Spike "formats" - findings

Scope: type detection, text + metadata extraction, language recognition, code symbols, thumbnails.
Everything below was run on the target Mac (macOS 13.5.2, M1, 8 cores, 16 GB) against 102 generated sample
files (`samples/`), 110 hand-written code files in 85 languages (`samples_code/`) and ~1,700 real files already
on the machine (SDK headers, Perl, TypeScript, PATH scripts, pip packages) used as held-out checks.

**Read this first - how to interpret the numbers**

- The machine was under heavy load from parallel work the whole time (loadavg 13-25 on 8 cores; wall time was
  2-12x CPU time). All timings are therefore **CPU ms (this process + child processes), min of 3**, which is what
  wall time would roughly be on an idle machine for single-threaded work. Wall numbers are in the raw logs.
- The sample corpus and the code were written together, so "102/102" and "110/110" are **in-sample**
  (they prove the pipeline works end to end, not that it generalises). The held-out numbers are called out separately.

## 1. Decisions (TL;DR)

| Area | Use | Why (measured) |
|---|---|---|
| Magic bytes | `filetype` 1.2.0 + 54 own signatures + ZIP/OLE container sniff | 0.03 ms/file; answered 63/101 samples, 0 wrong. `puremagic` answered 79/101 with 14 wrong (9 zip-family files called docx, .doc/.xls -> .wb3, a HEIC -> video/mp4, Mach-O -> application/java) at 0.49 ms/file. `python-magic` cannot import (no libmagic). |
| Text vs binary + encoding | BOM -> NUL check -> strict UTF-8 -> control-byte ratio -> `chardet` 7.7.0 + tiny re-rank | 10/10 planted + 22/22 extra code-page cases. Raw chardet 8/10 + 22/22, charset-normalizer 7/10 + 17/22. |
| PDF | `pypdfium2` 5.15.2 (text + rendering), `pypdf` fallback | Fastest (262 ms CPU / 300 pages vs pymupdf 683, pypdf 778, pdfminer 9,999), BSD/Apache, 8 MB. pymupdf is AGPL + 57 MB. |
| docx / xlsx / pptx / odt / epub | stdlib `zipfile` + regex over the XML | 5-20x less CPU than python-docx / openpyxl / python-pptx and finds more (headers, footnotes, notes). Zero dependencies. |
| .doc / .rtf / .rtfd / .webarchive / WordML | `/usr/bin/textutil` (whitelist only!) | Works, 30-90 ms CPU per file. Returns garbage with exit 0 for types it does not know. |
| iWork (.pages/.numbers/.key) | own 200-line IWA reader (`sift_iwork.py`, needs `cramjam`) | 4-9 ms; 2072 chars vs 2191 from Apple's own importer on the same file. numbers-parser failed on a template and is 3.5x slower. |
| HTML | `selectolax` 1.0.2 (lexbor) | 67 ms CPU for 2.3 MB vs 1,116 ms stdlib html.parser, 3,017 ms bs4+lxml. |
| Archives | `zipfile` for zip-family, `/usr/bin/bsdtar -tf` for everything else | bsdtar lists tar.*/7z/rar/iso/cpio/xar; 100 ms vs 945 ms (python tarfile) for 20k members. Nothing is ever unpacked. |
| Image metadata | Pillow 12.3.0 + pillow-heif 1.8.1 | EXIF date/camera/lens/GPS from JPEG, TIFF, HEIC (both a libheif-encoded and an Apple `sips`-encoded file) in 0.1-1 ms. |
| Audio tags | `mutagen` 1.48.1 (works) - but it is **GPL-2.0+**; `tinytag` 2.3.4 (MIT) passed the same 8 files | See 5. |
| Video metadata | `ffprobe` JSON | ~75 ms CPU per file; gives has_audio (-> needs_transcription), subtitle streams, GPS, creation time. |
| Language recognition | curated linguist-style map + shebang + content heuristics (`sift_langs.py`), pygments only for the long tail | 110/110 in-sample, **1361/1374 = 99.1% held-out**; pygments best mode 86/110, `guess_lexer` 25/110. |
| Code symbols | per-language regex families (`sift_symbols.py`) | 121/121 in-sample; held-out vs Python `ast` on 300 real files: 100% recall, 99.85% precision, 5-20 MB/s. pygments tokens: 64/121, 0.4 MB/s. |
| Thumbnails | Pillow (images), pypdfium2 (PDF), ffmpeg (video), embedded previews, then **QLThumbnailGenerator via PyObjC** | `qlmanage -t` hangs forever on unsupported types. The in-process API fails in ~5 ms instead. |
| Universal fallback | `mdimport -t -d3 FILE` (runs the Spotlight importer on demand, does not touch the index) | Text for docx/pptx/doc/rtf/odt/pdf/pages/html/eml, EXIF for images. `mdls` is useless outside indexed locations. |
| Isolation | long-lived child process with hard timeout (`sift_worker.py`) | Survives hang + segfault; 37-59 us parent CPU per call; 388 damaged files -> 0 crashes, 0 timeouts. |

## 2. Environment facts that will bite

- **`python3` on PATH is 3.11.7, not 3.10.13**, and that 3.11.7 build has a broken `hashlib` (no blake2; pip prints
  tracebacks). 3.10.13 is healthy (sqlite 3.39.5 with FTS5, OpenSSL 3.6.5). Create the venv explicitly with
  `~/.pyenv/versions/3.10.13/bin/python3 -m venv .venv`. The spike venv is 3.10.13.
- This Homebrew ffmpeg 8.1.2 has **no `drawtext` filter and no `libvorbis` encoder**. Burn text in with a PIL overlay PNG.
- `/usr/bin/bsdtar`, `textutil`, `mdimport`, `plutil`, `hdiutil`, `sips`, `qlmanage` are all present (they ship with macOS).
  `7z` exists only because of Homebrew - not relied on.
- Pages / Numbers / Keynote 14.1 are installed (iWork.mdimporter and iWork Quick Look generator work).
- `selectolax` >= 1.0: `from selectolax.parser import HTMLParser` raises ImportError. Use `from selectolax.lexbor import LexborHTMLParser`.

## 3. Packages

Recommended set (`requirements-recommended.txt`). Verified: fresh venv on 3.10.13, wheels only (no compiler, no brew),
20 s install, 120 MB, then `run_all.py` passed 102/102 detect + 102/102 extract + 110/110 languages in that venv.

```
filetype==1.2.0            chardet==7.7.0             charset-normalizer==3.5.3
pypdfium2==5.15.2          pypdf==7.4.2               pillow==12.3.0
pillow_heif==1.8.1         mutagen==1.48.1            selectolax==1.0.2
olefile==0.47              xlrd==2.0.2                striprtf==0.0.35
cramjam==2.11.0            Pygments==2.21.0
pyobjc-core==12.2.2        pyobjc-framework-Cocoa==12.2.2
pyobjc-framework-Quartz==12.2.2   pyobjc-framework-QuickLookThumbnailing==12.2.2
```

Licence notes: `mutagen` is GPL-2.0-or-later (fine for personal use, a problem if the app is ever distributed closed;
`tinytag==2.3.4`, MIT, is the tested replacement). The pillow-heif wheel bundles libheif + libde265 (LGPL) and
libx265 (GPL, encoder only - we only decode). chardet 7.7.0 declares 0BSD. Everything else is MIT/BSD/Apache.

Installed, tested and **rejected** (all installed cleanly; full list in `requirements-spike-all.txt`):
`pymupdf==1.28.2` (AGPL, 57 MB), `pdfminer.six==20260107` (38x slower), `python-docx==1.2.0`, `openpyxl==3.1.5`,
`python-pptx==1.0.2`, `EbookLib==0.21`, `beautifulsoup4==4.15.0`+`lxml==6.2.1` (slow), `puremagic==1.30` (wrong),
`python-magic==0.4.27` (needs libmagic), `numbers-parser==4.22.2` (brittle, heavy deps), `odfpy==1.4.1`,
`py7zr==1.1.4` (bsdtar covers it; kept only as optional fallback), `extract-msg==0.59.0`, `rarfile==4.5` (needs unrar).

## 4. Detection - `sift_detect.py`

`detect(path) -> Detected(kind, mime, ext, language, lang_type, is_text, encoding, container, subtype, ext_mismatch, ...)`

Kinds: `document spreadsheet presentation pdf image video audio code text data archive ebook email font design app folder other`.
406 extensions mapped, 45 macOS bundle types (a `.app` / `.rtfd` / directory-style `.pages` is ONE item - do not descend).

Order of evidence: directory/bundle -> magic -> container (zip central directory / OLE streams) -> text sniff +
content signatures (mail, mbox, vCard, iCal, RTF, SVG, HTML, XML, plist, WordML) -> language -> extension.
Magic beats the extension; `ext_mismatch=True` is set when they disagree.

Measured:
- In-sample: 102/102 kinds. Plus 36/36 synthetic routing cases (`experiments/exp_detect_synthetic.py`): JPEG named `.png`,
  docx named `.zip`, xlsx named `.docx`, epub named `.zip`, mp3 named `.txt`, text named `.jpg`, extension-less docx/pages/eml/html,
  `.ts` video vs `.ts` TypeScript, Mach-O fat binary vs Java class (same CAFEBABE magic), PSD/parquet/wasm/woff2 headers.
- Cost: 0.34 ms CPU per file averaged over the samples without the 20,000-member zip (1.75 ms with it). A zip costs one
  central-directory read (140 ms for that zip, and the extractor reads it again - cache the name list if that matters).
- Encoding: UTF-8/UTF-16 (with and without BOM), latin-1, cp1252, mac_roman, shift_jis, gb18030, koi8-r all decode correctly.

Pitfalls found:
- Both charset detectors confuse Western code pages on short files: cp1252, latin-1 and mac_roman samples came back as
  cp1250 (charset-normalizer, all three) or cp1250 / MacLatin2 (chardet, two of three), which silently swaps accented letters. `sniff_text` re-ranks cp1252 / detected / mac_roman / cp1250 with a small plausibility score
  and prefers `PREFERRED_LEGACY_ENCODING` (cp1252) on ties. Make that a setting for Central-European users.
- `mimetypes` says `.ts` is `video/mp2t`; real MPEG-TS is recognised by its 0x47 sync bytes, text `.ts` is TypeScript or Qt XML.
- `filetype` misses AIFF, Mach-O, binary plist, dmg ("koly" trailer in the last 512 bytes) - covered by the extra table.
- `/usr/bin/file` prints 3 lines for a universal binary (breaks batch parsing), says `application/zlib` for a dmg and
  `application/octet-stream` for BOM-less UTF-16. Not used.
- An extension-less Numbers file is reported as `document` (Pages and Numbers share member names; Keynote is distinguishable).
- Design decision to confirm: `.html` is kind `document` (language stays `HTML`), `.csv/.tsv` are `spreadsheet`,
  json/yaml/toml/xml/ini are `data`, markdown/rst/txt/log are `text`, `.svg` is `image`, `.ipynb` and `.sql` are `code`.

## 5. Extraction - `sift_extract.py`

`extract(path, det=None, limits=Limits()) -> {text, title, meta, needs_ocr, ocr_pages, needs_transcription, symbols, method, truncated, error, warnings, kind, mime, language, extractor}` - never raises.

Coverage (every row marked "tested" passed an assertion in `run_all.py` on a real file of that type):

| Kind | Extensions / types | Detection | Text / metadata method | CPU per file | Thumbnail | Status |
|---|---|---|---|---|---|---|
| text | txt md rst log, any unknown text, odd encodings | text sniff | decode (chardet re-rank); md title = first heading | 0.1 ms | none (UI shows snippet) | tested |
| code | 173 languages, Dockerfile/Makefile/dotfiles, shebang scripts | sift_langs | decode + regex symbols | 0.1 ms | none | tested |
| code | ipynb | text + ext | cell sources + text outputs, base64 dropped | 0.3 ms | none | tested |
| data | json jsonl yaml toml ini env properties | text sniff + lang | decode (raw text is indexed) | 0.1 ms | none | tested |
| data | xml plist(xml) rss | content signature | tags stripped, attribute values kept | 0.1 ms | none | tested |
| data | binary plist | magic | plistlib, strings flattened | 0.1 ms | none | tested |
| data | sqlite / db | magic | schema only, opened `mode=ro&immutable=1` | 0.2 ms | none | tested |
| data | vcf ics | content signature | decode | 0.1 ms | Quick Look (ics) | tested |
| data | parquet npy hdf5 avro arrow | magic | none (kind only) | - | none | detection only |
| spreadsheet | csv tsv | lang | decode + header columns in meta | 0.1 ms | Quick Look | tested |
| spreadsheet | xlsx xlsm | zip container | sheet names + shared/inline strings (numbers skipped) | 6.5 ms / 2000 rows | Quick Look | tested |
| spreadsheet | xls | OLE streams | xlrd, text cells | 4.5 ms | Quick Look | tested |
| spreadsheet | ods | zip mimetype | content.xml regex | ~0.3 ms | Quick Look | same code path as odt, no ods sample |
| spreadsheet | numbers | zip container | sift_iwork (IWA) | 6-9 ms | embedded preview.jpg | tested |
| document | docx docm | zip container | word/document + headers/footers/footnotes/comments | 1.3 ms | Quick Look | tested |
| document | doc, rtf, rtfd, webarchive, Word 2003 XML | OLE / magic / bundle / signature | textutil (rtf fallback striprtf 0.5 ms) | 30-90 ms | Quick Look | tested |
| document | odt | zip mimetype | content.xml + meta.xml regex | 0.3 ms | Quick Look | tested |
| document | pages | zip container | sift_iwork (IWA) | 4 ms | embedded preview.jpg | tested (Apple template) |
| document | html htm xhtml | content signature | selectolax, title, meta description | 0.1 ms | Quick Look | tested |
| document | ps eps, wpd, pub, hwp | magic / ext | mdimport fallback | ~30 ms + mdworker | Quick Look | untested |
| presentation | pptx | zip container | slides in order + speaker notes | 3.8 ms | Quick Look failed here -> embedded (stale) | tested |
| presentation | key | zip container | sift_iwork (IWA) | 8 ms | embedded preview.jpg | tested (Apple template) |
| presentation | ppt | OLE streams | mdimport fallback (Office.mdimporter) | - | Quick Look | untested, no sample |
| presentation | odp | zip mimetype | content.xml regex | - | Quick Look | no sample |
| pdf | pdf, ai (PDF-compatible) | magic | pypdfium2 per page; `ocr_pages` = pages with < 16 non-space chars | 2.8 ms / 5 p, 262 ms / 300 p | pypdfium2 page 1 (17-76 ms) | tested incl. scanned, mixed, encrypted, corrupt |
| ebook | epub | zip mimetype | OPF metadata + spine order + selectolax | 9 ms / 12 chapters | cover from OPF | tested |
| ebook | mobi azw djvu fb2 cbz | magic / ext | mdimport fallback; cbz = zip listing | - | Quick Look | untested |
| email | eml, extension-less RFC 822 | content signature | stdlib email: headers, body, attachment names | 6 ms | none | tested |
| email | mbox | content signature | stdlib mailbox, capped at 2,000 messages | 62 ms / 25 msgs | none | tested |
| email | msg | OLE streams | olefile property streams | - | none | **untested**, no sample |
| image | jpg png gif bmp tiff webp ico heic heif avif | magic | Pillow + pillow-heif: size, EXIF date/camera/lens/exposure/ISO, GPS, XMP/IPTC keywords; `needs_ocr=True` | 0.1-1 ms (PNG 9 ms) | Pillow -> WebP (23-73 ms; 24 MP worst case 255 ms) | tested |
| image | svg svgz | content signature | XML text nodes + title; no OCR needed | 0.1 ms | Quick Look | tested |
| image | camera RAW (cr2 nef arw dng raf ...) | TIFF magic + ext | Pillow, else mdimport (Image.mdimporter) | - | Quick Look | untested, no sample |
| audio | mp3 m4a flac ogg opus wav aiff | magic | mutagen: tags, duration, cover flag; `needs_transcription=True` | 0.3-1.5 ms (wav/aiff 65-80 ms via ffprobe) | embedded cover art, else none | tested |
| video | mp4 mov mkv webm ts | magic | ffprobe: duration, codecs, size, fps, creation time, GPS, has_audio, subtitle streams; embedded subtitle text is indexed | 60-90 ms | ffmpeg frame (115-125 ms) | tested |
| archive | zip jar whl apk ipa | zip container | member names + sizes from the central directory | 0.1 ms; 120 ms / 20k members | none | tested |
| archive | tar tar.gz tar.xz 7z (also rar iso cpio xar cab) | magic | `bsdtar -tf`, streamed, capped at 20,000 members | 5-8 ms; 100 ms / 20k members | none | tested for tar*/7z; rar/iso/xar untested |
| archive | gz bz2 xz of a single file | magic | inflate at most 4 MB, index if it is text | 0.1-0.4 ms | none | tested |
| archive | dmg | "koly" trailer | `hdiutil imageinfo` only, never mounted | 30 ms | none | tested |
| font | ttf otf ttc | magic | sfnt `name` table (family, style, designer, copyright) | 0.2 ms | Quick Look | tested (ttf) |
| design | psd sketch fig xd indd blend dwg | magic / zip members | none, or mdimport fallback | - | Quick Look | detection only |
| app | Mach-O, ELF, exe, class, wasm | magic | none | - | none | tested (skipped cleanly) |
| app | .app and other bundles | directory + ext | Info.plist name / identifier / version | <1 ms | (icon via Quick Look, not tested) | tested (synthetic bundle) |
| anything else | - | - | `mdimport -t -d3` when a document-like file yielded no text | ~30 ms CPU, 50-150 ms wall warm, up to 2.5 s cold | Quick Look | fallback tested on docx/pdf/pages/pptx |

Whole corpus: 102 samples in about 2.1 s CPU total (21 ms/file average; ffprobe, textutil, the 300-page PDF and the two
20k-member archives account for most of it). End-to-end demo (`demo_index.py`): 212 files into SQLite FTS5 through the
isolated worker, 67 files matched the planted word, searches by body text, EXIF camera, email subject, subtitle text,
code content and `kind:` / `lang:` filters all returned the right files.

Scanned PDFs: `needs_ocr` and `ocr_pages` were exact on a fully scanned PDF (3/3 pages), a mixed PDF (page 2 only) and a
`sips`-made image-only PDF. `rasterize_pdf_page()` renders an A4 scan in 82-92 ms CPU at 150-300 dpi (pymupdf: 48-85 ms).
For pages that are one full-page image, pulling the embedded JPEG out directly is cheaper still (pypdf `page.images`: 3 images in 2.7 ms).

Pitfalls found:
- **textutil must be whitelisted.** With exit code 0 it returned the raw file bytes for `.pdf` and `.xls` and an empty
  string for `.pptx`, `.xlsx`, `.epub`. It also took 1.2 s wall on a tiny HTML file (WebKit). Only use it for doc/rtf/rtfd/webarchive/wordml.
- **`mdls` only works where Spotlight has already indexed.** In the scratch directory it returned 15 file-system
  attributes and nothing else. `mdimport -t -d3` runs the importer on demand and prints an OpenStep plist
  (convert with `plutil -convert xml1 -o - -`, then `plistlib`). It gave no text for xlsx (19 chars), Numbers or Keynote.
- pypdfium2 output looks "shorter" than pypdf on some PDFs (804 vs 5,021 chars) - same 124 words, the others pad with spaces.
- PDFium is not thread-safe: one PDF at a time per process (the worker model gives this for free).
- pypdfium2 refuses corrupt files outright (pymupdf salvaged 1 of 5 pages from the same file). Accepted trade-off.
- mutagen does not read WAV RIFF INFO tags and hides ID3 comments written as `TXXX:comment` (what ffmpeg writes);
  `sift_media.audio_meta` handles both, at the cost of an ffprobe call for tag-less WAV/AIFF. tinytag read the WAV tags
  directly in 0.07 ms but missed the mp3 `TXXX:comment`.
- xlsx written by openpyxl has no `sharedStrings.xml` (inline strings) - both paths are handled.
- python `tarfile` needs 945 ms CPU to list 20k members; `html.parser` 1.1 s for 2.3 MB. Both replaced.
- A notebook is mostly base64: the 20 KB sample yields 127 chars of real text.

## 6. Language recognition - `sift_langs.py`

173 languages, 386 extensions, 133 exact filenames, 73 shebang interpreters, 40 ambiguous extensions with content rules.

In-sample (110 files, 85 languages, 28 ambiguous-extension files, 16 extension-less):

| Method | Correct | Ambiguous ext | Extension-less | CPU / file |
|---|---|---|---|---|
| pygments, filename only | 80/110 (72.7%) | 11/28 | 7/16 | - |
| pygments, filename + content | 86/110 (78.2%) | 17/28 | 7/16 | 0.47 ms |
| pygments `guess_lexer` (content only) | 25/110 (22.7%) | 11/28 | 6/16 | 2.2 ms |
| curated map, name only | 93/110 (84.5%) | 17/28 | 10/16 | - |
| curated map + shebang + heuristics | 110/110 | 28/28 | 16/16 | 0.01 ms |

Held-out on real files (labels from SDK directory or `file(1)`, never from our code): **1361/1374 = 99.1%**.
The hard class is `.h`: 484/497 = 97.4% (C 148/150, C++ 142/150, Objective-C 149/150, CoreFoundation-as-C 45/47;
the misses are headers that are genuinely polyglot). Perl `.pl` 150/150 and `.pm` 150/150 (no Prolog false positives),
TypeScript `.ts` 150/150, extension-less PATH scripts 417/417 (Shell, Perl, Ruby, Python, Tcl, JavaScript).
Not held-out tested: `.m` (only 10 files found), `.v`, `.fs`, `.pp`, `.pro`, `.d`, `.cls` - those rest on the in-sample files only.

Never use content-only guessing: `guess_lexer` called Java, Go, Swift and Kotlin "Python".
Pygments stays as an optional last step for extensions the curated map does not know (filename lookup only).

## 7. Code symbols - `sift_symbols.py`

Regex families for 40+ languages; `symbol_search_text()` also emits camelCase / snake_case parts so "invoice" finds
`fetchInvoiceById`. Index symbols in their own FTS column.

- In-sample: regex 121/121 expected names (9 extra names returned); pygments tokens 64/121 with 48 extras
  (it tags calls, misses JS/TS/Go/Shell/Zig/Julia definitions entirely).
- Held-out (Python only): 300 real `.py` files, 3.7 MB, against `ast`: recall 1953/1953, precision 1953/1956.
- Speed: regex 20 MB/s CPU on a 272 KB file, pygments 0.44 MB/s.
- Other language families have no independent ground truth here - expect lower precision on C/C++ macros and Java generics.

## 8. Thumbnails - `sift_thumbs.py`, `sift_thumbs_ql.py`

- `qlmanage -t -s 512 -o DIR FILE` works for supported types (86-295 ms CPU, 130-755 ms wall per call) but **hangs
  indefinitely at 0% CPU** for types with no generator: reproduced on a zip, a random binary and a pptx (killed after 15-20 s).
  It is unusable without a kind pre-filter and a timeout.
- `QLThumbnailGenerator` through PyObjC (pywebview already depends on PyObjC) returns an error in 1-3 ms CPU instead,
  and a real thumbnail in 7-15 ms CPU (5-400 ms wall first time, 21 ms/file wall once warm).
- Quick Look coverage on this Mac: 62/99 samples. Yes: txt/md/csv/html/json/plist/log, all image formats incl. HEIC/AVIF/WebP/SVG,
  PDF, doc/docx/odt/rtf/rtfd/webarchive, xls/xlsx, mp4/mov, fonts, ics, Numbers with a preview.
  No: pptx, mkv/webm/ts, epub, yaml/toml/ini/xml, eml/mbox/vcf, archives, binaries, extension-less files, iWork templates.
  Audio only gets a generic icon (identical 9,833-byte PNG for all seven formats).
- So: Pillow for raster images, pypdfium2 for PDFs, ffmpeg for all video, embedded cover art for audio, embedded
  `preview.jpg` for iWork, the OPF cover for EPUB, Quick Look for the remaining document/spreadsheet/font/design kinds,
  nothing for text/code/data/archives (show a snippet or an icon).
- `docProps/thumbnail.jpeg` inside Office files is unreliable: python-docx / python-pptx output carries the template's
  blank thumbnail (426 and 150 bytes). It is the last resort only.
- 512 px WebP q80 thumbnails are 1-42 KB. A visual check of 12 types is in `out/contact_sheet.png` (EXIF rotation applied correctly).
- Privacy note: Quick Look keeps its own on-disk thumbnail cache (the same one Finder uses). It never leaves the machine,
  but it is outside the app's data folder and the app cannot wipe it.

## 9. Safety, limits, timeouts

- Nothing in these modules writes next to user files. sqlite is opened read-only + immutable (no `-wal`/`-shm` created),
  archives are listed and never unpacked, disk images are never mounted, `mdimport -t` does not modify the Spotlight index.
- `Limits`: 2,000,000 chars of text per file, 32 MB read for plain text/html/json, 64 MB per inflated zip member (checked
  before inflating), 3,000 PDF pages, 20,000 archive members, 2,000 mbox messages, 200,000 shared strings, 30 s per subprocess.
  A zip with a 1 GB member lists in 0.12 ms.
- XML is handled with regex, not an XML parser, so entity-expansion and external-entity attacks do not apply.
- `sift_worker.ExtractWorker`: extraction runs in one long-lived child (spawn start method, niced). Measured: 37-59 us
  parent CPU per round trip, a 1.5 s timeout was enforced in 1,510 ms including kill + respawn, a deliberate segfault
  was reported as `worker crashed (exit -11)` and the next file extracted normally.
- Fuzz: 388 truncated / bit-flipped / header-only variants of the samples -> 285 extracted, 103 clean error results,
  0 crashes, 0 timeouts (slowest: a half-truncated mkv, 7.5 s wall under load).
- Not solved: no memory cap on the child (macOS does not reliably enforce RLIMIT_AS; not tested). A pathological file
  could still use a lot of RAM for up to the timeout.

## 10. Registry design to lift

```python
det = sift_detect.detect(path)                 # {kind, mime, ext, language, subtype, container, is_text, encoding, ext_mismatch}
key, fn = sift_extract.pick_extractor(det)     # tried in order: subtype, mime, "ext:.x", "lang:X", "kind:x"
out = sift_extract.extract(path, det)          # {text, title, meta, needs_ocr, ocr_pages, needs_transcription, symbols, ...}
ok, how = sift_thumbs.make_thumbnail(path, cache_path, 512, det)
```

`EXTRACTORS` is a plain dict (81 keys) - adding a format is one function plus one entry. Suggested index columns:
`name`, `title`, `body`, `symbols`, `meta` (see the bm25 weights in `demo_index.py`). `needs_ocr` / `ocr_pages` /
`needs_transcription` are the hand-off to the OCR and speech spikes; a video with an embedded subtitle track sets
`needs_transcription=False` (policy choice, one line to flip).

## 11. Not tested / open

- No sample could be produced for: `.ppt`, `.msg`, iWork '09, camera RAW, PSD/Sketch/Figma content, `.rar`, `.mobi`/`.azw`,
  `.djvu`, password-protected Office files. Code paths exist (mostly the mdimport fallback) but are unverified; `x_msg` is explicitly marked untested.
- iWork was tested on Apple's shipped templates and a numbers-parser-generated file, not on documents typed by a user.
- All PDFs except one Apple PDF and one CUPS PDF were generated by pymupdf; real-world PDFs with odd fonts/encodings may behave differently.
- Scanned PDFs that already carry a hidden OCR text layer will be treated as text PDFs (correct, but the layer's quality is unknown).
- Large-file behaviour (multi-GB video, 500 MB PDF) was not measured.
- Absolute wall-clock throughput on an idle machine was not measurable in this session.

## 12. Files here

| File | What |
|---|---|
| `sift_detect.py` | type detection, taxonomy, text/encoding sniff |
| `sift_langs.py` | language map + heuristics |
| `sift_symbols.py` | symbol extraction + identifier splitting |
| `sift_extract.py` | extractor registry, Limits, Spotlight fallback, `rasterize_pdf_page` |
| `sift_iwork.py` | Pages / Numbers / Keynote text reader |
| `sift_media.py` | EXIF, audio tags, ffprobe, embedded subtitles |
| `sift_thumbs.py`, `sift_thumbs_ql.py` | thumbnail strategy, in-process Quick Look |
| `sift_worker.py` | timeout / crash isolation (self-test: `python sift_worker.py`) |
| `run_all.py` | assertions + timings over the corpus (`--fuzz` for the damaged-file pass) |
| `demo_index.py` | walk -> detect -> extract -> FTS5 -> search |
| `make_samples.py`, `experiments/code_corpus.py` | regenerate the test corpora |
| `experiments/exp_*.py`, `experiments/out_*.txt`, `out/*.txt` | every comparison above with its raw output. `out_bench_all.txt` has the CPU-time tables; the older `out_pdf*.txt`, `out_office.txt`, `out_archives_html.txt`, `out_thumbs.txt` logs are wall-clock under load and only useful for the qualitative results |
