# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Read/write pool isolation, transaction affinity and initialization cleanup."""

import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest

from openviking.storage.vectordb_adapters import pgvector_adapter
from openviking.storage.vectordb_adapters.opengauss.connection import (
    _PooledConnectionProxy,
    _ReadWriteConnectionProxy,
    read_operation,
)
from openviking_cli.utils.config.vectordb_config import PgvectorConfig


@pytest.mark.parametrize(
    "maximum, write, size, expected",
    [
        (1, 0, None, 64),
        (32, 0, None, 64),
        (33, 0, None, 64),
        (35, 2, None, 64),
        (4, 2, 128, 128),
        (256, 0, 0, 64),
        (256, 0, 1, 1),
    ],
)
def test_async_pool_size_is_independent(maximum, write, size, expected):
    config = PgvectorConfig(
        connection_pool_max_size=maximum,
        connection_pool_write_size=write,
        **({} if size is None else {"async_read_pool_size": size}),
    )
    assert config.async_read_pool_size == expected
    assert (
        PgvectorConfig.model_validate(config.model_dump(exclude_unset=True)).async_read_pool_size
        == expected
    )


class _SingleConnectionPool:
    def __init__(self):
        self.connection = Mock(closed=False)
        self.used = False
        self.closed = False
        self.exhausted = threading.Event()
        self.closeall = Mock(side_effect=self._close)

    def getconn(self):
        driver = pytest.importorskip("psycopg2.pool")
        if self.used:
            self.exhausted.set()
            raise driver.PoolError("connection pool exhausted")
        self.used = True
        return self.connection

    def putconn(self, connection, *, close=False):
        assert connection is self.connection
        self.used = False

    def _close(self):
        self.closed = True


@pytest.fixture
def router():
    pytest.importorskip("psycopg2.pool", reason="openGauss synchronous proxy")
    read, write = _SingleConnectionPool(), _SingleConnectionPool()
    conn = _ReadWriteConnectionProxy(
        _PooledConnectionProxy(read, timeout=0.05),
        _PooledConnectionProxy(write, timeout=0.05),
    )
    try:
        yield conn, read, write
    finally:
        conn.close()


@pytest.mark.parametrize("outer_read", [False, True])
@pytest.mark.parametrize("finish", ["commit", "rollback"])
def test_nested_scope_keeps_transaction_connection(router, outer_read, finish):
    conn, read, write = router
    if outer_read:
        with conn.read_operation():
            outer = conn.cursor()
    else:
        outer = conn.cursor()
    selected, unused = (read, write) if outer_read else (write, read)
    with conn.read_operation():
        with conn.read_operation():
            nested = conn.cursor()
            getattr(conn, finish)()
            nested.close()
    getattr(conn, finish)()
    assert selected.connection.cursor.call_count == 2
    assert getattr(selected.connection, finish).call_count == 2
    unused.connection.cursor.assert_not_called()
    assert selected.used
    outer.close()
    assert not selected.used
    # Once the outer cursor closes, the default role is restored to write.
    next_cursor = conn.cursor()
    next_cursor.close()
    assert write.connection.cursor.called


def test_read_timeout_does_not_block_write_or_leak_role(router):
    conn, read, write = router
    with conn.read_operation():
        held = conn.cursor()
    try:

        def worker():
            with pytest.raises(TimeoutError, match="pooled connection"), conn.read_operation():
                conn.cursor()
            cursor = conn.cursor()
            conn.commit()
            cursor.close()

        with ThreadPoolExecutor(max_workers=1) as executor:
            executor.submit(worker).result(timeout=2)
        write.connection.commit.assert_called_once()
        assert read.used and not write.used
    finally:
        held.close()


def test_role_is_thread_local(router):
    conn, read, write = router
    with conn.read_operation(), ThreadPoolExecutor(max_workers=1) as executor:
        cursor = conn.cursor()
        try:

            def write_from_other_thread():
                other = conn.cursor()
                conn.commit()
                other.close()

            executor.submit(write_from_other_thread).result(timeout=2)
            assert read.used
            write.connection.commit.assert_called_once()
        finally:
            cursor.close()


@pytest.mark.parametrize("read_fails", [False, True])
def test_close_wakes_waiters_in_both_pools_even_on_failure(router, read_fails):
    conn, read, write = router
    conn._read._timeout = conn._write._timeout = 5
    read.getconn()
    write.getconn()
    if read_fails:
        read.closeall.side_effect = RuntimeError("read close failed")

    def wait_read():
        with conn.read_operation():
            conn.cursor()

    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = [executor.submit(wait_read), executor.submit(conn.cursor)]
        assert read.exhausted.wait(2) and write.exhausted.wait(2)
        if read_fails:
            with pytest.raises(RuntimeError, match="read close failed"):
                conn.close()
        else:
            conn.close()
        for future in futures:
            with pytest.raises(RuntimeError, match="pool is closed"):
                future.result(timeout=2)
    read.closeall.assert_called_once()
    write.closeall.assert_called_once()


def test_read_decorator_restores_scope_after_error(router):
    conn, read, write = router

    class Reader:
        _conn = conn

        @read_operation
        def run(self):
            cursor = self._conn.cursor()
            try:
                raise ValueError("read failed")
            finally:
                self._conn.rollback()
                cursor.close()

    with pytest.raises(ValueError, match="read failed"):
        Reader().run()
    cursor = conn.cursor()
    cursor.close()
    read.connection.rollback.assert_called()
    write.connection.cursor.assert_called_once()


@pytest.mark.parametrize(
    "minimum,maximum,reserved,expected",
    [
        (None, 32, 0, [(32, 32)]),
        (None, 64, 0, [(32, 64)]),
        (None, 10, 2, [(8, 8), (2, 2)]),
        (None, 2, 0, [(2, 2)]),
        (1, 10, 0, [(1, 10)]),
        (1, 10, 2, [(1, 8), (1, 2)]),
        (10, 10, 2, [(8, 8), (2, 2)]),
        (5, 10, 2, [(4, 8), (1, 2)]),
        (1, 10, 8, [(1, 2), (1, 8)]),
    ],
)
def test_general_pool_budgets(minimum, maximum, reserved, expected):
    pytest.importorskip("openviking.storage.vectordb_adapters.pgvector_operations")
    config = PgvectorConfig(
        **({"connection_pool_min_size": minimum} if minimum is not None else {}),
        connection_pool_max_size=maximum,
        connection_pool_write_size=reserved,
        host="localhost",
    )
    adapter = pgvector_adapter.PgvectorCollectionAdapter("test", config, defer_open=True)
    ops = adapter._conn
    pools = [ops.read, ops.write] if reserved else [ops.write]
    assert [(p.min_size, p.max_size) for p in pools] == expected
    assert all(p.closed for p in pools)


@pytest.mark.parametrize("failure", ["read_open", "catalog"])
@pytest.mark.parametrize("cleanup_fails", [False, True])
async def test_failed_initialization_releases_pools_and_runtime(
    monkeypatch, failure, cleanup_fails
):
    pytest.importorskip("openviking.storage.vectordb_adapters.pgvector_operations")
    from unittest.mock import AsyncMock

    config = PgvectorConfig(host="localhost", connection_pool_write_size=2)
    adapter = pgvector_adapter.PgvectorCollectionAdapter("test", config, defer_open=True)
    ops = adapter._conn
    err = RuntimeError("init failed")
    for pool in ops.pools:
        monkeypatch.setattr(
            pool,
            "open",
            AsyncMock(side_effect=err if failure == "read_open" and pool is ops.read else None),
        )
        monkeypatch.setattr(
            pool,
            "close",
            AsyncMock(
                side_effect=RuntimeError("close failed")
                if cleanup_fails and pool is ops.read
                else None
            ),
        )
    ops._initialize = Mock(side_effect=err)
    with pytest.raises(RuntimeError) as caught:
        await ops.runtime.run(ops.open)
    assert caught.value is err
    for pool in ops.pools:
        pool.close.assert_awaited_once()

    # A transient cold-start failure must not disable a tenant until restart.
    replacement = Mock(open=AsyncMock(), close=AsyncMock())
    ops._make_pools = lambda: (replacement, replacement)
    ops._initialize = Mock()
    try:
        await ops.runtime.run(ops.open)
        ops._initialize.assert_called_once()
    finally:
        await adapter.aclose()
    replacement.close.assert_awaited_once()


def test_collection_write_lock_keeps_sql_runtime_alive_for_sync_calls():
    ops_mod = pytest.importorskip("openviking.storage.vectordb_adapters.pgvector_operations")
    from openviking.storage.sql_runtime import SQLRuntime

    runtime = SQLRuntime()
    lock = ops_mod.CollectionWriteLock(runtime)

    with lock:
        assert runtime._leases == 1
        held_loop = runtime._loop
        assert held_loop is not None and held_loop.is_running()
        assert all(stripe.depth == 1 and stripe.owner is not None for stripe in lock._stripes)

    assert runtime._leases == 0
    assert all(stripe.depth == 0 and stripe.owner is None for stripe in lock._stripes)


async def test_collection_write_lock_reentrant_and_in_loop_release():
    ops_mod = pytest.importorskip("openviking.storage.vectordb_adapters.pgvector_operations")
    from sqlalchemy.util.concurrency import greenlet_spawn

    from openviking.storage.sql_runtime import SQLRuntime

    runtime = SQLRuntime()
    lock = ops_mod.CollectionWriteLock(runtime)

    def sync_nested():
        with lock:
            assert runtime._leases == 1
            with lock:
                assert runtime._leases == 2
                with lock.for_record("doc-1"):
                    assert runtime._leases == 3
                assert runtime._leases == 2
            assert runtime._leases == 1
        assert runtime._leases == 0

    with ThreadPoolExecutor(max_workers=1) as executor:
        executor.submit(sync_nested).result(timeout=5)
    assert all(stripe.depth == 0 and stripe.owner is None for stripe in lock._stripes)

    def in_loop_nested():
        with lock:
            assert runtime._leases == 0
            with lock.for_record("doc-1"):
                assert runtime._leases == 0

    await runtime.run(lambda: greenlet_spawn(in_loop_nested))
    assert all(stripe.depth == 0 and stripe.owner is None for stripe in lock._stripes)


def test_collection_write_lock_unowned_release_does_not_underflow_runtime_lease():
    ops_mod = pytest.importorskip("openviking.storage.vectordb_adapters.pgvector_operations")
    from openviking.storage.sql_runtime import SQLRuntime

    runtime = SQLRuntime()
    lock = ops_mod.CollectionWriteLock(runtime)

    with pytest.raises(RuntimeError, match="cannot release an unowned pgvector lock"):
        lock.release()
    assert runtime._leases == 0
