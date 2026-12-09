# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.errors import ConnectionError
from openviking.storage.ovpack.index import index_records_for_uri
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.vectordb.collection import volcengine_clients
from openviking.storage.vectordb_adapters.volcengine_adapter import VolcengineCollectionAdapter
from openviking.storage.viking_vector_index_backend import (
    VikingVectorIndexBackend,
    _AsyncVectorAdapter,
)
from openviking_cli.exceptions import FailedPreconditionError
from openviking_cli.session.user_id import UserIdentifier

SCHEMA = {
    "CollectionName": "c",
    "ShardBy": "account_id",
    "Fields": [
        {"FieldName": name, "FieldType": kind}
        for name, kind in (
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
        collection_meta=SCHEMA,
    )


@pytest.mark.parametrize("state", ["old", "ready", "unknown"])
def test_item_support_uses_schema_not_credentials(adapter, state, monkeypatch):
    meta = {**SCHEMA}
    if state == "old":
        meta["Fields"] = [
            field for field in SCHEMA["Fields"] if not field["FieldName"].startswith("item_")
        ]
    if state == "unknown":
        meta.pop("Fields")
    if adapter._uses_api_key_auth():
        adapter._collection_meta = meta
    else:
        monkeypatch.setattr(
            volcengine_clients.ClientForConsoleApi,
            "do_req",
            Mock(return_value=Mock(status_code=200, json=lambda: {"Result": meta})),
        )
    collection = adapter.get_collection()._Collection__collection
    client = collection.data_client = Mock()
    response = client.do_req.return_value
    response.status_code = 200
    response.json.return_value = {"result": {"groups": []}}
    query = {
        "dense_vector": [1.0],
        "filters": {"op": "must", "field": "account_id", "conds": ["a"]},
    }
    assert adapter.supports_item_search is (state != "old")
    if not adapter.supports_item_search:
        with pytest.raises(NotImplementedError):
            collection.search_item_groups("idx", **query)
        client.do_req.assert_not_called()
        return
    assert collection.search_item_groups("idx", **query) == {"groups": []}
    assert client.do_req.call_args.kwargs["req_body"]["partition"] == "a"
    response.status_code = 403
    with pytest.raises(ConnectionError):
        collection.upsert_data([{"context_type": "skill", "item_uuids": ["uuid"]}])
    assert client.do_req.call_args.kwargs["req_body"]["ignore_unknown_fields"] is False


@pytest.mark.parametrize("adapter", ["ak_sk"], indirect=True)
def test_existing_collection_uses_remote_schema_not_create_template(adapter, monkeypatch):
    existing = {"CollectionName": "c", "Fields": []}
    conflict = Mock(
        status_code=409,
        json=lambda: {
            "ResponseMetadata": {"Error": {"Code": "CollectionAlreadyExists"}},
        },
    )
    describe = Mock(status_code=200, json=lambda: {"Result": existing})
    monkeypatch.setattr(
        volcengine_clients.ClientForConsoleApi, "do_req", Mock(side_effect=[conflict, describe])
    )
    adapter._create_backend_collection(SCHEMA)
    assert not adapter.supports_item_search


@pytest.mark.parametrize("adapter", ["ak_sk"], indirect=True)
@pytest.mark.parametrize("sharded", [False, True])
def test_ak_sk_point_operations_keep_partition_routing(adapter, sharded):
    collection = adapter._new_collection_handle()._Collection__collection
    collection.meta_data = SCHEMA if sharded else {"Fields": []}
    client = collection.data_client = Mock()
    client.do_req.return_value = Mock(status_code=200, json=lambda: {"result": {"fetch": []}})
    collection.fetch_data(["root"], partition_by="a")
    collection.update_data([{"id": "root", "account_id": "a"}], partition_by="a")
    collection.delete_data(["root"], partition_by="a")
    assert [
        call.kwargs["req_body"].get("partition_by") for call in client.do_req.call_args_list
    ] == ["a" if sharded else None] * 3
    assert (
        "account_id" in client.do_req.call_args_list[1].kwargs["req_body"]["data"][0]
    ) is not sharded


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["own", "inherited", "missing", "error"])
async def test_ovpack_exports_only_own_item(adapter, case):
    ctx = RequestContext(user=UserIdentifier("acct", "alice"), role=Role.USER)
    uri = "viking://resources/b"
    own = {"item_uuids": ["00000000-0000-4000-8000-000000000001"], "item_attrs": ["kind=own"]}
    projected = {"uri": uri, "level": 0, "item_uuids": ["inherited", *own["item_uuids"]]}
    stored = {"uri": "/resources/b", "level": 0, "account_id": "acct"}
    if case == "own":
        stored.update(own)
    adapter._collection = adapter._new_collection_handle()
    collection = adapter._collection._Collection__collection
    collection.meta_data = SCHEMA
    client = collection.data_client = Mock()
    row = {"id": vector_record_id(ctx.account_id, uri, 0), "fields": stored}
    client.do_req.return_value.status_code = 503 if case == "error" else 200
    client.do_req.return_value.json.return_value = {
        "result": {"fetch": [] if case == "missing" else [row]},
    }
    store = VikingVectorIndexBackend(config=None)
    store.get_account_backend = AsyncMock(
        return_value=SimpleNamespace(
            _mode=adapter.mode,
            _adapter=adapter,
            _async_adapter=_AsyncVectorAdapter(adapter),
            filter=AsyncMock(return_value=[projected]),
        )
    )
    fs = SimpleNamespace(exists=AsyncMock(return_value=False))
    if case in {"missing", "error"}:
        with pytest.raises(FailedPreconditionError if case == "missing" else ConnectionError):
            await index_records_for_uri(fs, store, uri, True, ctx)
    else:
        (record,) = await index_records_for_uri(fs, store, uri, True, ctx)
        assert record["scalars"] == {"level": 0, **(own if case == "own" else {})}
    assert client.do_req.call_args.kwargs["req_body"]["partition_by"] == ctx.account_id
