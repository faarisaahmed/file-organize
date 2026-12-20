"""getSettings, setSettings (docs/SPEC.md §6.2, §6.10.2). Owner: P05.

Only the §6.10.2 keys are returned or accepted; internal keys (`import.pending`, `schema.fts_tokenizer_version`)
are neither. Validation and persistence live in sift.settings (unknown keys / wrong types -> E_BAD_REQUEST); the
`settings` event is published by it on change.
"""
from __future__ import annotations

from typing import Any

from sift import settings as settings_mod
from sift.errors import E_BAD_REQUEST, SiftError


def _public(values: dict) -> dict:
    return {k: values[k] for k in settings_mod.DEFAULTS if k in values}


def get_settings(ctx: Any) -> dict:
    return _public(ctx.settings.all())


def set_settings(ctx: Any, patch: dict) -> dict:
    if not isinstance(patch, dict):
        raise SiftError(E_BAD_REQUEST, "settings patch must be an object")
    settings_mod.validate(patch)
    return _public(ctx.settings.update(patch))


METHODS = {"getSettings": get_settings, "setSettings": set_settings}
