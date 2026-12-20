"""`services['models']` (docs/SPEC.md §6.6 service table, §6.10.5, §12 G5). Owner: P04.

    list() -> [ModelState]          download(ids)   cancel(id)   remove(id)   is_ready(id) -> bool   path(id) -> Path
    start() / stop()                (called by sift.app after the server is up / at shutdown)

Models come from `site/app/shared/models-mac.json` (v1: `whisper-base`, 147,951,465 bytes). Files live in
`models_dir()/<id>/<name>` (Application Support, backup-excluded). Downloads happen only from `download()`
(the user's click; G5), one model at a time on a background thread, through `sift.media.downloader`.
State changes and progress (<= 4/s) are published as `models` events (ModelState); when a model becomes ready
`services['scheduler'].model_ready(id)` unblocks its `needs_model:<id>` tasks.

Readiness: a model is ready when every file is present with its pinned size. `start()` then re-hashes each
installed file once in the background (a `.verified` marker remembers size/mtime/inode, so unchanged files are
not re-hashed on every launch); a mismatch deletes the file and reports `failed` (E_HASH_MISMATCH).
A partial download (`.<name>.part`) is never resumed on its own: only the next click resumes it.

`SIFT_MODELS_CACHE` (tests, CI, e2e §14.4): a read-only directory holding `<id>/<name>` or `<name>`; a file there
with the pinned size is used in place (verified like an installed one, never deleted by `remove`).
"""
from __future__ import annotations

import json
import os
import queue
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

from sift import log, paths
from sift.errors import E_BAD_REQUEST, E_CANCELLED, E_DOWNLOAD, E_HASH_MISMATCH, E_INTERNAL, E_NOT_FOUND, SiftError
from sift.media import downloader

_LOG = log.get("media.models")
STATES = ("absent", "downloading", "verifying", "preparing", "ready", "failed")
PROGRESS_INTERVAL_S = 0.25                       # models events: progress <= 4/s (§6.3)
VERIFIED_MARKER = ".verified"


def load_manifest(path: Optional[Path] = None) -> dict:
    p = path or (paths.shared_dir() / "models-mac.json")
    with open(p, encoding="utf-8") as fh:
        doc = json.load(fh)
    if doc.get("schema") != 1 or not isinstance(doc.get("models"), list):
        raise ValueError("models-mac.json: unexpected schema")
    return doc


class _Entry:
    __slots__ = ("spec", "state", "received", "error", "cancel", "verified_once")

    def __init__(self, spec: dict) -> None:
        self.spec = spec
        self.state = "absent"
        self.received: Optional[int] = None
        self.error: Optional[str] = None
        self.cancel = threading.Event()
        self.verified_once = False


class ModelsService:
    def __init__(self, state: Any = None, *, manifest: Optional[dict] = None, models_root: Optional[Path] = None,
                 cache_dir: Optional[str] = None, publish: Optional[Callable[[str, Any], None]] = None,
                 download_file: Optional[Callable[..., Path]] = None) -> None:
        self.state = state
        self.manifest = manifest or load_manifest()
        self.rule = dict(self.manifest.get("allowedHosts") or {"exact": [], "suffixes": [], "maxRedirects": 0})
        self._root = Path(models_root) if models_root else None
        env_cache = os.environ.get("SIFT_MODELS_CACHE") if cache_dir is None else cache_dir
        self._cache = Path(env_cache) if env_cache else None
        self._publish_fn = publish
        self._download_file = download_file or downloader.download_file
        self._lock = threading.RLock()
        self._entries: dict[str, _Entry] = {}
        for spec in self.manifest["models"]:
            if spec["id"] in self._entries:
                raise ValueError(f"duplicate model id {spec['id']}")
            self._entries[spec["id"]] = _Entry(spec)
        self._queue: "queue.Queue[Optional[tuple[str, threading.Event]]]" = queue.Queue()
        self._running: Optional[str] = None
        self._queued: set[str] = set()
        self._worker: Optional[threading.Thread] = None
        self._verifier: Optional[threading.Thread] = None
        self._stopping = threading.Event()
        self._last_progress: dict[str, float] = {}
        for e in self._entries.values():
            e.state = "ready" if self._installed(e.spec) else "absent"

    # ------------------------------------------------------------------ locations
    def root(self) -> Path:
        return paths.ensure_private_dir(self._root) if self._root else paths.models_dir()

    def _own_file(self, spec: dict, f: dict) -> Path:
        return self.root() / spec["id"] / f["name"]

    def _cache_file(self, spec: dict, f: dict) -> Optional[Path]:
        if self._cache is None:
            return None
        for cand in (self._cache / spec["id"] / f["name"], self._cache / f["name"]):
            try:
                if cand.is_file() and cand.stat().st_size == int(f["bytes"]):
                    return cand
            except OSError:
                pass
        return None

    def _file_path(self, spec: dict, f: dict) -> Optional[Path]:
        own = self._own_file(spec, f)
        try:
            if own.is_file() and own.stat().st_size == int(f["bytes"]):
                return own
        except OSError:
            pass
        return self._cache_file(spec, f)

    def _installed(self, spec: dict) -> bool:
        return all(self._file_path(spec, f) is not None for f in spec["files"])

    def _part_bytes(self, spec: dict) -> int:
        n = 0
        for f in spec["files"]:
            if self._file_path(spec, f) is not None:
                n += int(f["bytes"])
                continue
            part = downloader.part_path(self._own_file(spec, f))
            try:
                n += min(part.stat().st_size, int(f["bytes"]))
            except OSError:
                pass
        return n

    def _entry(self, id: str) -> _Entry:
        e = self._entries.get(str(id))
        if e is None:
            raise SiftError(E_NOT_FOUND, f"No model with id {id}")
        return e

    # ------------------------------------------------------------------ events
    def _publish(self, e: _Entry, force: bool = True) -> None:
        now = time.monotonic()
        if not force and now - self._last_progress.get(e.spec["id"], 0.0) < PROGRESS_INTERVAL_S:
            return
        self._last_progress[e.spec["id"]] = now
        data = self._model_state(e)
        fn = self._publish_fn
        if fn is None:
            bus = getattr(self.state, "bus", None)
            fn = bus.publish if bus is not None else None
        if fn is not None:
            try:
                fn("models", data)
            except Exception:  # noqa: BLE001
                pass

    def _set(self, e: _Entry, state: str, *, error: Optional[str] = None, received: Optional[int] = None) -> None:
        with self._lock:
            e.state = state
            e.error = error
            e.received = received
        self._publish(e)

    def _notify_ready(self, id: str) -> None:
        services = getattr(self.state, "services", None) or {}
        sched = services.get("scheduler")
        if sched is not None and hasattr(sched, "model_ready"):
            try:
                sched.model_ready(id)
            except Exception as ex:  # noqa: BLE001
                _LOG.error("scheduler.model_ready(%s) failed: %s", id, log.exc_summary(ex))

    # ------------------------------------------------------------------ public API (§6.6)
    def _model_state(self, e: _Entry) -> dict:
        spec = e.spec
        total = sum(int(f["bytes"]) for f in spec["files"])
        ready = e.state == "ready"
        out = {"id": spec["id"], "label": spec.get("label", spec["id"]), "purpose": spec.get("purpose", ""),
               "bytes": total, "downloadBytes": 0 if ready else max(0, total - self._part_bytes(spec)),
               "host": spec.get("host", ""), "licence": spec.get("licence", ""), "bundle": bool(spec.get("bundle")),
               "state": e.state}
        if e.state in ("downloading", "verifying") and e.received is not None:
            out["received"] = int(e.received)
        if e.state == "failed" and e.error:
            out["error"] = e.error
        return out

    def list(self) -> list[dict]:
        with self._lock:
            return [self._model_state(e) for e in self._entries.values()]

    def is_ready(self, id: str) -> bool:
        e = self._entries.get(str(id))
        return bool(e is not None and e.state == "ready")

    def path(self, id: str) -> Path:
        """The model file (single-file models) or the model's directory; E_NOT_FOUND if unknown or not ready."""
        e = self._entry(id)
        if e.state != "ready":
            raise SiftError(E_NOT_FOUND, f"Model {id} is not installed")
        files = e.spec["files"]
        if len(files) == 1:
            p = self._file_path(e.spec, files[0])
            if p is None:
                raise SiftError(E_NOT_FOUND, f"Model {id} is not installed")
            return p
        return self.root() / e.spec["id"]

    def resolve_ids(self, ids: Any) -> list[str]:
        if not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids):
            raise SiftError(E_BAD_REQUEST, "ids must be a non-empty list of model ids (or ['bundle'])")
        out: list[str] = []
        for i in ids:
            if i == "bundle":
                out += [s["id"] for s in self.manifest["models"] if s.get("bundle")]
            elif i in self._entries:
                out.append(i)
            else:
                raise SiftError(E_BAD_REQUEST, f"Unknown model {i}")
        return list(dict.fromkeys(out))

    def download(self, ids: Any) -> None:
        """Queue downloads (user action). Ready, queued and running models are left alone."""
        for id in self.resolve_ids(ids):
            e = self._entries[id]
            with self._lock:
                if e.state in ("ready", "downloading", "verifying", "preparing") or id in self._queued:
                    continue
                e.cancel = threading.Event()
                e.state, e.error, e.received = "downloading", None, self._part_bytes(e.spec)
                self._queued.add(id)
            self._publish(e)
            self._queue.put((id, e.cancel))       # the job's own cancel event identifies it
        self._ensure_worker()

    def cancel(self, id: str) -> None:
        e = self._entry(id)
        with self._lock:
            e.cancel.set()
            was = e.state
            self._queued.discard(e.spec["id"])
            if was in ("downloading", "verifying"):
                e.state, e.error, e.received = "absent", None, None
        if was in ("downloading", "verifying"):
            self._publish(e)

    def remove(self, id: str) -> None:
        """Cancel a running download and delete Sift's own copy (files, partial files, marker)."""
        e = self._entry(id)
        self.cancel(id)
        d = self.root() / e.spec["id"]
        for f in e.spec["files"]:
            own = self._own_file(e.spec, f)
            for p in (own, downloader.part_path(own)):
                try:
                    os.unlink(p)
                except FileNotFoundError:
                    pass
                except OSError as ex:
                    _LOG.warning("could not delete model file: %s", log.exc_summary(ex))
        try:
            os.unlink(d / VERIFIED_MARKER)
        except OSError:
            pass
        try:
            d.rmdir()
        except OSError:
            pass
        with self._lock:
            e.verified_once = False
        self._set(e, "ready" if self._installed(e.spec) else "absent")   # a SIFT_MODELS_CACHE copy stays usable

    # ------------------------------------------------------------------ lifecycle
    def start(self) -> None:
        """Verify installed models once (background thread). Never downloads."""
        if self._verifier is not None and self._verifier.is_alive():
            return
        self._stopping.clear()
        self._verifier = threading.Thread(target=self._verify_installed, name="sift-models-verify", daemon=True)
        self._verifier.start()

    def stop(self) -> None:
        self._stopping.set()
        for e in self._entries.values():
            e.cancel.set()
        self._queue.put(None)
        for t in (self._worker, self._verifier):
            if t is not None:
                t.join(3.0)

    def wait_idle(self, timeout: float = 30.0) -> bool:
        """Tests: wait until no download is queued or running."""
        t0 = time.monotonic()
        while time.monotonic() - t0 < timeout:
            with self._lock:
                busy = bool(self._queued) or self._running is not None or any(
                    e.state in ("downloading", "verifying") for e in self._entries.values())
            if not busy and (self._verifier is None or not self._verifier.is_alive()):
                return True
            time.sleep(0.02)
        return False

    # ------------------------------------------------------------------ verification
    def _marker(self, spec: dict) -> dict:
        try:
            with open(self.root() / spec["id"] / VERIFIED_MARKER, encoding="utf-8") as fh:
                d = json.load(fh)
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write_marker(self, spec: dict, data: dict) -> None:
        d = paths.ensure_private_dir(self.root() / spec["id"])
        tmp = d / f"{VERIFIED_MARKER}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.replace(tmp, d / VERIFIED_MARKER)

    @staticmethod
    def _sig(p: Path) -> list:
        st = p.stat()
        return [str(p), st.st_size, st.st_mtime_ns, st.st_ino]

    def _verify_spec(self, spec: dict, cancelled: Callable[[], bool]) -> bool:
        marker = self._marker(spec)
        new = dict(marker)
        ok = True
        for f in spec["files"]:
            p = self._file_path(spec, f)
            if p is None:
                return False
            sig = self._sig(p)
            m = marker.get(f["name"])
            if isinstance(m, dict) and m.get("sig") == sig and m.get("sha256") == f["sha256"]:
                continue
            if downloader.sha256_file(p, cancelled) != str(f["sha256"]).lower():
                ok = False
                if p == self._own_file(spec, f):
                    try:
                        os.unlink(p)
                    except OSError:
                        pass
                continue
            new[f["name"]] = {"sig": sig, "sha256": f["sha256"]}
        if ok and new != marker:
            try:
                self._write_marker(spec, new)
            except OSError:
                pass
        return ok

    def _verify_installed(self) -> None:
        for e in list(self._entries.values()):
            if self._stopping.is_set():
                return
            with self._lock:
                if e.state != "ready" or e.verified_once:
                    continue
            try:
                ok = self._verify_spec(e.spec, self._stopping.is_set)
            except SiftError:
                return
            except Exception as ex:  # noqa: BLE001
                _LOG.error("model verification failed: %s", log.exc_summary(ex))
                continue
            if ok:
                with self._lock:
                    e.verified_once = True
            else:
                _LOG.warning("model %s failed verification; deleted", e.spec["id"])
                self._set(e, "failed", error=E_HASH_MISMATCH)

    # ------------------------------------------------------------------ downloads
    def _ensure_worker(self) -> None:
        with self._lock:
            if self._worker is None or not self._worker.is_alive():
                self._stopping.clear()
                self._worker = threading.Thread(target=self._run_queue, name="sift-models-download", daemon=True)
                self._worker.start()

    def _run_queue(self) -> None:
        while not self._stopping.is_set():
            try:
                item = self._queue.get(timeout=1.0)
            except queue.Empty:
                with self._lock:
                    if not self._queued:
                        return
                continue
            if item is None:
                return
            id, job = item
            e = self._entries[id]
            with self._lock:
                if e.cancel is not job or job.is_set() or id not in self._queued:
                    continue                          # cancelled (and maybe re-queued) while waiting
                self._running = id
            try:
                self._download_one(e, job)
            finally:
                with self._lock:
                    self._running = None
                    if e.cancel is job:               # a newer job for the same model keeps its slot
                        self._queued.discard(id)

    def _download_one(self, e: _Entry, cancel: threading.Event) -> None:
        spec = e.spec
        total = sum(int(f["bytes"]) for f in spec["files"])
        done_before = 0
        try:
            for f in spec["files"]:
                if self._file_path(spec, f) is not None:
                    done_before += int(f["bytes"])
                    continue
                base = done_before

                def progress(have: int, _tot: int, base: int = base) -> None:
                    with self._lock:
                        if e.state == "downloading" and e.cancel is cancel:
                            e.received = base + have
                    self._publish(e, force=False)

                def verifying() -> None:
                    with self._lock:
                        if e.state == "downloading" and e.cancel is cancel:
                            e.state = "verifying"
                    self._publish(e)

                self._download_file(f["url"], self._own_file(spec, f), expected_bytes=int(f["bytes"]),
                                    sha256=str(f["sha256"]), rule=self.rule, on_progress=progress,
                                    on_verify=verifying, cancelled=cancel.is_set)
                done_before += int(f["bytes"])
                with self._lock:
                    if e.state == "verifying" and e.cancel is cancel:
                        e.state = "downloading"
            # every file is in place and verified: ready even if a cancel arrived during the final rename
            marker = {f["name"]: {"sig": self._sig(self._own_file(spec, f)), "sha256": f["sha256"]}
                      for f in spec["files"] if self._own_file(spec, f).is_file()}
            try:
                self._write_marker(spec, marker)
            except OSError:
                pass
            with self._lock:
                e.verified_once = True
            self._set(e, "ready", received=total)
            _LOG.info("model %s ready", spec["id"])
            self._notify_ready(spec["id"])
        except SiftError as ex:
            if ex.code == E_CANCELLED or cancel.is_set():
                with self._lock:
                    if e.cancel is not cancel:
                        return                        # a newer job owns the state now
                    if e.state in ("downloading", "verifying"):
                        e.state, e.error, e.received = "absent", None, None
                self._publish(e)
                return
            _LOG.warning("model %s download failed: %s", spec["id"], ex.code)
            if e.cancel is cancel:
                self._set(e, "failed", error=ex.code)
        except Exception as ex:  # noqa: BLE001
            _LOG.error("model %s download crashed: %s", spec["id"], log.exc_summary(ex))
            if e.cancel is cancel:
                self._set(e, "failed", error=E_INTERNAL if not isinstance(ex, OSError) else E_DOWNLOAD)


__all__ = ["ModelsService", "load_manifest", "STATES"]
