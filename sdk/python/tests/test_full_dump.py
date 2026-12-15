# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import hashlib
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
        if request.url.path == "/api/v1/pack/backup-full":
            assert json.loads(request.content) == {"max_part_size": 2048}
        elif request.url.path.endswith("/download-full/task/0"):
            return httpx.Response(200, content=b"full-dump-file")
        elif request.url.path == "/api/v1/pack/upload-full":
            assert b"full-dump-file" in request.content
            return httpx.Response(200, json={"status": "ok", "result": {"temp_file_id": "shared"}})
        else:
            assert json.loads(request.content) == {
                "files": [{"path": "full-dump.json", "temp_file_id": "shared"}]
            }
        return httpx.Response(
            202, json={"status": "ok", "result": {"task_id": "task", "status": "accepted"}}
        )

    client = client_type(url="http://testserver")
    async_client = client if client_type is AsyncHTTPClient else client._async_client
    async_client._http = httpx.AsyncClient(
        base_url="http://testserver", transport=httpx.MockTransport(handle)
    )
    try:

        async def call(result):
            return await result if client_type is AsyncHTTPClient else result

        assert (await call(client.backup_full_ovpack(max_part_size=2048)))["task_id"] == "task"
        path = str(tmp_path / "nested" / "full-dump.json")
        sha = hashlib.sha256(b"full-dump-file").hexdigest()
        await call(client.download_full_ovpack_file("task", 0, path, sha256=sha))
        upload = await call(client.upload_full_ovpack_file(path))
        assert (await call(client.restore_full_ovpack({"full-dump.json": upload})))[
            "status"
        ] == "accepted"
        assert calls == [
            "/api/v1/pack/backup-full",
            "/api/v1/pack/download-full/task/0",
            "/api/v1/pack/upload-full",
            "/api/v1/pack/restore-full",
        ]
    finally:
        await async_client.close()
