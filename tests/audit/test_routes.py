"""Route inventory of the Mac server equals docs/SPEC.md §9.1 (§12 G7, §14.6). Owner: P15.

The app built by sift.server.http.create_app exposes exactly the §9.1 routes, and the catch-all static route never
serves what §4.1 says the Mac app must not serve (vendor/, models/, boot.js, sw.js) or anything outside site/app/.
"""
from __future__ import annotations

import json
import types
import warnings

import pytest

PORT = 48123

# (path template, methods) exactly as §9.1 lists them (HEAD is GET's twin for the GET routes).
EXPECTED = {
    ("/", frozenset({"GET", "HEAD"})),
    ("/engine.json", frozenset({"GET", "HEAD"})),
    ("/api/events", frozenset({"GET", "HEAD"})),
    ("/api/{method:str}", frozenset({"POST"})),
    ("/media/{id:int}", frozenset({"GET", "HEAD"})),
    ("/thumb/{id:int}", frozenset({"GET", "HEAD"})),
    ("/frame/{id:int}", frozenset({"GET", "HEAD"})),
    ("/page/{id:int}/{n:int}", frozenset({"GET", "HEAD"})),
    ("/{path:path}", frozenset({"GET", "HEAD"})),          # static files under site/app/ (index.html templated)
}


def _state():
    from sift.server.security import Secrets
    return types.SimpleNamespace(handlers={"ping": object()}, secrets=Secrets(), port=PORT, on_reject=None)


@pytest.fixture
def app():
    from sift.server import http
    return http.create_app(_state())


def _routes(guarded):
    from sift.server.security import Guard
    assert isinstance(guarded, Guard), "the app must be wrapped by Guard (§9.6)"
    inner = guarded.app
    out = set()
    for r in inner.routes:
        methods = frozenset(getattr(r, "methods", None) or ())
        out.add((r.path, methods))
    return out


def test_inventory_equals_spec(app):
    got = _routes(app)
    assert got == EXPECTED, f"extra: {sorted(got - EXPECTED)}; missing: {sorted(EXPECTED - got)}"


def test_no_websocket_or_mount(app):
    from starlette.routing import Mount, WebSocketRoute
    assert not [r for r in app.app.routes if isinstance(r, (Mount, WebSocketRoute))]


@pytest.fixture
def client(app):
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        from starlette.testclient import TestClient
    tc = TestClient(app, base_url=f"http://127.0.0.1:{PORT}")
    secrets = app.s
    r = tc.get(f"/?t={secrets.mint_nonce()}", follow_redirects=False)
    assert r.status_code == 303
    tc.headers["Cookie"] = r.headers["set-cookie"].split(";", 1)[0]
    yield tc
    tc.close()


@pytest.mark.parametrize("path", [
    "/vendor/manifest.json", "/vendor/sqlite/sqlite3.wasm", "/models/whisper-tiny.en/config.json",
    "/boot.js", "/sw.js", "/precache-manifest.js",
    "/../README.md", "/%2e%2e/README.md", "/.git/config", "/shared/../../mac/sift/app.py",
    "/index.html/../../../etc/passwd",
])
def test_static_refuses(client, path):
    r = client.get(path)
    assert r.status_code == 404, (path, r.status_code)


def test_static_serves_app_and_engine_json(client):
    r = client.get("/")
    assert r.status_code == 200 and 'name="sift-csrf"' in r.text
    assert r.headers.get("cache-control") == "no-store"
    r = client.get("/engine.json")
    assert r.status_code == 200 and json.loads(r.text)["engine"] == "mac"
    assert client.get("/app.js").status_code == 200


@pytest.mark.parametrize("method,path", [
    ("PUT", "/api/ping"), ("DELETE", "/api/ping"), ("POST", "/"), ("POST", "/media/1"), ("POST", "/engine.json"),
    ("GET", "/api/ping"),
])
def test_other_methods_refused(client, method, path):
    r = client.request(method, path)
    assert r.status_code in (403, 404, 405), (method, path, r.status_code)


def test_landing_page_is_not_served(client):
    # §4.1: the landing page (site/index.html), privacy.html and 404.html live outside site/app/ and are Pages-only
    for p in ("/landing.css", "/privacy.html", "/404.html", "/screenshot.png", "/favicon.svg"):
        assert client.get(p).status_code == 404, p
