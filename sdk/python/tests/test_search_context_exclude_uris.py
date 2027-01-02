# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import json

import httpx
import pytest
from openviking_sdk import AsyncHTTPClient, SyncHTTPClient


@pytest.mark.asyncio
@pytest.mark.parametrize("client_type", [AsyncHTTPClient, SyncHTTPClient])
async def test_search_context_normalizes_exclude_uris(client_type):
    observed = []

    def handle(request):
        assert request.url.path == "/api/v1/search/search"
        observed.append(json.loads(request.content))
        return httpx.Response(
            200,
            json={
                "status": "ok",
                "result": {"entries": [], "rendered": "", "digest": "", "stats": {}},
            },
        )

    client = client_type(url="http://localhost:1933")
    async_client = client if client_type is AsyncHTTPClient else client._async_client
    async_client._http = httpx.AsyncClient(
        base_url="http://localhost:1933", transport=httpx.MockTransport(handle)
    )

    async def invoke(method, *args, **kwargs):
        result = method(*args, **kwargs)
        return await result if client_type is AsyncHTTPClient else result

    try:
        await invoke(
            client.search_context,
            "hello",
            options={
                "exclude_uris": [
                    "resources/excluded.md",
                    "/user/alice/memories/old.md",
                    "viking://resources/kept.md",
                    "~/memories/x.md",
                    "",
                ]
            },
        )
        await invoke(client.search_context, "hello")
        await invoke(client.search_context, "hello", options={"exclude_uris": []})

        assert observed[0]["exclude_uris"] == [
            "viking://resources/excluded.md",
            "viking://user/alice/memories/old.md",
            "viking://resources/kept.md",
            "viking://~/memories/x.md",
            "",
        ]
        assert "exclude_uris" not in observed[1]
        assert observed[2]["exclude_uris"] == []
    finally:
        await async_client.close()
