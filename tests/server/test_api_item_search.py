# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock

import pytest


@pytest.mark.parametrize(
    ("endpoint", "payload"),
    [
        ("find", {"query": "test"}),
        ("search", {"query": "test"}),
        ("search", {"query": "test", "search_type": "keywords"}),
        ("find", {"tags": ["kind=video"]}),
        ("search", {"tags": ["kind=video"]}),
    ],
    ids=["find", "search", "keywords", "filter-only-find", "filter-only-search"],
)
async def test_local_index_rejects_item_search_before_embedding(
    client, monkeypatch, endpoint, payload
):
    embed = AsyncMock()
    monkeypatch.setattr("openviking.models.embedder.base.embed_compat", embed)

    response = await client.post(
        f"/api/v1/search/{endpoint}", json={**payload, "search_as_item": True}
    )

    assert response.status_code == 501, response.text
    assert response.json()["error"]["code"] == "UNIMPLEMENTED"
    embed.assert_not_awaited()


async def test_local_index_rejects_item_mkdir_and_allows_ordinary_mkdir(client):
    uri = "viking://resources/item"
    response = await client.post("/api/v1/fs/mkdir", json={"uri": uri, "as_item": True})
    assert response.status_code == 501, response.text
    assert response.json()["error"]["code"] == "UNIMPLEMENTED"

    ordinary = await client.post("/api/v1/fs/mkdir", json={"uri": uri})
    assert ordinary.status_code == 200, ordinary.text

    skill_payload = {
        "data": {
            "name": "opt-in-skill",
            "description": "Skill item opt-in test",
            "content": "# Skill",
        }
    }
    bad_skill = await client.post("/api/v1/skills", json={**skill_payload, "as_item": "true"})
    assert bad_skill.status_code == 400, bad_skill.text
    assert bad_skill.json()["error"]["code"] == "INVALID_ARGUMENT"

    rejected_skill = await client.post("/api/v1/skills", json={**skill_payload, "as_item": True})
    assert rejected_skill.status_code == 501, rejected_skill.text
    assert rejected_skill.json()["error"]["code"] == "UNIMPLEMENTED"

    ordinary_skill = await client.post("/api/v1/skills", json=skill_payload)
    assert ordinary_skill.status_code == 200, ordinary_skill.text
