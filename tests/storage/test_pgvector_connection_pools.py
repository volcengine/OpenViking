# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Read/write pool isolation, transaction affinity and initialization cleanup."""

import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from openviking.storage.vectordb_adapters import pgvector_adapter
from openviking.storage.vectordb_adapters.opengauss.connection import (
    _create_connection_pool,
    _PooledConnectionProxy,
    _ReadWriteConnectionProxy,
    read_operation,
)
from openviking_cli.utils.config.vectordb_config import OpenGaussConfig, PgvectorConfig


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
        (1, 10, 0, [(1, 10)]),
        (1, 10, 2, [(1, 8), (1, 2)]),
        (10, 10, 2, [(8, 8), (2, 2)]),
        (5, 10, 2, [(4, 8), (1, 2)]),
        (1, 10, 9, [(1, 1), (1, 9)]),
    ],
)
def test_pool_budget_and_catalog_use_write_pool(monkeypatch, minimum, maximum, reserved, expected):
    pools = [Mock() for _ in expected]
    for pool in pools:
        connection = Mock(closed=False)
        connection.cursor.return_value.fetchone.return_value = ("0.8.0",)
        pool.getconn.return_value = connection
    driver = Mock()
    driver.pool.ThreadedConnectionPool.side_effect = pools
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock())
    monkeypatch.setenv("OV_POSTGRES_DSN", "test DSN")
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig(
        connection_pool_min_size=minimum,
        connection_pool_max_size=maximum,
        connection_pool_write_size=reserved,
    )
    adapter._connect()
    try:
        assert [call.args for call in driver.pool.ThreadedConnectionPool.call_args_list] == expected
        pools[-1].getconn.assert_called_once()
        if reserved:
            pools[0].getconn.assert_not_called()
    finally:
        adapter._conn.close()
    for pool in pools:
        pool.closeall.assert_called_once()


@pytest.mark.parametrize("failure", ["second_pool", "second_proxy", "catalog"])
@pytest.mark.parametrize("cleanup_fails", [False, True])
def test_split_initialization_preserves_error_and_closes_created_pools(
    monkeypatch, failure, cleanup_fails
):
    error = RuntimeError("initialization failed")
    read, write = Mock(), Mock()
    driver = Mock()
    driver.pool.ThreadedConnectionPool.side_effect = [
        read,
        error if failure == "second_pool" else write,
    ]
    if cleanup_fails:
        read.closeall.side_effect = RuntimeError("cleanup failed")
    if failure == "second_proxy":
        monkeypatch.setattr(
            pgvector_adapter, "_PooledConnectionProxy", Mock(side_effect=[Mock(), error])
        )
    if failure == "catalog":
        connection = Mock(closed=False)
        connection.cursor.return_value.fetchone.return_value = ("0.8.0",)
        write.getconn.return_value = connection
        monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock(side_effect=error))
    monkeypatch.setenv("OV_POSTGRES_DSN", "test DSN")
    monkeypatch.setattr(pgvector_adapter, "_import_psycopg2", lambda: driver)
    adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
        pgvector_adapter.PgvectorCollectionAdapter
    )
    adapter._config = PgvectorConfig(connection_pool_write_size=2)
    with pytest.raises(RuntimeError) as caught:
        adapter._connect()
    assert caught.value is error
    read.closeall.assert_called_once()
    if failure != "second_pool":
        write.closeall.assert_called_once()
    assert adapter._conn is None and adapter._pool is None


@pytest.mark.parametrize("backend", ["pgvector", "pgvector-split", "opengauss"])
@pytest.mark.parametrize("minimum", [None, 1])
def test_psycopg2_pool_prewarms_and_reuses_burst_connections(monkeypatch, backend, minimum):
    driver = pytest.importorskip("psycopg2.pool")
    psycopg2 = pytest.importorskip("psycopg2")

    def connect(**kwargs):
        conn = Mock(closed=False, info=SimpleNamespace(transaction_status=0))
        conn.cursor.return_value.fetchone.return_value = ("0.8.0",)
        conn.close.side_effect = lambda: setattr(conn, "closed", True)
        return conn

    factory = Mock(side_effect=connect)
    monkeypatch.setattr(psycopg2, "connect", factory)
    settings = {} if minimum is None else {"connection_pool_min_size": minimum}
    if backend.startswith("pgvector"):
        monkeypatch.setattr(pgvector_adapter, "_ensure_meta_table", Mock())
        adapter = pgvector_adapter.PgvectorCollectionAdapter.__new__(
            pgvector_adapter.PgvectorCollectionAdapter
        )
        adapter._config = PgvectorConfig(
            host="localhost",
            connection_pool_write_size=2 if backend == "pgvector-split" else 0,
            **settings,
        )
        adapter._connect()
        pools = [adapter._pool]
        if backend == "pgvector-split":
            pools.insert(0, adapter._conn._read._pool)
    else:
        config = OpenGaussConfig(**settings)
        pools = [
            _create_connection_pool(
                host="localhost",
                port=5432,
                user="test",
                password="test",
                db_name="test",
                min_size=config.connection_pool_min_size,
                max_size=config.connection_pool_max_size,
            )
        ]
    try:
        assert factory.call_count == (32 if minimum is None else len(pools))
        connections = [[pool.getconn() for _ in range(pool.maxconn)] for pool in pools]
        assert factory.call_count == 32
        for pool, borrowed in zip(pools, connections, strict=True):
            with pytest.raises(driver.PoolError, match="connection pool exhausted"):
                pool.getconn()
            for conn in borrowed:
                pool.putconn(conn)
                conn.close.assert_not_called()
        reused = [[pool.getconn() for _ in range(pool.maxconn)] for pool in pools]
        assert [set(items) for items in reused] == [set(items) for items in connections]
        assert factory.call_count == 32
        pools[-1].putconn(reused[-1].pop(), close=True)
        for pool, borrowed in zip(pools, reused, strict=True):
            for conn in borrowed:
                pool.putconn(conn)
        replacements = [pool.getconn() for pool in pools for _ in range(pool.maxconn)]
        assert factory.call_count == 33
    finally:
        for pool in pools:
            pool.closeall()
    for conn in replacements:
        conn.close.assert_called_once()
