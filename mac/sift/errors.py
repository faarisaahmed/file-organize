"""Error codes shared with the UI (docs/SPEC.md §6.4). Mirrors ERR in site/app/engine/contract.js."""
from __future__ import annotations

from typing import Any

E_BAD_REQUEST = "E_BAD_REQUEST"
E_AUTH = "E_AUTH"
E_NOT_FOUND = "E_NOT_FOUND"
E_CONFLICT = "E_CONFLICT"
E_PLAN_STALE = "E_PLAN_STALE"
E_FILE_CHANGED = "E_FILE_CHANGED"
E_PLAN_TOO_BIG = "E_PLAN_TOO_BIG"
E_UNSUPPORTED = "E_UNSUPPORTED"
E_NOT_IMPLEMENTED = "E_NOT_IMPLEMENTED"
E_TCC_DENIED = "E_TCC_DENIED"
E_PERMISSION = "E_PERMISSION"
E_OFFLINE = "E_OFFLINE"
E_NO_SPACE = "E_NO_SPACE"
E_QUOTA = "E_QUOTA"
E_DOWNLOAD = "E_DOWNLOAD"
E_HASH_MISMATCH = "E_HASH_MISMATCH"
E_TIMEOUT = "E_TIMEOUT"
E_CANCELLED = "E_CANCELLED"
E_SUPERSEDED = "E_SUPERSEDED"
E_READONLY_INDEX = "E_READONLY_INDEX"
E_INTERNAL = "E_INTERNAL"
# stage failure codes (files.error / tasks.error)
E_ENCRYPTED = "E_ENCRYPTED"
E_CORRUPT = "E_CORRUPT"
E_UNSUPPORTED_FORMAT = "E_UNSUPPORTED_FORMAT"
E_CODEC = "E_CODEC"
E_TOO_LARGE = "E_TOO_LARGE"
E_DATALESS = "E_DATALESS"
E_IO = "E_IO"

HTTP_STATUS: dict[str, int] = {
    E_BAD_REQUEST: 400, E_AUTH: 403, E_NOT_FOUND: 404, E_CONFLICT: 409, E_PLAN_STALE: 409,
    E_FILE_CHANGED: 409, E_PLAN_TOO_BIG: 413, E_UNSUPPORTED: 501, E_NOT_IMPLEMENTED: 501,
    E_TCC_DENIED: 403, E_PERMISSION: 403, E_OFFLINE: 409, E_NO_SPACE: 507, E_QUOTA: 507,
    E_DOWNLOAD: 502, E_HASH_MISMATCH: 502, E_TIMEOUT: 504, E_CANCELLED: 499, E_SUPERSEDED: 499,
    E_READONLY_INDEX: 409, E_INTERNAL: 500,
    # stage codes, should one ever reach the API
    E_DATALESS: 409, E_IO: 500, E_ENCRYPTED: 422, E_CORRUPT: 422, E_UNSUPPORTED_FORMAT: 415,
    E_CODEC: 415, E_TOO_LARGE: 413,
}

ALL_CODES = tuple(HTTP_STATUS)


def http_status(code: str) -> int:
    return HTTP_STATUS.get(code, 500)


class SiftError(Exception):
    """The only exception type that crosses the API boundary: {code, message, details}."""

    def __init__(self, code: str, message: str = "", details: dict | None = None) -> None:
        super().__init__(message or code)
        self.code = code
        self.message = message or code
        self.details = details or {}

    def to_json(self) -> dict[str, Any]:
        return {"code": self.code, "message": self.message, "details": self.details}

    def __repr__(self) -> str:
        return f"SiftError({self.code!r}, {self.message!r})"


def not_implemented(what: str) -> SiftError:
    return SiftError(E_NOT_IMPLEMENTED, f"{what} is not implemented yet")
