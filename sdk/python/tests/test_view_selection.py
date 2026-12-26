# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0
import asyncio
import json

import httpx
import pytest
from openviking_sdk import AsyncHTTPClient, OpenVikingError, SyncHTTPClient
from openviking_sdk.errors import InvalidURIError, NotFoundError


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
async def test_errors_never_repeat_a_source_key(sdk_transport):
    for message in ("Mounts[1].From: Field required", "Mounts[1].From: secret", "Invalid body"):
        error = {"code": "INVALID_ARGUMENT", "message": message, "details": {"echo": "secret"}}
        reply = httpx.Response(400, json={"status": "error", "error": error})
        sdk_transport(lambda request, reply=reply: reply)
        client = AsyncHTTPClient(url="http://testserver")
        await client.initialize()
        with pytest.raises(OpenVikingError) as exc:
            await client.create_view({"Name": "E", "Mounts": []}, source_keys=["secret"])
        await client.close()
        shown = "required" in message
        assert str(exc.value) == (message if shown else "View creation failed (HTTP 400)")
        assert not exc.value.details


@pytest.mark.asyncio
async def test_errors_name_the_mount(sdk_transport):
    message = "Mounts[0].From: Invalid URI: bad (Use a viking:// directory)"
    for code, kind in (("INVALID_URI", InvalidURIError), ("NOT_FOUND", NotFoundError)):
        details = {"uri": "bad", "resource": "bad", "mount": 0, "field": "From"}
        error = {"code": code, "message": message, "details": details}
        reply = httpx.Response(400, json={"status": "error", "error": error})
        sdk_transport(lambda request, reply=reply: reply)
        client = AsyncHTTPClient(url="http://testserver")
        await client.initialize()
        for keys in (None, ["secret"]):
            with pytest.raises(kind) as exc:
                await client.create_view({"Name": "E", "Mounts": []}, source_keys=keys)
            assert str(exc.value) == exc.value.message == message
        await client.close()
