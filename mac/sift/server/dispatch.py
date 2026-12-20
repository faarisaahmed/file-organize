"""RPC dispatch (docs/SPEC.md §9.2, §6.6). Every module in sift.rpc exports METHODS: dict[str, handler];
handlers are `def name(ctx: RpcContext, *args)`; duplicates raise at startup."""
from __future__ import annotations

import contextlib
import importlib
import inspect
import pkgutil
from typing import Any, Callable, Iterator

from sift.errors import E_BAD_REQUEST, E_INTERNAL, E_NOT_FOUND, E_READONLY_INDEX, SiftError

Handler = Callable[..., Any]


class RpcContext:
    """What a handler gets: state, read() (reader connection), write(fn, urgent=True) (blocks on the writer),
    services, bus, settings."""

    def __init__(self, state: Any) -> None:
        self.state = state

    @property
    def services(self) -> dict:
        return self.state.services

    @property
    def bus(self) -> Any:
        return self.state.bus

    @property
    def settings(self) -> Any:
        return self.state.settings

    @contextlib.contextmanager
    def read(self) -> Iterator[Any]:
        if getattr(self.state, "readers", None) is None:
            raise SiftError(E_INTERNAL, "the index is not open")
        with self.state.readers.read() as conn:
            yield conn

    def write(self, fn: Callable[[Any], Any], urgent: bool = True, timeout: float = 60.0) -> Any:
        """Runs fn(conn) in the writer and waits. A read-only (newer-version) index answers E_READONLY_INDEX."""
        w = getattr(self.state, "writer", None)
        if w is None:
            raise SiftError(E_READONLY_INDEX, "This index was made by a newer version of Sift.")
        return w.submit(fn, urgent=urgent).result(timeout)


def discover(package: str = "sift.rpc") -> dict[str, Handler]:
    pkg = importlib.import_module(package)
    out: dict[str, Handler] = {}
    owner: dict[str, str] = {}
    for m in sorted(pkgutil.iter_modules(pkg.__path__), key=lambda m: m.name):
        if m.name.startswith("_"):
            continue
        mod = importlib.import_module(f"{package}.{m.name}")
        methods = getattr(mod, "METHODS", None)
        if methods is None:
            continue
        for name, fn in methods.items():
            if name in out:
                raise RuntimeError(f"duplicate RPC method {name!r} in {mod.__name__} and {owner[name]}")
            if not callable(fn):
                raise TypeError(f"{mod.__name__}.METHODS[{name!r}] is not callable")
            out[name] = fn
            owner[name] = mod.__name__
    return out


def call(state: Any, method: str, args: list, handlers: dict[str, Handler] | None = None) -> Any:
    table = handlers if handlers is not None else getattr(state, "handlers", None) or discover()
    fn = table.get(method)
    if fn is None:
        raise SiftError(E_NOT_FOUND, f"unknown method {method}", {"method": method})
    if not isinstance(args, list):
        raise SiftError(E_BAD_REQUEST, "args must be a list")
    ctx = RpcContext(state)
    try:
        inspect.signature(fn).bind(ctx, *args)
    except TypeError:
        raise SiftError(E_BAD_REQUEST, f"wrong arguments for {method}", {"method": method}) from None
    return fn(ctx, *args)
