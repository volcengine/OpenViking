"""Run against an isolated database with CREATE EXTENSION vector installed."""

import asyncio
import os
import threading
import uuid

import pytest

from openviking.storage.expr import Eq, Or
from openviking.storage.vectordb_adapters.factory import create_collection_adapter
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
