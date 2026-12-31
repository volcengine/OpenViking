# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import httpx
import pytest
from openviking_sdk import AsyncHTTPClient, SyncHTTPClient


@pytest.mark.asyncio
@pytest.mark.parametrize("client_type", [AsyncHTTPClient, SyncHTTPClient])
@pytest.mark.parametrize(
    "method,args,kwargs,expected",
    [
        (
            "rm",
            ("resources/docs",),
            {"recursive": True, "wait": False},
            {"uri": "viking://resources/docs", "task_id": "delete-1", "queue_status": "queued"},
        ),
        (
            "mkdir",
            ("resources/docs",),
            {"as_item": True},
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
            {"from": "viking://resources/a", "to": "viking://resources/b"},
        ),
        ("delete_session", ("session-1",), {}, {"session_id": "session-1"}),
        ("delete", (), {}, {"session_id": "session-1"}),
    ],
)
async def test_operation_returns_server_result(
    client_type, method, args, kwargs, expected, sdk_transport
):
    sdk_transport(lambda request: httpx.Response(200, json={"status": "ok", "result": expected}))
    client = client_type(url="http://localhost:1933")
    async_client = client if client_type is AsyncHTTPClient else client._async_client
    await async_client.initialize()
    try:
        target = client.session("session-1") if method == "delete" else client
        result = getattr(target, method)(*args, **kwargs)
        if client_type is AsyncHTTPClient:
            result = await result
        assert result == expected
    finally:
        await async_client.close()
