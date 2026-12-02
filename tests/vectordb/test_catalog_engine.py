# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from contextlib import closing

import pytest

from openviking.storage.collection_schemas import CollectionSchemas
from openviking.storage.expr import And, Eq, Or, PathScope
from openviking.storage.vectordb.engine import CatalogEngine
from openviking.storage.vectordb_adapters.local_adapter import LocalCollectionAdapter


def test_item_filter_skips_membership_only_if_every_target_is_under_an_item():
    catalog = CatalogEngine("")
    for root in ("/A", "/B"):
        catalog.execute({"op": "declare_item", "scope": "a", "uri": root, "item_uuids": [root]})

    for target in ("/B/sub", "/B-other"):
        paths = ["/A/child", target]
        predicate = {"op": "must", "field": "uri", "conds": paths, "para": "-d=-1"}
        compiled = catalog.execute(
            {
                "op": "compile_item_filter",
                "scope": "a",
                "filter": predicate,
                "required_uri_prefixes": [p + "/" for p in paths],
            }
        )["filter"]
        if target == "/B/sub":
            assert compiled == predicate
        else:
            assert "/B" in compiled["conds"][1]["conds"]


def test_native_catalog_subtree_lifecycle_after_reopen(tmp_path):
    directory = str(tmp_path / "catalog")
    engine = CatalogEngine(directory)

    def execute(op, scope="a", **values):
        return engine.execute({"op": op, "scope": scope, **values})

    execute("declare_item", uri="/A", item_uuids=["/A"], item_attrs=["asset_id=V1"])
    for uri in ("/A/child", "/A-other", "/B-other"):
        execute("declare_item", uri=uri, item_uuids=[uri])
    del engine
    engine = CatalogEngine(directory)

    assert execute("capabilities")["enabled"]
    item = execute("declare_item", uri="/A")
    assert (item["item_uuid"], item["item_attrs"]) == ("/A", ["asset_id=V1"])
    assert "item_uuid" not in execute("declare_item", scope="b", uri="/A")

    uris = ["/A", "/A/child", "/B", "/B/child", "/A-other", "/B-other"]

    def item_ids():
        return [execute("declare_item", uri=uri).get("item_uuid") for uri in uris]

    execute("move_subtree", from_uri="/A", to_uri="/B")
    assert item_ids() == [None, None, "/A", "/A/child", "/A-other", "/B-other"]
    execute("delete_subtree", uri="/B")
    assert item_ids() == [None, None, None, None, "/A-other", "/B-other"]

    execute("delete_subtree", uri="/")
    del engine
    engine = CatalogEngine(directory)
    assert not execute("capabilities")["enabled"]


def _context_adapter(tmp_path):
    adapter = LocalCollectionAdapter("context", str(tmp_path), "default")
    adapter.create_collection(
        "context",
        CollectionSchemas.context_collection("context", 4),
        distance="cosine",
        sparse_weight=0,
        index_name="default",
    )
    return adapter


def test_item_tag_matches_the_right_member_across_store_batches(tmp_path):
    with closing(_context_adapter(tmp_path)) as adapter:
        root = "viking://resources/video"
        for uri, uuid, attrs in [(root, "video", ["kind=video"]), (f"{root}/scenes", "scenes", [])]:
            adapter.catalog_execute(
                {
                    "op": "declare_item",
                    "scope": "a",
                    "uri": uri,
                    "item_uuids": [uuid],
                    "item_attrs": attrs,
                }
            )
        adapter.upsert(
            [
                {
                    "id": str(i),
                    "uri": f"{root}/scenes/{i}",
                    "account_id": "a",
                    "vector": [1.0, 0.0, 0.0, 0.0],
                    "search_tags": ["kind=video"] if i == 511 else [],
                }
                for i in range(512)
            ]
        )
        groups = adapter.search_item_groups(
            filter=Eq("account_id", "a"),
            filter_only=True,
            item_tags=["kind=video"],
            max_groups=2,
        )["groups"]
        by_id = {g["entity_id"]: g for g in groups}
        assert by_id["video"]["candidate_members_count"] == 512
        assert by_id["scenes"]["candidate_members_uri"] == [f"{root}/scenes/511"]


@pytest.mark.parametrize("filter_only", [False, True])
def test_item_query_validates_writes_in_its_target_scope(tmp_path, monkeypatch, filter_only):
    adapter = _context_adapter(tmp_path)
    root = "viking://resources/A"
    vector = [1.0, 0.0, 0.0, 0.0]

    def write(record_id, uri):
        adapter.upsert(
            {
                "id": record_id,
                "account_id": "a",
                "uri": uri,
                "level": 2,
                "context_type": "resource",
                "vector": vector,
            }
        )

    try:
        adapter.catalog_execute(
            {"op": "declare_item", "scope": "a", "uri": root, "item_uuids": ["item-a"]}
        )
        write("member", f"{root}/doc.md")
        collection = adapter.get_collection()._Collection__collection
        index = collection.indexes.get("default")
        aggregate = index.aggregate_items
        calls = 0
        pending = []

        def aggregate_then_write(*args, **kwargs):
            nonlocal calls
            groups = aggregate(*args, **kwargs)
            calls += 1
            write("outside", f"{root}-other/doc.md")
            if pending:
                write("member", pending.pop())
            return groups

        monkeypatch.setattr(index, "aggregate_items", aggregate_then_write)

        def search():
            return adapter.search_item_groups(
                query_vector=None if filter_only else vector,
                filter=And(
                    [
                        Eq("account_id", "a"),
                        Or([PathScope("uri", root), PathScope("uri", "viking://resources/B")]),
                    ]
                ),
                filter_only=filter_only,
                max_groups=1,
            )["groups"]

        assert len(search()) == 1 and calls == 1
        pending.append(f"{root}-other/member.md")
        assert search() == [] and calls == 3
        pending.append(f"{root}/doc.md")
        assert len(search()) == 1 and calls == 5
    finally:
        adapter.close()
