# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0
import asyncio
import json

import httpx
import pytest
from openviking_sdk import AsyncHTTPClient, OpenVikingError, SyncHTTPClient


@pytest.fixture
def requests(tmp_path, monkeypatch, sdk_transport):
    conf = tmp_path / "ovcli.conf"
    conf.write_text(
        json.dumps({"url": "http://localhost:1933", "actor_peer_id": "p1", "view": "M"})
    )
    monkeypatch.setenv("OPENVIKING_CLI_CONFIG_FILE", str(conf))
    seen = []

    def handle(req):
        assert req.headers["X-OpenViking-Actor-Peer"] == "p1"
        view = req.headers.get("X-OpenViking-View")
        seen.append((req.url.path, view))
        if req.url.path.startswith("/api/v1/search/"):
            return httpx.Response(200, json={"status": "ok", "result": json.loads(req.content)})
        if req.method == "POST":
            assert json.loads(req.content) == {
                "view": {"Name": "E", "Mounts": []},
                "source_keys": [],
            }
        return httpx.Response(200, json={"status": "ok", "result": view or "none"})

    sdk_transport(handle)
    return seen


@pytest.mark.asyncio
async def test_view_selection(requests):
    client = AsyncHTTPClient()
    await client.initialize()

    async def read(c):
        return await c.read("shared/work/file.md")

    assert await asyncio.gather(
        read(client),
        read(client.with_options(view="V")),
        read(client.with_options(view=None)),
        read(client),
    ) == ["M", "V", "none", "M"]
    await client.create_view({"Name": "E", "Mounts": []})
    await client.list_views()
    await client.get_view("E")
    await client.delete_view("E")
    assert all(path.startswith("/api/v1/views") and v is None for path, v in requests[-4:])
    for start in ("viking://", "viking://shared", ["viking://", "viking://shared"]):
        assert (await client.grep(start, "x"))["uri"] == start
        assert (await client.glob("x", start, tags=["a=b"]))["tags"] == ["a=b"]
    assert (await client.glob("x"))["uri"] == "viking://"
    assert all(view == "M" for _, view in requests[-7:])
    await client.close()


def test_sync_selection(requests):
    client = SyncHTTPClient(view=None)
    client.initialize()
    assert client.read("docs/file") == "none"
    assert client.with_options(view="work").read("docs/file") == "work"
    assert client.with_options(view="work").list_views() == "none"
    selected = client.with_options(view="work")
    for start in ("viking://", "viking://shared", ["viking://", "viking://shared"]):
        assert selected.glob("x", start)["uri"] == start
        assert selected.grep(start, "x", include_tags=True)["include_tags"]
    assert selected.glob("x")["uri"] == "viking://"
    assert all(view == "work" for _, view in requests[-7:])
    client.close()


@pytest.mark.parametrize("view", ["", " a", "bad/name", "..", 1, True, "x" * 129])
def test_bad_view(view, requests):
    with pytest.raises(ValueError):
        AsyncHTTPClient(view=view)
    assert not requests


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status,code,message,visible",
    [
        (400, "INVALID_ARGUMENT", "Use Access: ro for external mounts", True),
        (403, "PERMISSION_DENIED", "External mounts are read-only", True),
        (400, "INVALID_ARGUMENT", "Use Access: ro for external mounts: secret", False),
        (422, "INVALID_ARGUMENT", "Use Access: ro for external mounts", False),
        (403, "OTHER", "External mounts are read-only", False),
    ],
)
async def test_source_key_errors_only_expose_known_messages(
    sdk_transport, status, code, message, visible
):
    view = {"Name": "E", "Mounts": [{"From": "viking://user/work"}]}

    def reply(request):
        assert json.loads(request.content) == {"view": view, "source_keys": ["secret"]}
        error = {"code": code, "message": message, "details": {"echo": "secret"}}
        return httpx.Response(status, json={"status": "error", "error": error})

    sdk_transport(reply)
    client = AsyncHTTPClient(url="http://testserver")
    await client.initialize()
    try:
        with pytest.raises(OpenVikingError) as exc:
            await client.create_view(view, source_keys=["secret"])
        expected = message if visible else f"View creation failed (HTTP {status})"
        assert str(exc.value) == expected
        assert not exc.value.details
    finally:
        await client.close()
