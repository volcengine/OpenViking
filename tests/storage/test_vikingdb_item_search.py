# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import Mock

import pytest

from openviking.storage.expr import Eq
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.vectordb.collection.vikingdb_collection import VikingDBCollection
from openviking.storage.vectordb.collection.volcengine_api_key_collection import (
    VolcengineApiKeyCollection,
)
from openviking.storage.vectordb_adapters.vikingdb_private_adapter import (
    VikingDBPrivateCollectionAdapter,
)


class RecordingClient:
    status_code = 200
    text = ""

    def do_req(self, method, path, *, req_body):
        self.request = (path, req_body)
        return self

    def json(self):
        return {
            "result": {
                "groups": [
                    {
                        "item_id": "item-a",
                        "item_uri": "/resources/A",
                        "item_attrs": ["asset_id=V1"],
                        "item_score": 0.8,
                    }
                ]
            }
        }


@pytest.mark.parametrize(
    ("api_key", "keywords"), [(False, False), (True, True)], ids=["private-vector", "api-key-bm25"]
)
def test_item_queries_use_platform_grouping(api_key, keywords):
    meta = {"CollectionName": "context"}
    client = RecordingClient()
    if api_key:
        collection = VolcengineApiKeyCollection("test-key", host="unused.invalid", meta_data=meta)
        collection.data_client = client
    else:
        meta.update(
            ShardBy="account_id",
            Fields=[
                {"FieldName": "uri", "FieldType": "path"},
                {
                    "FieldName": "item_uuids",
                    "FieldType": "list<string>",
                    "MountPathField": "uri",
                    "InheritanceMode": "union",
                },
                {"FieldName": "item_attrs", "FieldType": "list<string>"},
            ],
        )
        collection = VikingDBCollection("https://unused.invalid", meta_data=meta)
        collection.client = client
    predicate = {
        "op": "and",
        "conds": [
            {"op": "must", "field": "account_id", "conds": ["a"]},
            {"op": "must", "field": "item_attrs", "conds": ["asset_id=V1"]},
        ],
    }
    query = (
        {"keywords_query": "beach", "keywords_args": {"bm25_b": 0.0}}
        if keywords
        else {"dense_vector": [1.0, 0.0]}
    )
    result = collection.search_item_groups(
        "default",
        filters=predicate,
        aggregation="sum",
        **query,
    )
    path, request = client.request
    assert path.endswith("/keywords" if keywords else "/vector")
    assert request["partition"] == "a" and request["filter"] == predicate
    assert request["group_by"]["op"] == "sum"
    assert request["group_by"]["item_ids_field"] == "item_uuids"
    if keywords:
        assert request["bm25_b"] == 0.0 and "dense_vector" not in request
    (item,) = result["groups"]
    assert item["entity_uri"] == "/resources/A"
    assert item["entity_attrs"] == ["asset_id=V1"]


def test_filter_only_reuses_resolved_items_and_finds_new_roots(monkeypatch):
    monkeypatch.setattr("openviking.storage.vectordb.collection.vikingdb_catalog._BATCH_SIZE", 2)
    collection = VolcengineApiKeyCollection("test-key", host="unused.invalid")
    root = "/resources/root"
    child = f"{root}/child"
    moved_child = "/resources/moved"
    members = [(f"{root}/{i}.md", ["parent"]) for i in range(4)]
    members.extend(
        [
            (f"{child}/nested.md", ["child", "parent"]),
            (f"{root}/4.md", ["parent"]),
            (f"{moved_child}/nested.md", ["child"]),
        ]
    )
    declarations = {
        vector_record_id("a", f"viking:/{uri}", level=0): {
            "account_id": "a",
            "uri": uri,
            "level": 0,
            "item_uuids": [uuid],
        }
        for uri, uuid in ((root, "parent"), (child, "child"), (moved_child, "child"))
    }
    fetched_ids = set()

    def post(path, data):
        if path.endswith("/scalar"):
            start = data["offset"]
            return {
                "data": [
                    {"fields": {"uri": uri, "item_uuids": ids}}
                    for uri, ids in members[start : start + data["limit"]]
                ]
            }
        assert path.endswith("/fetch_in_collection")
        fetched_ids.update(data["ids"])
        return {
            "fetch": [
                {"id": id_, "fields": declarations[id_]}
                for id_ in data["ids"]
                if id_ in declarations
            ]
        }

    monkeypatch.setattr(collection, "_data_post", post)
    result = collection.search_item_groups(
        "default",
        filters={"op": "must", "field": "account_id", "conds": ["a"]},
        filter_only=True,
        max_groups=1,
    )
    (item,) = result["groups"]
    assert (item["entity_id"], item["entity_uri"]) == ("child", moved_child)
    assert all(
        vector_record_id("a", f"viking:/{uri}", level=0) not in fetched_ids
        for uri, _ in members[2:4]
    )


def test_ordinary_writes_do_not_fetch_catalog_rows():
    collection = VolcengineApiKeyCollection("test-key", host="unused.invalid")
    collection.data_client = Mock()

    assert collection.catalog_execute(
        {
            "op": "validate_resource_update",
            "scope": "a",
            "uri": "/resources/a",
            "uris": ["/resources/a/removed"],
            "as_item": False,
        }
    )["valid"]
    skill = collection.catalog_execute(
        {
            "op": "declare_item",
            "scope": "a",
            "uri": "/agent/skills/a",
            "item_uuids": ["new-item"],
            "new_skill": True,
        }
    )
    assert (skill["item_uuid"], skill["index_with_root"]) == ("new-item", True)
    collection.data_client.do_req.assert_not_called()


@pytest.mark.parametrize(
    ("effective_ids", "stored_ids"),
    [(None, None), (["ancestor"], None), (["skill"], ["skill"])],
)
def test_skill_cleanup_only_keeps_its_own_item_declaration(effective_ids, stored_ids):
    adapter = VikingDBPrivateCollectionAdapter(
        host="https://unused.invalid",
        headers=None,
        project_name="p",
        collection_name="c",
        index_name="default",
    )
    collection = Mock()
    adapter.get_collection = Mock(return_value=collection)
    adapter.query = Mock(
        side_effect=[[{"id": "abstract", "item_uuids": effective_ids}, {"id": "overview"}], []]
    )
    adapter.get = Mock(return_value=[{"id": "abstract", "item_uuids": stored_ids}])

    deleted = adapter.delete(
        filter=Eq("uri", "/skills/a"), partition_by="account", preserve_item_root_id="abstract"
    )

    expected_ids = ["overview"] if stored_ids else ["abstract", "overview"]
    assert adapter.query.call_args_list[0].kwargs["output_fields"] == ["id", "item_uuids"]
    collection.delete_data.assert_called_once_with(expected_ids, partition_by="account")
    assert deleted == len(expected_ids)
    if effective_ids:
        adapter.get.assert_called_once_with(["abstract"], partition_by="account")
    else:
        adapter.get.assert_not_called()
