# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock

import pytest

from openviking.models.embedder.base import EmbedResult
from openviking.storage.vectordb.engine import CatalogEngine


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
    child = f"{root}/child"
    await post(client, "fs/mkdir", uri=child, as_item=True, item_attrs={"asset_id": "V2"})
    members = [f"{child}/a.md", f"{child}/b.md"]
    for uri in members:
        await post(
            client,
            "content/write",
            uri=uri,
            content="a boy on the beach",
            tags=["kind=video"],
            wait=True,
            processing_mode="vectors_only",
        )
    await service.resources.wait_processed()
    query = {"query": "beach", "target_uri": root, "level": [2]}
    ordinary = await post(client, "search/find", **query)
    assert {hit["uri"] for hit in ordinary["resources"]} == set(members)
    assert all("item_uuid" not in hit for hit in ordinary["resources"])
    scores = [hit["score"] for hit in ordinary["resources"]]

    for tags, expected in [
        (["kind=video"], {root, child}),
        (["asset_id=V1"], {root}),
        (["asset_id=V2"], {child}),
        (["Kind=Video", "asset_id=V1"], {root}),
        (["kind=audio", "asset_id=V1"], set()),
    ]:
        tagged = await post(
            client,
            "search/find",
            query="",
            target_uri=root,
            level=[2],
            search_as_item=True,
            tags=tags,
        )
        assert {hit["uri"] for hit in tagged["resources"]} == expected
    ungrouped = await post(
        client,
        "search/find",
        query="",
        target_uri=root,
        level=[2],
        search_as_item=False,
        tags=["asset_id=V1"],
    )
    assert ungrouped["total"] == 0

    predicate = {"op": "must", "field": "item_attrs", "conds": ["asset_id=V1"]}
    aggregate = CatalogEngine.aggregate_filter

    def retry_after_change(catalog, index, store, row, request, matches=None, *, query=None):
        assert matches is None and query is not None
        monkeypatch.setattr(CatalogEngine, "aggregate_filter", aggregate)
        catalog.execute(
            {
                "op": "declare_item",
                "scope": request["scope"],
                "uri": f"{root}/new",
                "item_uuids": ["new"],
            }
        )
        return None

    monkeypatch.setattr(CatalogEngine, "aggregate_filter", retry_after_change)
    for endpoint, args, score in [
        ("search", {}, max(scores)),
        ("search", {"aggregation": "sum"}, sum(scores)),
        ("find", {"aggregation": "sum"}, sum(scores)),
    ]:
        result = await post(
            client,
            f"search/{endpoint}",
            **query,
            search_as_item=True,
            args=args,
            **({"tags": ["Kind=Video", "asset_id=V1"]} if args else {"filter": predicate}),
        )
        assert set(result) == {"memories", "resources", "skills", "total"}
        (item,) = result["resources"]
        assert (item["uri"], item["item_uuid"], item["item_attrs"]) == (
            root,
            receipt["item_uuid"],
            attrs,
        )
        assert item["score"] == pytest.approx(score)

    result = await post(
        client,
        "search/find",
        query="",
        target_uri=root,
        level=[2],
        search_as_item=True,
        filter={
            "op": "or",
            "conds": [
                predicate,
                {"op": "must", "field": "uri", "conds": [members[0]], "para": "-d=0"},
            ],
        },
    )
    assert {
        hit["uri"]: (hit["score"], hit["item_extra_info"]["candidate_members_count"])
        for hit in result["resources"]
    } == {root: (0.0, 2), child: (0.0, 1)}
