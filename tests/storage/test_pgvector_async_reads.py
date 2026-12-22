"""Run against an isolated database with CREATE EXTENSION vector installed."""

import asyncio
import os
import threading
import uuid
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.storage.errors import CollectionNotFoundError
from openviking.storage.expr import Eq, Or
from openviking.storage.vectordb_adapters.factory import create_collection_adapter
from openviking.storage.vectordb_adapters.pgvector_adapter import PgvectorCollectionAdapter
from openviking.storage.viking_vector_index_backend import _AsyncVectorAdapter
from openviking_cli.utils.config.vectordb_config import PgvectorConfig, VectorDBBackendConfig


def test_async_size_reserves_existing_budget():
    with pytest.raises(ValueError, match="unreserved"):
        PgvectorConfig(
            connection_pool_min_size=1,
            connection_pool_max_size=4,
            connection_pool_write_size=2,
            async_read_pool_size=2,
        )


@pytest.mark.parametrize(
    "maximum,write_size,expected",
    [
        (128, 0, 32),
        (64, 0, 32),
        (64, 4, 32),
        (64, 32, 16),
        (32, 0, 16),
        (32, 4, 14),
        (4, 1, 1),
        (2, 0, 1),
    ],
)
def test_default_dense_pool_is_always_enabled(maximum, write_size, expected):
    config = PgvectorConfig(connection_pool_max_size=maximum, connection_pool_write_size=write_size)
    assert config.async_read_pool_size == expected
    assert config.async_read_pool_size + write_size < maximum
    assert (
        PgvectorConfig.model_validate(config.model_dump(exclude_unset=True)).async_read_pool_size
        == expected
    )
    assert "async_read_pool_size" not in config.model_dump(exclude_unset=True)


def test_default_dense_pool_reserves_32_connections():
    config = PgvectorConfig()
    assert config.async_read_pool_size == 32
    assert config.connection_pool_max_size == 64
    assert config.connection_pool_max_size - config.async_read_pool_size == 32
    properties = PgvectorConfig.model_json_schema()["properties"]
    assert properties["async_read_pool_size"]["default"] == 32
    assert properties["connection_pool_max_size"]["default"] == 64


@pytest.mark.parametrize("maximum,write_size,expected", [(64, 4, 30), (128, 0, 64), (4, 1, 1)])
def test_explicit_zero_still_selects_automatic_sizing(maximum, write_size, expected):
    config = PgvectorConfig(
        connection_pool_max_size=maximum,
        connection_pool_write_size=write_size,
        async_read_pool_size=0,
    )
    assert config.async_read_pool_size == expected


def test_explicit_async_size_is_not_reduced_to_fit_budget():
    with pytest.raises(ValueError, match="unreserved"):
        PgvectorConfig(connection_pool_max_size=32, async_read_pool_size=32)


def test_single_connection_budget_cannot_disable_async_dense_reads():
    with pytest.raises(ValueError, match="unreserved"):
        PgvectorConfig(connection_pool_max_size=1)


async def test_default_dense_dispatch_cannot_fall_back_to_thread(monkeypatch):
    pytest.importorskip("psycopg_pool")
    adapter = PgvectorCollectionAdapter.__new__(PgvectorCollectionAdapter)
    adapter._config = PgvectorConfig()
    adapter._async_connection_kwargs = {"dsn": "unused"}
    facade = _AsyncVectorAdapter(adapter)
    reader = facade._async_reader
    reader.query = AsyncMock(return_value=[{"id": "a"}])
    monkeypatch.setattr(asyncio, "to_thread", Mock(side_effect=AssertionError("thread fallback")))
    q = {"query_vector": [1, 0, 0]}
    assert await facade.call("query", **q) == [{"id": "a"}]
    reader.query.assert_awaited_once_with(**q)


@pytest.mark.parametrize(
    "kwargs",
    [
        {},
        {"query_vector": [1, 0, 0], "sparse_query_vector": {"a": 1}},
        {"query_vector": [1, 0, 0], "advance": {"type": "time_decay"}},
    ],
)
async def test_non_dense_queries_keep_sync_dispatch(kwargs):
    pytest.importorskip("psycopg_pool")
    adapter = PgvectorCollectionAdapter.__new__(PgvectorCollectionAdapter)
    adapter._config = PgvectorConfig()
    adapter._async_connection_kwargs = {"dsn": "unused"}
    adapter.query = Mock(return_value=[{"id": "sync"}])
    facade = _AsyncVectorAdapter(adapter)
    facade._async_reader.query = AsyncMock(side_effect=AssertionError("async dense path"))
    assert await facade.call("query", **kwargs) == [{"id": "sync"}]
    adapter.query.assert_called_once_with(**kwargs)


@pytest.fixture
def db(request):
    index, implementation = request.param
    var = "OV_ENHANCED_TEST_DSN" if implementation == "enhanced" else "OV_PGVECTOR_TEST_DSN"
    if not os.getenv(var):
        pytest.skip(f"Requires {var}")
    adapter = create_collection_adapter(
        VectorDBBackendConfig(
            backend="pgvector",
            name="async_read_" + uuid.uuid4().hex[:12],
            dimension=3,
            pgvector={
                "dsn_env": var,
                "index_type": index,
                "search_implementation": implementation,
                "connection_pool_max_size": 4,
                "connection_pool_min_size": 2,
                "async_read_pool_size": 1,
                "connection_pool_write_size": 1,
            },
        )
    )
    try:
        adapter.create_collection(
            adapter.collection_name,
            {
                "Fields": [
                    {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
                    {"FieldName": "vector", "FieldType": "vector", "Dim": 3},
                    {"FieldName": "account_id", "FieldType": "string"},
                    {"FieldName": "content", "FieldType": "text"},
                ],
                "ScalarIndex": ["account_id"],
            },
            distance="cosine",
            sparse_weight=0,
            index_name="default",
        )
        adapter.upsert(
            [
                {"id": k, "vector": v, "account_id": a, "content": ""}
                for k, v, a in [
                    ("a", [1, 0, 0], "one"),
                    ("b", [0, 1, 0], "two"),
                    ("c", [0.8, 0.2, 0], "one"),
                ]
            ]
        )
        yield adapter
    finally:
        # The facade may have already closed the adapter. Use a fresh handle for cleanup.
        adapter.close()
        other = type(adapter)(adapter.collection_name, adapter._config)
        try:
            other.drop_collection()
        finally:
            other.close()


@pytest.mark.parametrize(
    "db", [("flat", "native"), ("hnsw", "native"), ("hnsw", "enhanced")], indirect=True
)
async def test_dense_parity_and_one_checkout(db, monkeypatch):
    facade = _AsyncVectorAdapter(db)
    cases = [
        {
            "query_vector": [1, 0, 0],
            "filter": Eq("account_id", "one"),
            "output_fields": ["account_id", "content"],
        },
        {"query_vector": [1, 0, 0], "offset": 1, "limit": 1},
        {"query_vector": [1, 0, 0], "filter": Or([])},
    ]
    expected = [db.query(**q) for q in cases]
    try:
        # Fail if the async path silently runs sync SQL (including projected-column metadata).
        with monkeypatch.context() as patch:
            patch.setattr(
                db.get_collection().dense_collection,
                "_query_rows",
                lambda *a, **kw: pytest.fail("sync SQL in async query"),
            )
            for q, records in zip(cases, expected, strict=True):
                assert await facade.call("query", **q) == records
            p = facade._async_reader.pool
            assert p.get_stats()["requests_num"] == len(cases)
            results = await asyncio.gather(*(facade.call("query", **cases[0]) for _ in range(8)))
            assert results == [expected[0]] * 8
            assert p.get_stats()["pool_size"] == 1
        # Non-dense queries retain their synchronous implementation.
        scalar = {"order_by": "id", "limit": 2}
        assert await facade.call("query", **scalar) == db.query(**scalar)
    finally:
        await facade.call("close")
    assert p.closed


@pytest.mark.parametrize(
    "db", [("flat", "native"), ("hnsw", "native"), ("hnsw", "enhanced")], indirect=True
)
async def test_cold_dense_queries_load_metadata_without_sync_sql(db, monkeypatch):
    q = {
        "query_vector": [1, 0, 0],
        "filter": Eq("account_id", "one"),
        "output_fields": ["account_id", "content"],
    }
    expected = db.query(**q)
    config = db._config.model_dump(exclude_unset=True)
    config.pop("async_read_pool_size")
    cold = type(db)(db.collection_name, PgvectorConfig.model_validate(config))
    cold._dimension = 3
    facade = _AsyncVectorAdapter(cold)
    reader = facade._async_reader
    # Runtime startup bookkeeping may wait for its loop thread. The database
    # path itself, including the first catalog load, must never offload SQL.
    await reader.runtime.acquire()
    try:
        with monkeypatch.context() as patch:
            fail = Mock(side_effect=AssertionError("sync SQL or thread fallback"))
            patch.setattr(cold, "get_collection", fail)
            patch.setattr(cold, "query", fail)
            patch.setattr(cold._conn, "cursor", fail)
            patch.setattr(asyncio, "to_thread", fail)
            results = await asyncio.gather(*(facade.call("query", **q) for _ in range(8)))
            assert results == [expected] * 8
            assert await facade.call("query", query_vector=[1, 0, 0], limit=0) == []
            assert reader.pool.get_stats()["requests_num"] == 9
            assert cold._collection is None
    finally:
        await facade.call("close")
        await reader.runtime.release()


@pytest.mark.parametrize("db", [("flat", "native")], indirect=True)
async def test_cold_metadata_failure_does_not_cache_or_fall_back(db, monkeypatch):
    cold = type(db)(db.collection_name, db._config)
    cold._dimension = 4
    facade = _AsyncVectorAdapter(cold)
    try:
        monkeypatch.setattr(
            cold, "get_collection", Mock(side_effect=AssertionError("sync fallback"))
        )
        with pytest.raises(ValueError, match="dimension differs"):
            await facade.call("query", query_vector=[1, 0, 0])
        assert facade._async_reader._collection is None
        cold._dimension = 3
        assert await facade.call("query", query_vector=[1, 0, 0]) == db.query(
            query_vector=[1, 0, 0]
        )
    finally:
        await facade.call("close")


@pytest.mark.parametrize(
    "db", [("flat", "native"), ("hnsw", "native"), ("hnsw", "enhanced")], indirect=True
)
@pytest.mark.parametrize("cold_start", [False, True])
@pytest.mark.parametrize("drop_path", ["direct", "facade", "replica"])
async def test_dense_query_after_drop_reports_collection_not_found(
    db, monkeypatch, cold_start, drop_path
):
    target = type(db)(db.collection_name, db._config) if cold_start else db
    target._dimension = 3
    facade = _AsyncVectorAdapter(target)
    reader = facade._async_reader
    query = {"query_vector": [1, 0, 0]}
    try:
        assert await facade.call("query", **query)
        assert reader._collection is not None
        if cold_start:
            assert target._collection is None
        if drop_path == "facade":
            assert await facade.call("drop_collection")
        elif drop_path == "replica":
            other = type(db)(db.collection_name, db._config)
            try:
                assert other.drop_collection()
            finally:
                other.close()
        else:
            assert target.drop_collection()
        if drop_path != "replica":
            assert target._collection is None
        monkeypatch.setattr(target, "query", Mock(side_effect=AssertionError("sync fallback")))
        for limit in (10, 0):
            with pytest.raises(CollectionNotFoundError, match="does not exist"):
                await facade.call("query", **query, limit=limit)
            assert reader._collection is None
            assert reader._catalog_snapshot is None
    finally:
        await facade.call("close")


@pytest.mark.parametrize(
    "db", [("flat", "native"), ("hnsw", "native"), ("hnsw", "enhanced")], indirect=True
)
@pytest.mark.parametrize("change", ["same", "schema", "dimension", "index", "distance"])
async def test_cold_reader_revalidates_collection_recreated_by_another_adapter(db, change):
    cold = type(db)(db.collection_name, db._config)
    cold._dimension = 3
    facade = _AsyncVectorAdapter(cold)
    reader = facade._async_reader
    replacement = None
    try:
        assert await facade.call("query", query_vector=[1, 0, 0])
        old_handle = reader._collection
        old_snapshot = reader._catalog_snapshot
        assert old_handle is not None and cold._collection is None
        assert db.drop_collection()
        config = db._config.model_dump(exclude_unset=True)
        if change == "index":
            config["index_type"] = "hnsw" if config["index_type"] == "flat" else "flat"
        replacement = type(db)(db.collection_name, PgvectorConfig.model_validate(config))
        dimension = 4 if change == "dimension" else 3
        distance = "l2" if change == "distance" else "cosine"
        replacement._dimension = dimension
        replacement._distance_metric = distance
        schema = {
            "Fields": [
                {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
                {"FieldName": "vector", "FieldType": "vector", "Dim": dimension},
                {
                    "FieldName": "account_id",
                    "FieldType": "list<string>" if change == "schema" else "string",
                },
                {"FieldName": "content", "FieldType": "text"},
            ],
            "ScalarIndex": ["account_id"],
        }
        assert replacement.create_collection(
            db.collection_name, schema, distance=distance, sparse_weight=0, index_name="default"
        )
        replacement.upsert(
            [
                {
                    "id": "replacement",
                    "vector": [1, 0, 0] + ([0] if dimension == 4 else []),
                    "account_id": ["one"] if change == "schema" else "one",
                    "content": "new",
                }
            ]
        )
        query = {"query_vector": [1, 0, 0], "filter": Eq("account_id", "one")}
        mismatch = {
            "dimension": "dimension differs",
            "index": "index_type differs",
            "distance": "distance differs",
        }
        if change in mismatch:
            for limit in (10, 0):
                with pytest.raises(ValueError, match=mismatch[change]):
                    await facade.call("query", **query, limit=limit)
                assert reader._collection is None
        else:
            rows = await facade.call("query", **query)
            assert [row["id"] for row in rows] == ["replacement"]
            assert reader._collection is not old_handle
            assert reader._catalog_snapshot != old_snapshot
            assert cold._collection is None
            if change == "schema":
                assert rows[0]["account_id"] == ["one"]
                assert "account_id" in reader._collection._array_fields
    finally:
        await facade.call("close")
        if replacement is not None:
            try:
                replacement.drop_collection()
            finally:
                replacement.close()


@pytest.mark.parametrize("db", [("hnsw", "native"), ("hnsw", "enhanced")], indirect=True)
async def test_cold_reader_revalidates_index_build_parameters(db):
    cold = type(db)(db.collection_name, db._config)
    cold._dimension = 3
    facade = _AsyncVectorAdapter(cold)
    try:
        assert await facade.call("query", query_vector=[1, 0, 0])
        collection = db.get_collection()
        collection.drop_index("default")
        meta = db._build_default_index_meta(
            index_name="default",
            distance="cosine",
            use_sparse=False,
            sparse_weight=0,
            scalar_index_fields=["account_id"],
        )
        meta["build_params"] = {"m": 32, "ef_construction": 64}
        collection.create_index("default", meta)
        with pytest.raises(ValueError, match="build parameters differ"):
            await facade.call("query", query_vector=[1, 0, 0])
        assert facade._async_reader._collection is None
        assert cold._collection is None
    finally:
        await facade.call("close")


@pytest.mark.parametrize("db", [("flat", "native")], indirect=True)
async def test_cancel_sql_then_reuse_only_connection(db, monkeypatch):
    facade = _AsyncVectorAdapter(db)
    raw = db.get_collection().dense_collection
    started = threading.Event()

    def sleeping(*args, **kwargs):
        started.set()
        return "cosine", "SELECT pg_sleep(30)", ()

    q = {"query_vector": [1, 0, 0], "limit": 1}
    try:
        with monkeypatch.context() as patch:
            patch.setattr(raw, "_dense_search_sql", sleeping)
            task = asyncio.create_task(facade.call("query", **q))
            assert await asyncio.to_thread(started.wait, 5)
            # Confirm the server is executing the statement before cancelling it.
            import psycopg

            async with await psycopg.AsyncConnection.connect(
                os.environ["OV_PGVECTOR_TEST_DSN"], autocommit=True
            ) as observer:

                async def wait_until_executing():
                    while True:
                        cur = await observer.execute(
                            "SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state='active' AND query LIKE %s",
                            ("SELECT pg_sleep(30)%",),
                        )
                        if await cur.fetchone():
                            break
                        await asyncio.sleep(0.01)

                await asyncio.wait_for(wait_until_executing(), 5)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 3)
        assert await asyncio.wait_for(facade.call("query", **q), 3) == db.query(**q)
    finally:
        await facade.call("close")


@pytest.mark.parametrize("db", [("hnsw", "native")], indirect=True)
async def test_error_rolls_back_settings_and_close_drains(db, monkeypatch):
    from psycopg.errors import DivisionByZero

    facade = _AsyncVectorAdapter(db)
    reader = facade._async_reader
    raw = db.get_collection().dense_collection
    q = {"query_vector": [1, 0, 0], "limit": 1}
    expected = db.query(**q)
    assert await facade.call("query", **q) == expected

    async def settings():
        async with reader.pool.connection() as conn:
            row = await (
                await conn.execute("SELECT pg_backend_pid(), current_setting('hnsw.ef_search')")
            ).fetchone()
            return row

    before = await reader.runtime.run(settings)
    with monkeypatch.context() as patch:
        patch.setattr(raw, "_dense_search_sql", lambda *a, **kw: ("cosine", "SELECT 1/0", ()))
        with pytest.raises(DivisionByZero):
            await facade.call("query", **q)
    assert await reader.runtime.run(settings) == before
    assert await facade.call("query", **q) == expected

    # Hold the only lease. A queued query must complete before shutdown disposes it.
    acquired, release = threading.Event(), threading.Event()

    async def occupy():
        async with reader.pool.connection():
            acquired.set()
            await asyncio.to_thread(release.wait, 5)

    holder = asyncio.create_task(reader.runtime.run(occupy))
    try:
        assert await asyncio.to_thread(acquired.wait, 3)
        pending = asyncio.create_task(facade.call("query", **q))
        for _ in range(300):
            if reader.pool.get_stats()["requests_waiting"]:
                break
            await asyncio.sleep(0.01)
        assert reader.pool.get_stats()["requests_waiting"]
        closing = asyncio.create_task(facade.call("close"))
        for _ in range(300):
            if facade._closing:
                break
            await asyncio.sleep(0.01)
        assert facade._closing and not closing.done()
        with pytest.raises(RuntimeError, match="closing"):
            await facade.call("query", **q)
        release.set()
        assert await asyncio.wait_for(pending, 3) == expected
        await asyncio.wait_for(closing, 3)
    finally:
        release.set()
        await holder
        await facade.call("close")
