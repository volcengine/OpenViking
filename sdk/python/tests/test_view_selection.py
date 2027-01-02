# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0
import asyncio
import json

import httpx
import pytest
from openviking_sdk import AsyncHTTPClient, OpenVikingError, SyncHTTPClient


@pytest.mark.asyncio
async def test_view_selection(tmp_path, monkeypatch, sdk_transport):
    conf = tmp_path / "ovcli.conf"
    conf.write_text(json.dumps({"url": "http://localhost:1933", "view": "M"}))
    monkeypatch.setenv("OPENVIKING_CLI_CONFIG_FILE", str(conf))

    def handle(request):
        view = request.headers.get("X-OpenViking-View", "none")
        return httpx.Response(200, json={"status": "ok", "result": view})

    sdk_transport(handle)
    client = AsyncHTTPClient()
    await client.initialize()
    clients = [client, client.with_options(view="V"), client.with_options(view=None), client]
    assert await asyncio.gather(*(c.read("a") for c in clients)) == ["M", "V", "none", "M"]
    # Managing views never sends the selected one.
    assert await client.create_view({"Name": "E", "Mounts": []}) == "none"
    assert await client.list_views() == await client.get_view("E") == "none"
    await client.close()
    sync = SyncHTTPClient(view="work")
    await asyncio.to_thread(sync.initialize)
    assert await asyncio.to_thread(sync.read, "a") == "work"
    await asyncio.to_thread(sync.close)
    for view in ("", " a", "bad/name", 1, "x" * 129):
        with pytest.raises(ValueError):
            AsyncHTTPClient(view=view)


@pytest.mark.asyncio
async def test_creation_errors_name_the_mount_but_no_source_key(sdk_transport):
    named, generic = "Mounts[1].From: Invalid URI: bad", "View creation failed (HTTP 400)"
    for code, message, shown in (
        ("INVALID_URI", named, named),
        ("NOT_FOUND", named, named),
        ("INVALID_ARGUMENT", "Mounts[1].From: secret", generic),
        ("INVALID_ARGUMENT", "Invalid body", generic),
    ):
        error = {"code": code, "message": message, "details": {"uri": "bad", "echo": "secret"}}
        reply = httpx.Response(400, json={"status": "error", "error": error})
        sdk_transport(lambda request, reply=reply: reply)
        client = AsyncHTTPClient(url="http://testserver")
        await client.initialize()
        with pytest.raises(OpenVikingError) as exc:
            await client.create_view({"Name": "E", "Mounts": []}, source_keys=["secret"])
        await client.close()
        assert str(exc.value) == shown and "secret" not in str(exc.value.details)
