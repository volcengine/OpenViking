# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Native async I/O for PostgreSQL dense searches; one lease per query."""

from __future__ import annotations

import asyncio

from psycopg_pool import AsyncConnectionPool

from openviking.storage.sql_runtime import get_shared_sql_runtime
from openviking_cli.exceptions import FailedPreconditionError

from .opengauss.retrieval import _validate_search_parameters
from .opengauss.sql import _UNSTORED_FIELDS


class AsyncDenseReader:
    def __init__(self, adapter, connection_kwargs):
        self.adapter = adapter
        self.runtime = get_shared_sql_runtime()
        self.kwargs = connection_kwargs.copy()
        self.conninfo = self.kwargs.pop("dsn", "")
        self.kwargs.update(
            autocommit=True,
            connect_timeout=10,
            options="-c client_encoding=UTF8 -c search_path=public",
        )
        self.size = adapter._config.async_read_pool_size
        self.minimum = max(
            0,
            adapter._config.connection_pool_min_size
            - (adapter._config.connection_pool_max_size - self.size),
        )
        self.pool = None
        self._init_lock = None

    def supports(self, kwargs):
        return (
            bool(kwargs.get("query_vector"))
            and not kwargs.get("sparse_query_vector")
            and kwargs.get("advance") is None
        )

    async def _get_pool(self):
        # Initialization, all checkouts and shutdown run on the same runtime loop.
        if self.pool is None:
            if self._init_lock is None:
                self._init_lock = asyncio.Lock()
            async with self._init_lock:
                if self.pool is None:
                    pool = AsyncConnectionPool(
                        self.conninfo,
                        kwargs=self.kwargs,
                        open=False,
                        min_size=self.minimum,
                        max_size=self.size,
                        timeout=10,
                    )
                    await self.runtime.acquire()
                    try:
                        await pool.open()
                    except BaseException:
                        try:
                            await pool.close()
                        finally:
                            await self.runtime.release()
                        raise
                    self.pool = pool
        return self.pool

    async def query(self, **kwargs):
        handle = self.adapter._collection
        if handle is None:
            # First access can read the sync catalog. Keep it off the event loop.
            from openviking.service.task.tracker_concurrency import run_to_completion

            handle = await run_to_completion(lambda: asyncio.to_thread(self.adapter.get_collection))
        collection = handle.dense_collection
        if collection is None:
            raise RuntimeError("Collection is closed")
        return await self.runtime.run(lambda: self._search(collection, kwargs))

    async def _search(self, collection, kwargs):
        index = self.adapter._index_name
        limit, offset = kwargs.get("limit", 10), kwargs.get("offset", 0)
        fields = kwargs.get("output_fields")
        filters = self.adapter._compile_filter(kwargs.get("filter"))
        _validate_search_parameters(limit, offset, fields)
        collection._validate_ranked_filters(filters)
        if limit == 0:
            return []
        meta = collection._indexes.get(index)
        pool = await self._get_pool()
        async with pool.connection() as conn:
            if meta and meta["_pg_index_type"] != "flat":
                async with conn.transaction(), conn.cursor() as cur:
                    await cur.execute(*collection._physical_index_query(meta["_pg_index_name"]))
                    row = await cur.fetchone()
                if not row or not collection._index_identity_matches(meta, row[0]):
                    meta = None
            if not meta:
                raise FailedPreconditionError(f"pgvector index {index!r} is missing or invalid")
            physical_columns = set()
            if fields and _UNSTORED_FIELDS.intersection(fields):
                async with conn.transaction(), conn.cursor() as cur:
                    await cur.execute(*collection._all_columns_query())
                    physical_columns = {row[0] for row in await cur.fetchall()}
            projection = collection._select_output_columns(
                fields, physical_columns=physical_columns
            )
            metric, sql, params = collection._dense_search_sql(
                index, kwargs["query_vector"], limit, offset, filters, fields, projection=projection
            )
            async with conn.transaction(), conn.cursor() as cur:
                for statement in collection._search_param_statements(index):
                    await cur.execute(statement)
                await cur.execute(sql, params)
                columns = [desc.name for desc in cur.description]
                rows = await cur.fetchall()
        return self.adapter._query_records(collection._dense_result(index, metric, columns, rows))

    async def close(self):
        async def on_loop():
            if self.pool is not None:
                pool, self.pool = self.pool, None
                try:
                    await pool.close()
                finally:
                    self._init_lock = None
                    await self.runtime.release()

        await self.runtime.run(on_loop)
