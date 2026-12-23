# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Native async I/O for PostgreSQL dense searches; one lease per query.

The collection catalog is validated once per reader and then reused, so a hot
query issues a single ``SELECT`` for its TopK rows. ``BEGIN``/``SET LOCAL``/
``COMMIT`` remain because search settings are scoped to the ranking statement.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time

from openviking.observability.log_safety import short_hash
from openviking.storage.errors import CollectionNotFoundError
from openviking.storage.sql_runtime import SQLRuntime
from openviking_cli.utils import get_logger

from .opengauss.retrieval import _validate_search_parameters
from .opengauss.sql import _META_TABLE, _index_meta_table_name, _quote_identifier
from .pgvector_adapter import PgvectorCollection

logger = get_logger(__name__)

# Isolate retrieval CPU from auth, audit and task-tracking callbacks.
_dense_runtime = SQLRuntime()

# Diagnose a slow search only after a confirmed catalog defect, never from
# latency alone. Both checks are rate limited per collection.
_SLOW_SEARCH_SECONDS = 0.5
_INDEX_DIAGNOSIS_INTERVAL_SECONDS = 60.0


class _DenseQueryCollection(PgvectorCollection):
    """SQL builders whose catalog is loaded through the async query lease."""

    def _load_index_meta(self):
        pass

    def _reconcile_index_metadata(self):
        pass


class AsyncDenseReader:
    def __init__(self, adapter, connection_kwargs):
        self.adapter = adapter
        self.runtime = _dense_runtime
        self.kwargs = connection_kwargs.copy()
        self.conninfo = self.kwargs.pop("dsn", "")
        self.kwargs.update(
            autocommit=True,
            connect_timeout=10,
            options="-c client_encoding=UTF8 -c search_path=public",
        )
        self.size = adapter._config.async_read_pool_size
        self.pool = None
        self._init_lock = None
        self._collection = None
        self._cache_generation = adapter.async_read_cache_generation()
        self._index_diagnosis_at = 0.0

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
                    try:
                        from psycopg_pool import AsyncConnectionPool
                    except ImportError as error:
                        raise ImportError(
                            'Install the PostgreSQL async pool: pip install "openviking[pgvector]"'
                        ) from error
                    pool = AsyncConnectionPool(
                        self.conninfo,
                        kwargs=self.kwargs,
                        open=False,
                        min_size=0,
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
        return await self.runtime.run(lambda: self._search(kwargs))

    async def _get_collection(self, conn):
        generation = self.adapter.async_read_cache_generation()
        if self._collection is not None and self._cache_generation == generation:
            return self._collection
        try:
            collection = await self._load_collection(conn)
        except Exception:
            # A failed or dropped collection must not keep serving stale rows.
            self._collection = None
            self._cache_generation = generation
            raise
        self._collection = collection
        self._cache_generation = generation
        return collection

    async def _load_collection(self, conn):
        from psycopg.errors import UndefinedTable

        name = self.adapter.collection_name
        index = self.adapter._index_name
        catalog = _quote_identifier(_index_meta_table_name(name))
        # Read the table identity and both contracts in one autocommit statement.
        # An index can be rebuilt without changing the business table's OID.
        fields = "c.meta_json, to_regclass(%s)::oid"
        async with conn.cursor() as cur:
            try:
                await cur.execute(
                    f'SELECT {fields}, i.meta_json FROM "{_META_TABLE}" c '
                    f"LEFT JOIN {catalog} i ON i.index_name = %s WHERE c.table_name = %s",
                    (_quote_identifier(name), index, name),
                )
            except UndefinedTable:
                # A completed drop removes the per-collection catalog as well.
                # Distinguish it from a live collection missing its index catalog.
                await cur.execute(
                    f'SELECT {fields}, NULL FROM "{_META_TABLE}" c WHERE c.table_name = %s',
                    (_quote_identifier(name), name),
                )
            snapshot = await cur.fetchone()
            physical_columns = frozenset()
            if snapshot is not None:
                await cur.execute(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_schema = current_schema() AND table_name = %s",
                    (name,),
                )
                physical_columns = frozenset(row[0] for row in await cur.fetchall())
        if snapshot is None:
            raise CollectionNotFoundError(f"Collection {name} does not exist")

        meta = json.loads(snapshot[0])
        self.adapter._validate_collection_meta(meta, snapshot[1] is not None)
        collection = _DenseQueryCollection(
            None, name, meta, meta["_dim"], self.adapter._distance_metric
        )
        collection._cached_physical_columns = physical_columns
        self.adapter._configure_pgvector_retrieval(collection)
        index_meta = (
            collection._normalized_index_meta(index, json.loads(snapshot[2]))
            if snapshot[2] is not None
            else None
        )
        self.adapter._validate_index_meta(index_meta)
        if index_meta is not None:
            index_meta["search_params"] = dict(self.adapter._search_params)
            collection._indexes[index] = index_meta
        return collection

    async def _search(self, kwargs):
        index = self.adapter._index_name
        limit, offset = kwargs.get("limit", 10), kwargs.get("offset", 0)
        fields = kwargs.get("output_fields")
        filters = self.adapter._compile_filter(kwargs.get("filter"))
        _validate_search_parameters(limit, offset, fields)
        pool = await self._get_pool()
        wait_started = time.perf_counter()
        async with pool.connection() as conn:
            pool_wait = time.perf_counter() - wait_started
            collection = await self._get_collection(conn)
            collection._validate_ranked_filters(filters)
            if limit == 0:
                return []
            # Explicit fields are projected as requested. A table that lacks one
            # fails with the database's own error instead of a NULL placeholder.
            projection = collection._select_output_columns(
                fields,
                probe_unstored=False,
                physical_columns=collection._cached_physical_columns,
            )
            metric, sql, params = collection._dense_search_sql(
                index, kwargs["query_vector"], limit, offset, filters, fields, projection=projection
            )
            search_started = time.perf_counter()
            async with conn.transaction(), conn.cursor() as cur:
                for statement in collection._search_param_statements(index):
                    await cur.execute(statement)
                await cur.execute(sql, params)
                columns = [desc.name for desc in cur.description]
                rows = await cur.fetchall()
            search_seconds = time.perf_counter() - search_started
            await self._record_search_timing(
                conn, collection, index, rows, fields, pool_wait, search_seconds
            )
        return self.adapter._query_records(collection._dense_result(index, metric, columns, rows))

    async def _record_search_timing(
        self, conn, collection, index, rows, fields, pool_wait_seconds, search_seconds
    ):
        # Keep pool contention separate from the ranking statement itself.
        slow = search_seconds >= _SLOW_SEARCH_SECONDS
        level = logging.WARNING if slow else logging.DEBUG
        if logger.isEnabledFor(level):
            logger.log(
                level,
                "pgvector dense search collection=%s index=%s search_ms=%.1f "
                "pool_wait_ms=%.1f rows=%d projected=%s",
                short_hash(collection._name),
                short_hash(index),
                search_seconds * 1000.0,
                pool_wait_seconds * 1000.0,
                len(rows),
                bool(fields),
            )
        if slow:
            await self._diagnose_index(conn, collection, index)

    async def _diagnose_index(self, conn, collection, index_name):
        meta = collection._indexes.get(index_name)
        if not meta or meta.get("_pg_index_type") != "hnsw":
            return
        now = time.monotonic()
        if now - self._index_diagnosis_at < _INDEX_DIAGNOSIS_INTERVAL_SECONDS:
            return
        self._index_diagnosis_at = now
        physical = meta["_pg_index_name"]
        try:
            async with conn.cursor() as cur:
                await cur.execute(*collection._physical_index_query(physical))
                row = await cur.fetchone()
        except Exception as error:
            logger.info(
                "pgvector index diagnosis failed collection=%s index=%s error_type=%s",
                short_hash(collection._name),
                short_hash(index_name),
                type(error).__name__,
            )
            return
        if row and collection._index_identity_matches(meta, row[0]):
            return
        # A slow search alone is not evidence; only the catalog lookup above can
        # confirm that ANN ordering is unavailable.
        logger.error(
            "pgvector HNSW index is missing or invalid collection=%s index=%s "
            "physical_index=%s; native dense searches fall back to a sequential scan",
            short_hash(collection._name),
            short_hash(index_name),
            short_hash(str(physical)),
        )

    async def close(self):
        async def on_loop():
            if self.pool is not None:
                pool, self.pool = self.pool, None
                try:
                    await pool.close()
                finally:
                    self._init_lock = None
                    self._collection = None
                    await self.runtime.release()

        await self.runtime.run(on_loop)
