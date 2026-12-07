# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock

import pytest

from openviking.models.embedder.base import EmbedResult
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.vectordb.index.local_index import PersistentIndex
from openviking.storage.vectordb_adapters.local_adapter import LocalCollectionAdapter
from tests.server.test_api_local_input_security import _allow_admin_api_in_dev_mode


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


async def _write_searchable_file(client, uri, text="test content"):
    await _post(
        client, "content/write", uri=uri, content=text, wait=True, processing_mode="vectors_only"
    )


@pytest.fixture
def legacy_item_uri_spellings(service, monkeypatch):
    """Seed mixed-spelling declarations and vectors as stored before URI normalization."""
    fs = service.viking_fs
    indexed_uri_scope = fs._indexed_uri_scope

    async def preserve_stored_spelling(uri, ctx=None, *, item_identity=False):
        if item_identity:
            return uri, ()
        return await indexed_uri_scope(uri, ctx)

    monkeypatch.setattr(fs, "_indexed_uri_scope", preserve_stored_spelling)


async def _listed_child_uri(client, parent):
    listing = await client.get("/api/v1/fs/ls", params={"uri": parent})
    assert listing.status_code == 200, listing.text
    (child,) = listing.json()["result"]
    return child["uri"]


async def test_local_item_search_aggregates_members_and_returns_root_attrs(client, service):
    root = "viking://resources/item"
    child = f"{root}/child"
    attrs = {"asset_id": "V1"}
    receipt = await _post(client, "fs/mkdir", uri=root, as_item=True, item_attrs=attrs)
    await _post(client, "fs/mkdir", uri=child, as_item=True, item_attrs={"asset_id": "V2"})
    replay = await _post(client, "fs/mkdir", uri=root, as_item=True, item_attrs=attrs)
    assert replay == receipt
    paths = [f"{child}/a.md", f"{child}/clip;cut.md"]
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
    assert set(hit["item_extra_info"]["candidate_members_uri"]) == set(paths)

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


@pytest.mark.parametrize("as_item", [False, True], ids=["ordinary", "item"])
async def test_remove_long_logical_uri_cleans_local_index(
    client, service, as_item, legacy_item_uri_spellings
):
    root = "viking://resources/" + "树" * 90
    path = f"{root}/doc.md"
    await _post(client, "fs/mkdir", uri=root, as_item=as_item)
    await _write_searchable_file(client, path)
    fs = service.viking_fs
    listed_root = fs._path_to_uri(fs._uri_to_path(root))
    assert listed_root != root
    listed_path = f"{listed_root}/legacy.md"
    await _write_searchable_file(client, listed_path)
    query = {"query": "content", "target_uri": root, "level": [2]}
    listed_query = {**query, "target_uri": listed_root}
    before = await _post(client, "search/find", **query)
    assert [hit["uri"] for hit in before["resources"]] == [path]
    listed_before = await _post(client, "search/find", **listed_query)
    assert [hit["uri"] for hit in listed_before["resources"]] == [listed_path]

    deleted = await client.delete(
        "/api/v1/fs", params={"uri": root, "recursive": True, "wait": True}
    )
    assert deleted.status_code == 200, deleted.text
    after = await _post(client, "search/find", **query, search_as_item=as_item)
    assert after["resources"] == []
    listed_after = await _post(client, "search/find", **listed_query)
    assert listed_after["resources"] == []
    if as_item:
        await _post(client, "fs/mkdir", uri=root)
        await _write_searchable_file(client, path)
        recreated = await _post(client, "search/find", **query, search_as_item=True)
        assert recreated["resources"] == []


async def test_local_item_move_preserves_long_member_uri(client):
    source, target = "viking://resources/from", "viking://resources/to"
    name = "树" * 90 + ".md"
    item = await _post(client, "fs/mkdir", uri=source, as_item=True)
    await _write_searchable_file(client, f"{source}/{name}")

    await _post(client, "fs/mv", from_uri=source, to_uri=target)
    read = await client.get("/api/v1/content/read", params={"uri": f"{target}/{name}"})
    assert read.status_code == 200, read.text
    assert read.json()["result"] == "test content"
    old = await _post(client, "search/find", query="content", target_uri=source, level=[2])
    assert old["resources"] == []
    found = await _post(
        client, "search/find", query="content", target_uri=target, level=[2], search_as_item=True
    )
    (hit,) = found["resources"]
    assert hit["item_uuid"] == item["item_uuid"]
    assert hit["item_extra_info"]["candidate_members_uri"] == [f"{target}/{name}"]


@pytest.mark.parametrize("initial_child", ["logical", "listed_parent", "ordinary_parent"])
async def test_local_item_short_uri_reuses_uuid_and_vectors(
    client, service, monkeypatch, initial_child
):
    parent = "viking://resources/item-alias"
    outer = f"{parent}/" + "树" * 90
    child_name = "竹" * 90
    full = f"{outer}/{child_name}"
    first, latest = "first alias evidence", "latest alias evidence"
    _distinguish_write_versions(service, monkeypatch, first, latest)

    await _post(client, "fs/mkdir", uri=parent)
    await _post(client, "fs/mkdir", uri=outer, as_item=initial_child != "ordinary_parent")
    listed_outer = await _listed_child_uri(client, parent)
    initial = f"{listed_outer}/{child_name}" if initial_child == "listed_parent" else full
    attrs = {"kind": "child"}
    item = await _post(client, "fs/mkdir", uri=initial, as_item=True, item_attrs=attrs)
    assert item["uri"] == full
    listed = await _listed_child_uri(client, listed_outer)
    assert listed != full

    member = f"{full}/doc.md"
    listed_member = f"{listed}/doc.md"
    await _write_searchable_file(client, member, first)
    fs = service.viking_fs
    store = fs._get_vector_store()
    ctx = fs._ctx_or_default(None)
    member_id = vector_record_id(ctx.account_id, member, level=2)
    alias_id = vector_record_id(ctx.account_id, listed_member, level=2)
    (original,) = await store.get_strict([member_id], ctx=ctx)
    # Simulate an existing alias row written by a prior version.
    await store.upsert({**original, "id": alias_id, "uri": listed_member}, ctx=ctx)
    if initial_child == "ordinary_parent":
        await _post(
            client,
            "content/batch-write",
            root_uri=listed,
            operations=[{"uri": listed_member, "content": latest}],
            wait=True,
            processing_mode="vectors_only",
        )
    else:
        await _write_searchable_file(client, listed_member, latest)
    other = f"{full}/other.md"
    await _write_searchable_file(client, f"{listed}/other.md")
    await service.resources.wait_processed()

    for _ in range(2):
        replay = await _post(client, "fs/mkdir", uri=listed, as_item=True, item_attrs=attrs)
        assert replay == item
        for endpoint, scope in (("find", full), ("search", listed), ("find", listed_outer)):
            result = await _post(
                client,
                f"search/{endpoint}",
                query="evidence",
                target_uri=scope,
                level=[2],
                filter={"op": "must", "field": "item_attrs", "conds": ["kind=child"]},
                search_as_item=True,
            )
            (hit,) = result["resources"]
            assert hit["item_uuid"] == item["item_uuid"]
            assert hit["item_attrs"] == attrs
            info = hit["item_extra_info"]
            assert info["candidate_members_count"] == 2
            assert set(info["candidate_members_uri"]) == {member, other}
        (record,) = await store.get_strict([member_id, alias_id], ctx=ctx)
        assert record["vector"][:2] == [0.0, 1.0]
        assert await fs.read_file(listed_member, ctx=ctx) == latest
        assert not await store.catalog_execute({"op": "declare_item", "uri": listed}, ctx=ctx)
        store._shared_adapter.close()


@pytest.mark.parametrize(
    ("first_listed", "stored_split"),
    [(False, False), (True, False), (False, True)],
    ids=["long-first", "short-first", "split-existing"],
)
async def test_item_siblings_share_parent_across_uri_spellings(
    client, service, monkeypatch, first_listed, stored_split
):
    base = "viking://resources/item-siblings"
    parent = f"{base}/" + "树" * 90
    fs = service.viking_fs
    await fs.mkdir(base)
    await fs.mkdir(parent)
    listed = await _listed_child_uri(client, base)
    assert listed != parent
    left_parent, right_parent = (listed, parent) if first_listed else (parent, listed)
    items = []
    indexed_uri_scope = fs._indexed_uri_scope

    async def preserve_stored_spelling(uri, ctx=None, *, item_identity=False):
        if item_identity:
            return uri, ()
        return await indexed_uri_scope(uri, ctx)

    with monkeypatch.context() as patch:
        if stored_split:
            patch.setattr(fs, "_indexed_uri_scope", preserve_stored_spelling)
        for subtree, name in ((left_parent, "left"), (right_parent, "right")):
            root = f"{subtree}/{name}"
            items.append(await _post(client, "fs/mkdir", uri=root, as_item=True))
            await _write_searchable_file(client, f"{root}/doc.md")
    await service.resources.wait_processed()
    if not stored_split:
        assert items[0]["uri"].rsplit("/", 1)[0] == items[1]["uri"].rsplit("/", 1)[0]
    service.viking_fs._get_vector_store()._shared_adapter.close()

    for scope in (base, parent, listed):
        hits = (
            await _post(
                client,
                "search/find",
                query="evidence",
                target_uri=scope,
                level=[2],
                search_as_item=True,
            )
        )["resources"]
        assert {hit["item_uuid"] for hit in hits} == {item["item_uuid"] for item in items}
        assert all(hit["item_extra_info"]["candidate_members_count"] == 1 for hit in hits)


@pytest.mark.parametrize("vector_mode", ["recompute", "require"])
async def test_ovpack_refuses_overwrite_of_local_item_subtree(client, service, vector_mode):
    _allow_admin_api_in_dev_mode(client)
    source = "viking://resources/pack-source"
    parent = "viking://resources/pack-target"
    target = f"{parent}/pack-source"
    item_uri = f"{target}/child"
    await _post(client, "fs/mkdir", uri=source)
    await _write_searchable_file(client, f"{source}/incoming.md")
    await _post(client, "fs/mkdir", uri=parent)
    await _post(client, "fs/mkdir", uri=target)
    item = await _post(client, "fs/mkdir", uri=item_uri, as_item=True, item_attrs={"kind": "keep"})
    await _write_searchable_file(client, f"{item_uri}/original.md", "original content")
    await service.resources.wait_processed()

    exported = await client.post(
        "/api/v1/pack/export", json={"uri": source, "include_vectors": vector_mode == "require"}
    )
    assert exported.status_code == 200, exported.text
    uploaded = await client.post(
        "/api/v1/resources/temp_upload",
        files={"file": ("pack-source.ovpack", exported.content, "application/octet-stream")},
        data={"upload_mode": "shared"},
    )
    assert uploaded.status_code == 200, uploaded.text
    imported = await client.post(
        "/api/v1/pack/import",
        json={
            "temp_file_id": uploaded.json()["result"]["temp_file_id"],
            "parent": parent,
            "on_conflict": "overwrite",
            "vector_mode": vector_mode,
        },
    )
    assert imported.status_code == 409, imported.text
    assert "subtree containing Item declarations" in imported.text
    assert not await service.viking_fs.exists(f"{target}/incoming.md")
    original = await client.get("/api/v1/content/read", params={"uri": f"{item_uri}/original.md"})
    assert original.status_code == 200, original.text
    assert original.json()["result"] == "original content"
    (hit,) = (
        await _post(
            client,
            "search/find",
            query="original",
            target_uri=target,
            level=[2],
            search_as_item=True,
        )
    )["resources"]
    assert hit["item_uuid"] == item["item_uuid"]
    assert hit["item_attrs"] == {"kind": "keep"}


@pytest.mark.parametrize("operation", ["rm", "mv"])
@pytest.mark.parametrize(
    "indexed", ["vectors_only", "catalog_only", "item_with_members", "mixed_parent"]
)
async def test_listed_short_uri_resolves_before_removing_or_moving(
    client, service, operation, indexed, legacy_item_uri_spellings
):
    parent = "viking://resources/short-name"
    target = f"{parent}/moved"
    attrs = {"kind": "short-name"}
    as_item = indexed != "vectors_only"
    await _post(client, "fs/mkdir", uri=parent)
    if indexed == "mixed_parent":
        long_parent = f"{parent}/" + "竹" * 90
        await _post(client, "fs/mkdir", uri=long_parent, as_item=True)
        parent = await _listed_child_uri(client, parent)
    name = "树" * 90
    root = f"{parent}/{name}"
    creation = {"as_item": True, "item_attrs": attrs} if as_item else {}
    item = await _post(client, "fs/mkdir", uri=root, **creation)
    declared_items = {"": item["item_uuid"]} if as_item else {}
    listed = await _listed_child_uri(client, parent)
    assert listed != root
    source_uris = [root, listed]

    fs = service.viking_fs
    store = fs._get_vector_store()
    ctx = fs._ctx_or_default(None)
    members = []
    if indexed == "catalog_only":
        await service.resources.wait_processed()
        await store.delete_uris(ctx, [root], recursive=True)
    else:
        members.append("doc.md")
        await _write_searchable_file(client, f"{root}/doc.md")
    if indexed == "item_with_members":
        # A legacy row under the listed spelling can share the physical file,
        # or be the only index row for another file in the same directory.
        await _write_searchable_file(client, f"{listed}/doc.md")
        await _write_searchable_file(client, f"{listed}/legacy.md")
        nested = await _post(client, "fs/mkdir", uri=f"{listed}/nested", **creation)
        declared_items["/nested"] = nested["item_uuid"]
        members.append("legacy.md")
    if indexed == "mixed_parent":
        # The same directory has rows under two more spellings. Match the
        # persisted URI scopes instead of reconstructing one component at a time.
        fully_logical = f"{long_parent}/{name}"
        short_child = f"{long_parent}/{listed.rsplit('/', 1)[-1]}"
        source_uris.extend((fully_logical, short_child))
        for scope, member in ((fully_logical, "long.md"), (short_child, "mixed.md")):
            await _write_searchable_file(client, f"{scope}/{member}")
            members.append(member)
    await service.resources.wait_processed()
    store._shared_adapter.close()

    if operation == "rm":
        response = await client.delete(
            "/api/v1/fs", params={"uri": listed, "recursive": True, "wait": True}
        )
        assert response.status_code == 200, response.text
    else:
        await _post(client, "fs/mv", from_uri=listed, to_uri=target)
    await service.resources.wait_processed()
    store._shared_adapter.close()

    def member_ids(uri):
        return [vector_record_id(ctx.account_id, f"{uri}/{name}", level=2) for name in members]

    assert not await fs.exists(root)
    old_rows = await store.get_strict(
        [record_id for uri in source_uris for record_id in member_ids(uri)], ctx=ctx
    )
    assert not old_rows
    item_suffixes = list(declared_items) or [""]
    for old_uri in source_uris:
        for suffix in item_suffixes:
            assert not await store.catalog_execute(
                {"op": "declare_item", "uri": old_uri + suffix}, ctx=ctx
            )
    if operation == "mv":
        assert await fs.exists(target)
        new_rows = await store.get_strict(member_ids(target), ctx=ctx)
        assert {row["uri"] for row in new_rows} == {f"{target}/{name}" for name in members}
        for suffix in item_suffixes:
            declaration = await store.catalog_execute(
                {"op": "declare_item", "uri": target + suffix}, ctx=ctx
            )
            if as_item:
                assert declaration["item_uuid"] == declared_items[suffix]
                assert declaration["item_attrs"] == ["kind=short-name"]
            else:
                assert declaration == {}


def _distinguish_write_versions(service, monkeypatch, first, second):
    provider = service.embedding_provider
    embed = provider.embed

    async def distinguish_versions(account_id, content, *, is_query=False):
        result = await embed(account_id, content, is_query=is_query)
        text = str(content)
        if first in text:
            feature = 0
        elif second in text:
            feature = 1
        else:
            return result
        vector = [0.0] * len(result.dense_vector)
        vector[feature] = 1.0
        return EmbedResult(dense_vector=vector)

    monkeypatch.setattr(provider, "embed", distinguish_versions)


@pytest.mark.parametrize("latest_spelling", ["logical", "listed"])
async def test_local_item_move_keeps_latest_vector_after_writing_aliases(
    client, service, monkeypatch, latest_spelling, legacy_item_uri_spellings
):
    parent = "viking://resources/alias-writes"
    source = f"{parent}/" + "树" * 90
    target = f"{parent}/moved"
    first, second = "first version", "second version"
    _distinguish_write_versions(service, monkeypatch, first, second)
    await _post(client, "fs/mkdir", uri=parent)
    item = await _post(client, "fs/mkdir", uri=source, as_item=True)
    listed = await _listed_child_uri(client, parent)
    files = {"logical": f"{source}/doc.md", "listed": f"{listed}/doc.md"}
    newest = files[latest_spelling]
    oldest = next(uri for uri in files.values() if uri != newest)
    await _write_searchable_file(client, oldest, first)
    await _write_searchable_file(client, newest, second)
    await service.resources.wait_processed()
    store = service.viking_fs._get_vector_store()
    ctx = service.viking_fs._ctx_or_default(None)
    old_ids = [vector_record_id(ctx.account_id, uri, level=2) for uri in (oldest, newest)]
    before = {row["uri"]: row for row in await store.get_strict(old_ids, ctx=ctx)}
    assert before[oldest]["vector"][:2] == [1.0, 0.0]
    assert before[newest]["vector"][:2] == [0.0, 1.0]

    await _post(client, "fs/mv", from_uri=listed, to_uri=target)
    await service.resources.wait_processed()
    store._shared_adapter.close()
    assert not await store.get_strict(old_ids, ctx=ctx)
    result = await client.get("/api/v1/content/read", params={"uri": f"{target}/doc.md"})
    assert result.json()["result"] == second
    (record,) = await store.get_strict(
        [vector_record_id(ctx.account_id, f"{target}/doc.md", level=2)], ctx=ctx
    )
    assert record["vector"] == before[newest]["vector"]
    declaration = await store.catalog_execute({"op": "declare_item", "uri": target}, ctx=ctx)
    assert declaration["item_uuid"] == item["item_uuid"]


async def test_move_of_ordinary_short_uri_to_system_retires_local_vectors(client, service):
    parent = "viking://resources/alias-archive"
    source = f"{parent}/" + "树" * 90
    target = "viking://system/alias-archive"
    await _post(client, "fs/mkdir", uri=parent)
    await _post(client, "fs/mkdir", uri=source)
    listed = await _listed_child_uri(client, parent)
    members = [f"{source}/logical.md", f"{listed}/listed.md"]
    for uri in members:
        await _write_searchable_file(client, uri)
    await service.resources.wait_processed()
    fs = service.viking_fs
    store = fs._get_vector_store()
    ctx = fs._ctx_or_default(None)
    ids = [vector_record_id(ctx.account_id, uri, level=2) for uri in members]
    assert len(await store.get_strict(ids, ctx=ctx)) == len(members)

    await _post(client, "fs/mv", from_uri=listed, to_uri=target)
    await service.resources.wait_processed()
    store._shared_adapter.close()
    assert not await store.get_strict(ids, ctx=ctx)
    for uri in members:
        assert await fs.read_file(f"{target}/{uri.rsplit('/', 1)[-1]}", ctx=ctx) == "test content"


@pytest.mark.parametrize("nested", [False, True], ids=["short", "mixed"])
async def test_local_item_move_replaces_indexed_short_destination_entry(client, service, nested):
    source, target = "viking://resources/from", "viking://resources/to"
    name = "树" * 90
    item = await _post(client, "fs/mkdir", uri=source, as_item=True)
    await _post(client, "fs/mkdir", uri=f"{source}/{name}")
    listed_leaf = (await _listed_child_uri(client, source)).rsplit("/", 1)[-1]
    assert listed_leaf != name
    await _post(client, "fs/mkdir", uri=f"{target}/{listed_leaf}")
    source_suffix, target_suffix = name, listed_leaf
    if nested:
        child_name = "竹" * 90
        source_suffix += f"/{child_name}"
        target_suffix += f"/{child_name}"
        await _post(client, "fs/mkdir", uri=f"{source}/{source_suffix}")
        await _post(client, "fs/mkdir", uri=f"{target}/{target_suffix}")
    await _write_searchable_file(client, f"{source}/{source_suffix}/doc.md", "source evidence")
    await _write_searchable_file(client, f"{target}/{target_suffix}/doc.md", "old evidence")

    await _post(client, "fs/mv", from_uri=source, to_uri=target)
    await service.resources.wait_processed()
    fs = service.viking_fs
    store = fs._get_vector_store()
    ctx = fs._ctx_or_default(None)
    store._shared_adapter.close()
    assert not await store.get_strict(
        [vector_record_id(ctx.account_id, f"{target}/{target_suffix}/doc.md", level=2)], ctx=ctx
    )
    found = await _post(
        client, "search/find", query="evidence", target_uri=target, level=[2], search_as_item=True
    )
    (hit,) = found["resources"]
    assert hit["item_uuid"] == item["item_uuid"]
    assert hit["item_extra_info"]["candidate_members_count"] == 1
    assert hit["item_extra_info"]["candidate_members_uri"] == [f"{target}/{source_suffix}/doc.md"]


async def test_moving_parent_keeps_nested_item_and_latest_vector_together(
    client, service, monkeypatch, legacy_item_uri_spellings
):
    source, target = "viking://resources/nested-from", "viking://resources/nested-to"
    outer, inner = "竹" * 90, "树" * 90
    first, second = "first version", "second version"
    _distinguish_write_versions(service, monkeypatch, first, second)
    await _post(client, "fs/mkdir", uri=source)
    await _post(client, "fs/mkdir", uri=f"{source}/{outer}")
    listed_outer = await _listed_child_uri(client, source)
    mixed = f"{listed_outer}/{inner}"
    attrs = {"kind": "nested"}
    item = await _post(client, "fs/mkdir", uri=mixed, as_item=True, item_attrs=attrs)
    await _write_searchable_file(client, f"{mixed}/doc.md", first)
    await _write_searchable_file(client, f"{source}/{outer}/{inner}/doc.md", second)
    await service.resources.wait_processed()

    await _post(client, "fs/mv", from_uri=source, to_uri=target)
    await service.resources.wait_processed()
    fs = service.viking_fs
    store = fs._get_vector_store()
    ctx = fs._ctx_or_default(None)
    store._shared_adapter.close()
    found = await _post(
        client, "search/find", query="evidence", target_uri=target, level=[2], search_as_item=True
    )
    (hit,) = found["resources"]
    assert hit["item_uuid"] == item["item_uuid"]
    assert hit["item_attrs"] == attrs
    assert hit["item_extra_info"]["candidate_members_count"] == 1
    (member,) = hit["item_extra_info"]["candidate_members_uri"]
    (vector,) = await store.get_strict([vector_record_id(ctx.account_id, member, level=2)], ctx=ctx)
    assert vector["vector"][:2] == [0.0, 1.0]
    assert not await store.catalog_execute({"op": "declare_item", "uri": mixed}, ctx=ctx)


@pytest.mark.parametrize("entry", ["mkdir", "resource"])
async def test_failed_item_creation_retires_committed_declaration(
    client, service, monkeypatch, upload_temp_dir, entry
):
    root = "viking://resources/failed-creation"
    fs = service.viking_fs
    store = fs._get_vector_store()
    execute = store.catalog_execute

    async def fail_after_commit(request, **kwargs):
        result = await execute(request, **kwargs)
        if request.get("uri") == root and request.get("item_uuids"):
            raise OSError("declaration committed before acknowledgment failed")
        return result

    with monkeypatch.context() as patch:
        patch.setattr(store, "catalog_execute", fail_after_commit)
        fields = {"as_item": True, "item_attrs": {"kind": "failed"}}
        if entry == "mkdir":
            failed = await client.post("/api/v1/fs/mkdir", json={**fields, "uri": root})
        else:
            uploaded = await client.post(
                "/api/v1/resources/temp_upload",
                files={"file": ("doc.md", "test content", "text/markdown")},
            )
            assert uploaded.status_code == 200, uploaded.text
            failed = await client.post(
                "/api/v1/resources",
                json={
                    **fields,
                    "temp_file_id": uploaded.json()["result"]["temp_file_id"],
                    "to": root,
                    "wait": True,
                },
            )
    assert failed.status_code == 500, failed.text
    assert not await fs.exists(root)
    store._shared_adapter.close()

    await _post(client, "fs/mkdir", uri=root)
    await _write_searchable_file(client, f"{root}/doc.md")
    found = await _post(
        client, "search/find", query="content", target_uri=root, level=[2], search_as_item=True
    )
    assert found["resources"] == []


@pytest.mark.parametrize("failure", ["catalog", "files"])
async def test_interrupted_local_item_delete_does_not_leak_its_declaration(
    client, service, monkeypatch, failure
):
    from openviking.storage.viking_fs._local_move import recover_local_moves

    uri = "viking://resources/removed-item"
    fs = service.viking_fs
    store = fs._get_vector_store()
    original = await _post(client, "fs/mkdir", uri=uri, as_item=True, item_attrs={"kind": "old"})
    physical = fs._uri_to_path(uri)
    remove = fs._async_agfs.rm
    maintain = store.maintain_item_catalog

    async def fail_file_removal(path, **kwargs):
        result = await remove(path, **kwargs)
        if path == physical:
            raise OSError("directory removed before acknowledging the result")
        return result

    async def fail_catalog_delete(request, **kwargs):
        if request["op"] == "delete_subtree" and request["uri"] == uri:
            raise OSError("catalog deletion interrupted")
        return await maintain(request, **kwargs)

    params = {"uri": uri, "recursive": True, "wait": True}
    with monkeypatch.context() as patch:
        if failure == "catalog":
            patch.setattr(store, "maintain_item_catalog", fail_catalog_delete)
        else:
            patch.setattr(fs._async_agfs, "rm", fail_file_removal)
        response = await client.delete("/api/v1/fs", params=params)
    assert response.status_code == 500, response.text
    if failure == "catalog":
        assert await fs.exists(uri)
        declaration = await store.catalog_execute(
            {"op": "declare_item", "uri": uri}, ctx=fs._ctx_or_default(None)
        )
        assert declaration["item_uuid"] == original["item_uuid"]
        retry = await client.delete("/api/v1/fs", params=params)
        assert retry.status_code == 200, retry.text
    else:
        assert not await fs.exists(uri)

    store._shared_adapter.close()
    await recover_local_moves(fs)
    await _post(client, "fs/mkdir", uri=uri)
    path = f"{uri}/new.md"
    await _post(
        client,
        "content/write",
        uri=path,
        content="replacement",
        wait=True,
        processing_mode="vectors_only",
    )
    ordinary = await _post(client, "search/find", query="replacement", target_uri=uri, level=[2])
    assert ordinary["resources"][0]["uri"] == path
    grouped = await _post(
        client,
        "search/find",
        query="replacement",
        target_uri=uri,
        level=[2],
        search_as_item=True,
    )
    assert grouped["resources"] == []


async def test_item_move_conflict_keeps_both_existing_directories(client):
    source = "viking://resources/source-item"
    target = "viking://resources/target-item"
    source_item = await _post(client, "fs/mkdir", uri=source, as_item=True)
    target_item = await _post(client, "fs/mkdir", uri=target, as_item=True)
    response = await client.post("/api/v1/fs/mv", json={"from_uri": source, "to_uri": target})
    assert response.status_code == 400, response.text
    assert await _post(client, "fs/mkdir", uri=source, as_item=True) == source_item
    assert await _post(client, "fs/mkdir", uri=target, as_item=True) == target_item


@pytest.mark.parametrize(
    "interruption", ["before_transfer", "before_commit", "before_live_delete", "before_live_upsert"]
)
async def test_local_item_move_survives_interruption_and_retry(
    client, service, monkeypatch, interruption
):
    parent = "viking://resources/common-parent"
    parent_item = await _post(client, "fs/mkdir", uri=parent, as_item=True)
    source, target = f"{parent}/source-item", f"{parent}/moved-item"
    attrs = {"asset_id": "V1"}
    item = await _post(client, "fs/mkdir", uri=source, as_item=True, item_attrs=attrs)
    members = ["base.md", "clip;cut.md"]
    for name in members:
        await _post(
            client,
            "content/write",
            uri=f"{source}/{name}",
            content="a boy on the beach",
            wait=True,
            processing_mode="vectors_only",
        )
    await service.resources.wait_processed()

    class MoveInterrupted(BaseException):
        pass

    fs = service.viking_fs
    storage = fs._get_vector_store()
    maintain = storage.maintain_item_catalog

    def interrupt(*args, **kwargs):
        raise MoveInterrupted()

    async def stop_commit(request, *, ctx):
        if request["op"] != "move_subtree":
            return await maintain(request, ctx=ctx)
        raise MoveInterrupted()

    async def assert_groups(root):
        result = await _post(
            client,
            "search/find",
            query="beach",
            target_uri=parent,
            level=[2],
            search_as_item=True,
            args={"aggregation": "sum"},
        )
        hits = {hit["uri"]: hit for hit in result["resources"]}
        assert hits.keys() == {parent, root}
        assert hits[root]["item_uuid"] == item["item_uuid"]
        assert hits[root]["item_attrs"] == attrs
        assert hits[parent]["item_uuid"] == parent_item["item_uuid"]
        for hit in hits.values():
            info = hit["item_extra_info"]
            assert info["candidate_members_count"] == len(members)
            assert set(info["candidate_members_uri"]) == {f"{root}/{name}" for name in members}
        return hits[parent]["score"]

    original_sum = await assert_groups(source)
    with monkeypatch.context() as patch:
        if interruption == "before_transfer":
            patch.setattr(fs, "_update_vector_store_uris", interrupt)
        elif interruption == "before_commit":
            patch.setattr(storage, "maintain_item_catalog", stop_commit)
        else:
            # The Store has committed. The second failure leaves the live deletes applied.
            method = "delete_data" if interruption == "before_live_delete" else "upsert_data"
            patch.setattr(PersistentIndex, method, interrupt)
        with pytest.raises(MoveInterrupted):
            await _post(client, "fs/mv", from_uri=source, to_uri=target)

    committed = interruption in ("before_live_delete", "before_live_upsert")
    root, other = (target, source) if committed else (source, target)
    assert await assert_groups(root) == pytest.approx(original_sum)
    plain = await _post(client, "search/find", query="beach", target_uri=other, level=[2])
    assert plain["resources"] == []
    # A newer index timestamp followed by a normal snapshot must retain the single copy.
    await _post(client, "fs/mkdir", uri="viking://resources/unrelated")
    await _post(
        client,
        "content/write",
        uri="viking://resources/unrelated/other.md",
        content="unrelated document",
        wait=True,
        processing_mode="vectors_only",
    )
    await service.resources.wait_processed()
    storage._shared_adapter.close()
    assert await assert_groups(root) == pytest.approx(original_sum)
    await _post(client, "fs/mv", from_uri=source, to_uri=target)
    assert await assert_groups(target) == pytest.approx(original_sum)
    assert not await fs.exists(source)


@pytest.mark.parametrize(
    ("failure", "short_name"),
    [
        ("source_rm", False),
        ("partial_rm", False),
        ("clear_receipt", False),
        ("changed_source", False),
        ("reindexed_source", False),
        pytest.param("source_rm", True, id="short-name-source-rm"),
        pytest.param("clear_receipt", True, id="short-name-clear-receipt"),
    ],
)
async def test_local_item_cleanup_retry_preserves_later_writes(
    client, service, monkeypatch, failure, short_name
):
    source, target = "viking://resources/from", "viking://resources/to"
    if short_name:
        parent = "viking://resources/short-cleanup"
        await _post(client, "fs/mkdir", uri=parent)
        source = f"{parent}/" + "树" * 90
    item = await _post(client, "fs/mkdir", uri=source, as_item=True)
    from_uri = await _listed_child_uri(client, parent) if short_name else source

    async def write(root, text):
        await _post(
            client,
            "content/write",
            uri=f"{root}/doc.md",
            content=text,
            wait=True,
            processing_mode="vectors_only",
        )
        await service.resources.wait_processed()

    async def read(root):
        response = await client.get("/api/v1/content/read", params={"uri": f"{root}/doc.md"})
        assert response.status_code == 200, response.text
        return response.json()["result"]

    await write(source, "original")
    fs = service.viking_fs
    storage = fs._get_vector_store()
    source_path = fs._uri_to_path(source)
    rm = fs._async_agfs.rm
    maintain = storage.maintain_item_catalog

    async def fail_rm(path, *args, **kwargs):
        if path.rstrip("/") == source_path:
            if failure == "partial_rm":
                await rm(f"{path.rstrip('/')}/doc.md", fs_ctx=kwargs["fs_ctx"])
            raise OSError("injected source cleanup failure")
        return await rm(path, *args, **kwargs)

    async def fail_clear(request, **kwargs):
        if request["op"] == "finish_move":
            raise OSError("injected interruption after source cleanup")
        return await maintain(request, **kwargs)

    with monkeypatch.context() as patch:
        if failure == "clear_receipt":
            patch.setattr(storage, "maintain_item_catalog", fail_clear)
        else:
            patch.setattr(fs._async_agfs, "rm", fail_rm)
        response = await client.post("/api/v1/fs/mv", json={"from_uri": from_uri, "to_uri": target})
        assert response.status_code == 500, response.text

    await write(target, "acknowledged target update")
    storage._shared_adapter.close()
    if failure == "source_rm":
        other_target = "viking://resources/different-target"
        blocked = await client.post(
            "/api/v1/fs/mv", json={"from_uri": from_uri, "to_uri": other_target}
        )
        assert blocked.status_code == 409, blocked.text
        assert await read(source) == "original"
        assert not await fs.exists(other_target)
    if failure in ("changed_source", "reindexed_source"):
        # A same-length replacement and an identical rewrite are both new writes.
        replacement = "modified" if failure == "changed_source" else "original"
        await write(source, replacement)
        response = await client.post("/api/v1/fs/mv", json={"from_uri": source, "to_uri": target})
        assert response.status_code == 409, response.text
        assert await read(source) == replacement
    else:
        await _post(client, "fs/mv", from_uri=from_uri, to_uri=target)
        assert not await fs.exists(source)
        repeated = await client.post("/api/v1/fs/mv", json={"from_uri": from_uri, "to_uri": target})
        assert repeated.status_code == 404
    assert await read(target) == "acknowledged target update"
    (hit,) = (
        await _post(
            client, "search/find", query="beach", target_uri=target, level=[2], search_as_item=True
        )
    )["resources"]
    assert hit["item_uuid"] == item["item_uuid"]
    assert hit["item_extra_info"]["candidate_members_uri"] == [f"{target}/doc.md"]


@pytest.mark.parametrize("as_item", [False, True], ids=["ordinary", "item"])
async def test_committed_move_receipt_does_not_block_new_source(
    client, service, monkeypatch, as_item
):
    source = "viking://resources/from"
    first_target, next_target = "viking://resources/first", "viking://resources/next"
    item = await _post(client, "fs/mkdir", uri=source, as_item=True)
    await _write_searchable_file(client, f"{source}/doc.md", "first content")
    fs = service.viking_fs
    store = fs._get_vector_store()
    maintain = store.maintain_item_catalog

    async def fail_clear(request, **kwargs):
        if request["op"] == "finish_move":
            raise OSError("interruption after source cleanup")
        return await maintain(request, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(store, "maintain_item_catalog", fail_clear)
        failed = await client.post(
            "/api/v1/fs/mv", json={"from_uri": source, "to_uri": first_target}
        )
    assert failed.status_code == 500, failed.text
    assert not await fs.exists(source)

    replacement = await _post(client, "fs/mkdir", uri=source, as_item=as_item)
    await _write_searchable_file(client, f"{source}/doc.md", "replacement content")
    store._shared_adapter.close()
    await _post(client, "fs/mv", from_uri=source, to_uri=next_target)
    for target, content in ((first_target, "first content"), (next_target, "replacement content")):
        read = await client.get("/api/v1/content/read", params={"uri": f"{target}/doc.md"})
        assert read.status_code == 200, read.text
        assert read.json()["result"] == content

    found = await _post(client, "search/find", query="content", level=[2], search_as_item=True)
    ids = {hit["uri"]: hit["item_uuid"] for hit in found["resources"]}
    assert ids[first_target] == item["item_uuid"]
    if as_item:
        assert ids[next_target] == replacement["item_uuid"] != item["item_uuid"]
    else:
        assert next_target not in ids


async def test_local_item_rejected_move_restores_existing_destination(client, service, monkeypatch):
    fs = service.viking_fs
    source, target = "viking://resources/from", "viking://resources/to"
    await _post(client, "fs/mkdir", uri=source, as_item=True)
    await _post(client, "fs/mkdir", uri=target)
    for root, name, body in [
        (source, "same", b"source"),
        (source, "new", b"new source file"),
        (target, "same", b"old target"),
        (target, "other", b"unrelated"),
    ]:
        await fs.write_file_bytes(f"{root}/{name}", body)
    store = fs._get_vector_store()
    maintain = store.maintain_item_catalog

    async def reject(request, **kwargs):
        if request["op"] == "move_subtree":
            raise OSError("batch rejected before writing")
        return await maintain(request, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(store, "maintain_item_catalog", reject)
        result = await client.post("/api/v1/fs/mv", json={"from_uri": source, "to_uri": target})
    assert result.status_code == 500, result.text
    assert await fs.read_file_bytes(f"{source}/same") == b"source"
    assert await fs.read_file_bytes(f"{target}/same") == b"old target"
    assert await fs.read_file_bytes(f"{target}/other") == b"unrelated"
    assert not await fs.exists(f"{target}/new")
    assert await store.list_local_item_moves() == []

    await _post(client, "fs/mv", from_uri=source, to_uri=target)
    assert await fs.read_file_bytes(f"{target}/same") == b"source"
    assert await fs.read_file_bytes(f"{target}/new") == b"new source file"
    assert await fs.read_file_bytes(f"{target}/other") == b"unrelated"


@pytest.mark.parametrize("target_exists", [False, True], ids=["new_target", "merge_target"])
async def test_startup_restores_files_if_move_did_not_commit(
    client, service, monkeypatch, target_exists
):
    from openviking.storage.viking_fs._local_move import recover_local_moves

    fs = service.viking_fs
    source, target = "viking://resources/from", "viking://resources/to"
    item = await _post(
        client, "fs/mkdir", uri=source, as_item=True, item_attrs={"kind": "original"}
    )
    await fs.mkdir(f"{source}/nested")
    old_file, new_file = f"{source}/nested/same.md", f"{target}/nested/same.md"
    if target_exists:
        await fs.mkdir(target)
        await fs.mkdir(f"{target}/nested")
        await fs.write_file_bytes(new_file, b"old")
    await _post(
        client,
        "content/write",
        uri=old_file,
        content="source",
        wait=True,
        processing_mode="vectors_only",
    )
    await service.resources.wait_processed()
    store = fs._get_vector_store()
    maintain = store.maintain_item_catalog

    async def interrupt(request, **kwargs):
        if request["op"] in ("move_subtree", "abort_move"):
            raise OSError("interrupted after installing files")
        return await maintain(request, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(store, "maintain_item_catalog", interrupt)
        result = await client.post("/api/v1/fs/mv", json={"from_uri": source, "to_uri": target})
    assert result.status_code == 500, result.text
    assert await fs.read_file_bytes(new_file) == b"source"
    store._shared_adapter.close()

    await recover_local_moves(fs)
    assert await fs.read_file_bytes(old_file) == b"source"
    if target_exists:
        assert await fs.read_file_bytes(new_file) == b"old"
    else:
        assert not await fs.exists(new_file)
        assert not await fs.exists(f"{target}/nested")
    assert await store.list_local_item_moves() == []
    (hit,) = (
        await _post(
            client, "search/find", query="source", search_as_item=True, target_uri=source, level=[2]
        )
    )["resources"]
    assert hit["item_uuid"] == item["item_uuid"]
    assert hit["item_attrs"] == {"kind": "original"}


@pytest.mark.parametrize("is_dir", [False, True], ids=["file", "directory"])
async def test_local_move_of_members_uses_item_batch(client, service, monkeypatch, is_dir):
    parent = "viking://resources/declared"
    item = await _post(client, "fs/mkdir", uri=parent, as_item=True)
    source, target = f"{parent}/from", f"{parent}/to"
    if is_dir:
        await _post(client, "fs/mkdir", uri=source)
        source_file, target_file = f"{source}/data.md", f"{target}/data.md"
    else:
        source, target = f"{source}.md", f"{target}.md"
        source_file, target_file = source, target
    await _post(
        client,
        "content/write",
        uri=source_file,
        content="member",
        processing_mode="vectors_only",
        wait=True,
    )
    await service.resources.wait_processed()
    storage = service.viking_fs._get_vector_store()
    maintain = storage.maintain_item_catalog
    commits = []

    async def track(request, **kwargs):
        if request["op"] == "move_subtree":
            commits.append(request["from_uri"])
        return await maintain(request, **kwargs)

    monkeypatch.setattr(storage, "maintain_item_catalog", track)
    await _post(client, "fs/mv", from_uri=source, to_uri=target)
    (hit,) = (
        await _post(
            client, "search/find", query="member", search_as_item=True, target_uri=parent, level=[2]
        )
    )["resources"]
    assert commits == [source]
    assert hit["item_uuid"] == item["item_uuid"]
    assert hit["item_extra_info"]["candidate_members_count"] == 1
    assert hit["item_extra_info"]["candidate_members_uri"] == [target_file]


async def test_local_item_keyword_search_still_requires_full_text_backend(client):
    response = await client.post(
        "/api/v1/search/search",
        json={"query": "term", "search_as_item": True, "search_type": "keywords"},
    )
    assert response.status_code == 501, response.text
