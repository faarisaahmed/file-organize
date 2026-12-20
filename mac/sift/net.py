"""SocketGuard (docs/SPEC.md §12 G1): refuse every non-loopback connection from Python code in this process,
except inside `allow_network(purpose, host_rule)` (used only by the model downloader, P04).

`install()` patches socket.socket.connect/connect_ex/sendto/sendmsg, socket.create_connection and
socket.getaddrinfo.
Inside allow_network, getaddrinfo() checks the hostname against the rule (models-mac.json "allowedHosts":
{"exact": [...], "suffixes": [...], "maxRedirects": n, "https": true}), records the host, and the addresses it
returns become connectable for that thread until the context exits. Every attempt is reported to the
`recorder(host, purpose, allowed)` callback (sift.app writes it to journal net_log).
SocketGuard sees only Python sockets; workers run under the no-network sandbox profile (P02).
"""
from __future__ import annotations

import contextlib
import ipaddress
import socket
import threading
from typing import Any, Callable, Iterator

_lock = threading.Lock()
_tls = threading.local()
_installed = False
_blocked = 0
_orig: dict[str, Any] = {}
_recorder: Callable[[str, str, bool], None] | None = None
strict = True


class NetworkBlocked(PermissionError):
    """A non-loopback connection was refused by SocketGuard."""


def host_allowed(host: str, rule: dict) -> bool:
    h = (host or "").lower().rstrip(".")
    if not h:
        return False
    if h in [x.lower() for x in rule.get("exact", [])]:
        return True
    return any(h.endswith(s.lower()) and len(h) > len(s) for s in rule.get("suffixes", []))


def _is_loopback_host(host: Any) -> bool:
    if host is None:
        return True
    if isinstance(host, bytes):
        host = host.decode("ascii", "replace")
    h = str(host).lower().strip("[]")
    if h in ("localhost", "localhost.", ""):
        return True
    try:
        return ipaddress.ip_address(h.split("%")[0]).is_loopback
    except ValueError:
        return False


def _ctx() -> dict | None:
    stack = getattr(_tls, "stack", None)
    return stack[-1] if stack else None


def _record(host: str, purpose: str, allowed: bool) -> None:
    global _blocked
    if not allowed:
        with _lock:
            _blocked += 1
    rec = _recorder
    if rec is not None:
        try:
            rec(host, purpose, allowed)
        except Exception:
            pass


def _check_addr(address: Any, family: int) -> None:
    if family == getattr(socket, "AF_UNIX", -1):
        return
    host = address[0] if isinstance(address, tuple) and address else address
    if _is_loopback_host(host):
        return
    ctx = _ctx()
    if ctx is not None and str(host) in ctx["ips"]:
        return
    _record(str(host), "blocked", False)
    raise NetworkBlocked(f"SocketGuard: connection to a non-loopback address refused")


def _connect(self, address):  # type: ignore[no-untyped-def]
    _check_addr(address, self.family)
    return _orig["connect"](self, address)


def _connect_ex(self, address):  # type: ignore[no-untyped-def]
    _check_addr(address, self.family)
    return _orig["connect_ex"](self, address)


def _sendto(self, data, *args):  # type: ignore[no-untyped-def]
    address = args[-1] if args else None
    if address is not None:
        _check_addr(address, self.family)
    return _orig["sendto"](self, data, *args)


def _sendmsg(self, buffers, *args):  # type: ignore[no-untyped-def]
    # sendmsg(buffers[, ancdata[, flags[, address]]]): a datagram to an explicit address is a send like sendto
    address = args[2] if len(args) >= 3 else None
    if address is not None:
        _check_addr(address, self.family)
    return _orig["sendmsg"](self, buffers, *args)


def _getaddrinfo(host, *args, **kw):  # type: ignore[no-untyped-def]
    if _is_loopback_host(host):
        return _orig["getaddrinfo"](host, *args, **kw)
    h = host.decode() if isinstance(host, bytes) else str(host)
    ctx = _ctx()
    if ctx is None or not host_allowed(h, ctx["rule"]):
        _record(h, "blocked", False)
        raise NetworkBlocked("SocketGuard: name lookup of a non-loopback host refused")
    res = _orig["getaddrinfo"](host, *args, **kw)
    for *_, sa in res:
        ctx["ips"].add(str(sa[0]))
    if h not in ctx["hosts"]:
        ctx["hosts"].append(h)
        _record(h, ctx["purpose"], True)
    return res


def _create_connection(address, *args, **kw):  # type: ignore[no-untyped-def]
    host = address[0]
    if not _is_loopback_host(host):
        # resolve through our guarded getaddrinfo first so the rule is applied to the NAME
        _getaddrinfo(host, address[1], 0, socket.SOCK_STREAM)
    return _orig["create_connection"](address, *args, **kw)


def install(recorder: Callable[[str, str, bool], None] | None = None) -> None:
    """Idempotent. Call in sift.app.main before anything imports a networking library."""
    global _installed, _recorder
    with _lock:
        if recorder is not None:
            _recorder = recorder
        if _installed:
            return
        _orig.update(connect=socket.socket.connect, connect_ex=socket.socket.connect_ex,
                     sendto=socket.socket.sendto, getaddrinfo=socket.getaddrinfo,
                     create_connection=socket.create_connection)
        if hasattr(socket.socket, "sendmsg"):
            _orig["sendmsg"] = socket.socket.sendmsg
            socket.socket.sendmsg = _sendmsg  # type: ignore[method-assign]
        socket.socket.connect = _connect  # type: ignore[method-assign]
        socket.socket.connect_ex = _connect_ex  # type: ignore[method-assign]
        socket.socket.sendto = _sendto  # type: ignore[method-assign]
        socket.getaddrinfo = _getaddrinfo  # type: ignore[assignment]
        socket.create_connection = _create_connection  # type: ignore[assignment]
        _installed = True


def uninstall() -> None:
    """Tests only."""
    global _installed
    with _lock:
        if not _installed:
            return
        socket.socket.connect = _orig["connect"]  # type: ignore[method-assign]
        socket.socket.connect_ex = _orig["connect_ex"]  # type: ignore[method-assign]
        socket.socket.sendto = _orig["sendto"]  # type: ignore[method-assign]
        if "sendmsg" in _orig:
            socket.socket.sendmsg = _orig.pop("sendmsg")  # type: ignore[method-assign]
        socket.getaddrinfo = _orig["getaddrinfo"]  # type: ignore[assignment]
        socket.create_connection = _orig["create_connection"]  # type: ignore[assignment]
        _installed = False


def installed() -> bool:
    return _installed


def set_recorder(recorder: Callable[[str, str, bool], None] | None) -> None:
    global _recorder
    _recorder = recorder


@contextlib.contextmanager
def allow_network(purpose: str, host_rule: dict) -> Iterator[dict]:
    """Allow this thread to reach hosts matching `host_rule` (records each host). Yields the context dict
    ({purpose, rule, hosts, ips}); callers check redirect targets with `host_allowed` themselves."""
    ctx = {"purpose": purpose, "rule": dict(host_rule), "hosts": [], "ips": set()}
    stack = getattr(_tls, "stack", None)
    if stack is None:
        stack = _tls.stack = []
    stack.append(ctx)
    try:
        yield ctx
    finally:
        stack.pop()


def blocked_count() -> int:
    return _blocked


def reset_counts() -> None:
    global _blocked
    with _lock:
        _blocked = 0
