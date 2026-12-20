"""The ONE place Sift for Mac goes online: an explicit, user-started download of a pinned model file.
Owner: P04 (docs/SPEC.md §6.10.5, §12 G5). Lifted from docs/spikes/speech/download_models.py, with the host rule
of `models-mac.json` "allowedHosts" enforced on every hop.

Design (so the privacy claim is easy to audit):
  * Python standard library only (http.client + ssl); no requests/huggingface_hub, no token, no cookies, no proxy
    from the environment; `User-Agent: sift-model-downloader` and nothing about the user or their files.
  * Redirects are followed by hand: the first request must go to an "exact" host (huggingface.co); every
    redirect target must be HTTPS and its hostname must end in one of the "suffixes" (.hf.co, .huggingface.co);
    at most `maxRedirects` (3) hops. The whole download runs inside `sift.net.allow_network(...)`, so SocketGuard
    applies the same rule to every name lookup and writes every contacted host to the journal `net_log`.
  * Integrity comes from size + SHA-256 (pinned in models-mac.json), not from the host list: the file is written
    to `.<name>.part` and renamed only after verification; a mismatch deletes it (E_HASH_MISMATCH).
  * Resumable (HTTP Range on the .part file), cancellable (the .part stays, so the next click resumes),
    progress callback, free-space check (E_NO_SPACE).
"""
from __future__ import annotations

import hashlib
import http.client
import os
import shutil
import ssl
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import SplitResult, urljoin, urlsplit

from sift import net
from sift.errors import E_CANCELLED, E_DOWNLOAD, E_HASH_MISMATCH, E_NO_SPACE, SiftError

USER_AGENT = "sift-model-downloader"          # generic on purpose: no version, no machine info
CHUNK = 1 << 18
SPACE_MARGIN = 64 * 1024 * 1024
REDIRECTS = (301, 302, 303, 307, 308)
PURPOSE = "model download"

ProgressFn = Callable[[int, int], None]
CancelFn = Callable[[], bool]


def _ssl_context() -> ssl.SSLContext:
    """System/OpenSSL defaults, plus certifi's bundle when present (python.org builds ship without CA certs)."""
    try:
        import certifi  # type: ignore
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:  # noqa: BLE001
        return ssl.create_default_context()


def check_url(url: str, rule: dict, first: bool) -> SplitResult:
    """Raise SiftError(E_DOWNLOAD) unless `url` may be fetched under `rule` (§6.10.5: the first request goes to an
    exact host; every redirect target's hostname must END in one of the suffixes - the exact host itself is not a
    redirect target). HTTPS only when rule["https"] (default true); no credentials in the
    URL; only the scheme's default port unless the rule lists `ports` (tests)."""
    p = urlsplit(url)
    want_https = rule.get("https", True)
    if p.scheme != "https" and (want_https or p.scheme != "http"):
        raise SiftError(E_DOWNLOAD, "refused a download URL that is not HTTPS", {"host": p.hostname or ""})
    host = (p.hostname or "").lower().rstrip(".")
    if not host or p.username or p.password:
        raise SiftError(E_DOWNLOAD, "refused a malformed download URL")
    exact = [h.lower() for h in rule.get("exact", [])]
    if first:
        ok = host in exact
    else:
        ok = net.host_allowed(host, {"suffixes": rule.get("suffixes", [])})
    if not ok:
        raise SiftError(E_DOWNLOAD, "refused a download host outside the allowed list", {"host": host})
    try:
        port = p.port
    except ValueError:
        raise SiftError(E_DOWNLOAD, "refused a malformed download URL") from None
    if port is not None and port != (443 if p.scheme == "https" else 80) and port not in rule.get("ports", []):
        raise SiftError(E_DOWNLOAD, "refused a download URL with an unusual port", {"host": host})
    return p


def _connect(p: SplitResult, timeout: float) -> http.client.HTTPConnection:
    if p.scheme == "https":
        return http.client.HTTPSConnection(p.hostname, p.port or 443, timeout=timeout, context=_ssl_context())
    return http.client.HTTPConnection(p.hostname, p.port or 80, timeout=timeout)


def sha256_file(path: Path, cancelled: Optional[CancelFn] = None) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            if cancelled is not None and cancelled():
                raise SiftError(E_CANCELLED, "cancelled")
            h.update(chunk)
    return h.hexdigest()


def part_path(final: Path) -> Path:
    return final.with_name(f".{final.name}.part")


def fetch(url: str, part: Path, *, expected_bytes: int, rule: dict, on_progress: Optional[ProgressFn] = None,
          cancelled: Optional[CancelFn] = None, timeout: float = 30.0,
          connect: Callable[[SplitResult, float], http.client.HTTPConnection] = _connect) -> int:
    """Download `url` into `part`, resuming from its current size. Returns the bytes now in `part`.
    Raises SiftError E_DOWNLOAD (details.received), E_CANCELLED (part kept) or E_HASH_MISMATCH (too many bytes)."""
    have = part.stat().st_size if part.exists() else 0
    if have > expected_bytes:
        part.unlink()
        have = 0
    if have == expected_bytes:
        return have
    max_hops = int(rule.get("maxRedirects", 3))
    hops = 0
    current = url
    try:
        with net.allow_network(PURPOSE, rule):
            while True:
                p = check_url(current, rule, first=hops == 0)
                conn = connect(p, timeout)
                try:
                    headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "identity", "Accept": "*/*"}
                    if have:
                        headers["Range"] = f"bytes={have}-"
                    conn.request("GET", (p.path or "/") + (f"?{p.query}" if p.query else ""), headers=headers)
                    resp = conn.getresponse()
                    if resp.status in REDIRECTS:
                        loc = resp.getheader("Location")
                        resp.read(65536)
                        hops += 1
                        if not loc:
                            raise SiftError(E_DOWNLOAD, "redirect without a location", {"received": have})
                        if hops > max_hops:
                            raise SiftError(E_DOWNLOAD, "too many redirects", {"received": have})
                        current = urljoin(current, loc)
                        continue
                    if resp.status == 416 and have:
                        # the server says our .part already covers the file (or more): let verification decide
                        return have
                    if resp.status == 200:
                        have = 0                      # Range ignored (or not sent): start over
                        mode = "wb"
                    elif resp.status == 206 and have:
                        cr = resp.getheader("Content-Range") or ""
                        if not cr.replace(" ", "").lower().startswith(f"bytes{have}-"):
                            raise SiftError(E_DOWNLOAD, "server resumed at the wrong offset", {"received": have})
                        mode = "ab"
                    else:
                        raise SiftError(E_DOWNLOAD, f"server answered HTTP {resp.status}", {"received": have,
                                                                                         "status": resp.status})
                    fd = os.open(part, os.O_WRONLY | os.O_CREAT | (os.O_APPEND if mode == "ab" else os.O_TRUNC),
                                 0o600)
                    with os.fdopen(fd, mode) as f:
                        while True:
                            if cancelled is not None and cancelled():
                                raise SiftError(E_CANCELLED, "cancelled", {"received": have})
                            chunk = resp.read(CHUNK)
                            if not chunk:
                                break
                            if have + len(chunk) > expected_bytes:
                                f.close()
                                part.unlink(missing_ok=True)
                                raise SiftError(E_HASH_MISMATCH, "the server sent more bytes than expected",
                                                {"received": have + len(chunk)})
                            f.write(chunk)
                            have += len(chunk)
                            if on_progress is not None:
                                try:
                                    on_progress(have, expected_bytes)
                                except Exception:  # noqa: BLE001
                                    pass
                    return have
                finally:
                    conn.close()
    except SiftError:
        raise
    except (OSError, http.client.HTTPException, ssl.SSLError, ValueError) as e:
        raise SiftError(E_DOWNLOAD, f"download failed ({type(e).__name__})", {"received": have}) from None


def download_file(url: str, final: Path, *, expected_bytes: int, sha256: str, rule: dict,
                  on_progress: Optional[ProgressFn] = None, on_verify: Optional[Callable[[], None]] = None,
                  cancelled: Optional[CancelFn] = None, timeout: float = 30.0,
                  connect: Callable[[SplitResult, float], http.client.HTTPConnection] = _connect) -> Path:
    """Fetch, verify size + SHA-256, then atomically rename `.<name>.part` -> `<name>`. Returns `final`."""
    final = Path(final)
    final.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    part = part_path(final)
    have = part.stat().st_size if part.exists() else 0
    free = shutil.disk_usage(final.parent).free
    if free < max(0, expected_bytes - have) + SPACE_MARGIN:
        raise SiftError(E_NO_SPACE, "not enough free disk space for the download",
                        {"needed": expected_bytes - have, "free": free})
    got = fetch(url, part, expected_bytes=expected_bytes, rule=rule, on_progress=on_progress, cancelled=cancelled,
                timeout=timeout, connect=connect)
    if on_verify is not None:
        on_verify()
    if got != expected_bytes or sha256_file(part, cancelled) != sha256.lower():
        part.unlink(missing_ok=True)
        raise SiftError(E_HASH_MISMATCH, "the downloaded file did not match its pinned size and SHA-256; deleted",
                        {"received": got})
    os.replace(part, final)
    try:
        os.chmod(final, 0o600)
    except OSError:
        pass
    return final


__all__ = ["USER_AGENT", "check_url", "fetch", "download_file", "sha256_file", "part_path"]
