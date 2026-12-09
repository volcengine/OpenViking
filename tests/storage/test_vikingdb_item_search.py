# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import Mock

import pytest

from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.vikingdb_collection import VikingDBCollection
from openviking.storage.vectordb.collection.volcengine_api_key_collection import (
    VolcengineApiKeyCollection,
)
from openviking.storage.vectordb_adapters.vikingdb_private_adapter import (
    VikingDBPrivateCollectionAdapter,
)
from openviking.storage.vectordb_adapters.volcengine_adapter import VolcengineCollectionAdapter


@pytest.mark.parametrize(
    ("api_key", "keywords"), [(False, False), (True, True)], ids=["private-vector", "api-key-bm25"]
)
def test_item_queries_use_platform_grouping(api_key, keywords):
    meta = {"CollectionName": "context"}
    client = Mock()
    response = client.do_req.return_value
    response.status_code = 200
    response.json.return_value = {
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
    path = client.do_req.call_args.args[1]
    request = client.do_req.call_args.kwargs["req_body"]
    assert path.endswith("/keywords" if keywords else "/vector")
    assert request["partition"] == "a" and request["filter"] == predicate
    assert request["group_by"]["op"] == "sum"
    assert request["group_by"]["item_ids_field"] == "item_uuids"
    if keywords:
        assert request["bm25_b"] == 0.0 and "dense_vector" not in request
    assert result == [
        {
            "item_id": "item-a",
            "item_uri": "/resources/A",
            "item_score": 0.8,
            "item_attrs": {"asset_id": "V1"},
        }
    ]


def test_validate_item_support_checks_schema_without_network_io():
    private_adapter = VikingDBPrivateCollectionAdapter(
        host="https://unused.invalid",
        headers=None,
        project_name="p",
        collection_name="c",
        index_name="default",
    )
    private_coll = VikingDBCollection(
        "https://unused.invalid",
        meta_data={"CollectionName": "c", "Fields": [{"FieldName": "uri", "FieldType": "path"}]},
    )
    private_coll.client = Mock()
    private_adapter._collection = Collection(private_coll)
    private_adapter._collection_meta = private_coll.meta_data
    with pytest.raises(NotImplementedError):
        private_adapter.validate_item_support()
    private_coll.client.do_req.assert_not_called()

    api_key_adapter = VolcengineCollectionAdapter(
        ak=None,
        sk=None,
        region=None,
        session_token=None,
        api_key="test-key",
        host="unused.invalid",
        project_name="p",
        collection_name="c",
        index_name="default",
    )
    api_key_adapter.validate_item_support()
