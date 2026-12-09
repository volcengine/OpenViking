# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""The same collection schema has the same Item contract on both transports."""

from unittest.mock import Mock

import pytest

from openviking.storage.errors import ConnectionError
from openviking.storage.vectordb.collection import volcengine_clients
from openviking.storage.vectordb_adapters.volcengine_adapter import VolcengineCollectionAdapter


@pytest.fixture(params=["api_key", "ak_sk"])
def adapter(request, monkeypatch):
    monkeypatch.setattr(volcengine_clients, "HttpClient", Mock())
    return VolcengineCollectionAdapter(
        ak="ak",
        sk="sk",
        region="cn-beijing",
        session_token=None,
        api_key="key" if request.param == "api_key" else None,
        host=None,
        project_name="p",
        collection_name="c",
        index_name="idx",
    )


def item_schema():
    return {
        "CollectionName": "c",
        "ShardBy": "account_id",
        "Fields": [
            {"FieldName": k, "FieldType": v}
            for k, v in (
                ("id", "string"),
                ("account_id", "string"),
                ("level", "int64"),
                ("uri", "path"),
                ("item_attrs", "list<string>"),
            )
        ]
        + [
            {
                "FieldName": "item_uuids",
                "FieldType": "list<string>",
                "MountPathField": "uri",
                "InheritanceMode": "union",
            }
        ],
    }


@pytest.mark.parametrize("ready", [False, True, None], ids=["old", "ready", "unknown"])
def test_item_schema_not_credentials(adapter, ready):
    meta = item_schema() if ready else {"CollectionName": "c"}
    if ready is False:
        meta["Fields"] = []
    adapter._collection_meta = meta
    assert adapter.supports_item_search is (ready is not False)
    collection = adapter._new_collection_handle()._Collection__collection
    collection.meta_data = meta
    client = collection.data_client = Mock()
    response = client.do_req.return_value
    response.status_code = 200
    response.json.return_value = {"result": {"groups": []}}
    query = {
        "filters": {"op": "must", "field": "account_id", "conds": ["a"]},
        "dense_vector": [1.0],
    }
    declaration = {
        "op": "declare_item",
        "scope": "a",
        "uri": "/agent/skills/demo",
        "new_skill": True,
        "item_uuids": ["uuid"],
    }
    if ready is False:
        with pytest.raises(NotImplementedError):
            collection.search_item_groups("idx", **query)
        with pytest.raises(NotImplementedError):
            collection.catalog_execute(declaration)
        client.do_req.assert_not_called()
        return
    assert collection.catalog_execute(declaration)["item_uuid"] == "uuid"
    assert collection.search_item_groups("idx", **query) == {"groups": []}
    body = client.do_req.call_args.kwargs["req_body"]
    assert body["group_by"]["item_ids_field"] == "item_uuids" and body["partition"] == "a"
    response.status_code = 403
    response.text = "forbidden"
    with pytest.raises(ConnectionError):
        collection.search_item_groups("idx", **query)
    with pytest.raises(ConnectionError):
        collection.upsert_data([{"context_type": "skill", "item_uuids": ["uuid"]}])
    assert client.do_req.call_args.kwargs["req_body"]["ignore_unknown_fields"] is False


@pytest.mark.parametrize("sharded", [False, True])
def test_ak_sk_point_operations_use_partition_only_for_sharded_collections(adapter, sharded):
    if adapter._uses_api_key_auth():
        pytest.skip("Existing API-key point routing is unchanged")
    collection = adapter._new_collection_handle()._Collection__collection
    if sharded:
        collection.meta_data["ShardBy"] = "account_id"
    client = collection.data_client = Mock()
    response = client.do_req.return_value
    response.status_code = 200
    response.json.return_value = {"result": {"fetch": []}}
    collection.fetch_data(["root"], partition_by="a")
    collection.update_data([{"id": "root", "account_id": "a"}], partition_by="a")
    collection.delete_data(["root"], partition_by="a")
    assert client.do_req.call_count == 3
    for call in client.do_req.call_args_list:
        assert call.kwargs["req_body"].get("partition_by") == ("a" if sharded else None)
    assert ("account_id" in client.do_req.call_args_list[1].kwargs["req_body"]["data"][0]) is (
        not sharded
    )
