# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from openviking.storage.vectordb.engine import CatalogEngine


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
