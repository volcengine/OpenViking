# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.vikingdb_collection import VikingDBCollection
from openviking.storage.vectordb_adapters.vikingdb_adapter import VikingDBCollectionAdapter
from openviking_cli.exceptions import InvalidArgumentError, UnimplementedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig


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


def _find_must(expr, field):
    if isinstance(expr, dict):
        if expr.get("op") == "must" and expr.get("field") == field:
            return expr.get("conds")
        for value in expr.values():
            found = _find_must(value, field)
            if found is not None:
                return found
    elif isinstance(expr, list):
        for item in expr:
            found = _find_must(item, field)
            if found is not None:
                return found
    return None


@pytest.mark.asyncio
async def test_resolve_item_root_filters_inherited_uuids_and_picks_topmost(
    vector_backend_factory,
):
    vectors = vector_backend_factory(
        VectorDBBackendConfig(backend="local", name="context", dimension=2)
    )
    records = [
        {
            "uri": "viking://resources/books/mathbook/chapter1",
            "level": 0,
            "item_uuids": ["uuid-parent", "uuid-child"],
        },
        {
            "uri": "viking://resources/books/mathbook",
            "level": 0,
            "item_uuids": ["uuid-parent"],
        },
        {
            "uri": "viking://resources/books/mathbook/page.md",
            "level": 2,
            "item_uuids": ["uuid-parent"],
        },
        {
            "uri": "viking://resources/books/other",
            "level": 0,
            "item_uuids": ["uuid-other"],
        },
    ]
    fake_backend = SimpleNamespace(filter=AsyncMock(return_value=records))
    vectors._get_item_backend = AsyncMock(return_value=fake_backend)
    vectors._acl_enabled = AsyncMock(return_value=True)
    ctx = RequestContext(user=UserIdentifier("acct", "u"), role=Role.USER)

    assert (
        await vectors.resolve_item_root(ctx, "uuid-parent") == "viking://resources/books/mathbook"
    )
    assert (
        await vectors.resolve_item_root(ctx, "uuid-child")
        == "viking://resources/books/mathbook/chapter1"
    )

    call = fake_backend.filter.await_args.kwargs
    assert call["limit"] == 1000 and call["offset"] == 0
    assert call["output_fields"] == ["account_id", "uri", "level", "item_uuids", "description"]
    adapter = VikingDBCollectionAdapter(
        mode="vikingdb",
        host="https://unused.invalid",
        headers=None,
        project_name="p",
        collection_name="c",
        index_name="default",
    )
    compiled = adapter._compile_filter(call["filter"])
    assert _find_must(compiled, "item_uuids") == ["uuid-child"]
    assert _find_must(compiled, "level") == [0]
    assert _find_must(compiled, "account_id") == ["acct"]
    assert _find_must(compiled, "acl_direct_grants") is not None


@pytest.mark.asyncio
async def test_resolve_item_root_fails_closed_for_missing_ambiguous_or_invalid(
    vector_backend_factory,
):
    vectors = vector_backend_factory(
        VectorDBBackendConfig(backend="local", name="context", dimension=2)
    )
    fake_backend = SimpleNamespace(filter=AsyncMock(return_value=[]))
    vectors._get_item_backend = AsyncMock(return_value=fake_backend)
    vectors._acl_enabled = AsyncMock(return_value=False)
    ctx = RequestContext(user=UserIdentifier("acct", "u"), role=Role.USER)

    assert await vectors.resolve_item_root(ctx, "missing") is None

    fake_backend.filter = AsyncMock(
        return_value=[
            {"uri": "viking://resources/a", "level": 0, "item_uuids": ["uuid"]},
            {"uri": "viking://resources/b", "level": 0, "item_uuids": ["uuid"]},
        ]
    )
    assert await vectors.resolve_item_root(ctx, "uuid") is None

    fake_backend.filter = AsyncMock(
        return_value=[{"uri": "viking://resources/a", "level": 2, "item_uuids": ["uuid"]}]
    )
    assert await vectors.resolve_item_root(ctx, "uuid") is None

    with pytest.raises(InvalidArgumentError):
        await vectors.resolve_item_root(ctx, "  ")


@pytest.mark.asyncio
async def test_resolve_item_root_requires_item_capable_backend(vector_backend_factory):
    vectors = vector_backend_factory(
        VectorDBBackendConfig(backend="local", name="context", dimension=2)
    )
    ctx = RequestContext(user=UserIdentifier("acct", "u"), role=Role.USER)
    with pytest.raises(UnimplementedError):
        await vectors.resolve_item_root(ctx, "uuid")
