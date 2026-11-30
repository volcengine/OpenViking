# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from openviking.storage.collection_schemas import CollectionSchemas
from openviking.storage.expr import Eq
from openviking.storage.vectordb.engine import CatalogEngine
from openviking.storage.vectordb_adapters.local_adapter import LocalCollectionAdapter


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

    item = execute("declare_item", uri="/A")
    assert (item["item_uuid"], item["item_attrs"]) == ("/A", ["asset_id=V1"])
    member = "/A/child/file.md"
    assert execute("resolve", uris=[member])["data"][0]["item_uuids"] == ["/A/child", "/A"]
    assert execute("resolve", scope="b", uris=[member])["data"][0]["item_uuids"] == []

    uris = ["/A", "/A/child", "/B", "/B/child", "/A-other", "/B-other"]

    def item_ids():
        return [row.get("item_uuid") for row in execute("resolve", uris=uris)["data"]]

    assert execute("move_subtree", from_uri="/A", to_uri="/B")["moved_nodes"] == 2
    assert item_ids() == [None, None, "/A", "/A/child", "/A-other", "/B-other"]
    execute("delete_subtree", uri="/B")
    assert item_ids() == [None, None, None, None, "/A-other", "/B-other"]


def test_native_vector_items_retry_on_catalog_revision_change(tmp_path, monkeypatch):
    adapter = LocalCollectionAdapter("test", str(tmp_path), "default")
    adapter.create_collection(
        "test",
        CollectionSchemas.context_collection("test", 8),
        distance="cosine",
        sparse_weight=0,
        index_name="default",
    )
    root = "viking://resources/A"
    vector = [1.0] + [0.0] * 7
    adapter.catalog_execute({"op": "declare_item", "scope": "a", "uri": root, "item_uuids": ["A"]})
    adapter.upsert(
        {
            "id": "member",
            "account_id": "a",
            "uri": f"{root}/member.md",
            "level": 2,
            "context_type": "resource",
            "vector": vector,
        }
    )
    index = adapter.get_collection()._Collection__collection.indexes.get("default")
    aggregate_items = index.aggregate_items

    def move_before_result(*args, **kwargs):
        assert kwargs["matches"][0]
        monkeypatch.setattr(index, "aggregate_items", aggregate_items)
        adapter.catalog_execute(
            {
                "op": "move_subtree",
                "scope": "a",
                "from_uri": root,
                "to_uri": "viking://resources/B",
            }
        )
        raise RuntimeError("Catalog changed during Item aggregation")

    monkeypatch.setattr(index, "aggregate_items", move_before_result)
    try:
        result = adapter.search_item_groups(query_vector=vector, filter=Eq("account_id", "a"))
        assert result["groups"] == []
    finally:
        adapter.close()
