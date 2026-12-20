"""Archives and disk images (owner P03; lifted from docs/spikes/formats/sift_extract.py x_zip / x_bsdtar /
x_compressed_single / x_dmg). Nothing is ever unpacked to disk and disk images are never mounted.

    zip family      central-directory listing (a 1 GB member costs 0.1 ms), member names -> meta column
    tar*/7z/rar/iso/cpio/xar/cab/rpm/ar   /usr/bin/bsdtar -tf, streamed, capped at limits.archive_members
    gz/bz2/xz of one file   at most 4 MB of the inner stream; indexed as text when it is text, else listed by name
    dmg             encryption marker + hdiutil isencrypted first (an encrypted image -> E_ENCRYPTED, no prompt),
                    then hdiutil imageinfo (format) only

Member names are the searchable part of an archive (§5.1 doc_text.meta "archive members"; reason kind 'meta').
"""
from __future__ import annotations

import bz2
import gzip
import lzma
import os

from sift import fsutil
from sift.errors import E_CORRUPT, E_ENCRYPTED, E_UNSUPPORTED_FORMAT
from sift.extractors._common import Base, DetectInfo, Extracted, Limits, cap
from sift.formats import textutil as _tu
from sift.formats.detect import decode_text, sniff_text
from sift.formats.safeio import open_zip

_ZIP_MIMES = {"application/zip", "application/java-archive", "application/vnd.android.package-archive",
              "application/x-ios-app", "application/vnd.comicbook+zip", "application/vnd.google-earth.kmz",
              "application/x-sketch", "model/3mf", "application/vnd.ms-visio.drawing", "application/x-zip-compressed"}
_BSDTAR_MIMES = {"application/x-tar", "application/x-7z-compressed", "application/vnd.rar",
                 "application/x-rar-compressed", "application/x-xar", "application/vnd.ms-cab-compressed",
                 "application/x-rpm", "application/x-archive", "application/zstd", "application/x-lz4",
                 "application/x-compress", "application/x-deb", "application/x-iso9660-image", "application/x-cpio",
                 "application/x-lzip"}
_SINGLE = {"application/gzip": gzip.open, "application/x-gzip": gzip.open, "application/x-bzip2": bz2.open,
           "application/x-xz": lzma.open}


def _names_result(names: list[str], truncated: bool, method: str, limits: Limits) -> Extracted:
    meta, t = cap("\n".join(n for n in names if n and not n.endswith("/")) or "\n".join(names), limits)
    return Extracted(meta_text=meta, truncated=truncated or t, method=method)


class Zip(Base):
    name = "zip"
    exts = frozenset({"zip", "jar", "war", "ear", "whl", "egg", "nupkg", "vsix", "xpi", "apk", "ipa", "aar", "cbz",
                      "kmz", "sketch", "xd", "3mf", "crx"})
    mimes = frozenset(_ZIP_MIMES)
    priority = 8

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        with open_zip(path) as z:
            infos = z.infolist()
            names = [i.filename for i in infos[:limits.archive_members]]
        return _names_result(names, len(infos) > limits.archive_members, "zip central directory", limits)


def _bsdtar(path: str, limits: Limits, mime: str | None) -> Extracted:
    names, truncated, err, rc = _tu.bsdtar_list(path, limits.archive_members, limits.call_timeout())
    if not names and rc not in (0, None, -9):
        if "encrypt" in err.lower() or "passphrase" in err.lower() or "password" in err.lower():
            return Extracted(error=E_ENCRYPTED, method="bsdtar -tf")
        if "unrecognized archive format" in err.lower():
            return Extracted(error=E_UNSUPPORTED_FORMAT, method="bsdtar -tf")
        return Extracted(error=E_CORRUPT, method="bsdtar -tf")
    return _names_result(names, truncated, "bsdtar -tf", limits)


class Bsdtar(Base):
    name = "bsdtar"
    exts = frozenset({"tar", "tgz", "tbz", "tbz2", "txz", "tzst", "7z", "rar", "iso", "cpio", "xar", "cab", "rpm",
                      "deb", "ar", "lha", "lzh", "zst", "lz4", "z", "tar.gz", "tar.bz2", "tar.xz", "tar.zst",
                      "tar.lz", "tar.lz4", "tar.z", "pkg"})
    mimes = frozenset(_BSDTAR_MIMES)
    priority = 7

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        return _bsdtar(path, limits, info.mime)


class CompressedSingle(Base):
    """foo.log.gz / dump.sql.bz2: a tar inside goes to bsdtar; otherwise peek at <= 4 MB of the inner stream."""
    name = "compressed"
    exts = frozenset({"gz", "bz2", "xz"})
    mimes = frozenset(_SINGLE)
    priority = 6

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        opener = _SINGLE.get(info.mime or "") or {"gz": gzip.open, "bz2": bz2.open, "xz": lzma.open}.get(info.ext)
        if opener is None or info.ext.startswith("tar.") or info.ext in ("tgz", "tbz", "tbz2", "txz"):
            return _bsdtar(path, limits, info.mime)
        capn = min(4 << 20, limits.plain_read_bytes)
        with fsutil.open_file(path) as fh:
            try:
                with opener(fh, "rb") as f:
                    data = f.read(capn + 1)
            except (OSError, EOFError, lzma.LZMAError, ValueError):
                return Extracted(error=E_CORRUPT, method="decompress head")
        if len(data) > 262 and data[257:262] == b"ustar":
            return _bsdtar(path, limits, info.mime)
        inner = os.path.basename(path)
        inner = inner.rsplit(".", 1)[0] if "." in inner else inner
        is_text, enc = sniff_text(data[:16384])
        if is_text and data:
            text, t = cap(decode_text(data[:capn], enc)[0].replace("\r\n", "\n"), limits)
            return Extracted(text=text, meta_text=inner, truncated=t or len(data) > capn, method="decompress head")
        return Extracted(meta_text=inner, method="decompress head")


class Dmg(Base):
    name = "dmg"
    exts = frozenset({"dmg", "sparseimage"})
    mimes = frozenset({"application/x-apple-diskimage"})
    priority = 7

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        meta = _tu.hdiutil_info(path, limits.call_timeout())
        if meta.get("encrypted"):
            return Extracted(error=E_ENCRYPTED, method="hdiutil isencrypted")
        parts = [str(v) for k, v in meta.items() if k in ("format_description",) and v]
        return Extracted(meta_text="\n".join(parts), method="hdiutil imageinfo")


EXTRACTORS = [Zip(), Bsdtar(), CompressedSingle(), Dmg()]
