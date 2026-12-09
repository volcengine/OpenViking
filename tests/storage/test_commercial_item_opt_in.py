# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""The same collection schema has the same Item contract on both transports."""

import json
import zipfile
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.errors import ConnectionError
from openviking.storage.ovpack.operations import export_ovpack
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.vectordb.collection import volcengine_clients
from openviking.storage.vectordb_adapters.volcengine_adapter import VolcengineCollectionAdapter
from openviking.storage.viking_vector_index_backend import (
    VikingVectorIndexBackend,
    _AsyncVectorAdapter,
)
from openviking_cli.exceptions import FailedPreconditionError
from openviking_cli.session.user_id import UserIdentifier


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


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [None, "missing", "unavailable"])
async def test_ovpack_exports_only_stored_item_declarations(adapter, tmp_path, failure):
    ctx = RequestContext(user=UserIdentifier("acct", "alice"), role=Role.USER)
    a = "viking://resources/a"
    b, c = a + "/b", a + "/b/c"
    uuid_a = "00000000-0000-4000-8000-000000000001"
    uuid_c = "00000000-0000-4000-8000-000000000002"
    rows = {
        uri: {
            "uri": uri,
            "level": 0,
            "name": uri[-1],
            "item_uuids": ids,
            "item_attrs": ["kind=index"],
        }
        for uri, ids in ((a, [uuid_a]), (b, [uuid_a]), (c, [uuid_a, uuid_c]))
    }
    stored = {
        vector_record_id(ctx.account_id, uri, 0): {
            "uri": "/" + uri.removeprefix("viking://"),
            "account_id": ctx.account_id,
            "level": 0,
            **({"item_uuids": [uid], "item_attrs": ["kind=" + uri[-1]]} if uid else {}),
        }
        for uri, uid in ((a, uuid_a), (b, None), (c, uuid_c))
    }
    adapter._collection_meta = item_schema()
    adapter._collection = adapter._new_collection_handle()
    collection = adapter._collection._Collection__collection
    collection.meta_data = item_schema()

    def fetch(method, path, *, req_body):
        assert method == "POST" and path.endswith("/fetch_in_collection")
        assert req_body["partition_by"] == ctx.account_id
        (record_id,) = req_body["ids"]
        assert record_id in stored
        code = 503 if failure == "unavailable" else 200
        result = [] if failure == "missing" else [{"id": record_id, "fields": stored[record_id]}]
        return Mock(
            status_code=code, text="unavailable", json=lambda: {"result": {"fetch": result}}
        )

    collection.data_client = Mock()
    collection.data_client.do_req.side_effect = fetch
    store = VikingVectorIndexBackend(config=None)
    store._get_backend_for_context = AsyncMock(
        return_value=SimpleNamespace(
            _mode=adapter.mode,
            _adapter=adapter,
            _async_adapter=_AsyncVectorAdapter(adapter),
            filter=AsyncMock(side_effect=lambda filter, **_: [rows[filter.value]]),
        )
    )
    fs = SimpleNamespace(
        exists=AsyncMock(return_value=False),
        tree=AsyncMock(
            side_effect=lambda uri, **_: [
                {"isDir": True, "uri": path, "rel_path": path.removeprefix(uri + "/")}
                for path in (b, c)
                if path.startswith(uri + "/")
            ]
        ),
    )
    if failure:
        target = tmp_path / "failed.ovpack"
        with pytest.raises(FailedPreconditionError if failure == "missing" else ConnectionError):
            await export_ovpack(fs, a, str(target), ctx, vector_store=store)
        assert not target.exists()
        return

    for root, expected in ((a, {"": uuid_a, "b/c": uuid_c}), (b, {"c": uuid_c})):
        path = await export_ovpack(
            fs, root, str(tmp_path / (root[-1] + ".ovpack")), ctx, vector_store=store
        )
        with zipfile.ZipFile(path) as archive:
            records = [
                json.loads(line)
                for line in archive.read(f"{root[-1]}/_ovpack/index_records.jsonl").splitlines()
            ]
        assert {
            r["path"]: r["scalars"]["item_uuids"][0]
            for r in records
            if "item_uuids" in r["scalars"]
        } == expected
        for record in records:
            scalars = record["scalars"]
            if record["path"] in expected:
                assert scalars["item_uuids"] == [expected[record["path"]]]
                assert scalars["item_attrs"] == ["kind=" + scalars["name"]]
            else:
                assert scalars["name"] == "b" and "item_attrs" not in scalars

    assert rows[b]["item_uuids"] == [uuid_a]
    assert collection.data_client.do_req.call_count == 5
