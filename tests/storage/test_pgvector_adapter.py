# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Real pgvector integration tests. Set OV_PGVECTOR_TEST_DSN to opt in."""

import asyncio
import json
import logging
import os
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest

from openviking.storage.errors import CollectionNotFoundError
from openviking.storage.expr import And, Eq, Or, PathScope
from openviking.storage.vectordb_adapters import pgvector_adapter, pgvector_async
from openviking.storage.vectordb_adapters.factory import create_collection_adapter
from openviking.storage.viking_vector_index_backend import _AsyncVectorAdapter
from openviking_cli.exceptions import FailedPreconditionError
from openviking_cli.utils.config.vectordb_config import PgvectorConfig, VectorDBBackendConfig


@pytest.fixture(
    params=[("flat", 0), ("hnsw", 0), ("flat", 2), ("hnsw", 2)],
    ids=["flat-shared", "hnsw-shared", "flat-split", "hnsw-split"],
)
def adapter(request):
    if not os.environ.get("OV_PGVECTOR_TEST_DSN"):
        pytest.skip("Set OV_PGVECTOR_TEST_DSN for real PostgreSQL tests")
    a = create_collection_adapter(
        VectorDBBackendConfig(
            backend="pgvector",
            name="test_pg_" + uuid.uuid4().hex[:12],
            dimension=3,
            sparse_weight=0.5,
            pgvector={
                "dsn_env": "OV_PGVECTOR_TEST_DSN",
                "index_type": request.param[0],
                "connection_pool_write_size": request.param[1],
            },
        )
    )
    schema = {
        "Fields": [
            {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
            {"FieldName": "vector", "FieldType": "vector", "Dim": 3},
            {"FieldName": "sparse_vector", "FieldType": "sparse_vector"},
            {"FieldName": "uri", "FieldType": "path"},
            {"FieldName": "account_id", "FieldType": "string"},
            {"FieldName": "updated_at", "FieldType": "date_time"},
            {"FieldName": "search_tags", "FieldType": "list<string>"},
            {"FieldName": "content", "FieldType": "text"},
        ],
        "ScalarIndex": ["account_id", "uri"],
    }
    try:
        a.create_collection(
            a.collection_name, schema, distance="cosine", sparse_weight=0.5, index_name="default"
        )
        yield a
    finally:
        a.drop_collection()
        a.close()


def seed(a):
    a.upsert(
        [
            {
                "id": "a",
                "vector": [1, 0, 0],
                "sparse_vector": {"hello": 2},
                "uri": "viking://resources/a.md",
                "account_id": "one",
                "updated_at": "2026-11-12T00:00:00Z",
                "search_tags": ["abc"],
                "content": "complete content",
            },
            {
                "id": "b",
                "vector": [0, 1, 0],
                "sparse_vector": {"hello": 1},
                "uri": "viking://resources/sub/b.md",
                "account_id": "two",
            },
            {
                "id": "c",
                "vector": [0, 0, 1],
                "sparse_vector": {"other": 1},
                "uri": "viking://resources/sub/c.md",
                "account_id": "one",
            },
        ]
    )


@pytest.fixture(params=[("native", "flat"), ("native", "hnsw"), ("enhanced", "hnsw")])
def dense_config(request):
    implementation, index = request.param
    env = "OV_ENHANCED_TEST_DSN" if implementation == "enhanced" else "OV_PGVECTOR_TEST_DSN"
    if not os.environ.get(env):
        pytest.skip(f"Requires {env}")
    config = VectorDBBackendConfig(
        backend="pgvector",
        name="dense_" + uuid.uuid4().hex[:12],
        dimension=3,
        pgvector={
            "dsn_env": env,
            "search_implementation": implementation,
            "index_type": index,
            "connection_pool_max_size": 2,
            "async_read_pool_size": 1,
        },
    )
    owner = create_collection_adapter(config)
    try:
        owner.create_collection(
            config.name,
            {
                "Fields": [
                    {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
                    {"FieldName": "vector", "FieldType": "vector", "Dim": 3},
                    {"FieldName": "content", "FieldType": "text"},
                ]
            },
            distance="cosine",
            sparse_weight=0,
            index_name="default",
        )
        owner.upsert({"id": "a", "vector": [1, 0, 0], "content": "first"})
        yield config, owner
    finally:
        owner.drop_collection()
        owner.close()


async def test_dense_hot_query_reuses_cached_collection(dense_config, monkeypatch):
    config, owner = dense_config
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0], "output_fields": ["content"]}
    reader = facade._async_reader
    loads = 0
    load_collection = reader._load_collection

    async def counting_load(conn):
        nonlocal loads
        loads += 1
        return await load_collection(conn)

    monkeypatch.setattr(reader, "_load_collection", counting_load)
    try:
        expected = owner.query(**query)
        for _ in range(3):
            assert await facade.call("query", **query) == expected
        # Only the first query reads and validates collection/index metadata.
        assert loads == 1
    finally:
        await facade.call("close")


async def test_dense_first_load_validates_collection_metadata(dense_config):
    config, _ = dense_config
    facade = _AsyncVectorAdapter(
        create_collection_adapter(config.model_copy(update={"dimension": 4}))
    )
    try:
        with pytest.raises(ValueError, match="dimension differs"):
            await facade.call("query", query_vector=[1, 0, 0, 0])
    finally:
        await facade.call("close")


async def test_dense_drop_collection_invalidates_async_cache(dense_config):
    config, owner = dense_config
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0], "output_fields": ["content"]}
    try:
        assert await facade.call("query", **query) == owner.query(**query)
        assert await facade.call("drop_collection")
        for limit in (0, 10):
            with pytest.raises(CollectionNotFoundError):
                await facade.call("query", **query, limit=limit)
    finally:
        await facade.call("close")


async def test_dense_cache_ignores_other_replica_replacement(dense_config):
    import psycopg

    config, owner = dense_config
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0], "output_fields": ["content"]}
    try:
        assert [row["id"] for row in await facade.call("query", **query)] == ["a"]
        schema = owner.get_collection_info()
        replacement = create_collection_adapter(config)
        try:
            assert replacement.drop_collection()
            wider = {**schema, "Fields": [dict(field) for field in schema["Fields"]]}
            for field in wider["Fields"]:
                if field["FieldType"] == "vector":
                    field["Dim"] = 4
            replacement.create_collection(
                config.name, wider, distance="cosine", sparse_weight=0, index_name="default"
            )
            replacement.upsert({"id": "b", "vector": [0, 1, 0, 0], "content": "replacement"})
            # The cached reader keeps the old dimension instead of validating
            # the replacement schema; PostgreSQL rejects the mismatched cast.
            with pytest.raises(psycopg.errors.DataException):
                await facade.call("query", **query)
        finally:
            replacement.close()
    finally:
        await facade.call("close")


async def test_dense_missing_content_projection_raises(dense_config):
    import psycopg

    config, owner = dense_config
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    with_content = {"query_vector": [1, 0, 0], "output_fields": ["id", "content"]}
    try:
        assert [row["id"] for row in await facade.call("query", **with_content)] == ["a"]
        with psycopg.connect(os.environ[config.pgvector.dsn_env], autocommit=True) as conn:
            conn.execute(f'ALTER TABLE "{config.name}" DROP COLUMN IF EXISTS content')
        # The explicit projection is sent as-is; no NULL placeholder is injected.
        with pytest.raises(psycopg.errors.UndefinedColumn):
            await facade.call("query", **with_content)
        # A projection that does not name the missing column still works.
        assert [
            row["id"]
            for row in await facade.call("query", query_vector=[1, 0, 0], output_fields=["id"])
        ] == ["a"]
    finally:
        await facade.call("close")


async def test_dense_content_projection_matches_sync_for_omitted_content(dense_config):
    config, owner = dense_config
    owner.upsert({"id": "b", "vector": [0, 1, 0]})
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0], "output_fields": ["id", "content"]}
    try:
        expected = {row["id"]: row["content"] for row in owner.query(**query)}
        actual = {row["id"]: row["content"] for row in await facade.call("query", **query)}
        assert expected["a"] == "first"
        assert expected["b"] == ""
        assert actual == expected
    finally:
        await facade.call("close")


async def test_dense_search_survives_missing_hnsw_index(dense_config):
    import psycopg
    from psycopg import sql

    config, owner = dense_config
    if config.pgvector.index_type != "hnsw":
        pytest.skip("flat collections do not own an HNSW index")
    if config.pgvector.search_implementation == "enhanced":
        pytest.skip("enhanced dense search requires the physical HNSW index")
    collection = owner.get_collection()._Collection__collection
    physical = collection._indexes["default"]["_pg_index_name"]
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0], "output_fields": ["id"]}
    try:
        assert [row["id"] for row in await facade.call("query", **query)] == ["a"]
        with psycopg.connect(os.environ[config.pgvector.dsn_env], autocommit=True) as conn:
            conn.execute(sql.SQL("DROP INDEX IF EXISTS {}").format(sql.Identifier(physical)))
        # Native searches do not reference the physical index; PostgreSQL may seq scan.
        assert [row["id"] for row in await facade.call("query", **query)] == ["a"]
    finally:
        await facade.call("close")


async def test_enhanced_search_fails_fast_when_hnsw_index_missing(dense_config):
    import psycopg
    from psycopg import sql

    config, owner = dense_config
    if config.pgvector.search_implementation != "enhanced":
        pytest.skip("only enhanced dense search references the physical HNSW index")
    collection = owner.get_collection()._Collection__collection
    physical = collection._indexes["default"]["_pg_index_name"]
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0], "output_fields": ["id"]}
    try:
        assert [row["id"] for row in await facade.call("query", **query)] == ["a"]
        with psycopg.connect(os.environ[config.pgvector.dsn_env], autocommit=True) as conn:
            conn.execute(sql.SQL("DROP INDEX IF EXISTS {}").format(sql.Identifier(physical)))
        # ov_filtered_knn resolves the physical index via regclass and fails fast.
        with pytest.raises(psycopg.errors.UndefinedTable):
            await facade.call("query", **query)
    finally:
        await facade.call("close")


async def test_missing_hnsw_index_alerts_once_per_collection(dense_config, monkeypatch, caplog):
    import psycopg
    from psycopg import sql

    config, owner = dense_config
    if config.pgvector.index_type != "hnsw":
        pytest.skip("flat collections do not own an HNSW index")
    if config.pgvector.search_implementation == "enhanced":
        pytest.skip("enhanced dense search requires the physical HNSW index")
    collection = owner.get_collection()._Collection__collection
    physical = collection._indexes["default"]["_pg_index_name"]
    with psycopg.connect(os.environ[config.pgvector.dsn_env], autocommit=True) as conn:
        conn.execute(sql.SQL("DROP INDEX IF EXISTS {}").format(sql.Identifier(physical)))
    monkeypatch.setattr(pgvector_async, "_SLOW_SEARCH_SECONDS", 0.0)
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0], "output_fields": ["id"]}
    pgvector_async.logger.addHandler(caplog.handler)
    try:
        with caplog.at_level(logging.ERROR, logger=pgvector_async.logger.name):
            assert [row["id"] for row in await facade.call("query", **query)] == ["a"]
            assert [row["id"] for row in await facade.call("query", **query)] == ["a"]
        alerts = [
            record
            for record in caplog.records
            if "HNSW index is missing or invalid" in record.getMessage()
        ]
        # The second slow query is inside the per-collection diagnosis interval.
        assert len(alerts) == 1
    finally:
        pgvector_async.logger.removeHandler(caplog.handler)
        await facade.call("close")


async def test_slow_search_with_valid_index_does_not_alert(dense_config, monkeypatch, caplog):
    config, owner = dense_config
    if config.pgvector.index_type != "hnsw":
        pytest.skip("flat collections do not own an HNSW index")
    monkeypatch.setattr(pgvector_async, "_SLOW_SEARCH_SECONDS", 0.0)
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0], "output_fields": ["id"]}
    pgvector_async.logger.addHandler(caplog.handler)
    try:
        with caplog.at_level(logging.ERROR, logger=pgvector_async.logger.name):
            assert [row["id"] for row in await facade.call("query", **query)] == ["a"]
        assert not [
            record
            for record in caplog.records
            if "HNSW index is missing or invalid" in record.getMessage()
        ]
    finally:
        pgvector_async.logger.removeHandler(caplog.handler)
        await facade.call("close")


def test_projection_without_catalog_probe(monkeypatch):
    collection = pgvector_adapter.PgvectorCollection.__new__(pgvector_adapter.PgvectorCollection)
    collection._field_names = {"id", "content", "uri"}
    monkeypatch.setattr(
        collection,
        "_get_all_columns",
        Mock(side_effect=AssertionError("unexpected catalog query")),
    )
    assert (
        collection._select_output_columns(["id", "content"], probe_unstored=False)
        == '"id", "content"'
    )
    assert (
        collection._select_output_columns(
            ["id", "content"],
            probe_unstored=False,
            physical_columns={"id", "content", "_ov_content_empty"},
        )
        == '"id", "content", "_ov_content_empty"'
    )


async def test_dense_cancellation_reuses_connection_and_close_drains(dense_config):
    import psycopg
    from psycopg import sql

    config, _ = dense_config
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0]}
    try:
        async with await psycopg.AsyncConnection.connect(
            os.environ[config.pgvector.dsn_env]
        ) as lock:
            await lock.execute(
                sql.SQL("LOCK TABLE {} IN ACCESS EXCLUSIVE MODE").format(
                    sql.Identifier(config.name)
                )
            )

            async def blocked_read():
                task = asyncio.create_task(facade.call("query", **query))

                async def wait_for_lock():
                    while not task.done():
                        cur = await lock.execute(
                            "SELECT EXISTS (SELECT FROM pg_locks WHERE relation = %s::regclass "
                            "AND mode = 'AccessShareLock' AND NOT granted)",
                            (config.name,),
                        )
                        if (await cur.fetchone())[0]:
                            return
                        await asyncio.sleep(0.01)
                    await task
                    pytest.fail("query completed while the table was locked")

                await asyncio.wait_for(wait_for_lock(), 5)
                return task

            first = await blocked_read()
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(first, 3)
            second = await blocked_read()  # same one-slot pool after cancellation
            close = asyncio.create_task(facade.call("close"))
            await lock.commit()
            rows, _ = await asyncio.wait_for(asyncio.gather(second, close), 5)
            assert [r["id"] for r in rows] == ["a"]
            with pytest.raises(RuntimeError, match="closing"):
                await facade.call("query", **query)
    finally:
        await facade.call("close")


def test_crud_filter_reload(adapter, monkeypatch):
    seed(adapter)
    assert adapter.count() == 3
    assert adapter.get(["a"])[0]["vector"] == [1, 0, 0]
    assert adapter.get(["a"])[0]["content"] == "complete content"
    scope = And([Eq("account_id", "one"), PathScope("uri", "viking://resources", -1)])
    result = adapter.query(query_vector=[1, 0, 0], filter=scope, limit=10)
    assert [r["id"] for r in result] == ["a", "c"]
    assert result[0]["_score"] == pytest.approx(1)
    assert adapter.query(query_vector=[1, 0, 0], filter=Or([])) == []
    assert adapter.count(Eq("search_tags", "abc")) == 1
    adapter.update_data([{"id": "a", "account_id": "changed"}])
    assert adapter.get(["a"])[0]["vector"] == [1, 0, 0]
    adapter._collection = None
    assert adapter.collection_exists()
    assert adapter.query(query_vector=[1, 0, 0])[0]["id"] == "a"
    assert adapter.delete(filter=Eq("account_id", "two")) == 1
    assert adapter.count() == 2

    from openviking.storage.acl import ACL_GRANT_FIELDS, EMPTY_ACL_GRANT

    collection = adapter.get_collection()
    collection.update(
        fields=[
            {"FieldName": "acl_mode", "FieldType": "string"},
            *[{"FieldName": f, "FieldType": "list<string>"} for f in ACL_GRANT_FIELDS],
        ]
    )
    raw = collection._Collection__collection
    types = Mock(wraps=raw._get_column_types)
    no_catalog = Mock(side_effect=AssertionError("unexpected catalog query"))
    with monkeypatch.context() as patch:
        patch.setattr(raw, "_get_column_types", types)
        patch.setattr(raw, "_get_all_columns", no_catalog)
        prepared = adapter.prepare_upsert(
            {
                "id": "directory",
                "uri": "viking://resources/team",
                "account_id": "one",
                "vector": [1, 0, 0],
                "sparse_vector": {"summary": 2},
                "search_tags": ["directory"],
                "content": "",
            }
        )
    types.assert_called_once()
    assert adapter.get(["directory"]) == []
    collection.update(fields=[{"FieldName": "extra", "FieldType": "string"}])
    with monkeypatch.context() as patch:
        patch.setattr(prepared.collection, "_get_all_columns", no_catalog)
        patch.setattr(prepared.collection, "_get_column_types", no_catalog)
        acl = {
            "acl_mode": "restricted",
            ACL_GRANT_FIELDS[0]: ["current"],
            ACL_GRANT_FIELDS[1]: [EMPTY_ACL_GRANT],
        }
        assert adapter.upsert_prepared(prepared, acl) == ["directory"]
    row = adapter.get(["directory"])[0]
    assert row["uri"] == "viking://resources/team" and row["vector"] == [1, 0, 0]
    assert row["search_tags"] == ["directory"] and row["content"] == ""
    assert row[ACL_GRANT_FIELDS[0]] == ["current"] and row[ACL_GRANT_FIELDS[1]] == [EMPTY_ACL_GRANT]


def test_sparse_hybrid_and_atomic_batch(adapter):
    seed(adapter)
    assert adapter.query(sparse_query_vector={"hello": 1})[0]["id"] == "a"
    assert adapter.query(query_vector=[1, 0, 0], sparse_query_vector={"hello": 1})[0]["id"] == "a"
    adapter.upsert({"id": "a", "sparse_vector": {"new": 2}})
    assert [r["id"] for r in adapter.query(sparse_query_vector={"hello": 1})] == ["b"]
    with pytest.raises(ValueError):
        adapter.upsert([{"id": "good", "vector": [1, 0, 0]}, {"id": "bad", "vector": [1, 0]}])
    assert adapter.get(["good"]) == []
    adapter.delete(ids=["b"])
    assert adapter.query(sparse_query_vector={"hello": 1}) == []


def test_dense_equal_distance_pagination(adapter):
    ids = [f"tie_{i:02d}" for i in range(12)]
    adapter.upsert([{"id": item_id, "vector": [1, 0, 0]} for item_id in reversed(ids)])
    for reload in (False, True):
        if reload:
            adapter._collection = None
        pages = [
            adapter.query(query_vector=[1, 0, 0], limit=3, offset=offset)
            for offset in range(0, len(ids), 3)
        ]
        assert [row["id"] for page in pages for row in page] == ids


def test_dense_missing_index_raises_failed_precondition(adapter):
    with pytest.raises(FailedPreconditionError, match="missing or invalid"):
        adapter.get_collection().search_by_vector(index_name="missing", dense_vector=[1, 0, 0])


def test_pgvector_config_rejects_4096_hnsw():
    with pytest.raises(ValueError, match="2000"):
        VectorDBBackendConfig(backend="pgvector", dimension=4096, pgvector={"index_type": "hnsw"})


def test_4096_flat_roundtrip():
    if not os.environ.get("OV_PGVECTOR_TEST_DSN"):
        pytest.skip("Set OV_PGVECTOR_TEST_DSN for real PostgreSQL tests")
    config = VectorDBBackendConfig(
        backend="pgvector",
        name="test_pg_" + uuid.uuid4().hex[:12],
        dimension=4096,
        pgvector={"dsn_env": "OV_PGVECTOR_TEST_DSN"},
    )
    a = create_collection_adapter(config)
    try:
        schema = {
            "Fields": [
                {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
                {"FieldName": "vector", "FieldType": "vector", "Dim": 4096},
            ]
        }
        a.create_collection(
            a.collection_name, schema, distance="cosine", sparse_weight=0, index_name="default"
        )
        vector = [1.0] + [0.0] * 4095
        a.upsert({"id": "wide", "vector": vector})
        assert a.get(["wide"])[0]["vector"] == vector
        assert a.query(query_vector=vector)[0]["_score"] == pytest.approx(1)
        a._collection = None
        assert a.query(query_vector=vector)[0]["id"] == "wide"
    finally:
        a.drop_collection()
        a.close()


@pytest.mark.parametrize(
    "settings",
    [
        {"connection_pool_min_size": 3, "connection_pool_max_size": 2},
        {"connection_pool_write_size": -1},
        {"async_read_pool_size": -1},
        {"connection_pool_max_size": 0},
        {"connection_pool_write_size": 64},
        {"connection_pool_write_size": 65},
        {"connection_pool_max_size": 2, "connection_pool_write_size": 2},
        {"m": 40, "ef_construction": 64},
        {"ef_search": 0},
        {"candidate_limit": 10001},
        {"index_type": "ivfflat"},
        {"dsn_env": ""},
        {"unknown_option": True},
        {"filtered_knn": "off"},
        {"filtered_knn": "auto"},
        {"filtered_knn": "required"},
        {"unfiltered_use_native": False},
        {"unfiltered_use_native": True},
        {"unfiltered_use_native": "false"},
        {"unfiltered_use_native": 1},
        {"search_implementation": "auto"},
        {"search_implementation": "off"},
        {"search_implementation": "required"},
        {"search_implementation": True},
        {"search_implementation": None},
    ],
)
def test_invalid_pgvector_settings(settings):
    message = "write pool size" if "connection_pool_write_size" in settings else None
    if settings.get("connection_pool_write_size", 0) < 0:
        message = "greater than or equal to 0"
    with pytest.raises(ValueError, match=message):
        PgvectorConfig(**settings)


def test_search_implementation_default_and_choices():
    assert PgvectorConfig().search_implementation == "native"
    for implementation in ("native", "enhanced"):
        assert (
            PgvectorConfig(search_implementation=implementation).search_implementation
            == implementation
        )


@pytest.fixture
def dense_pagination_collection(monkeypatch):
    collection = pgvector_adapter.PgvectorCollection.__new__(pgvector_adapter.PgvectorCollection)
    collection._name = "pagination"
    collection._dim = 3
    collection._array_fields = set()
    collection._search_implementation = "enhanced"
    collection._filtered_knn_schema = "public"
    collection._filtered_knn_options = PgvectorConfig().filtered_knn_options
    collection._indexes = {
        "default": {
            "_pg_index_type": "hnsw",
            "_distance": "cosine",
            "_pg_index_name": "pagination_idx",
        }
    }
    monkeypatch.setattr(collection, "has_index", Mock(return_value=True))
    monkeypatch.setattr(collection, "_validate_ranked_filters", Mock())
    monkeypatch.setattr(collection, "_normalize_filter_date_times", lambda filters: filters)
    monkeypatch.setattr(collection, "_resolve_distance_and_op", lambda name: ("cosine", "<=>"))
    monkeypatch.setattr(collection, "_select_output_columns", lambda fields: "id")
    monkeypatch.setattr(collection, "_query_rows", Mock(return_value=(["id", "_ov_distance"], [])))
    return collection


@pytest.mark.parametrize("mode", ["adaptive", "exact"])
@pytest.mark.parametrize("offset", [99991, 2**31])
def test_enhanced_dense_pagination_rejects_excessive_budget(
    dense_pagination_collection, mode, offset
):
    collection = dense_pagination_collection
    collection._filtered_knn_options = PgvectorConfig(
        filtered_knn_options={"mode": mode}
    ).filtered_knn_options
    with pytest.raises(ValueError, match=r"candidate budget.*100000.*limit \+ offset"):
        collection.search_by_vector("default", [1, 0, 0], limit=10, offset=offset)
    collection._query_rows.assert_not_called()


@pytest.mark.parametrize("offset", [100, 99990])
def test_enhanced_dense_pagination_accepts_budget_and_raises_width(
    dense_pagination_collection, offset
):
    collection = dense_pagination_collection
    collection.search_by_vector("default", [1, 0, 0], limit=10, offset=offset)
    sql, params, _ = collection._query_rows.call_args.args
    assert "ov_filtered_knn(" in sql
    assert params[3] == 10 + offset
    assert json.loads(params[4])["search_width"] == 10 + offset
    assert params[-2:] == [10, offset]


def test_native_dense_pagination_does_not_apply_extension_budget(
    dense_pagination_collection,
):
    collection = dense_pagination_collection
    collection._search_implementation = "native"
    collection._filtered_knn_schema = None
    collection.search_by_vector("default", [1, 0, 0], limit=10, offset=100000)
    sql, params, _ = collection._query_rows.call_args.args
    assert "ov_filtered_knn(" not in sql
    assert params[-2:] == [10, 100000]


@pytest.mark.parametrize("implementation", ["native", "enhanced"])
@pytest.mark.parametrize("mode", ["adaptive", "exact"])
@pytest.mark.parametrize(
    "filters",
    [None, {}, {"op": "must", "field": "account_id", "conds": ["tenant-a"]}],
)
def test_search_implementation_independent_of_filters(
    dense_pagination_collection, implementation, mode, filters
):
    collection = dense_pagination_collection
    collection._search_implementation = implementation
    collection._filtered_knn_options = PgvectorConfig(
        filtered_knn_options={"mode": mode}
    ).filtered_knn_options
    collection.search_by_vector("default", [1, 0, 0], limit=10, filters=filters)
    sql, params, _ = collection._query_rows.call_args.args
    assert ("ov_filtered_knn(" in sql) == (implementation == "enhanced")
    if implementation == "enhanced":
        assert params[2] == (None if filters is None else json.dumps(filters))
    elif filters:
        assert '"account_id"' in sql
        assert "tenant-a" in params

    # Hybrid and time-decay reuse this candidate hook.
    ctes, params = collection._dense_candidate_ctes("default", "[1,0,0]", 20, filters)
    sql = " ".join(ctes)
    assert ("ov_filtered_knn(" in sql) == (implementation == "enhanced")
    if implementation == "enhanced":
        assert params[2] == (None if filters is None else json.dumps(filters))
    elif filters:
        assert '"account_id"' in sql
        assert "tenant-a" in params


@pytest.mark.parametrize("unsupported", ["capability", "flat", "l1"])
def test_enhanced_search_rejects_unavailable_or_unsupported(
    dense_pagination_collection, unsupported
):
    collection = dense_pagination_collection
    if unsupported == "capability":
        collection._filtered_knn_schema = None
    elif unsupported == "flat":
        collection._indexes["default"]["_pg_index_type"] = "flat"
    else:
        collection._indexes["default"]["_distance"] = "l1"
    with pytest.raises(FailedPreconditionError, match="enhanced.*HNSW"):
        collection.search_by_vector("default", [1, 0, 0])
    with pytest.raises(FailedPreconditionError, match="enhanced.*HNSW"):
        collection._dense_candidate_ctes("default", "[1,0,0]", 20, None)
    collection._query_rows.assert_not_called()


@pytest.mark.parametrize(
    "row,version,error",
    [
        (None, None, "capability"),
        (("public", True, True, True), 2, "capability"),
        (("public", False, True, True), 1, "permissions"),
        (("public", True, False, True), 1, "permissions"),
        (("public", True, True, False), 1, "permissions"),
    ],
)
def test_enhanced_capability_probe_fails_explicitly(row, version, error):
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    cursor = Mock()
    cursor.fetchone.side_effect = [row, (version,)]
    with pytest.raises(FailedPreconditionError, match=error):
        adapter._discover_filtered_knn(cursor)


def test_enhanced_dense_zero_limit_skips_budget_check(dense_pagination_collection, monkeypatch):
    collection = dense_pagination_collection
    assert collection.search_by_vector("default", [1, 0, 0], limit=0, offset=100001).data == []
    collection._query_rows.assert_not_called()

    # Stored nonzero preflight accepts only expression validation and cleans up via savepoint.
    from types import SimpleNamespace

    class _ProbeError(RuntimeError):
        def __init__(self, code, message):
            super().__init__(message)
            self.pgcode = code
            self.diag = SimpleNamespace(message_primary=message)

    for error, accepted in (
        (None, False),
        (_ProbeError("22023", "ov_filtered_knn: invalid stored nonzero expression"), True),
        (_ProbeError("42501", "permission denied"), False),
        (_ProbeError("22023", "ov_filtered_knn: unsupported vector operator class"), False),
    ):
        cursor = Mock()

        def execute(sql, params=None, err=error):
            if "ov_filtered_knn(" in sql and err:
                raise err

        cursor.execute.side_effect = execute
        if accepted:
            pgvector_adapter._require_stored_nonzero_capability(cursor, "public")
        else:
            with pytest.raises(type(error) if error else FailedPreconditionError):
                pgvector_adapter._require_stored_nonzero_capability(cursor, "public")
        sqls = [call.args[0] for call in cursor.execute.call_args_list]
        assert sqls[-2:] == [
            "ROLLBACK TO SAVEPOINT ov_nonzero_capability",
            "RELEASE SAVEPOINT ov_nonzero_capability",
        ]
        assert not any("ALTER TABLE" in sql for sql in sqls)

    # Old envelope-v1 binaries are rejected before any business DDL or advisory lock.
    collection._conn = Mock()
    collection._conn.cursor.return_value = Mock()
    monkeypatch.setattr(collection, "_execute", Mock())
    monkeypatch.setattr(collection, "create_sparse_index", Mock())
    monkeypatch.setattr(collection, "_persist_index_meta_and_scalar_indexes", Mock())
    monkeypatch.setattr(
        collection, "_normalized_index_meta", lambda *_: collection._indexes["default"]
    )
    for op in (lambda: collection.create_index("default", {}), collection._ensure_nonzero_column):
        collection._conn.rollback.reset_mock()
        collection._conn.cursor.return_value.execute.reset_mock()
        with pytest.raises(FailedPreconditionError, match="upgrade the extension first"):
            op()
        cur_calls = collection._conn.cursor.return_value.execute.call_args_list
        sqls = [call.args[0] for call in cur_calls]
        assert not any("ALTER TABLE" in sql or "pg_advisory" in sql for sql in sqls)
        collection._conn.rollback.assert_called_once()
    collection._execute.assert_not_called()

    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig(search_implementation="enhanced")
    adapter._filtered_knn_schema = "public"
    adapter._index_type, adapter._distance_metric, adapter._conn = "hnsw", "cosine", Mock()
    with pytest.raises(FailedPreconditionError, match="upgrade the extension first"):
        adapter.create_collection(
            "preflight", {"Fields": []}, distance="cosine", sparse_weight=0.5, index_name="default"
        )
    sqls = [call.args[0] for call in adapter._conn.cursor.return_value.execute.call_args_list]
    assert not any("CREATE TABLE" in sql or "pg_advisory_lock(" in sql for sql in sqls)


def test_missing_driver_dsn(monkeypatch):
    monkeypatch.delenv("OV_PGVECTOR_MISSING_DSN", raising=False)
    with pytest.raises(ValueError, match="OV_PGVECTOR_MISSING_DSN"):
        create_collection_adapter(
            VectorDBBackendConfig(
                backend="pgvector",
                pgvector={"dsn_env": "OV_PGVECTOR_MISSING_DSN"},
            )
        )


@pytest.mark.parametrize("connection_mode", ["dsn", "split"])
@pytest.mark.parametrize(
    "failure_stage", ["proxy", "checkout", "cursor", "version", "metadata", "close"]
)
@pytest.mark.parametrize("write_size", [0, 2])
def test_connect_failure_closes_pool(monkeypatch, failure_stage, write_size, connection_mode):
    error = RuntimeError(f"{failure_stage} failed")
    cursor = Mock()
    cursor.fetchone.return_value = ("0.8.0",)
    connection = Mock(closed=False)
    connection.cursor.return_value = cursor
    pool = Mock()
    pool.getconn.return_value = connection
    driver = Mock()
    read_pool = Mock()
    driver.pool.ThreadedConnectionPool.side_effect = [read_pool, pool] if write_size else [pool]
    ensure_meta = Mock()
    if failure_stage == "proxy":
        monkeypatch.setattr(pgvector_adapter, "_PooledConnectionProxy", Mock(side_effect=error))
    elif failure_stage == "checkout":
        pool.getconn.side_effect = error
    elif failure_stage == "cursor":
        connection.cursor.side_effect = error
    elif failure_stage == "version":
        cursor.execute.side_effect = error
    elif failure_stage == "metadata":
        ensure_meta.side_effect = error
    else:
        cursor.close.side_effect = error
    monkeypatch.setenv("OV_PGVECTOR_TEST_DSN", "unused mock DSN")
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", ensure_meta)
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    if connection_mode == "dsn":
        adapter._config = PgvectorConfig(
            dsn_env="OV_PGVECTOR_TEST_DSN", connection_pool_write_size=write_size
        )
    else:
        adapter._config = PgvectorConfig(
            host="pg.example.com", connection_pool_write_size=write_size
        )

    with pytest.raises(RuntimeError) as caught:
        adapter._connect()
    assert caught.value is error
    pool.closeall.assert_called_once_with()
    if write_size:
        read_pool.closeall.assert_called_once_with()
    assert adapter._conn is None
    assert adapter._pool is None
    if failure_stage not in {"proxy", "checkout", "cursor"}:
        cursor.close.assert_called_once_with()


def test_reserved_write_pool_survives_read_saturation(adapter):
    if not adapter._config.connection_pool_write_size:
        pytest.skip("Requires separate read/write pools")
    seed(adapter)
    read = adapter._conn._read
    held = []
    try:
        for _ in range(
            adapter._config.connection_pool_max_size - adapter._config.connection_pool_write_size
        ):
            held.append(read._pool.getconn())
        read._timeout = 0.05
        with ThreadPoolExecutor(max_workers=1) as executor:
            executor.submit(adapter.upsert, {"id": "new", "vector": [1, 0, 0]}).result(timeout=5)
        with pytest.raises(TimeoutError, match="pooled connection"):
            adapter.query(query_vector=[1, 0, 0])
    finally:
        for connection in held:
            read._pool.putconn(connection)
    assert adapter.get(["new"])[0]["vector"] == [1, 0, 0]
    assert adapter.query(query_vector=[1, 0, 0])


def _make_mock_pgvector_driver():
    cursor = Mock()
    cursor.fetchone.return_value = ("0.8.0",)
    connection = Mock(closed=False)
    connection.cursor.return_value = cursor
    pool = Mock()
    pool.getconn.return_value = connection
    driver = Mock()
    driver.pool.ThreadedConnectionPool.return_value = pool
    return driver, pool, cursor


def test_split_field_mode_passes_password_verbatim(monkeypatch):
    driver, pool, _ = _make_mock_pgvector_driver()
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock())
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig(
        host="pg.example.com", user="ov", password="p@ss:w/rd' #?", db_name="openviking"
    )
    adapter._connect()
    _, kwargs = driver.pool.ThreadedConnectionPool.call_args
    assert kwargs["password"] == "p@ss:w/rd' #?"
    assert kwargs["host"] == "pg.example.com"
    assert kwargs["dbname"] == "openviking"
    assert "dsn" not in kwargs


def test_split_field_mode_forwards_sslmode(monkeypatch):
    driver, pool, _ = _make_mock_pgvector_driver()
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock())
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig(host="pg.example.com", sslmode="require")
    adapter._connect()
    _, kwargs = driver.pool.ThreadedConnectionPool.call_args
    assert kwargs["sslmode"] == "require"


def test_split_field_mode_defaults_sslmode_to_prefer(monkeypatch):
    driver, pool, _ = _make_mock_pgvector_driver()
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock())
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig(host="pg.example.com")
    assert "sslmode" not in adapter._config.model_fields_set
    adapter._connect()
    _, kwargs = driver.pool.ThreadedConnectionPool.call_args
    assert kwargs["sslmode"] == "prefer"


def test_connection_mode_defaults_to_dsn_when_no_connection_keys_set(monkeypatch):
    driver, pool, _ = _make_mock_pgvector_driver()
    monkeypatch.setenv("OV_POSTGRES_DSN", "postgres://legacy-dsn")
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock())
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig()
    adapter._connect()
    _, kwargs = driver.pool.ThreadedConnectionPool.call_args
    assert kwargs["dsn"] == "postgres://legacy-dsn"
    assert "host" not in kwargs


def test_connection_mode_explicit_dsn_env_uses_dsn(monkeypatch):
    driver, pool, _ = _make_mock_pgvector_driver()
    monkeypatch.setenv("OV_PGVECTOR_TEST_DSN", "postgres://explicit-dsn")
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock())
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig(dsn_env="OV_PGVECTOR_TEST_DSN")
    adapter._connect()
    _, kwargs = driver.pool.ThreadedConnectionPool.call_args
    assert kwargs["dsn"] == "postgres://explicit-dsn"
    assert "host" not in kwargs


def test_connection_mode_explicit_host_uses_split_fields(monkeypatch):
    driver, pool, _ = _make_mock_pgvector_driver()
    monkeypatch.setenv("OV_PGVECTOR_TEST_DSN", "postgres://must-not-be-consulted")
    monkeypatch.setenv("OV_POSTGRES_DSN", "postgres://must-not-be-consulted-either")
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock())
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig(host="split.example.com")
    adapter._connect()
    _, kwargs = driver.pool.ThreadedConnectionPool.call_args
    assert kwargs["host"] == "split.example.com"
    assert kwargs["password"] == ""
    assert kwargs["dbname"] == "openviking"
    assert "dsn" not in kwargs


def test_split_field_mode_with_write_pool_passes_credentials_to_every_pool(monkeypatch):
    cursor = Mock()
    cursor.fetchone.return_value = ("0.8.0",)
    connection = Mock(closed=False)
    connection.cursor.return_value = cursor
    read_pool = Mock()
    write_pool = Mock()
    read_pool.getconn.return_value = connection
    write_pool.getconn.return_value = connection
    driver = Mock()
    driver.pool.ThreadedConnectionPool.side_effect = [read_pool, write_pool]
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock())
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig(
        host="split.example.com",
        user="ov",
        password="p@ss:w/rd",
        db_name="openviking",
        connection_pool_write_size=2,
    )
    adapter._connect()
    assert driver.pool.ThreadedConnectionPool.call_count == 2
    for _, kwargs in driver.pool.ThreadedConnectionPool.call_args_list:
        assert kwargs["host"] == "split.example.com"
        assert kwargs["user"] == "ov"
        assert kwargs["password"] == "p@ss:w/rd"
        assert kwargs["dbname"] == "openviking"
        assert "dsn" not in kwargs


@pytest.mark.parametrize("failure_stage", ["table", "metadata", "wrap"])
@pytest.mark.parametrize("cleanup_fails", [False, True])
def test_creation_cleanup_preserves_original_error(monkeypatch, failure_stage, cleanup_fails):
    creation_error = ValueError(f"{failure_stage} creation failed")
    cleanup_error = RuntimeError("cleanup failed")
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._conn = Mock()
    adapter._collection_name = "test_pg_cleanup"
    adapter._index_type = "flat"
    adapter._distance_metric = "cosine"
    adapter._execute_cleanup = Mock(side_effect=cleanup_error if cleanup_fails else None)
    meta = {"Fields": [{"FieldName": "vector", "FieldType": "vector", "Dim": 3}]}

    def create_table(*args, on_table_created, **kwargs):
        on_table_created()
        if failure_stage == "table":
            raise creation_error

    save_meta = Mock(
        return_value=meta, side_effect=creation_error if failure_stage == "metadata" else None
    )
    adapter._wrap_collection = Mock(side_effect=creation_error if failure_stage == "wrap" else None)
    monkeypatch.setattr(pgvector_adapter, "_create_collection_table", create_table)
    monkeypatch.setattr(pgvector_adapter, "_save_collection_meta", save_meta)
    logger = Mock()
    monkeypatch.setattr(pgvector_adapter, "logger", logger)

    with pytest.raises(ValueError) as caught:
        adapter._create_backend_collection(meta)
    assert caught.value is creation_error
    adapter._execute_cleanup.assert_called_once_with()
    assert adapter._initializing_collection is None
    if cleanup_fails:
        from openviking.observability.log_safety import short_hash

        logger.info.assert_called_once()
        assert logger.info.call_args.args[1] == short_hash(adapter._collection_name)
    else:
        logger.info.assert_not_called()


def test_concurrent_initialization_and_writes(adapter):
    name = "test_pg_" + uuid.uuid4().hex[:12]
    config = VectorDBBackendConfig(
        backend="pgvector",
        name=name,
        dimension=3,
        pgvector={"dsn_env": "OV_PGVECTOR_TEST_DSN", "index_type": adapter._config.index_type},
    )

    def write(index):
        other = create_collection_adapter(config)
        try:
            created = other.create_collection(
                other.collection_name,
                adapter.get_collection_info(),
                distance="cosine",
                sparse_weight=0.5,
                index_name="default",
            )
            other.upsert({"id": f"thread_{index}", "vector": [1, 0, 0]})
            assert other.get([f"thread_{index}"])[0]["id"] == f"thread_{index}"
            return created
        finally:
            other.close()

    owner = create_collection_adapter(config)
    try:
        with ThreadPoolExecutor(max_workers=4) as executor:
            created = list(executor.map(write, range(8)))
        assert sum(created) == 1
        assert owner.count() == 8
    finally:
        owner.drop_collection()
        owner.close()


def test_persisted_contract_mismatch(adapter):
    seed(adapter)
    for override, message in [
        ({"dimension": 4}, "dimension"),
        ({"distance_metric": "l2"}, "distance"),
        ({"index_name": "missing"}, "missing"),
        (
            {
                "pgvector": {
                    "dsn_env": "OV_PGVECTOR_TEST_DSN",
                    "index_type": "hnsw" if adapter._config.index_type == "flat" else "flat",
                }
            },
            "index_type",
        ),
    ]:
        config = {
            "backend": "pgvector",
            "name": adapter.collection_name,
            "dimension": 3,
            "pgvector": {
                "dsn_env": "OV_PGVECTOR_TEST_DSN",
                "index_type": adapter._config.index_type,
            },
            **override,
        }
        other = create_collection_adapter(VectorDBBackendConfig(**config))
        try:
            with pytest.raises((ValueError, RuntimeError), match=message):
                other.collection_exists()
        finally:
            other.close()


def test_sql_failure_rolls_back_batch_and_connection_survives(adapter):
    from psycopg2.errors import StringDataRightTruncation

    seed(adapter)
    # id is VARCHAR(256). This reaches PostgreSQL after the first row has
    # executed, so it tests the transaction rollback rather than prevalidation.
    with pytest.raises(StringDataRightTruncation):
        adapter.upsert(
            [{"id": "first", "vector": [1, 0, 0]}, {"id": "x" * 257, "vector": [1, 0, 0]}]
        )
    assert adapter.get(["first"]) == []
    assert adapter.count() == 3
    adapter.upsert({"id": "after", "vector": [1, 0, 0]})
    assert adapter.count() == 4


@pytest.mark.parametrize("operation", ["scalar", "random", "fetch", "count", "group", "columns"])
def test_scalar_reads_do_not_wait_for_write_lock(adapter, operation):
    seed(adapter)
    raw = adapter.get_collection()._Collection__collection
    reads = {
        "scalar": lambda: raw.search_by_scalar("default", "uri"),
        "random": lambda: raw.search_by_random("default"),
        "fetch": lambda: raw.fetch_data(["a"]),
        "count": lambda: raw.aggregate_data("default"),
        "group": lambda: raw.aggregate_data("default", field="account_id"),
        "columns": lambda: (raw._get_all_columns(), raw._get_column_types()),
    }
    executor = ThreadPoolExecutor(max_workers=1)
    raw._lock.acquire()
    try:
        assert executor.submit(reads[operation]).result(timeout=2) is not None
    finally:
        raw._lock.release()
        executor.shutdown(wait=True)


def test_blocked_scalar_sql_does_not_block_write(adapter, monkeypatch):
    seed(adapter)
    raw = adapter.get_collection()._Collection__collection
    entered = threading.Event()
    cursor_factory = raw._cursor
    key = int(uuid.uuid4().hex[:14], 16)
    blocker = cursor_factory()
    blocker.execute("SELECT pg_advisory_lock(%s)", (key,))
    raw._conn.commit()

    class BlockingCursor:
        def __init__(self):
            self.cursor = cursor_factory()

        def __getattr__(self, name):
            return getattr(self.cursor, name)

        def execute(self, sql, params=None):
            if "_scalar_val" in sql:
                entered.set()
                self.cursor.execute("SELECT pg_advisory_xact_lock(%s)", (key,))
            return self.cursor.execute(sql, params)

    monkeypatch.setattr(raw, "_cursor", BlockingCursor)
    executor = ThreadPoolExecutor(max_workers=2)
    try:
        read = executor.submit(raw.search_by_scalar, "default", "uri")
        assert entered.wait(2)
        write = executor.submit(adapter.upsert, {"id": "independent", "vector": [1, 0, 0]})
        write.result(timeout=2)
        assert not read.done()
        assert adapter.get(["independent"])[0]["id"] == "independent"
    finally:
        blocker.execute("SELECT pg_advisory_unlock(%s)", (key,))
        raw._conn.commit()
        blocker.close()
        executor.shutdown(wait=True)
    assert len(read.result().data) == 4


@pytest.mark.parametrize("rollback", [False, True])
def test_reads_observe_committed_snapshot_during_write(adapter, monkeypatch, rollback):
    seed(adapter)
    raw = adapter.get_collection()._Collection__collection
    cursor_factory = raw._cursor
    entered = threading.Event()
    key = int(uuid.uuid4().hex[:14], 16)
    blocker = cursor_factory()
    blocker.execute("SELECT pg_advisory_lock(%s)", (key,))
    raw._conn.commit()

    class PausedWriteCursor:
        def __init__(self):
            self.cursor = cursor_factory()

        def __getattr__(self, name):
            return getattr(self.cursor, name)

        def execute(self, sql, params=None):
            result = self.cursor.execute(sql, params)
            if sql.startswith(f'UPDATE "{adapter.collection_name}"') and params[-1] == "a":
                entered.set()
                self.cursor.execute("SELECT pg_advisory_xact_lock(%s)", (key,))
            return result

    monkeypatch.setattr(raw, "_cursor", PausedWriteCursor)
    executor = ThreadPoolExecutor(max_workers=2)
    try:
        write = executor.submit(
            adapter.upsert,
            [
                {"id": "a", "account_id": "changed", "sparse_vector": {"new": 2}},
                {"id": "x" * 257 if rollback else "new", "vector": [1, 0, 0]},
            ],
        )
        assert entered.wait(2)

        @pgvector_adapter.read_operation
        def read_snapshot(collection):
            record = adapter.get(["a"])[0]
            assert record["account_id"] == "one"
            assert record["sparse_vector"] == {"hello": 2}
            assert adapter.count(Eq("account_id", "one")) == 2
            _, rows = collection._query_rows(
                f'SELECT id FROM "{raw._sparse_posting_table_name()}" WHERE term = %s',
                ("hello",),
            )
            assert {row[0] for row in rows} == {"a", "b"}

        executor.submit(read_snapshot, raw).result(timeout=2)
        assert not write.done()
    finally:
        blocker.execute("SELECT pg_advisory_unlock(%s)", (key,))
        raw._conn.commit()
        blocker.close()
        executor.shutdown(wait=True)
    if rollback:
        from psycopg2.errors import StringDataRightTruncation

        with pytest.raises(StringDataRightTruncation):
            write.result()
        assert adapter.get(["a"])[0]["account_id"] == "one"
        assert adapter.count() == 3
    else:
        write.result()
        assert adapter.get(["a"])[0]["account_id"] == "changed"
        assert adapter.count() == 4
        assert [r["id"] for r in adapter.query(sparse_query_vector={"hello": 1})] == ["b"]


def test_path_scope_index_lifecycle_and_explicit_upgrade(adapter):
    seed(adapter)
    raw = adapter.get_collection()._Collection__collection
    definitions = raw._scalar_index_definitions("default", "uri")
    assert len(definitions) == 2
    names = [name for name, _ in definitions]

    def indexes():
        _, rows = raw._query_rows(
            "SELECT indexname FROM pg_indexes WHERE tablename = %s",
            (adapter.collection_name,),
        )
        return {row[0] for row in rows}

    assert set(names) <= indexes()
    raw._execute(f'DROP INDEX "{names[1]}"')
    adapter._collection = None
    raw = adapter.get_collection()._Collection__collection
    assert names[1] not in indexes()
    raw._ensure_path_scope_indexes()
    assert set(names) <= indexes()
    raw._execute(f'DROP INDEX "{names[1]}"')
    raw.update_index("default", scalar_index=["account_id", "uri"])
    assert set(names) <= indexes()
    raw.update_index("default", scalar_index=["account_id"])
    assert not set(names) & indexes()
    # A loader may have read the old declaration just before update_index.
    raw._indexes["default"]["ScalarIndex"] = ["account_id", "uri"]
    raw._ensure_path_scope_indexes()
    assert not set(names) & indexes()
    raw.update_index("default", scalar_index=["account_id", "uri"])
    assert set(names) <= indexes()
    raw.drop_index("default")
    assert not set(names) & indexes()


def test_collection_load_does_not_wait_for_path_migration_lock(adapter):
    seed(adapter)
    raw = adapter.get_collection()._Collection__collection
    path_index = raw._scalar_index_definitions("default", "uri")[1][0]
    raw._execute(f'DROP INDEX "{path_index}"')
    blocker = raw._cursor()
    key = "openviking.pgvector.collection." + adapter.collection_name
    blocker.execute("SELECT pg_advisory_lock(hashtextextended(%s, 0))", (key,))
    raw._conn.commit()
    adapter._collection = None
    executor = ThreadPoolExecutor(max_workers=1)
    try:

        def read():
            assert adapter.collection_exists()
            assert adapter.get(["a"])[0]["content"] == "complete content"
            assert adapter.count() == 3

        executor.submit(read).result(timeout=2)
    finally:
        blocker.execute("SELECT pg_advisory_unlock(hashtextextended(%s, 0))", (key,))
        raw._conn.commit()
        blocker.close()
        executor.shutdown(wait=True)
    _, rows = raw._query_rows("SELECT to_regclass(%s)", (path_index,))
    assert rows == [(None,)]


def test_drop_old_collection_does_not_migrate_path_indexes(adapter, monkeypatch):
    seed(adapter)
    raw = adapter.get_collection()._Collection__collection
    path_index = raw._scalar_index_definitions("default", "uri")[1][0]
    raw._execute(f'DROP INDEX "{path_index}"')
    migrate = Mock(side_effect=AssertionError("drop must not build indexes"))
    monkeypatch.setattr(pgvector_adapter.PgvectorCollection, "_ensure_path_scope_indexes", migrate)
    adapter._collection = None
    assert adapter.drop_collection()
    migrate.assert_not_called()
    assert not adapter._table_exists(adapter.collection_name)


@pytest.mark.parametrize("missing_path_index", [False, True])
def test_dml_role_loads_and_reads_without_path_migration(adapter, monkeypatch, missing_path_index):
    seed(adapter)
    raw = adapter.get_collection()._Collection__collection
    if missing_path_index:
        path_index = raw._scalar_index_definitions("default", "uri")[1][0]
        raw._execute(f'DROP INDEX "{path_index}"')
    driver = pgvector_adapter._import_psycopg2()
    role = "ov_dml_" + uuid.uuid4().hex[:12]
    password = uuid.uuid4().hex
    role_created = False
    other = None
    try:
        cursor = raw._cursor()
        try:
            cursor.execute(
                "SELECT rolcreaterole OR rolsuper FROM pg_roles WHERE rolname=current_user"
            )
            if not cursor.fetchone()[0]:
                pytest.skip("Creating the isolated DML test role requires CREATEROLE")
            cursor.execute(f'CREATE ROLE "{role}" LOGIN PASSWORD %s', (password,))
            role_created = True
            cursor.execute(f'GRANT USAGE ON SCHEMA public TO "{role}"')
            for table in (pgvector_adapter._META_TABLE, raw._index_catalog_table()):
                cursor.execute(f'GRANT SELECT ON "{table}" TO "{role}"')
            for table in (adapter.collection_name, raw._sparse_posting_table_name()):
                cursor.execute(f'GRANT SELECT,INSERT,UPDATE,DELETE ON "{table}" TO "{role}"')
            raw._conn.commit()
        finally:
            cursor.close()
        env = "OV_DML_TEST_DSN"
        monkeypatch.setenv(
            env,
            driver.extensions.make_dsn(
                os.environ["OV_PGVECTOR_TEST_DSN"], user=role, password=password
            ),
        )
        other = pgvector_adapter.PgvectorCollectionAdapter(
            adapter.collection_name,
            PgvectorConfig(dsn_env=env, index_type=adapter._index_type),
        )
        assert other.collection_exists()
        assert other.get(["a"])[0]["content"] == "complete content"
        assert other.count() == 3
        other.update_data([{"id": "a", "content": "DML update"}])
        assert other.get(["a"])[0]["content"] == "DML update"
        if missing_path_index:
            _, rows = raw._query_rows("SELECT to_regclass(%s)", (path_index,))
            assert rows == [(None,)]
    finally:
        if other is not None:
            other.close()
        if role_created:
            raw._conn.rollback()
            raw._execute(f'DROP OWNED BY "{role}"')
            raw._execute(f'DROP ROLE "{role}"')


@pytest.mark.parametrize(
    "adapter", [("flat", 0), ("flat", 2)], ids=["flat-shared", "flat-split"], indirect=True
)
def test_normalized_path_scope_uses_index_with_acl_and_preserves_results(adapter):
    from openviking.storage.vectordb_adapters.opengauss.sql import _build_where_clause

    raw = adapter.get_collection()._Collection__collection
    paths = [
        " viking://resources/中文_%/ ",
        "viking://resources/中文_%/child/",
        "viking://resources/中文_%/child/deep",
        "viking://resources/中文XY/child",
        "/",
        " /// ",
        " ",
        None,
        "/child",
    ]
    adapter.upsert(
        [
            {"id": f"edge_{i}", "uri": path, "account_id": "one", "vector": [1, 0, 0]}
            for i, path in enumerate(paths)
        ]
        + [{"id": "other", "uri": paths[0], "account_id": "two", "vector": [1, 0, 0]}]
    )
    cursor = raw._cursor()
    try:
        cursor.execute(
            f'INSERT INTO "{adapter.collection_name}" (id, uri, account_id) '
            "SELECT 'bulk_' || i, 'viking://resources/unrelated/' || i, 'one' "
            "FROM generate_series(1, 43000) i"
        )
        cursor.execute(f'ANALYZE "{adapter.collection_name}"')
        raw._conn.commit()
    finally:
        cursor.close()

    name = raw._scalar_index_definitions("default", "uri")[1][0]
    cases = [
        ("viking://resources/中文_%/", 0, ["edge_0"]),
        ("viking://resources/中文_%", 1, ["edge_0", "edge_1"]),
        ("viking://resources/中文_%", -1, ["edge_0", "edge_1", "edge_2"]),
        ("/", 0, ["edge_4", "edge_5", "edge_6"]),
        ("/", 1, ["edge_4", "edge_5", "edge_6", "edge_8"]),
    ]
    for prefix, depth, expected in cases:
        scope = And([Eq("account_id", "one"), PathScope("uri", prefix, depth)])
        assert sorted(r["id"] for r in adapter.query(filter=scope, limit=20)) == expected
        where, params = _build_where_clause(adapter._compile_filter(scope))
        _, rows = raw._query_rows(
            f'EXPLAIN (ANALYZE, FORMAT JSON) SELECT id FROM "{adapter.collection_name}" '
            f"WHERE {where}",
            params,
        )
        plan = rows[0][0][0]
        assert name in json.dumps(plan), plan


def test_ttl_rejected_without_writes(adapter):
    with pytest.raises(NotImplementedError, match="TTL"):
        adapter.get_collection().upsert_data([{"id": "ttl", "vector": [1, 0, 0]}], ttl=10)
    assert adapter.count() == 0


@pytest.mark.parametrize(
    "adapter", [("hnsw", 0), ("hnsw", 2)], ids=["hnsw-shared", "hnsw-split"], indirect=True
)
def test_hnsw_search_does_not_wait_for_collection_lock(adapter):
    seed(adapter)
    collection = adapter.get_collection()._Collection__collection
    with ThreadPoolExecutor(max_workers=1) as executor:
        collection._lock.acquire()
        try:
            future = executor.submit(adapter.query, query_vector=[1, 0, 0], limit=1)
            assert future.result(timeout=5)[0]["id"] == "a"
        finally:
            collection._lock.release()


@pytest.mark.parametrize(
    "adapter", [("hnsw", 0), ("hnsw", 2)], ids=["hnsw-shared", "hnsw-split"], indirect=True
)
def test_hnsw_physical_plan_and_missing_index(adapter):
    seed(adapter)
    meta = adapter.get_collection().get_index_meta_data("default")
    name = meta["_pg_index_name"]
    cursor = adapter._conn.cursor()
    try:
        cursor.execute("SET LOCAL enable_seqscan = off")
        cursor.execute(
            f'EXPLAIN SELECT id FROM "{adapter.collection_name}" '
            "ORDER BY vector <=> '[1,0,0]'::vector, id LIMIT 2"
        )
        assert name in "\n".join(row[0] for row in cursor.fetchall())
        adapter._conn.rollback()
        cursor.execute(f'DROP INDEX "{name}"')
        adapter._conn.commit()
        with pytest.raises(FailedPreconditionError, match="missing or invalid"):
            adapter.query(query_vector=[1, 0, 0])
        # Restore it so normal fixture cleanup can load the collection.
        cursor.execute(
            f'CREATE INDEX "{name}" ON "{adapter.collection_name}" '
            "USING hnsw (vector vector_cosine_ops)"
        )
        adapter._conn.commit()
    finally:
        cursor.close()


@pytest.mark.parametrize("physical_index", ["missing", "wrong_operator_class"])
@pytest.mark.parametrize(
    "adapter", [("hnsw", 0), ("hnsw", 2)], ids=["hnsw-shared", "hnsw-split"], indirect=True
)
def test_drop_collection_with_unavailable_hnsw_after_reload(adapter, physical_index):
    seed(adapter)
    collection = adapter.get_collection()._Collection__collection
    name = collection.get_index_meta_data("default")["_pg_index_name"]
    tables = [
        adapter.collection_name,
        collection._index_catalog_table(),
        collection._sparse_posting_table_name(),
    ]
    cursor = adapter._conn.cursor()
    try:
        cursor.execute(f'DROP INDEX "{name}"')
        if physical_index == "wrong_operator_class":
            cursor.execute(
                f'CREATE INDEX "{name}" ON "{adapter.collection_name}" '
                "USING hnsw (vector vector_l2_ops)"
            )
        adapter._conn.commit()
    finally:
        cursor.close()

    with pytest.raises(FailedPreconditionError, match="missing or invalid"):
        adapter.query(query_vector=[1, 0, 0])

    reloaded = create_collection_adapter(
        VectorDBBackendConfig(
            backend="pgvector",
            name=adapter.collection_name,
            dimension=3,
            pgvector={"dsn_env": "OV_PGVECTOR_TEST_DSN", "index_type": "hnsw"},
        )
    )
    try:
        with pytest.raises(RuntimeError, match="missing|invalid"):
            reloaded.query(query_vector=[1, 0, 0])
        assert reloaded.drop_collection() is True
        assert reloaded.drop_collection() is False
        assert reloaded.collection_exists() is False
        cursor = reloaded._conn.cursor()
        try:
            for table in tables:
                cursor.execute("SELECT to_regclass(%s)", (table,))
                assert cursor.fetchone()[0] is None
            cursor.execute(
                'SELECT 1 FROM "_ov_collection_meta" WHERE table_name = %s',
                (adapter.collection_name,),
            )
            assert cursor.fetchone() is None
        finally:
            cursor.close()
    finally:
        reloaded.close()


@pytest.mark.parametrize("metric", ["cosine", "l2", "ip", "l1"])
def test_distance_metrics(adapter, metric):
    name = "test_pg_" + uuid.uuid4().hex[:12]
    other = create_collection_adapter(
        VectorDBBackendConfig(
            backend="pgvector",
            name=name,
            dimension=3,
            distance_metric=metric,
            pgvector={"dsn_env": "OV_PGVECTOR_TEST_DSN", "index_type": adapter._config.index_type},
        )
    )
    try:
        schema = {
            "Fields": [
                {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
                {"FieldName": "vector", "FieldType": "vector", "Dim": 3},
            ]
        }
        other.create_collection(
            name, schema, distance=metric, sparse_weight=0, index_name="default"
        )
        other.upsert([{"id": "near", "vector": [1, 0, 0]}, {"id": "far", "vector": [0, 1, 0]}])
        rows = other.query(query_vector=[1, 0, 0])
        assert [row["id"] for row in rows] == ["near", "far"]
        assert rows[0]["_score"] > rows[1]["_score"]
    finally:
        other.drop_collection()
        other.close()


def test_cosine_guard_never_reads_scalar_rejected_vectors(adapter):
    adapter.upsert(
        [
            {"id": "mine", "vector": [1, 0, 0], "account_id": "one"},
            {"id": "zero", "vector": [0, 0, 0], "account_id": "one"},
            {"id": "foreign", "vector": [-1, 0, 0], "account_id": "two"},
        ]
    )
    collection = adapter.get_collection()._Collection__collection
    predicate, params = collection._dense_filter_clause("<=>", '"account_id" = %s', ["one"])
    cursor = collection._cursor()
    try:
        # A cheap norm function lets the planner evaluate an ordinary AND before
        # scalar filtering. CASE must protect scalar-rejected heap rows.
        cursor.execute(
            """CREATE FUNCTION pg_temp.ov_test_norm(v vector) RETURNS double precision
               LANGUAGE plpgsql COST 0.0001 AS $$
               BEGIN
                 IF v = '[-1,0,0]'::vector THEN
                   RAISE EXCEPTION 'read scalar-rejected vector';
                 END IF;
                 RETURN vector_norm(v);
               END $$"""
        )
        cursor.execute("SET LOCAL enable_indexscan = off")
        cursor.execute("SET LOCAL enable_bitmapscan = off")
        cursor.execute(
            f'SELECT id FROM "{adapter.collection_name}" WHERE '
            + predicate.replace("vector_norm(vector)", "pg_temp.ov_test_norm(vector)"),
            params,
        )
        assert cursor.fetchall() == [("mine",)]
    finally:
        collection._conn.rollback()
        cursor.close()
    assert [
        r["id"]
        for r in adapter.query(query_vector=[1, 0, 0], filter=Eq("account_id", "one"), limit=10)
    ] == ["mine"]


@pytest.mark.parametrize("offset", [0, 1, 2, 3])
def test_cosine_zero_vectors_after_dense_pagination(adapter, offset):
    adapter.upsert(
        [
            {"id": "first", "vector": [1, 0, 0], "account_id": "one"},
            {"id": "second", "vector": [0, 1, 0], "account_id": "one"},
            *[{"id": f"zero_{i}", "vector": [0, 0, 0], "account_id": "one"} for i in range(8)],
        ]
    )
    expected = ["first", "second"][offset : offset + 3]
    for advance in [None, {"time_decay": {"protection": "1d"}}]:
        rows = adapter.query(
            query_vector=[1, 0, 0],
            filter=Eq("account_id", "one"),
            limit=3,
            offset=offset,
            advance=advance,
        )
        assert [r["id"] for r in rows] == expected
    assert adapter.query(query_vector=[0, 0, 0], filter=Eq("account_id", "one")) == []


@pytest.mark.parametrize("depth", [-1, 0, 1])
def test_cosine_zero_vectors_scoped_pagination_and_ranked(adapter, depth):
    collection = adapter.get_collection()._Collection__collection
    path = "viking://resources/目录_%"
    records = [
        {
            "id": f"mine_{i:02d}",
            "vector": [1, i / 10, 0],
            "sparse_vector": {"hello": i + 1},
            "uri": path if i == 0 else path + ("/sub" if i % 2 else "") + f"/f{i}",
            "account_id": "one",
            "search_tags": ["allowed"],
            "updated_at": "2026-11-12T00:00:00Z",
        }
        for i in range(12)
    ]
    records += [
        {
            "id": "tenant",
            "vector": [1, 0, 0],
            "uri": path,
            "account_id": "two",
            "search_tags": ["allowed"],
        },
        {
            "id": "acl",
            "vector": [1, 0, 0],
            "uri": path,
            "account_id": "one",
            "search_tags": ["denied"],
        },
        {
            "id": "sibling",
            "vector": [1, 0, 0],
            "uri": path + "suffix/f",
            "account_id": "one",
            "search_tags": ["allowed"],
        },
        {"id": "null", "uri": path, "account_id": "one", "search_tags": ["allowed"]},
        {
            "id": "zero",
            "vector": [0, 0, 0],
            "sparse_vector": {"hello": 100},
            "uri": path,
            "account_id": "one",
            "search_tags": ["allowed"],
        },
    ]
    adapter.upsert(records)
    scope = And(
        [Eq("account_id", "one"), Eq("search_tags", "allowed"), PathScope("uri", path, depth)]
    )
    modes = [
        {},
        {"sparse_query_vector": {"hello": 1}},
        {"advance": {"time_decay": {"protection": "1d", "origin": "2026-11-15T00:00:00Z"}}},
    ]
    for mode in modes:
        actual = adapter.query(
            query_vector=[1, 0, 0], filter=scope, limit=3, offset=1, output_fields=["uri"], **mode
        )
        # Flat search on the same table is the oracle even with a physical HNSW
        # index. Restore metadata before the next query.
        index_meta = collection._indexes["default"]
        previous_type = index_meta["_pg_index_type"]
        try:
            index_meta["_pg_index_type"] = "flat"
            expected = adapter.query(
                query_vector=[1, 0, 0],
                filter=scope,
                limit=3,
                offset=1,
                output_fields=["uri"],
                **mode,
            )
        finally:
            index_meta["_pg_index_type"] = previous_type
        assert [r["id"] for r in actual] == [r["id"] for r in expected]
        assert [r["_score"] for r in actual] == pytest.approx([r["_score"] for r in expected])
        assert all(r["id"].startswith("mine_") for r in actual)
    if depth < 0:
        full = adapter.query(query_vector=[1, 0, 0], filter=scope, limit=20)
        assert [r["id"] for r in full] == [f"mine_{i:02d}" for i in range(12)]
        assert adapter.query(query_vector=[1, 0, 0], filter=scope, limit=3, offset=20) == []


@pytest.mark.parametrize(
    "adapter", [("hnsw", 0), ("hnsw", 2)], ids=["hnsw-shared", "hnsw-split"], indirect=True
)
def test_cosine_ranked_candidates_use_hnsw_without_forcing_planner(adapter):
    collection = adapter.get_collection()._Collection__collection
    meta = collection._indexes["default"]
    cursor = collection._cursor()
    try:
        # A tiny table favors a sequential scan. Use enough nonzero rows to
        # exercise natural HNSW selection, including PostgreSQL 16's planner.
        cursor.execute(
            f'INSERT INTO "{adapter.collection_name}" (id, vector, updated_at) '
            "SELECT 'plan_' || i, "
            "ARRAY[sin(i::double precision), cos(i::double precision), 1]::vector, "
            "(extract(epoch FROM '2026-11-12T00:00:00Z'::timestamptz) * 1000)::bigint "
            "FROM generate_series(1, 25000) i"
        )
        cursor.execute(f'ANALYZE "{adapter.collection_name}"')
        collection._conn.commit()
        collection._apply_search_params_on_cursor(cursor, "default")
        sql, params = collection._dense_candidate_query("default", "", [], "[1,0,0]", "<=>", 100)
        cursor.execute("EXPLAIN (ANALYZE, FORMAT JSON) " + sql, params)
        plan = cursor.fetchone()[0][0]["Plan"]

        def nodes(node):
            yield node
            for child in node.get("Plans", []):
                yield from nodes(child)

        scans = [node for node in nodes(plan) if node.get("Index Name") == meta["_pg_index_name"]]
        assert len(scans) == 1, plan
        assert scans[0]["Node Type"] == "Index Scan"
        assert scans[0]["Actual Rows"] == 100
    finally:
        collection._conn.rollback()
        cursor.close()

    for mode in [
        {"sparse_query_vector": {"hello": 1}},
        {"advance": {"time_decay": {"protection": "1d", "origin": "2026-11-15T00:00:00Z"}}},
    ]:
        rows = adapter.query(query_vector=[1, 0, 0], limit=10, **mode)
        assert len(rows) == 10
        assert all(row["id"].startswith("plan_") for row in rows)
        assert [(-row["_score"], row["id"]) for row in rows] == sorted(
            (-row["_score"], row["id"]) for row in rows
        )


def test_cosine_zero_vectors_do_not_consume_hybrid_sparse_budget(adapter):
    adapter.upsert(
        [
            {"id": "dense", "vector": [1, 0, 0], "account_id": "one"},
            {
                "id": "sparse",
                "vector": [0, 1, 0],
                "account_id": "one",
                "sparse_vector": {"hello": 2},
            },
            {
                "id": "zero",
                "vector": [0, 0, 0],
                "account_id": "one",
                "sparse_vector": {"hello": 100},
            },
        ]
    )
    collection = adapter.get_collection()._Collection__collection
    collection.create_sparse_index(candidate_limit=1, sparse_weight=0.5)
    rows = adapter.query(
        query_vector=[1, 0, 0],
        sparse_query_vector={"hello": 1},
        filter=Eq("account_id", "one"),
        limit=1,
    )
    assert [r["id"] for r in rows] == ["sparse"]
    assert rows[0]["_score"] == pytest.approx(1)
    # A zero dense vector remains eligible when no cosine score is requested.
    rows = adapter.query(sparse_query_vector={"hello": 1}, filter=Eq("account_id", "one"), limit=1)
    assert [r["id"] for r in rows] == ["zero"]


@pytest.mark.asyncio
async def test_service_facade_context_schema_and_tenant_isolation():
    if not os.environ.get("OV_PGVECTOR_TEST_DSN"):
        pytest.skip("Set OV_PGVECTOR_TEST_DSN for real PostgreSQL tests")
    from openviking.storage.collection_schemas import CollectionSchemas
    from openviking.storage.viking_vector_index_backend import _SingleAccountBackend

    name = "test_pg_" + uuid.uuid4().hex[:12]
    config = VectorDBBackendConfig(
        backend="pgvector",
        name=name,
        dimension=3,
        pgvector={"dsn_env": "OV_PGVECTOR_TEST_DSN"},
    )
    backend = _SingleAccountBackend(config, bound_account_id="one")
    root = _SingleAccountBackend(config, bound_account_id=None, shared_adapter=backend._adapter)
    try:
        assert await backend.create_collection(name, CollectionSchemas.context_collection(name, 3))
        assert (
            await root.upsert(
                {
                    "id": "foreign",
                    "vector": [1, 0, 0],
                    "account_id": "two",
                    "uri": "viking://resources/foreign.md",
                },
            )
            == "foreign"
        )
        assert (
            await backend.upsert(
                {
                    "id": "mine",
                    "vector": [1, 0, 0],
                    "uri": "viking://resources/mine.md",
                    "content": "preserved body",
                    "search_tags": ["tag"],
                },
            )
            == "mine"
        )
        assert [row["id"] for row in await backend.query(query_vector=[1, 0, 0])] == ["mine"]
        assert await backend.get(["foreign"]) == []
        assert (await backend.get(["mine"]))[0]["content"] == "preserved body"
        assert len(await root.query(query_vector=[1, 0, 0])) == 2
        assert not await backend.create_collection(
            name, CollectionSchemas.context_collection(name, 3)
        )
    finally:
        backend._adapter.drop_collection()
        await root.close()
        await backend.close()
