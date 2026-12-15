# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import json

import httpx
import pytest
from openviking_sdk import AsyncHTTPClient, SyncHTTPClient


@pytest.mark.asyncio
@pytest.mark.parametrize("client_type", [AsyncHTTPClient, SyncHTTPClient])
async def test_full_dump_clients(tmp_path, client_type):
    calls = []

    def handle(request):
        calls.append(request.url.path)
        if request.url.path.endswith("backup"):
            assert json.loads(request.content) == {"include_vectors": True, "max_part_size": 2048}
            return httpx.Response(200, content=b"full-dump-archive")
        if request.url.path.endswith("upload"):
            assert b"full-dump-archive" in request.content
            return httpx.Response(200, json={"status": "ok", "result": {"temp_file_id": "dump"}})
        assert json.loads(request.content) == {"temp_file_id": "dump", "maintenance": True}
        return httpx.Response(200, json={"status": "ok", "result": {"restored": True}})

    client = client_type(url="http://testserver")
    async_client = client if client_type is AsyncHTTPClient else client._async_client
    async_client._http = httpx.AsyncClient(
        base_url="http://testserver", transport=httpx.MockTransport(handle)
    )
    try:
        result = client.backup_full_dump(str(tmp_path / "nested" / "dump"), max_part_size=2048)
        path = await result if client_type is AsyncHTTPClient else result
        assert path == str(tmp_path / "nested" / "dump.zip")
        result = client.restore_full_dump(path, maintenance=True)
        assert (await result if client_type is AsyncHTTPClient else result) == {"restored": True}
        with pytest.raises(ValueError, match="maintenance"):
            result = client.restore_full_dump(path, maintenance=False)
            if client_type is AsyncHTTPClient:
                await result
        assert calls == [
            "/api/v1/pack/full-dump/backup",
            "/api/v1/pack/full-dump/upload",
            "/api/v1/pack/full-dump/restore",
        ]
    finally:
        await async_client.close()
