# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import json

import httpx
import pytest
from openviking_sdk import AsyncHTTPClient, SyncHTTPClient
from openviking_sdk.errors import FailedPreconditionError


@pytest.mark.asyncio
@pytest.mark.parametrize("client_type", [AsyncHTTPClient, SyncHTTPClient])
@pytest.mark.parametrize(
    "method,args,kwargs,http_method,path,payload,expected",
    [
        (
            "mkdir",
            ("resources/docs",),
            {"description": "Docs"},
            "POST",
            "/api/v1/fs/mkdir",
            {"uri": "viking://resources/docs", "description": "Docs"},
            {"uri": "viking://resources/docs"},
        ),
        (
            "mkdir",
            ("resources/docs",),
            {"as_item": True, "item_attrs": {"kind": "docs"}},
            "POST",
            "/api/v1/fs/mkdir",
            {"uri": "viking://resources/docs", "as_item": True, "item_attrs": {"kind": "docs"}},
            {
                "uri": "viking://resources/docs",
                "item_uuid": "item-1",
                "item_attrs": {"kind": "docs"},
            },
        ),
        (
            "mv",
            ("resources/a", "resources/b"),
            {},
            "POST",
            "/api/v1/fs/mv",
            {"from_uri": "viking://resources/a", "to_uri": "viking://resources/b"},
            {"from": "viking://resources/a", "to": "viking://resources/b"},
        ),
        (
            "delete_session",
            ("session/id",),
            {},
            "DELETE",
            "/api/v1/sessions/session/id",
            None,
            {"session_id": "session/id"},
        ),
        (
            "delete",
            (),
            {},
            "DELETE",
            "/api/v1/sessions/session/id",
            None,
            {"session_id": "session/id"},
        ),
    ],
)
async def test_operation_returns_server_result(
    client_type, method, args, kwargs, http_method, path, payload, expected, sdk_transport
):
    def handle(request):
        assert request.method == http_method
        assert request.url.path == path
        assert (json.loads(request.content) if request.content else None) == payload
        return httpx.Response(200, json={"status": "ok", "result": expected})

    sdk_transport(handle)
    client = client_type(url="http://localhost:1933")
    async_client = client if client_type is AsyncHTTPClient else client._async_client
    await async_client.initialize()
    try:
        target = client.session("session/id") if method == "delete" else client
        result = getattr(target, method)(*args, **kwargs)
        if client_type is AsyncHTTPClient:
            result = await result
        assert result == expected
    finally:
        await async_client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("client_type", [AsyncHTTPClient, SyncHTTPClient])
@pytest.mark.parametrize("result", [{"uri": "viking://resources/docs"}, {"item_uuid": " "}])
async def test_mkdir_item_requires_server_confirmation(client_type, result, sdk_transport):
    sdk_transport(lambda request: httpx.Response(200, json={"status": "ok", "result": result}))
    client = client_type(url="http://localhost:1933")
    async_client = client if client_type is AsyncHTTPClient else client._async_client
    await async_client.initialize()
    try:
        with pytest.raises(FailedPreconditionError):
            value = client.mkdir("resources/docs", as_item=True)
            if client_type is AsyncHTTPClient:
                await value
    finally:
        await async_client.close()
