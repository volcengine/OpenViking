# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock

import pytest

from openviking.models.embedder.base import EmbedResult


async def post(client, path, **payload):
    response = await client.post(f"/api/v1/{path}", json=payload)
    assert response.status_code == 200, response.text
    return response.json()["result"]


async def test_item_search_keeps_member_and_root_roles_separate(client, service, monkeypatch):
    dim = service.viking_fs._get_vector_store().vector_dim
    monkeypatch.setattr(
        "openviking.models.embedder.base.embed_compat",
        AsyncMock(return_value=EmbedResult(dense_vector=[0.1] * dim)),
    )
    root = "viking://resources/item"
    attrs = {"asset_id": "V1"}
    receipt = await post(client, "fs/mkdir", uri=root, as_item=True, item_attrs=attrs)
    members = [f"{root}/a.md", f"{root}/b.md"]
    for uri in members:
        await post(
            client,
            "content/write",
            uri=uri,
            content="a boy on the beach",
            wait=True,
            processing_mode="vectors_only",
        )
    query = {"query": "beach", "target_uri": root, "level": [2]}
    ordinary = await post(client, "search/find", **query)
    assert {hit["uri"] for hit in ordinary["resources"]} == set(members)
    assert all("item_uuid" not in hit for hit in ordinary["resources"])

    predicate = {"op": "must", "field": "item_attrs", "conds": ["asset_id=V1"]}
    for aggregation in ("max", "sum"):
        result = await post(
            client,
            "search/search",
            **query,
            search_as_item={"aggregation": aggregation},
            filter=predicate,
        )
        assert set(result) == {"memories", "resources", "skills", "total"}
        (item,) = result["resources"]
        assert (item["uri"], item["item_uuid"], item["item_attrs"]) == (
            root,
            receipt["item_uuid"],
            attrs,
        )
        scores = [hit["score"] for hit in ordinary["resources"]]
        assert item["score"] == pytest.approx(max(scores) if aggregation == "max" else sum(scores))
    result = await post(
        client,
        "search/find",
        query="",
        target_uri=root,
        search_as_item={},
        filter=predicate,
    )
    assert [(hit["uri"], hit["score"]) for hit in result["resources"]] == [(root, 0.0)]
