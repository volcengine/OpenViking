# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Run the shared SQL builders with real psycopg async cursors.

SQLAlchemy's greenlet bridge yields at each I/O call without occupying an
executor thread. Direct synchronous Collection users use the SDK bridge;
both entry points operate on the same loop-owned pools.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass

from greenlet import getcurrent
from psycopg import AsyncClientCursor, AsyncConnection
from psycopg_pool import AsyncConnectionPool
from sqlalchemy.util.concurrency import await_only, greenlet_spawn

from openviking_cli.utils.async_utils import cpu_offload_context, run_async

logger = logging.getLogger(__name__)


def _wait(runtime, operation):
    if runtime.in_runtime_loop():
        return await_only(operation)
    return run_async(runtime.run(lambda: operation))


class OperationLock:
    """Reentrant per synchronous call stack, including across async I/O."""

    def __init__(self, runtime):
        self.runtime = runtime
        self.lock = asyncio.Lock()
        self.owner = None
        self.depth = 0

    async def take(self, owner):
        if owner is not self.owner:
            await self.lock.acquire()
            self.owner = owner
        self.depth += 1

    def acquire(self):
        _wait(self.runtime, self.take(getcurrent()))
        return True

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, *exc):
        self.release()

    def drop(self, owner):
        if self.owner is not owner:
            raise RuntimeError("cannot release an unowned pgvector lock")
        self.depth -= 1
        if not self.depth:
            self.owner = None
            self.lock.release()

    def release(self):
        owner = getcurrent()
        if self.runtime.in_runtime_loop():
            self.drop(owner)
        else:

            async def release():
                self.drop(owner)

            _wait(self.runtime, release())


class CollectionWriteLock:
    """Single-row writes take one stripe; collection operations take all in order."""

    def __init__(self, runtime):
        self.runtime = runtime
        self._stripes = tuple(OperationLock(runtime) for _ in range(16))

    def for_record(self, record_id):
        return self._stripes[hash(record_id) % len(self._stripes)]

    def acquire(self):
        _wait(self.runtime, self._acquire_all(getcurrent()))
        return True

    def __enter__(self):
        self.acquire()
        return self

    async def _acquire_all(self, owner):
        acquired = 0
        try:
            for stripe in self._stripes:
                await stripe.take(owner)
                acquired += 1
        except BaseException:
            for stripe in reversed(self._stripes[:acquired]):
                stripe.drop(owner)
            raise

    def __exit__(self, *exc):
        self.release()

    def release(self):
        owner = getcurrent()

        async def release():
            for stripe in reversed(self._stripes):
                stripe.drop(owner)

        _wait(self.runtime, release())


@dataclass
class _Lease:
    pool: AsyncConnectionPool
    connection: AsyncConnection
    cursors: int = 0


class _Cursor:
    def __init__(self, operations, lease):
        self.operations = operations
        self.lease = lease
        # The shared PostgreSQL/openGauss SQL includes parameterized DDL.
        # Bind client-side as before, but use the async wire protocol.
        self.raw = AsyncClientCursor(lease.connection)
        self.closed = False

    def execute(self, sql, params=None):
        _wait(self.operations.runtime, self.raw.execute(sql, params))
        return self

    def fetchone(self):
        return _wait(self.operations.runtime, self.raw.fetchone())

    def fetchall(self):
        return _wait(self.operations.runtime, self.raw.fetchall())

    @property
    def description(self):
        return self.raw.description

    @property
    def rowcount(self):
        return self.raw.rowcount

    def close(self):
        if not self.closed:
            self.closed = True
            try:
                _wait(self.operations.runtime, self.raw.close())
            finally:
                self.operations.release(self.lease)


class AsyncOperations:
    def __init__(self, runtime, kwargs, config, initialize):
        self.runtime = runtime
        kwargs = dict(kwargs)
        conninfo = kwargs.pop("dsn", "")
        kwargs.update(connect_timeout=10, options="-c client_encoding=UTF8 -c search_path=public")
        minimum, maximum = config.connection_pool_min_size, config.connection_pool_max_size
        reserved = config.connection_pool_write_size

        def pool(lo, hi):
            return AsyncConnectionPool(
                conninfo, kwargs=kwargs, min_size=lo, max_size=hi, open=False, timeout=10
            )

        def make_pools():
            if not reserved:
                shared = pool(minimum, maximum)
                return shared, shared
            split_min = max(2, minimum)
            write_min = max(1, split_min * reserved // maximum)
            return pool(write_min, reserved), pool(split_min - write_min, maximum - reserved)

        def make_async_read_pool():
            return AsyncConnectionPool(
                conninfo,
                kwargs={**kwargs, "autocommit": True},
                min_size=0,
                max_size=config.async_read_pool_size,
                open=False,
                timeout=10,
            )

        self._make_pools = make_pools
        self._make_async_read_pool = make_async_read_pool
        self.write, self.read = make_pools()
        self.async_read: AsyncConnectionPool | None = None
        self._async_read_lock = None
        self._async_read_loop = None
        self._lease: ContextVar[_Lease | None] = ContextVar("pgvector_transaction", default=None)
        self._reading = ContextVar("pgvector_read", default=False)
        self._autocommit_read = ContextVar("pgvector_autocommit_read", default=False)
        self._initialize = initialize
        self._lock = asyncio.Lock()
        self._opened = False
        self._closed = False
        self._retry = False
        self._loop = None

    @property
    def pools(self):
        return (self.write,) if self.read is self.write else (self.write, self.read)

    async def async_read_pool(self):
        """Return the shared autocommit pool used by dense queries and stateless reads."""
        if not self._opened:
            await self.open()
        loop = asyncio.get_running_loop()
        if self.async_read is not None and self._async_read_loop is loop:
            if self._closed:
                raise RuntimeError("pgvector adapter is closed")
            return self.async_read
        if self._async_read_loop is not loop:
            self._async_read_loop = loop
            self._async_read_lock = asyncio.Lock()
        async with self._async_read_lock:
            if self._closed:
                raise RuntimeError("pgvector adapter is closed")
            if self.async_read is None:
                pool = self._make_async_read_pool()
                try:
                    await pool.open()
                except BaseException:
                    try:
                        await pool.close()
                    except BaseException:
                        pass
                    raise
                if self._closed:
                    await pool.close()
                    raise RuntimeError("pgvector adapter is closed")
                self.async_read = pool
            return self.async_read

    async def open(self):
        # After a failed cold start the last lease may release the runtime.
        # A retry can therefore run on a newly created event loop.
        loop = asyncio.get_running_loop()
        if self._opened and self._loop is loop:
            if self._closed:
                raise RuntimeError("pgvector adapter is closed")
            return
        if self._loop is not loop:
            self._loop = loop
            self._lock = asyncio.Lock()
        async with self._lock:
            if self._closed:
                raise RuntimeError("pgvector adapter is closed")
            if self._opened:
                return
            if self._retry:
                self.write, self.read = self._make_pools()
                self.async_read = None
            await self.runtime.acquire()
            try:
                for pool in self.pools:
                    await pool.open(wait=True, timeout=10)
                await greenlet_spawn(self._initialize)
            except BaseException:
                self._retry = True
                try:
                    await self._dispose()
                except Exception:
                    logger.exception("pgvector initialization cleanup failed")
                raise
            self._opened = True

    async def run(self, func, *args, **kwargs):
        async def invoke():
            # SQLRuntime propagates contextvars across loops. Never inherit a
            # lease from the synchronous caller into a separate operation.
            token = self._lease.set(None)
            role = self._reading.set(False)
            autocommit = self._autocommit_read.set(False)
            try:
                await self.open()

                def invoke_with_offload():
                    with cpu_offload_context():
                        return func(*args, **kwargs)

                return await greenlet_spawn(invoke_with_offload)
            finally:
                self._autocommit_read.reset(autocommit)
                self._reading.reset(role)
                self._lease.reset(token)

        return await self.runtime.run(invoke)

    async def run_read(self, operation, *, fallback=None, ready=None):
        """Run a top-level native async read on the shared autocommit read pool.

        A nested caller holding a lease reads through that same connection and
        keeps the outer transaction's visibility and ownership intact. An
        independent read uses the dedicated read-only pool, whose connections
        are always autocommit; no per-request transaction mode switch is needed.
        """

        async def invoke():
            if self._opened and self._loop is asyncio.get_running_loop():
                if self._closed:
                    raise RuntimeError("pgvector adapter is closed")
            else:
                await self.open()
            if ready is not None and not ready():
                if fallback is None:
                    raise RuntimeError("pgvector native read requires a sync fallback")
                return await greenlet_spawn(fallback)
            lease = self._lease.get()
            if lease is not None:
                try:
                    return await operation(lease.connection)
                except Exception:
                    await lease.connection.rollback()
                    raise

            pool = self.async_read
            if pool is None or self._async_read_loop is not asyncio.get_running_loop():
                pool = await self.async_read_pool()
            connection = await pool.getconn()
            try:
                return await operation(connection)
            finally:
                await pool.putconn(connection)

        return await self.runtime.run(invoke)

    @contextmanager
    def read_operation(self):
        token = self._reading.set(True)
        try:
            yield
        finally:
            self._reading.reset(token)

    @contextmanager
    def autocommit_read_operation(self):
        reading = self._reading.set(True)
        autocommit = self._autocommit_read.set(True)
        try:
            yield
        finally:
            self._autocommit_read.reset(autocommit)
            self._reading.reset(reading)

    def cursor(self):
        lease = self._lease.get()
        if lease is None:
            if self._autocommit_read.get():
                pool = self.async_read
                if pool is None:
                    pool = _wait(self.runtime, self.async_read_pool())
            else:
                pool = self.read if self._reading.get() else self.write
            lease = _Lease(pool, _wait(self.runtime, pool.getconn()))
            self._lease.set(lease)
        lease.cursors += 1
        try:
            return _Cursor(self, lease)
        except BaseException:
            self.release(lease)
            raise

    def release(self, lease):
        lease.cursors -= 1
        if not lease.cursors:
            self._lease.set(None)

            async def put():
                try:
                    if not lease.connection.autocommit:
                        await lease.connection.rollback()
                except BaseException:
                    await lease.connection.close()
                    raise
                finally:
                    await lease.pool.putconn(lease.connection)

            _wait(self.runtime, put())

    def rollback(self):
        lease = self._lease.get()
        if lease is not None and not lease.connection.autocommit:
            _wait(self.runtime, lease.connection.rollback())

    def commit(self):
        lease = self._lease.get()
        if lease is not None and not lease.connection.autocommit:
            _wait(self.runtime, lease.connection.commit())

    async def _dispose(self):
        try:
            pools = list(self.pools)
            if self.async_read is not None:
                pools.append(self.async_read)
            failures = await asyncio.gather(
                *(pool.close() for pool in pools), return_exceptions=True
            )
            for failure in failures:
                if isinstance(failure, BaseException):
                    raise failure
        finally:
            await self.runtime.release()

    async def aclose(self):
        async with self._lock:
            if self._closed:
                return
            self._closed = True
            if self._opened:
                await self._dispose()

    def close(self):
        _wait(self.runtime, self.aclose())
