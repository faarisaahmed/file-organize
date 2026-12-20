"""Server-sent events (docs/SPEC.md §9.4): GET /api/events -> text/event-stream.

On connect: snapshot events `queue`, `roots`, `models` (from the registered services, when present); then every
bus event as `event: <type>\\ndata: <json>\\n\\n`; a `: ping` comment every 15 s; the stream ends after `bye`.
"""
from __future__ import annotations

import asyncio
import json
import time
from typing import Any, AsyncIterator

from starlette.requests import Request
from starlette.responses import StreamingResponse

PING_SEC = 15.0
POLL_SEC = 0.1


def format_event(type: str, data: Any) -> bytes:
    return f"event: {type}\ndata: {json.dumps(data, separators=(',', ':'), default=str)}\n\n".encode()


def snapshot(state: Any) -> list[tuple[str, Any]]:
    out: list[tuple[str, Any]] = []
    svc = getattr(state, "services", {}) or {}
    for type, name, meth in (("queue", "scheduler", "status"), ("roots", "roots", "list")):
        s = svc.get(name)
        if s is not None:
            try:
                out.append((type, getattr(s, meth)()))
            except Exception:
                pass
    m = svc.get("models")
    if m is not None:
        try:
            for ms in m.list():
                out.append(("models", ms))
        except Exception:
            pass
    return out


async def _stream(request: Request, state: Any) -> AsyncIterator[bytes]:
    sub = state.bus.subscribe()
    try:
        yield b": hello\n\n"
        for type, data in snapshot(state):
            yield format_event(type, data)
        last = time.monotonic()
        while True:
            item = sub.get(timeout=0)
            if item is None:
                if sub.closed:
                    return
                if await request.is_disconnected():
                    return
                if time.monotonic() - last >= PING_SEC:
                    last = time.monotonic()
                    yield b": ping\n\n"
                await asyncio.sleep(POLL_SEC)
                continue
            type, data = item
            yield format_event(type, data)
            last = time.monotonic()
            if type == "bye":
                return
    finally:
        sub.close()


async def events_endpoint(request: Request) -> StreamingResponse:
    state = request.app.state.sift
    return StreamingResponse(_stream(request, state), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
