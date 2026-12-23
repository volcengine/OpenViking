# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Native async I/O for PostgreSQL dense searches; one lease per query."""

from __future__ import annotations

import asyncio
import json

from openviking.storage.errors import CollectionNotFoundError
from openviking.storage.sql_runtime import SQLRuntime
from openviking_cli.exceptions import FailedPreconditionError

from .opengauss.retrieval import _validate_search_parameters
from .opengauss.sql import (
    _META_TABLE,
    _UNSTORED_FIELDS,
    _index_meta_table_name,
    _quote_identifier,
)
from .pgvector_adapter import PgvectorCollection

# Shared SQL runtime for pgvector pools; keeps database work off caller loops.
_dense_runtime = SQLRuntime()


class _DenseQueryCollection(PgvectorCollection):
    """SQL builders whose catalog is loaded through the async query lease."""

    def _load_index_meta(self):
        pass

    def _reconcile_index_metadata(self):
        pass


class AsyncDenseReader:
    def __init__(self, adapter, connection_kwargs=None):
        self.adapter = adapter
        self.runtime = adapter._conn.runtime
        self._collection = None
        self._catalog_snapshot = None

    def supports(self, kwargs):
        return (
            bool(kwargs.get("query_vector"))
            and not kwargs.get("sparse_query_vector")
            and kwargs.get("advance") is None
        )

    async def query(self, **kwargs):
        return await self.runtime.run(lambda: self._search(kwargs))

    async def _get_collection(self, conn):
        try:
            return await self._load_collection(conn)
        except Exception:
            self._collection = None
            self._catalog_snapshot = None
            raise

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
        if snapshot is None:
            raise CollectionNotFoundError(f"Collection {name} does not exist")
        if self._collection is not None and snapshot == self._catalog_snapshot:
            return self._collection

        meta = json.loads(snapshot[0])
        self.adapter._validate_collection_meta(meta, snapshot[1] is not None)
        collection = _DenseQueryCollection(
            None, name, meta, meta["_dim"], self.adapter._distance_metric
        )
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
        self._collection = collection
        self._catalog_snapshot = snapshot
        return collection

    async def _search(self, kwargs):
        await self.adapter._conn.open()
        index = self.adapter._index_name
        limit, offset = kwargs.get("limit", 10), kwargs.get("offset", 0)
        fields = kwargs.get("output_fields")
        filters = self.adapter._compile_filter(kwargs.get("filter"))
        _validate_search_parameters(limit, offset, fields)
        pool = await self.adapter._conn.async_read_pool()
        async with pool.connection() as conn:
            collection = await self._get_collection(conn)
            collection._validate_ranked_filters(filters)
            if limit == 0:
                return []
            meta = collection._indexes.get(index)
            if meta and meta["_pg_index_type"] != "flat":
                async with conn.cursor() as cur:
                    await cur.execute(*collection._physical_index_query(meta["_pg_index_name"]))
                    row = await cur.fetchone()
                if not row or not collection._index_identity_matches(meta, row[0]):
                    meta = None
            if not meta:
                raise FailedPreconditionError(f"pgvector index {index!r} is missing or invalid")
            physical_columns = set()
            if fields and _UNSTORED_FIELDS.intersection(fields):
                async with conn.cursor() as cur:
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

        def finalize():
            result = collection._dense_result(index, metric, columns, rows)
            return self.adapter._query_records(result)

        if len(rows) > 64:
            return await asyncio.to_thread(finalize)
        return finalize()

    async def close(self):
        # The adapter owns the shared async read pool and closes it.
        self._collection = None
        self._catalog_snapshot = None
