# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from unittest.mock import Mock

import pytest

from openviking.core.item_search import item_bucket_uri
from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.vikingdb_collection import VikingDBCollection
from openviking.storage.vectordb_adapters.vikingdb_adapter import VikingDBCollectionAdapter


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
        collection = VikingDBCollection.from_api_key(
            "test-key", host="unused.invalid", meta_data=meta
        )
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
    collection.data_client = client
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


@pytest.mark.parametrize(
    ("key", "valid"),
    [
        ("user/alice/resources/algebra/原书.pdf", True),
        ("user/bob/resources/algebra/原书.pdf", False),
        ("user/alice/resources/algebra/", False),
        ("user/alice/resources/algebra/%2e%2e", False),
        ("temp/alice/2026/12/25/原书.pdf", False),
    ],
)
def test_private_item_bucket_reference_is_a_file_under_its_own_root(key, valid):
    uri = f"viking://buckets/{key}"
    root = {
        "uri": "viking://user/alice/resources/algebra",
        "item_uuids": ["book"],
        "description": json.dumps({"item_extra_info": {"bucket_uri": uri}}),
    }
    assert item_bucket_uri(root, "book") == (uri if valid else None)


def test_validate_item_support_checks_schema_without_network_io():
    private_adapter = VikingDBCollectionAdapter(
        mode="vikingdb",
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
    private_coll.console_client = private_coll.data_client = Mock()
    private_adapter._collection = Collection(private_coll)
    private_adapter._collection_meta = private_coll.meta_data
    with pytest.raises(NotImplementedError):
        private_adapter.validate_item_support()
    private_coll.data_client.do_req.assert_not_called()

    api_key_adapter = VikingDBCollectionAdapter(
        mode="volcengine",
        api_key="test-key",
        host="unused.invalid",
        project_name="p",
        collection_name="c",
        index_name="default",
    )
    api_key_adapter.validate_item_support()

    item_schema = {
        "CollectionName": "c",
        "ShardBy": "account_id",
        "Fields": [
            {"FieldName": "uri", "FieldType": "path"},
            {
                "FieldName": "item_uuids",
                "FieldType": "list<string>",
                "MountPathField": "uri",
                "InheritanceMode": "union",
            },
            {"FieldName": "item_attrs", "FieldType": "list<string>"},
        ],
    }
    aksk_adapter = VikingDBCollectionAdapter(
        mode="volcengine",
        ak="ak",
        sk="sk",
        region="cn-beijing",
        project_name="p",
        collection_name="c",
        index_name="default",
    )
    aksk_coll = VikingDBCollection.from_volcengine("ak", "sk", "cn-beijing", meta_data=item_schema)
    aksk_coll.console_client = Mock()
    aksk_coll.console_client.console_request.return_value = Mock(
        status_code=200, json=lambda: {"Result": {}}
    )
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(
            "openviking.storage.vectordb_adapters.vikingdb_adapter.get_or_create_volcengine_collection",
            lambda **_: Collection(aksk_coll),
        )
        aksk_adapter._collection = aksk_adapter._create_backend_collection(item_schema)
    aksk_adapter.validate_item_support()
    assert aksk_adapter.drop_collection() is True
    assert aksk_adapter._collection_meta == {}
