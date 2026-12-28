# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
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


@pytest.mark.parametrize("endpoint", ["find", "search"])
async def test_item_hit_returns_registered_original_without_download_check(
    client, service, monkeypatch, endpoint
):
    fs = service.search._ensure_initialized()
    storage = fs._get_vector_store()
    prefix = "viking://resources/books/"
    bucket = "viking://buckets/resources/books/"
    references = {
        "algebra": bucket + "algebra/mathbook.pdf",
        "legacy": None,
        "unsafe": bucket + "unsafe/C:notes.pdf",
        "denied": bucket + "denied/private.pdf",
        "wrong-parent": bucket + "algebra/mathbook.pdf",
        "replaced": bucket + "replaced/old.pdf",
    }
    groups = [
        {"item_id": name, "item_uri": prefix + name, "item_score": 1.0, "item_attrs": {}}
        for name in references
    ]
    roots = {
        prefix + name: {
            "uri": prefix + name,
            "item_uuids": [name if name != "replaced" else "new-item"],
            "description": json.dumps({"item_extra_info": {"bucket_uri": ref}}) if ref else "{}",
        }
        for name, ref in references.items()
    }
    monkeypatch.setattr(storage, "require_item_support", AsyncMock())
    monkeypatch.setattr(storage, "search_items_in_tenant", AsyncMock(return_value=groups))
    lookup = AsyncMock(return_value=roots)
    monkeypatch.setattr(storage, "get_item_roots", lookup)
    permission = fs._can_access_many

    async def can_read(uris, ctx, **kwargs):
        assert not any(u.startswith(bucket) for u in uris), "Item search must not check downloads"
        return await permission(uris, ctx, **kwargs)

    monkeypatch.setattr(fs, "_can_access_many", can_read)
    response = await client.post(
        f"/api/v1/search/{endpoint}", json={"query": "book", "search_as_item": True}
    )
    assert response.status_code == 200, response.text
    hits = response.json()["result"]["resources"]
    assert [hit["uri"] for hit in hits] == list(roots)
    assert {
        hit["item_uuid"]: hit["item_extra_info"] for hit in hits if "item_extra_info" in hit
    } == {name: {"bucket_uri": references[name]} for name in ("algebra", "denied")}
    lookup.assert_awaited_once()


@pytest.mark.parametrize("endpoint", ["find", "search"])
async def test_item_root_lookup_timeout_omits_only_optional_reference(
    client, service, monkeypatch, endpoint
):
    store = service.search._ensure_initialized()._get_vector_store()
    uri = "viking://resources/books/algebra"
    group = {
        "item_id": "algebra",
        "item_uri": uri,
        "item_score": 0.8,
        "item_attrs": {"kind": "math"},
    }
    monkeypatch.setattr(store, "require_item_support", AsyncMock())
    monkeypatch.setattr(store, "search_items_in_tenant", AsyncMock(return_value=[group]))
    monkeypatch.setattr(store, "get_item_roots", AsyncMock(side_effect=TimeoutError()))
    response = await client.post(
        f"/api/v1/search/{endpoint}", json={"query": "book", "search_as_item": True}
    )
    assert response.status_code == 200, response.text
    (hit,) = response.json()["result"]["resources"]
    assert (hit["uri"], hit["item_uuid"], hit["score"], hit["item_attrs"]) == (
        uri,
        "algebra",
        0.8,
        {"kind": "math"},
    )
    assert "item_extra_info" not in hit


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
