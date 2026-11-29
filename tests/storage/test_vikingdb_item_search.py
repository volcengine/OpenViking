# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest

from openviking.storage.vectordb.collection.vikingdb_collection import VikingDBCollection
from openviking.storage.vectordb.collection.volcengine_api_key_collection import (
    VolcengineApiKeyCollection,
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


@pytest.mark.parametrize("api_key", [False, True])
@pytest.mark.parametrize("keywords", [False, True])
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
