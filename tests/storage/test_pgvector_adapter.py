# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Real pgvector integration tests. Set OV_PGVECTOR_TEST_DSN to opt in."""

import asyncio
import json
import os
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest

from openviking.storage.errors import CollectionNotFoundError
from openviking.storage.expr import And, Eq, Or, PathScope
from openviking.storage.vectordb_adapters import pgvector_adapter
from openviking.storage.vectordb_adapters.factory import create_collection_adapter
from openviking.storage.viking_vector_index_backend import _AsyncVectorAdapter
from openviking_cli.exceptions import FailedPreconditionError
from openviking_cli.utils.config.vectordb_config import PgvectorConfig, VectorDBBackendConfig


@pytest.fixture(
    params=[("flat", 0), ("hnsw", 0), ("flat", 2), ("hnsw", 2)],
    ids=["flat-shared", "hnsw-shared", "flat-split", "hnsw-split"],
)
def adapter(request, pgvector_operations):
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
def dense_config(request, pgvector_operations):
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


async def test_blocked_dense_upsert_allows_another_record_to_commit(dense_config, monkeypatch):
    config, owner = dense_config
    await _assert_independent_upsert(owner, config.pgvector.dsn_env, monkeypatch, sparse=False)


def test_warm_upsert_uses_only_the_data_transaction(dense_config, monkeypatch):
    _, owner = dense_config
    raw = owner.get_collection()._Collection__collection
    cursor = Mock(wraps=raw._conn.cursor)
    commit = Mock(wraps=raw._conn.commit)
    monkeypatch.setattr(raw._conn, "cursor", cursor)
    monkeypatch.setattr(raw._conn, "commit", commit)
    monkeypatch.setattr(
        raw, "_read_upsert_columns", Mock(side_effect=AssertionError("cold lookup"))
    )
    assert owner.upsert([{"id": "a", "content": "existing"}, {"id": "b", "content": "new"}]) == [
        "a",
        "b",
    ]
    cursor.assert_called_once()
    commit.assert_called_once()


def test_peer_schema_addition_and_collection_replacement(dense_config):
    config, owner = dense_config
    peer = create_collection_adapter(config)
    try:
        peer.get_collection().update(fields=[{"FieldName": "seen_at", "FieldType": "date_time"}])
        owner.upsert({"id": "a", "seen_at": "1970-01-01T00:00:01Z"})
        assert peer.get(["a"])[0]["seen_at"] == 1000
        before_acl = owner.prepare_upsert({"id": "acl", "vector": [1, 0, 0]})
        peer.get_collection().update(fields=[{"FieldName": "acl_mode", "FieldType": "string"}])
        owner.upsert_prepared(before_acl, {"acl_mode": "restricted"})
        assert peer.get(["acl"])[0]["acl_mode"] == "restricted"
        prepared = owner.prepare_upsert({"id": "old", "vector": [1, 0, 0]})
        schema = peer.get_collection_info()
        peer.drop_collection()
        peer.create_collection(
            config.name, schema, distance="cosine", sparse_weight=0, index_name="default"
        )
        with pytest.raises(FailedPreconditionError, match="replaced"):
            owner.upsert_prepared(prepared, {})
        assert peer.get(["old"]) == []
        assert owner.upsert({"id": "fresh", "vector": [1, 0, 0]}) == ["fresh"]
        assert peer.get(["fresh"])[0]["id"] == "fresh"
    finally:
        peer.close()


def test_peer_restores_previously_unstored_content(dense_config):
    import psycopg
    from psycopg import sql

    config, owner = dense_config
    table = sql.Identifier(config.name)
    with psycopg.connect(os.environ[config.pgvector.dsn_env], autocommit=True) as conn:
        conn.execute(
            sql.SQL(
                "ALTER TABLE {} DROP COLUMN content, DROP COLUMN IF EXISTS _ov_content_empty"
            ).format(table)
        )
        owner.upsert({"id": "a", "content": "unstored"})
        pending = owner.prepare_upsert({"id": "directory", "content": "prepared before DDL"})
        conn.execute(
            sql.SQL(
                "ALTER TABLE {} ADD COLUMN content text, ADD COLUMN _ov_content_empty boolean"
            ).format(table)
        )
        assert owner.upsert_prepared(pending, {}) == ["directory"]
        assert owner.get(["directory"])[0]["content"] == "prepared before DDL"
        owner.upsert({"id": "new", "content": ""})
        row = conn.execute(
            sql.SQL("SELECT content, _ov_content_empty FROM {} WHERE id='new'").format(table)
        ).fetchone()
        assert row == ("", True)


async def test_blocked_sparse_upsert_allows_another_record_to_commit(adapter, monkeypatch):
    seed(adapter)
    await _assert_independent_upsert(adapter, "OV_PGVECTOR_TEST_DSN", monkeypatch, sparse=True)


async def _assert_independent_upsert(owner, dsn_env, monkeypatch, *, sparse):
    from psycopg import AsyncConnection, sql

    facade = _AsyncVectorAdapter(owner)
    raw = owner.get_collection()._Collection__collection
    # Different IDs can hash to the same stripe. Pick a non-colliding pair.
    other = next(
        str(i) for i in range(1000) if raw._lock.for_record(str(i)) is not raw._lock.for_record("a")
    )
    factory = raw._cursor
    started = threading.Event()

    def cursor():
        cur = factory()
        execute = cur.execute

        def observed(statement, params=None):
            if statement.startswith("UPDATE ") and params[-1] == "a":
                started.set()
            return execute(statement, params)

        cur.execute = observed
        return cur

    monkeypatch.setattr(raw, "_cursor", cursor)
    writes = []
    try:
        async with await AsyncConnection.connect(os.environ[dsn_env]) as blocker:
            await blocker.execute(
                sql.SQL("SELECT id FROM {} WHERE id = %s FOR UPDATE").format(
                    sql.Identifier(owner.collection_name)
                ),
                ("a",),
            )
            write = asyncio.create_task(facade.call("upsert", {"id": "a", "content": "changed"}))
            writes.append(write)
            assert await asyncio.to_thread(started.wait, 5)
            record = {"id": other, "vector": [1, 0, 0]}
            if sparse:
                record["sparse_vector"] = {"parallel": 2}
            independent = asyncio.create_task(facade.call("upsert", record))
            writes.append(independent)
            done, _ = await asyncio.wait([independent], timeout=5)
            assert independent in done and independent.result() == [other]
            assert not write.done()
            if sparse:
                postings = await blocker.execute(
                    sql.SQL("SELECT term, weight FROM {} WHERE id = %s").format(
                        sql.Identifier(raw._sparse_posting_table_name())
                    ),
                    (other,),
                )
                assert await postings.fetchall() == [("parallel", 2)]
    finally:
        await asyncio.gather(*writes)
    assert owner.get(["a"])[0]["content"] == "changed"


async def test_dense_query_tracks_collection_lifecycle(dense_config):
    import psycopg
    from psycopg import sql

    config, owner = dense_config
    owner.upsert({"id": "b", "vector": [0, 1, 0]})
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    query = {"query_vector": [1, 0, 0], "output_fields": ["id", "content"]}
    try:
        expected = owner.query(**query)
        assert {r["id"]: r["content"] for r in expected} == {"a": "first", "b": ""}
        assert await facade.call("query", **query) == expected
        schema = owner.get_collection_info()
        if config.pgvector.index_type == "hnsw":
            physical = owner.get_collection().get_index_meta_data("default")["_pg_index_name"]
            with psycopg.connect(os.environ[config.pgvector.dsn_env], autocommit=True) as conn:
                conn.execute(sql.SQL("DROP INDEX IF EXISTS {}").format(sql.Identifier(physical)))
            if config.pgvector.search_implementation == "enhanced":
                with pytest.raises(psycopg.errors.UndefinedTable):
                    await facade.call("query", **query)
            else:
                assert await facade.call("query", **query) == expected
        assert await facade.call("drop_collection")
        for limit in (0, 10):
            with pytest.raises(CollectionNotFoundError):
                await facade.call("query", **query, limit=limit)
        # Another replica replaces the collection; cached reader keeps old SQL
        # while a fresh reader validates persisted metadata on first load.
        replacement = create_collection_adapter(config)
        try:
            replacement.create_collection(
                config.name, schema, distance="cosine", sparse_weight=0, index_name="default"
            )
            replacement.upsert({"id": "b", "vector": [0, 1, 0]})
            assert [r["id"] for r in await facade.call("query", **query)] == ["b"]
            replacement.drop_collection()
            for field in schema["Fields"]:
                if field["FieldType"] == "vector":
                    field["Dim"] = 4
            other = create_collection_adapter(config.model_copy(update={"dimension": 4}))
            try:
                other.create_collection(
                    config.name, schema, distance="cosine", sparse_weight=0, index_name="default"
                )
                other.upsert({"id": "c", "vector": [0, 1, 0, 0], "content": "wider"})
                with pytest.raises(psycopg.errors.DataException):
                    await facade.call("query", **query)
                fresh = _AsyncVectorAdapter(create_collection_adapter(config))
                try:
                    with pytest.raises(ValueError, match="dimension differs"):
                        await fresh.call("query", **query)
                finally:
                    await fresh.call("close")
            finally:
                other.drop_collection()
                other.close()
        finally:
            replacement.close()
    finally:
        await facade.call("close")


async def test_service_writes_and_reads_share_async_runtime(dense_config, monkeypatch):
    from openviking.storage.viking_vector_index_backend import _create_service_adapter

    config, _ = dense_config
    adapter = _create_service_adapter(config)
    facade = _AsyncVectorAdapter(adapter)
    ops = adapter._conn
    assert all(pool.closed for pool in ops.pools)
    assert ops.async_read is None
    from psycopg import AsyncClientCursor

    execute = AsyncClientCursor.execute

    async def require_owner_loop(cursor, *args, **kwargs):
        assert ops.runtime.in_runtime_loop()
        return await execute(cursor, *args, **kwargs)

    monkeypatch.setattr(AsyncClientCursor, "execute", require_owner_loop)
    try:
        ids = [f"async-{i}" for i in range(8)]
        results = await asyncio.gather(
            *(facade.call("upsert", {"id": key, "vector": [1, 0, 0]}) for key in ids)
        )
        assert results == [[key] for key in ids]
        assert {r["id"] for r in await facade.call("get", ids)} == set(ids)
        assert ops.async_read is not None
        assert await facade.call("delete", ids=ids) == len(ids)
        assert await facade.call("get", ids) == []
    finally:
        await facade.call("close")
    assert all(pool.closed for pool in ops.pools)
    assert ops.async_read is not None and ops.async_read.closed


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


async def test_batch_encoding_and_hybrid_ranking_leave_runtime_loop(adapter, monkeypatch):
    runtime = adapter._conn.runtime
    raw = adapter.get_collection()._Collection__collection
    seen = []
    original_prepare = raw._prepare_upsert_records

    def prepare_spy(*args, **kwargs):
        seen.append(("encode", runtime.in_runtime_loop()))
        return original_prepare(*args, **kwargs)

    original_row = raw._row_to_dict

    def row_spy(*args, **kwargs):
        seen.append(("rank", runtime.in_runtime_loop()))
        return original_row(*args, **kwargs)

    monkeypatch.setattr(raw, "_prepare_upsert_records", prepare_spy)
    monkeypatch.setattr(raw, "_row_to_dict", row_spy)
    facade = _AsyncVectorAdapter(adapter)
    await facade.call(
        "upsert",
        [
            {"id": "a", "vector": [1, 0, 0], "sparse_vector": {"hello": 2}},
            {"id": "b", "vector": [0, 1, 0], "sparse_vector": {"hello": 1}},
        ],
    )
    records = await facade.call("query", query_vector=[1, 0, 0], sparse_query_vector={"hello": 1})
    assert records and records[0]["id"] == "a"
    assert ("encode", False) in seen
    assert ("rank", False) in seen
    seen.clear()
    records = await facade.call("get", ["a", "b"])
    assert len(records) == 2 and seen == [("rank", False)] * 2

    from openviking.storage.vectordb_adapters.opengauss import collection

    validate_vector = collection._validate_vector

    def validate(*args, **kwargs):
        assert not runtime.in_runtime_loop()
        return validate_vector(*args, **kwargs)

    monkeypatch.setattr(collection, "_validate_vector", validate)
    assert await facade.call(
        "update_data", [{"id": key, "vector": [0, 0, 1]} for key in ("a", "b")]
    ) == ["a", "b"]


async def test_native_get_skips_greenlet_bridge_and_uses_async_read_pool(
    adapter, monkeypatch, pgvector_operations
):
    seed(adapter)
    facade = _AsyncVectorAdapter(adapter)
    ops = adapter._conn
    assert (await facade.call("get", ["a"]))[0]["content"] == "complete content"
    async_read = ops.async_read
    assert async_read is not None
    assert async_read.kwargs.get("autocommit") is True

    async def forbidden(*args, **kwargs):
        raise AssertionError("native get used a forbidden path")

    monkeypatch.setattr(adapter, "get_collection", forbidden)
    monkeypatch.setattr(pgvector_operations, "greenlet_spawn", forbidden)
    monkeypatch.setattr(pgvector_operations.AsyncConnection, "set_autocommit", forbidden)
    monkeypatch.setattr(ops, "cursor", forbidden)
    monkeypatch.setattr(ops.read, "getconn", forbidden)
    monkeypatch.setattr(facade, "run", forbidden)

    native_get = adapter._native_get
    seen = []

    async def spy(raw, connection, ids, *, output_fields=None):
        seen.append((ops.runtime.in_runtime_loop(), connection.autocommit, connection))
        return await native_get(raw, connection, ids, output_fields=output_fields)

    monkeypatch.setattr(adapter, "_native_get", spy)

    original_getconn = async_read.getconn
    original_putconn = async_read.putconn
    checked_out = []
    returned = []

    async def getconn(*args, **kwargs):
        connection = await original_getconn(*args, **kwargs)
        checked_out.append(connection)
        return connection

    async def putconn(connection, *args, **kwargs):
        returned.append((connection, connection.autocommit))
        return await original_putconn(connection, *args, **kwargs)

    monkeypatch.setattr(async_read, "getconn", getconn)
    monkeypatch.setattr(async_read, "putconn", putconn)

    records = await facade.call("get", ["a"])
    assert [record["id"] for record in records] == ["a"]
    assert records[0]["uri"] == "viking://resources/a.md"
    assert len(seen) == 1
    on_runtime, autocommit, connection = seen[0]
    assert (on_runtime, autocommit) == (True, True)
    assert checked_out == [connection]
    assert returned == [(connection, True)]


async def test_dense_and_native_get_share_async_read_pool(dense_config, monkeypatch):
    _, owner = dense_config
    facade = _AsyncVectorAdapter(owner)
    query = {"query_vector": [1, 0, 0], "output_fields": ["content"]}
    assert await facade.call("query", **query)
    pool = owner._conn.async_read
    assert pool is not None
    assert facade._async_reader.runtime is owner._conn.runtime

    original_getconn = pool.getconn
    calls = 0

    async def getconn(*args, **kwargs):
        nonlocal calls
        calls += 1
        return await original_getconn(*args, **kwargs)

    monkeypatch.setattr(pool, "getconn", getconn)
    assert await facade.call("query", **query)
    assert [record["id"] for record in await facade.call("get", ["a"])] == ["a"]
    assert calls == 2


def test_stateless_collection_reads_use_async_autocommit_pool(
    adapter, monkeypatch, pgvector_operations
):
    seed(adapter)
    raw = adapter.get_collection()._Collection__collection
    ops = adapter._conn
    assert adapter.get(["a"])[0]["id"] == "a"
    pool = ops.async_read
    assert pool is not None and pool.kwargs.get("autocommit") is True

    async def forbidden(*args, **kwargs):
        raise AssertionError("stateless read used a transactional connection")

    monkeypatch.setattr(ops.read, "getconn", forbidden)
    monkeypatch.setattr(pgvector_operations.AsyncConnection, "set_autocommit", forbidden)

    assert adapter.get(["a"])[0]["id"] == "a"
    assert adapter.count() == 3
    assert len(raw.search_by_scalar("default", "updated_at", limit=2).data) == 2
    assert len(raw.search_by_random("default", limit=2).data) == 2


def test_vector_search_keeps_transactional_read_pool(adapter):
    seed(adapter)
    raw = adapter.get_collection()._Collection__collection
    result = raw.search_by_vector("default", dense_vector=[1, 0, 0], limit=1)
    assert [item.id for item in result.data] == ["a"]
    assert adapter._conn.async_read is None


async def test_native_get_loads_cold_collection_only_once(
    dense_config, monkeypatch, pgvector_operations
):
    config, _ = dense_config
    facade = _AsyncVectorAdapter(create_collection_adapter(config))
    try:
        records = await facade.call("get", ["a"])
        assert [(record["id"], record["content"]) for record in records] == [("a", "first")]

        async def forbidden(*args, **kwargs):
            raise AssertionError("warm native get entered the synchronous bridge")

        monkeypatch.setattr(facade._adapter, "get_collection", forbidden)
        monkeypatch.setattr(pgvector_operations, "greenlet_spawn", forbidden)
        assert [record["id"] for record in await facade.call("get", ["a"])] == ["a"]
    finally:
        await facade.call("close")


async def test_native_get_projection_content_and_batches(dense_config, monkeypatch):
    import psycopg

    config, owner = dense_config
    facade = _AsyncVectorAdapter(owner)
    await facade.call(
        "upsert",
        [
            {"id": "empty", "vector": [0, 1, 0], "content": ""},
            {"id": "b", "vector": [0, 0, 1], "content": "second"},
        ],
    )
    assert (await facade.call("get", ["a"]))[0]["content"] == "first"
    assert (await facade.call("get", ["empty"]))[0]["content"] == ""
    assert await facade.call("get", ["a"], output_fields=[]) == [{"id": "a"}]
    assert await facade.call("get", ["a"], output_fields=["id", "content"]) == [
        {"id": "a", "content": "first"}
    ]
    assert await facade.call("get", ["empty"], output_fields=["id", "content"]) == [
        {"id": "empty", "content": ""}
    ]
    assert await facade.call("get", ["a"], output_fields=["id"]) == [{"id": "a"}]
    with pytest.raises(ValueError, match="Unknown"):
        await facade.call("get", ["a"], output_fields=["missing"])

    monkeypatch.setattr(owner, "_DATA_BATCH_SIZE", 1)
    records = await facade.call("get", ["a", "empty", "b"])
    assert {record["id"]: record["content"] for record in records} == {
        "a": "first",
        "empty": "",
        "b": "second",
    }

    with psycopg.connect(os.environ[config.pgvector.dsn_env], autocommit=True) as conn:
        conn.execute(
            f'ALTER TABLE "{config.name}" DROP COLUMN content, '
            "DROP COLUMN IF EXISTS _ov_content_empty"
        )
    assert await facade.call("get", ["a"], output_fields=["id", "content"]) == [
        {"id": "a", "content": None}
    ]


async def test_async_get_isolated_from_callers_open_transaction(dense_config):
    _, owner = dense_config
    cursor = owner._conn.cursor()
    try:
        cursor.execute(
            f'UPDATE "{owner.collection_name}" SET content = %s WHERE id = %s', ("pending", "a")
        )
        (record,) = await asyncio.create_task(owner.async_get(["a"]))
        assert record["content"] == "first"
        cursor.execute(f'SELECT content FROM "{owner.collection_name}" WHERE id = %s', ("a",))
        assert cursor.fetchone() == ("pending",)
    finally:
        owner._conn.rollback()
        cursor.close()


@pytest.mark.parametrize("write_size", [0, 1], ids=["shared", "split"])
async def test_native_get_cancellation_reuses_connection_and_close_drains(
    write_size, pgvector_operations
):
    import psycopg
    from psycopg import sql

    if not os.environ.get("OV_PGVECTOR_TEST_DSN"):
        pytest.skip("Set OV_PGVECTOR_TEST_DSN for real PostgreSQL tests")
    config = VectorDBBackendConfig(
        backend="pgvector",
        name="get_cancel_" + uuid.uuid4().hex[:12],
        dimension=3,
        pgvector={
            "dsn_env": "OV_PGVECTOR_TEST_DSN",
            "index_type": "flat",
            "connection_pool_min_size": 2,
            "connection_pool_max_size": 2,
            "connection_pool_write_size": write_size,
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
        facade = _AsyncVectorAdapter(create_collection_adapter(config))
        try:
            assert [record["id"] for record in await facade.call("get", ["a"])] == ["a"]
            async with await psycopg.AsyncConnection.connect(
                os.environ[config.pgvector.dsn_env]
            ) as lock:
                await lock.execute(
                    sql.SQL("LOCK TABLE {} IN ACCESS EXCLUSIVE MODE").format(
                        sql.Identifier(config.name)
                    )
                )

                async def blocked_read():
                    task = asyncio.create_task(facade.call("get", ["a"]))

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
                        pytest.fail("get completed while the table was locked")

                    await asyncio.wait_for(wait_for_lock(), 5)
                    return task

                first = await blocked_read()
                first.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(first, 3)
                second = await blocked_read()
                close = asyncio.create_task(facade.call("close"))
                await lock.commit()
                rows, _ = await asyncio.wait_for(asyncio.gather(second, close), 5)
                assert [record["id"] for record in rows] == ["a"]
                with pytest.raises(RuntimeError, match="closing"):
                    await facade.call("get", ["a"])
        finally:
            await facade.call("close")
    finally:
        owner.drop_collection()
        owner.close()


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
    types.assert_not_called()
    assert adapter.get(["directory"]) == []
    collection.update(fields=[{"FieldName": "extra", "FieldType": "string"}])
    with monkeypatch.context() as patch:
        patch.setattr(raw, "_get_all_columns", no_catalog)
        patch.setattr(raw, "_get_column_types", no_catalog)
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


def test_4096_flat_roundtrip(pgvector_operations):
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


def test_deferred_first_sync_operation(dense_config):
    config, _ = dense_config
    adapter = create_collection_adapter(config, defer_pgvector_open=True)
    try:
        assert adapter.collection_exists()
    finally:
        adapter.close()


def test_missing_pgvector_driver_install_hint(monkeypatch):
    import sys

    monkeypatch.delitem(
        sys.modules, "openviking.storage.vectordb_adapters.pgvector_operations", raising=False
    )
    monkeypatch.setitem(sys.modules, "psycopg", None)
    with pytest.raises(ImportError, match=r'pip install "openviking\[pgvector\]"'):
        pgvector_adapter.PgvectorCollectionAdapter(
            "test", PgvectorConfig(host="localhost"), defer_open=True
        )


def test_missing_driver_dsn(monkeypatch):
    monkeypatch.delenv("OV_PGVECTOR_MISSING_DSN", raising=False)
    with pytest.raises(ValueError, match="OV_PGVECTOR_MISSING_DSN"):
        create_collection_adapter(
            VectorDBBackendConfig(
                backend="pgvector",
                pgvector={"dsn_env": "OV_PGVECTOR_MISSING_DSN"},
            )
        )


@pytest.mark.parametrize("split", [False, True])
def test_pool_credentials_are_forwarded_without_connecting(monkeypatch, split, pgvector_operations):
    monkeypatch.setenv("OV_POSTGRES_DSN", "postgresql://configured/db")
    config = PgvectorConfig(
        connection_pool_write_size=2,
        **(
            {"host": "pg.example", "password": "p@ss:w/rd' #?", "sslmode": "require"}
            if split
            else {}
        ),
    )
    adapter = pgvector_adapter.PgvectorCollectionAdapter("test", config, defer_open=True)
    for pool in adapter._conn.pools:
        if split:
            assert pool.kwargs["password"] == config.password
            assert pool.kwargs["sslmode"] == "require"
            assert pool.kwargs["host"] == config.host
        else:
            assert pool.conninfo == "postgresql://configured/db"
        assert pool.closed


def test_reserved_write_pool_survives_read_saturation(adapter):
    from psycopg_pool import PoolTimeout

    from openviking_cli.utils.async_utils import run_async

    if not adapter._config.connection_pool_write_size:
        pytest.skip("Requires separate read/write pools")
    seed(adapter)
    ops = adapter._conn
    read = ops.read

    async def check():
        held = []
        try:
            for _ in range(read.max_size):
                held.append(await read.getconn())
            read.timeout = 0.05
            await asyncio.to_thread(adapter.upsert, {"id": "new", "vector": [1, 0, 0]})
            with pytest.raises(PoolTimeout):
                await asyncio.to_thread(adapter.query, query_vector=[1, 0, 0])
        finally:
            for conn in held:
                await read.putconn(conn)

    run_async(ops.runtime.run(check))
    assert adapter.get(["new"])[0]["vector"] == [1, 0, 0]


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
    from psycopg.errors import StringDataRightTruncation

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
                # Keep the UPDATE result intact while pausing its transaction.
                wait_cursor = cursor_factory()
                try:
                    wait_cursor.execute("SELECT pg_advisory_xact_lock(%s)", (key,))
                finally:
                    wait_cursor.close()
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
        from psycopg.errors import StringDataRightTruncation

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
    from psycopg.conninfo import make_conninfo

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
            make_conninfo(os.environ["OV_PGVECTOR_TEST_DSN"], user=role, password=password),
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
async def test_service_facade_context_schema_and_tenant_isolation(pgvector_operations):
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
