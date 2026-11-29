# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from openviking.storage.vectordb.engine import CatalogEngine


def test_native_catalog_reopens_with_scoped_identity(tmp_path):
    root = "/resources/A"
    directory = str(tmp_path / "catalog")

    def execute(engine, op, scope="a", **values):
        return engine.execute({"op": op, "scope": scope, **values})

    engine = CatalogEngine(directory)
    execute(engine, "declare_item", uri=root, item_uuids=["parent"], item_attrs=["asset_id=V1"])
    execute(engine, "declare_item", uri=f"{root}/child", item_uuids=["child"])
    del engine
    engine = CatalogEngine(directory)

    uri = f"{root}/child/file.md"
    assert execute(engine, "resolve", uris=[uri])["data"][0]["item_uuids"] == ["child", "parent"]
    assert execute(engine, "resolve", "b", uris=[uri])["data"][0]["item_uuids"] == []
