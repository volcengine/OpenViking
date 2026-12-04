# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock

import pytest

from openviking.storage.vectordb_adapters.local_adapter import LocalCollectionAdapter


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
async def test_unsupported_index_rejects_item_search_before_embedding(
    client, monkeypatch, endpoint, payload
):
    monkeypatch.setattr(LocalCollectionAdapter, "supports_item_search", False)
    embed = AsyncMock()
    monkeypatch.setattr("openviking.models.embedder.base.embed_compat", embed)

    response = await client.post(
        f"/api/v1/search/{endpoint}", json={**payload, "search_as_item": True}
    )

    assert response.status_code == 501, response.text
    assert response.json()["error"]["code"] == "UNIMPLEMENTED"
    embed.assert_not_awaited()


async def test_unsupported_index_rejects_item_mkdir_and_allows_ordinary_mkdir(client, monkeypatch):
    monkeypatch.setattr(LocalCollectionAdapter, "supports_item_search", False)
    uri = "viking://resources/item"
    response = await client.post("/api/v1/fs/mkdir", json={"uri": uri, "as_item": True})
    assert response.status_code == 501, response.text
    assert response.json()["error"]["code"] == "UNIMPLEMENTED"

    ordinary = await client.post("/api/v1/fs/mkdir", json={"uri": uri})
    assert ordinary.status_code == 200, ordinary.text


async def _post(client, path, **payload):
    response = await client.post(f"/api/v1/{path}", json=payload)
    assert response.status_code == 200, response.text
    return response.json()["result"]


async def test_local_item_search_aggregates_members_and_returns_root_attrs(client, service):
    root = "viking://resources/item"
    child = f"{root}/child"
    attrs = {"asset_id": "V1"}
    receipt = await _post(client, "fs/mkdir", uri=root, as_item=True, item_attrs=attrs)
    await _post(client, "fs/mkdir", uri=child, as_item=True, item_attrs={"asset_id": "V2"})
    replay = await _post(client, "fs/mkdir", uri=root, as_item=True, item_attrs=attrs)
    assert replay == receipt
    paths = [f"{child}/a.md", f"{child}/b.md"]
    for path in paths:
        await _post(
            client,
            "content/write",
            uri=path,
            content="a boy on the beach",
            tags=["kind=video"],
            wait=True,
            processing_mode="vectors_only",
        )
    await service.resources.wait_processed()
    query = {"query": "beach", "target_uri": root, "level": [2]}
    ordinary = await _post(client, "search/find", **query)
    assert {hit["uri"] for hit in ordinary["resources"]} == set(paths)
    scores = [hit["score"] for hit in ordinary["resources"]]
    result = await _post(
        client,
        "search/find",
        **query,
        search_as_item=True,
        args={"aggregation": "sum"},
        tags=["kind=video", "asset_id=V1"],
    )
    (hit,) = result["resources"]
    assert (hit["uri"], hit["item_uuid"], hit["item_attrs"]) == (
        root,
        receipt["item_uuid"],
        attrs,
    )
    assert hit["score"] == pytest.approx(sum(scores))

    # Only the outer root matches the attribute branch. The child also matches
    # the other branch, but only through one evidence member.
    filters = {
        "op": "or",
        "conds": [
            {"op": "must", "field": "item_attrs", "conds": ["asset_id=V1"]},
            {"op": "must", "field": "uri", "conds": [paths[0]], "para": "-d=0"},
        ],
    }
    filtered = await _post(
        client,
        "search/find",
        query="",
        target_uri=root,
        level=[2],
        search_as_item=True,
        filter=filters,
    )
    assert {
        hit["uri"]: (hit["score"], hit["item_extra_info"]["candidate_members_count"])
        for hit in filtered["resources"]
    } == {root: (0.0, 2), child: (0.0, 1)}

    # Both attributes have the same eligible files, but belong to different roots.
    both_attrs = await _post(
        client,
        "search/find",
        query="",
        target_uri=root,
        level=[2],
        search_as_item=True,
        filter={
            "op": "and",
            "conds": [
                {"op": "must", "field": "item_attrs", "conds": ["asset_id=V1"]},
                {"op": "must", "field": "item_attrs", "conds": ["asset_id=V2"]},
            ],
        },
    )
    assert both_attrs["resources"] == []


async def test_local_item_directory_move_and_delete_preserve_declaration_lifecycle(client):
    root = "viking://resources/item"
    moved = "viking://resources/item-moved"
    child = f"{root}/child"
    attrs = {"asset_id": "V1"}
    parent_receipt = await _post(client, "fs/mkdir", uri=root, as_item=True, item_attrs=attrs)
    child_receipt = await _post(client, "fs/mkdir", uri=child, as_item=True)

    await _post(client, "fs/mv", from_uri=root, to_uri=moved)
    parent = await _post(client, "fs/mkdir", uri=moved, as_item=True, item_attrs=attrs)
    child = await _post(client, "fs/mkdir", uri=f"{moved}/child", as_item=True)
    assert parent["item_uuid"] == parent_receipt["item_uuid"]
    assert child["item_uuid"] == child_receipt["item_uuid"]

    response = await client.delete(
        "/api/v1/fs", params={"uri": moved, "recursive": True, "wait": True}
    )
    assert response.status_code == 200, response.text
    recreated = await _post(client, "fs/mkdir", uri=moved, as_item=True)
    assert recreated["item_uuid"] != parent["item_uuid"]
    await _post(client, "fs/mv", from_uri=moved, to_uri="viking://system/item-archive")
    after_archive = await _post(client, "fs/mkdir", uri=moved, as_item=True)
    assert after_archive["item_uuid"] != recreated["item_uuid"]


async def test_item_move_conflict_keeps_both_existing_directories(client):
    source = "viking://resources/source-item"
    target = "viking://resources/target-item"
    source_item = await _post(client, "fs/mkdir", uri=source, as_item=True)
    target_item = await _post(client, "fs/mkdir", uri=target, as_item=True)
    response = await client.post("/api/v1/fs/mv", json={"from_uri": source, "to_uri": target})
    assert response.status_code == 400, response.text
    assert await _post(client, "fs/mkdir", uri=source, as_item=True) == source_item
    assert await _post(client, "fs/mkdir", uri=target, as_item=True) == target_item


async def test_local_item_keyword_search_still_requires_full_text_backend(client):
    response = await client.post(
        "/api/v1/search/search",
        json={"query": "term", "search_as_item": True, "search_type": "keywords"},
    )
    assert response.status_code == 501, response.text
