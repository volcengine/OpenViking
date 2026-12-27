# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Error and observer contracts against a locally started HTTP server."""

from uuid import uuid4

import httpx
import pytest

from openviking_cli.client.http import AsyncHTTPClient
from openviking_cli.client.sync_http import SyncHTTPClient
from openviking_cli.exceptions import InvalidURIError, NotFoundError


def test_keep_alive_session_lookup_and_create(server_url):
    """A business 404 must not poison the next request on the same socket."""
    with httpx.Client(base_url=server_url, trust_env=False) as client:
        first = client.get("/health")
        assert first.status_code == 200
        stream = first.extensions["network_stream"]

        def check(response, status):
            assert response.extensions["network_stream"] is stream
            assert response.status_code == status, response.text
            return response.json()

        check(client.get("/health"), 200)
        for _ in range(2):
            sid = f"keepalive-{uuid4().hex}"
            path = f"/api/v1/sessions/{sid}"
            missing = check(client.get(path), 404)
            assert missing["error"]["message"] == f"Session {sid} not found"
            check(client.post("/api/v1/sessions", json={"session_id": sid}), 200)
            assert check(client.get(path), 200)["result"]["session_id"] == sid


@pytest.mark.asyncio
async def test_stat_not_found(server_url):
    client = AsyncHTTPClient(url=server_url)
    await client.initialize()
    try:
        with pytest.raises(NotFoundError) as missing:
            await client.stat("viking://resources/missing.md")
        with pytest.raises(InvalidURIError) as invalid:
            await client.stat("viking://nonexistent/path")
    finally:
        await client.close()

    assert missing.value.code == "NOT_FOUND"
    assert invalid.value.code == "INVALID_URI"


def test_observer_access(server_url):
    client = SyncHTTPClient(url=server_url)
    client.initialize()
    try:
        queue = client.queue_status(format="json")
        vikingdb = client.vikingdb_status(format="json")
        system = client.get_status(format="json")
    finally:
        client.close()

    assert queue["name"] == "queue" and "pending" in queue["status"]["summary"]
    assert vikingdb["name"] == "vikingdb" and vikingdb["status"]["backend"] == "local"
    assert system["components"]["queue"]["name"] == queue["name"]
    assert system["components"]["vikingdb"]["name"] == vikingdb["name"]
    assert system["is_healthy"] == all(
        component["is_healthy"] for component in system["components"].values()
    )
