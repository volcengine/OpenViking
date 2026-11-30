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
