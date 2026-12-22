# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock

import pytest


@pytest.mark.parametrize(
    ("endpoint", "payload", "status", "code"),
    [
        ("find", {"query": "test"}, 501, "UNIMPLEMENTED"),
        ("search", {"query": "test"}, 501, "UNIMPLEMENTED"),
        ("search", {"query": "test", "search_type": "keywords"}, 501, "UNIMPLEMENTED"),
        ("find", {"tags": ["kind=video"]}, 400, "INVALID_ARGUMENT"),
        ("search", {"tags": ["kind=video"]}, 400, "INVALID_ARGUMENT"),
    ],
)
async def test_local_index_rejects_item_search_before_embedding(
    client, monkeypatch, endpoint, payload, status, code
):
    embed = AsyncMock()
    monkeypatch.setattr("openviking.models.embedder.base.embed_compat", embed)
    response = await client.post(
        f"/api/v1/search/{endpoint}", json={**payload, "search_as_item": True}
    )
    assert response.status_code == status and response.json()["error"]["code"] == code
    embed.assert_not_awaited()


@pytest.mark.parametrize(
    ("path", "body"),
    [
        ("/api/v1/fs/mkdir", {"uri": "viking://resources/item"}),
        ("/api/v1/skills", {"data": {"name": "s", "description": "d", "content": "# S"}}),
    ],
)
async def test_local_index_rejects_item_mkdir_and_allows_ordinary_mkdir(client, path, body):
    rejected = await client.post(path, json={**body, "as_item": True})
    assert rejected.status_code == 501 and rejected.json()["error"]["code"] == "UNIMPLEMENTED"
    assert (await client.post(path, json=body)).status_code == 200
