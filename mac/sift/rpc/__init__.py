"""RPC handler modules (docs/SPEC.md §9.3). Each module exports METHODS = {"name": handler}; handlers are
`def name(ctx: RpcContext, *args)`. Owners: system (P00), roots/queue (P02), search/files/tags/saved/
settings_rpc/privacy (P05), models (P04), organize (P06)."""
from __future__ import annotations
