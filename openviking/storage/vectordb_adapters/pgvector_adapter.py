# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""PostgreSQL pgvector backend.

Reuse the wire-compatible SQL CRUD/filter and sparse posting implementation,
with PostgreSQL-specific index lifecycle and session settings. Dense vectors
remain full precision; flat search supports dimensions above the HNSW limit.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import re
import threading
import uuid
from copy import deepcopy
from dataclasses import replace
from typing import Literal, cast

from openviking.observability.log_safety import short_hash
from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.result import SearchItemResult, SearchResult
from openviking.storage.vectordb_adapters.base import CollectionAdapter
from openviking_cli.exceptions import FailedPreconditionError
from openviking_cli.utils import get_logger
from openviking_cli.utils.config.vectordb_config import (
    PGVECTOR_SPLIT_CONNECTION_FIELDS,
    FilteredKnnOptions,
    PgvectorConfig,
)

from .opengauss.catalog import _create_collection_table, _ensure_meta_table, _load_collection_meta
from .opengauss.collection import OpenGaussCollection, _PgIndex
from .opengauss.connection import read_operation
from .opengauss.retrieval import _validate_search_parameters
from .opengauss.sql import (
    _META_TABLE,
    _bounded_identifier,
    _build_where_clause,
    _distance_to_similarity,
    _quote_identifier,
    _sql_normalized_path,
    _validate_identifier,
    _validate_vector,
)
from .opengauss_adapter import OpenGaussCollectionAdapter, _save_collection_meta

logger = get_logger(__name__)


def _require_stored_nonzero_capability(cursor, extension_schema: str) -> None:
    """Distinguish marker-aware binaries that still report envelope version 1.

    A marker-aware extension must reject an invalid expression, even on an empty
    temporary index. Roll back the probe's objects and expected error together.
    No business relation is opened or changed by this check.
    """
    schema = _quote_identifier(extension_schema)
    name = "ov_nonzero_probe_" + uuid.uuid4().hex
    table = _quote_identifier(name)
    index = _quote_identifier(name + "_idx")
    cursor.execute("SAVEPOINT ov_nonzero_capability")
    try:
        cursor.execute(
            f"CREATE TEMP TABLE {table} (id text PRIMARY KEY, vector {schema}.vector(3), "
            "_ov_vector_nonzero boolean GENERATED ALWAYS AS (false) STORED)"
        )
        cursor.execute(
            f"CREATE INDEX {index} ON pg_temp.{table} USING hnsw "
            f"(vector {schema}.vector_cosine_ops)"
        )
        try:
            cursor.execute(
                f"SELECT {schema}.ov_filtered_knn(%s::regclass, %s::{schema}.vector, "
                """'{"op":"or","conds":[]}'::jsonb, 1, '{"mode":"exact"}'::jsonb)""",
                (f"pg_temp.{index}", "[1,0,0]"),
            )
        except Exception as error:
            if (
                getattr(error, "sqlstate", None) or getattr(error, "pgcode", None)
            ) == "22023" and getattr(
                getattr(error, "diag", None), "message_primary", None
            ) == "ov_filtered_knn: invalid stored nonzero expression":
                return
            raise
        raise FailedPreconditionError(
            "pgvector enhanced cosine migration requires a bd-pgvector binary "
            "with stored nonzero expression validation; upgrade the extension first"
        )
    finally:
        cursor.execute("ROLLBACK TO SAVEPOINT ov_nonzero_capability")
        cursor.execute("RELEASE SAVEPOINT ov_nonzero_capability")


class _WriteSchemaChanged(FailedPreconditionError):
    """The transaction rolled back; encode the original input again."""


class _WriteColumns(dict):
    """Only JSONB needs a different encoder; keep actual OIDs for DDL checks."""

    def __init__(self, signature):
        self.signature = signature
        super().__init__((name, "jsonb" if oid == 3802 else "") for name, oid in signature[1:])

    def compatible_with(self, signature):
        added = dict(signature[1:]).keys() - self.keys()
        return set(self.signature[1:]).issubset(signature[1:]) and not added.intersection(
            {"content", "_ov_content_empty", "sparse_vector", "vector"}
        )


def _write_signature(cursor):
    return tuple((col.name, col.type_code) for col in cursor.description)


class PgvectorCollection(OpenGaussCollection):
    """SQL collection with native pgvector or ByteDance enhanced dense search."""

    _search_implementation: Literal["native", "enhanced"]
    _filtered_knn_schema: str | None
    _filtered_knn_options: FilteredKnnOptions

    _write_columns: _WriteColumns | None = None
    _write_rowtype: int | None = None
    _replaced = False

    def _read_upsert_columns(self):
        table = _quote_identifier(self._name)
        cursor = self._cursor()
        try:
            cursor.execute(
                f'SELECT meta_json, NULL::{table}, (NULL::{table}).* FROM "{_META_TABLE}" '
                "WHERE table_name = %s",
                (self._name,),
            )
            row = cursor.fetchone()
            if row is None:
                raise FailedPreconditionError("pgvector collection no longer exists")
            meta = json.loads(row[0]) if isinstance(row[0], str) else row[0]
            columns = _WriteColumns(_write_signature(cursor)[1:])
            self._conn.commit()
        except Exception:
            self._conn.rollback()
            raise
        finally:
            cursor.close()
        self._check_write_generation(columns.signature)
        self._write_rowtype = columns.signature[0][1]
        # A peer can add an application-level date_time field whose physical
        # type alone doesn't identify its encoder. Refresh logical fields too.
        self._adopt_metadata(meta)
        self._write_columns = columns
        return columns

    def _adopt_metadata_locked(self, meta):
        if self._meta.get("Fields") != meta.get("Fields"):
            self._write_columns = None
        super()._adopt_metadata_locked(meta)

    def _check_write_generation(self, signature):
        if self._replaced or self._write_rowtype not in (None, signature[0][1]):
            self._replaced = True
            raise FailedPreconditionError("pgvector collection was replaced; prepare a new write")

    def _upsert_column_types(self, data_list):
        columns = self._write_columns
        if columns is None or any(
            key not in columns and key not in {"id", "_id", "content", "vector"}
            for record in data_list
            for key in record
        ):
            return self._read_upsert_columns()
        return columns

    def _execute_first_upsert_update(self, cursor, statement, params, prepared, table):
        # Typed NULLs send only the descriptor, never the vector or row payload.
        # Even UPDATE 0 returns a descriptor and holds a relation lock through
        # INSERT, sparse maintenance and commit. One check covers the batch.
        cursor.execute(f"{statement} RETURNING NULL::{table}, (NULL::{table}).*", params)
        signature = _write_signature(cursor)
        old = prepared.column_types.signature
        if signature != old:
            self._check_write_generation(signature)
            self._write_columns = None
            # An additive ordinary column doesn't change already encoded input
            # (including a prepared ACL write). Physical content/sparse flags do.
            if not prepared.column_types.compatible_with(signature):
                raise _WriteSchemaChanged("pgvector write schema changed; prepare again")

    def upsert_prepared_data(self, prepared, fields=None):
        if prepared.collection is self and fields and fields.keys() - prepared.all_columns:
            # ACL overlay fields may have been added by a peer since prepare.
            columns = self._read_upsert_columns()
            if not prepared.column_types.compatible_with(columns.signature):
                raise _WriteSchemaChanged("pgvector write schema changed; prepare again")
            prepared = replace(prepared, all_columns=frozenset(columns), column_types=columns)
        try:
            return super().upsert_prepared_data(prepared, fields)
        except Exception as exc:
            # A removed or retyped column can fail at parse/bind time before
            # RETURNING is available. Retry only a verified schema mismatch.
            if getattr(exc, "sqlstate", None) not in {"42703", "42804", "22P02"}:
                raise
            if self._read_upsert_columns().signature == prepared.column_types.signature:
                raise
            raise _WriteSchemaChanged("pgvector write schema changed; prepare again") from exc

    @staticmethod
    def _make_lock(conn):
        if conn is None:  # Dense reader uses only SQL builders.
            return OpenGaussCollection._make_lock(conn)
        from .pgvector_operations import CollectionWriteLock

        return CollectionWriteLock(conn.runtime)

    def _upsert_lock(self, records):
        # Single-row sparse postings are derived from the same locked base row
        # in this transaction. Full backfills and batches retain exclusivity.
        if len(records) == 1 and not self._pending_indexes:
            return self._lock.for_record(records[0][0])
        return self._lock

    def _materialize_pending_indexes(self):
        if self._pending_indexes:
            # The data transaction has already released its stripe. Recheck
            # pending state under the collection lock before issuing DDL.
            with self._lock:
                super()._materialize_pending_indexes()

    def _row_to_dict(self, row, columns):
        record = super()._row_to_dict(row, columns)
        if "_ov_vector_nonzero" not in self._field_names:
            record.pop("_ov_vector_nonzero", None)
        return record

    def _requires_nonzero_column(self, meta) -> bool:
        return (
            getattr(self, "_search_implementation", "native") == "enhanced"
            and getattr(self, "_filtered_knn_schema", None) is not None
            and meta["_pg_index_type"] == "hnsw"
            and meta["_distance"] == "cosine"
        )

    def _check_nonzero_capability(self) -> None:
        cursor = self._cursor()
        try:
            _require_stored_nonzero_capability(cursor, self._filtered_knn_schema)
            self._conn.commit()
        except Exception:
            self._conn.rollback()
            raise
        finally:
            cursor.close()

    def _ensure_nonzero_column(self, index_meta=None, *, capability_checked=False) -> None:
        """Explicit index lifecycle migration; never called while loading."""
        indexes = [index_meta] if index_meta else list(self._indexes.values())
        indexes = [meta for meta in indexes if self._requires_nonzero_column(meta)]
        if not indexes:
            return
        schema = _quote_identifier(self._filtered_knn_schema)
        cursor = self._cursor()
        try:
            if not capability_checked:
                _require_stored_nonzero_capability(cursor, self._filtered_knn_schema)
            cursor.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
                ("openviking.pgvector.collection." + self._name,),
            )
            cursor.execute(
                "SELECT a.atttypid = 'boolean'::regtype, a.attgenerated "
                "FROM pg_attribute a WHERE a.attrelid = %s::regclass "
                "AND a.attname = '_ov_vector_nonzero' AND NOT a.attisdropped",
                (_quote_identifier(self._name),),
            )
            existing = cursor.fetchone()
            if existing is None:
                cursor.execute(
                    f"ALTER TABLE {_quote_identifier(self._name)} ADD COLUMN "
                    f"_ov_vector_nonzero boolean GENERATED ALWAYS AS "
                    f"({schema}.vector_norm(vector) > '0'::double precision) STORED"
                )
            elif existing != (True, "s"):
                raise FailedPreconditionError(
                    "pgvector _ov_vector_nonzero must be a stored generated boolean"
                )
            # The extension validates the expression's function/operator OIDs
            # and indexed-vector identity. An empty filter avoids reading data.
            for meta in indexes:
                cursor.execute(
                    f"SELECT {schema}.ov_filtered_knn(%s::regclass, %s::{schema}.vector, "
                    """'{"op":"or","conds":[]}'::jsonb, 1, '{"mode":"exact"}'::jsonb)""",
                    (
                        _quote_identifier(meta["_pg_index_name"]),
                        "[" + ",".join(["1"] + ["0"] * (self._dim - 1)) + "]",
                    ),
                )
            self._conn.commit()
        except Exception:
            self._conn.rollback()
            raise
        finally:
            cursor.close()

    def _scalar_index_definitions(
        self, index_name: str, scalar_field: str
    ) -> list[tuple[str, str]]:
        definitions = super()._scalar_index_definitions(index_name, scalar_field)
        if any(
            (field.get("FieldName") or field.get("field_name") or field.get("name")) == scalar_field
            and (field.get("FieldType") or field.get("field_type") or field.get("type")) == "path"
            for field in self._meta.get("Fields", [])
        ):
            name = _bounded_identifier(f"idx_{self._name}_{index_name}_{scalar_field}_path_scope")
            # Match PathScope's expression exactly; pattern ops also supports
            # descendant prefix scans under non-C database collations.
            expression = _sql_normalized_path(_quote_identifier(scalar_field))
            definitions.append((name, f"{expression} text_pattern_ops"))
        return definitions

    def _lock_index_lifecycle_on_cursor(self, cursor) -> None:
        cursor.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
            ("openviking.pgvector.collection." + self._name,),
        )

    def _ensure_path_scope_indexes(self) -> None:
        """Explicitly upgrade persisted path indexes; collection loading is read-only."""
        index_names = list({**self._pending_indexes, **self._indexes})
        if not index_names:
            return
        cursor = self._cursor()
        try:
            # Coordinate explicit upgrades across adapter instances/processes.
            self._lock_index_lifecycle_on_cursor(cursor)
            # An index may be updated/dropped after _load_index_meta. Read its
            # current declaration while holding the lifecycle advisory lock
            # so an old handle cannot recreate a removed path index.
            cursor.execute(
                f"SELECT index_name, meta_json FROM "
                f"{_quote_identifier(self._index_catalog_table())} "
                "WHERE index_name = ANY(%s) ORDER BY index_name",
                (index_names,),
            )
            definitions = [
                definition
                for index_name, value in cursor.fetchall()
                for field in json.loads(value).get("ScalarIndex", [])
                for definition in self._scalar_index_definitions(index_name, field)[1:]
            ]
            for name, expression in definitions:
                cursor.execute(
                    f"CREATE INDEX IF NOT EXISTS {_quote_identifier(name)} "
                    f"ON {_quote_identifier(self._name)} ({expression})"
                )
            self._conn.commit()
        except Exception:
            self._conn.rollback()
            raise
        finally:
            cursor.close()

    def _uses_enhanced_search(self, index_name):
        if getattr(self, "_search_implementation", "native") == "native":
            return False
        meta = self._indexes[index_name]
        supported = (
            getattr(self, "_filtered_knn_schema", None) is not None
            and meta["_pg_index_type"] == "hnsw"
            and meta["_distance"] in {"l2", "cosine", "ip"}
        )
        if not supported:
            raise FailedPreconditionError(
                "pgvector search_implementation='enhanced' requires envelope v1 "
                "and an L2/cosine/IP HNSW index"
            )
        return True

    def _dense_candidate_ctes(self, index_name, vector_text, budget, filters):
        if not self._uses_enhanced_search(index_name):
            # Native SQL retains explicit filters, MVCC, RLS and pagination.
            return super()._dense_candidate_ctes(index_name, vector_text, budget, filters)
        if not 1 <= budget <= 100000:
            raise ValueError(
                "pgvector filtered_knn candidate budget must be between 1 and 100000 "
                "(limit + offset for dense pagination)"
            )
        schema = _quote_identifier(cast(str, self._filtered_knn_schema))
        index = self._indexes[index_name]["_pg_index_name"]
        qualified_index = f"{_quote_identifier('public')}.{_quote_identifier(index)}"
        options = self._filtered_knn_options.model_dump()
        options["search_width"] = max(options["search_width"], budget)
        normalized_filter = self._normalize_filter_date_times(filters)
        # The extension accepts SQL NULL, but JSON null is not a filter AST.
        filter_json = None if normalized_filter is None else json.dumps(normalized_filter)
        return [
            f"dense_envelope AS MATERIALIZED (SELECT {schema}.ov_filtered_knn("
            "%s::regclass, %s::vector, %s::jsonb, %s::integer, %s::jsonb) AS body)",
            "dense_candidates AS (SELECT x.id AS _ov_candidate_id "
            "FROM dense_envelope, jsonb_to_recordset(body->'results') "
            "AS x(id text, public_distance double precision))",
        ], [
            qualified_index,
            vector_text,
            filter_json,
            budget,
            json.dumps(options),
        ]

    def _candidate_query_sql(self, ctes, select):
        if not any(cte.startswith("dense_envelope ") for cte in ctes):
            return super()._candidate_query_sql(ctes, select)
        # A sentinel row retains diagnostics for an empty result. Fields and
        # envelope still share the caller's single SQL statement snapshot.
        return (
            "WITH " + ", ".join(ctes) + " SELECT r.*, e.body - 'results' AS _ov_diagnostics "
            "FROM dense_envelope e LEFT JOIN LATERAL (" + select + ") r ON TRUE"
        )

    def _consume_candidate_rows(self, columns, rows, index_name):
        if columns[-1] != "_ov_diagnostics":
            return columns, rows
        if rows:
            diagnostics = rows[0][-1]
            stats = diagnostics["stats"]
            safe_diagnostics = {
                "route": diagnostics["route"],
                "stop_reason": diagnostics["stop_reason"],
                "approximate": diagnostics["approximate"],
                "stats": {
                    key: stats[key]
                    for key in (
                        "eligible_count_known",
                        "eligible_count",
                        "graph_visits",
                        "heap_fetches",
                        "filter_build_ms",
                        "search_ms",
                        "returned_count",
                    )
                },
            }
            logger.debug("pgvector filtered_knn diagnostics=%s", json.dumps(safe_diagnostics))
        id_pos = columns.index("id")
        return columns[:-1], [row[:-1] for row in rows if row[id_pos] is not None]

    def _normalized_index_meta(self, index_name, meta_data):
        meta = dict(meta_data)
        vector = dict(meta.get("VectorIndex") or {})
        index_type = vector.get("IndexType", "flat")
        if index_type not in {"flat", "hnsw"}:
            raise ValueError("pgvector supports flat and hnsw indexes")
        if index_type == "hnsw" and self._dim > 2000:
            raise ValueError("pgvector HNSW supports at most 2000 vector dimensions")
        metric = vector.get("Distance", self._distance)
        ops = {
            "cosine": "vector_cosine_ops",
            "l2": "vector_l2_ops",
            "ip": "vector_ip_ops",
            "l1": "vector_l1_ops",
        }
        if metric not in ops:
            raise ValueError(f"Unsupported pgvector distance: {metric}")
        vector.update(IndexType=index_type, Distance=metric)
        build = dict(meta.get("build_params") or {})
        search = dict(meta.get("search_params") or {})
        if set(build) - {"m", "ef_construction"} or set(search) - {"ef_search"}:
            raise ValueError("Unsupported pgvector index parameters")
        validated = PgvectorConfig(**build, **search)
        meta["build_params"] = {
            "m": validated.m,
            "ef_construction": validated.ef_construction,
        }
        meta["search_params"] = {"ef_search": validated.ef_search}
        meta.update(
            IndexName=index_name,
            VectorIndex=vector,
            _distance=metric,
            _pg_index_type=index_type,
            _logical_index_type=index_type,
            _quantization=None,
            _operator_class=ops[metric],
            _pg_index_name=_bounded_identifier(f"idx_{self._name}_{index_name}_vec")
            if index_type == "hnsw"
            else None,
        )
        return meta

    def _load_index_meta(self):
        # The openGauss metadata migrator validates DataVec-only index options.
        try:
            rows = self._execute(
                f"SELECT index_name, meta_json FROM {_quote_identifier(self._index_catalog_table())}",
                fetch=True,
            )
        except Exception as error:
            if (getattr(error, "sqlstate", None) or getattr(error, "pgcode", None)) == "42P01":
                return
            raise
        for name, value in rows:
            self._indexes[name] = self._normalized_index_meta(name, json.loads(value))

    def _reconcile_index_metadata(self):
        for name in list(self._indexes):
            if not self.has_index(name):
                self._indexes.pop(name, None)

    def has_index(self, index_name):
        meta = self._indexes.get(index_name)
        if not meta:
            return False
        if meta["_pg_index_type"] == "flat":
            return True
        definition = self._physical_index_definition(meta["_pg_index_name"])
        return bool(definition and self._index_identity_matches(meta, definition))

    def _physical_index_definition(self, physical_index_name):
        # Reject incomplete concurrent builds, partial indexes and expression
        # indexes: their presence does not certify this collection's ANN index.
        # Use the concurrent read path rather than queue behind other collection operations.
        _, rows = self._query_rows(*self._physical_index_query(physical_index_name))
        return rows[0][0] if rows else None

    def _physical_index_query(self, physical_index_name):
        return (
            """
            SELECT pg_get_indexdef(i.indexrelid)
            FROM pg_index i
            JOIN pg_class t ON t.oid = i.indrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            JOIN pg_class x ON x.oid = i.indexrelid
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
            WHERE n.nspname = current_schema() AND t.relname = %s
              AND x.relname = %s AND i.indisvalid AND i.indisready
              AND i.indpred IS NULL AND i.indexprs IS NULL
              AND i.indnatts = 1
              AND a.attname = 'vector'
            """,
            (self._name, physical_index_name),
        )

    def create_index(self, index_name, meta_data):
        _validate_identifier(index_name)
        meta = self._normalized_index_meta(index_name, meta_data)
        needs_nonzero = self._requires_nonzero_column(meta)
        if needs_nonzero:
            # Check before sparse/physical index DDL as well as the table rewrite.
            self._check_nonzero_capability()
        if meta.get("SparseIndex"):
            self.create_sparse_index(
                candidate_limit=self._retrieval_config["candidate_limit"],
                sparse_weight=meta["SparseIndex"]["weight"],
            )
        if meta["_pg_index_type"] == "hnsw":
            existing = self._physical_index_definition(meta["_pg_index_name"])
            if existing and not self._index_identity_matches(meta, existing):
                raise RuntimeError("pgvector existing index has incompatible operator class")
            if not existing:
                build = meta["build_params"]
                m, ef = build.get("m", 16), build.get("ef_construction", 64)
                self._execute(
                    f"CREATE INDEX {_quote_identifier(meta['_pg_index_name'])} "
                    f"ON {_quote_identifier(self._name)} USING hnsw "
                    f"(vector {meta['_operator_class']}) "
                    f"WITH (m = {int(m)}, ef_construction = {int(ef)})"
                )
        self._ensure_nonzero_column(meta, capability_checked=needs_nonzero)
        self._persist_index_meta_and_scalar_indexes(index_name, meta)
        self._indexes[index_name] = meta
        return _PgIndex(index_name, meta)

    def _apply_search_params_on_cursor(self, cursor, index_name):
        for statement in self._search_param_statements(index_name):
            cursor.execute(statement)

    def _search_param_statements(self, index_name):
        meta = self._indexes[index_name]
        if meta["_pg_index_type"] == "flat":
            # Flat means exact even if another administrator added an ANN index.
            return ["SET LOCAL enable_indexscan = off"]
        ef = int(meta["search_params"].get("ef_search", 100))
        return [
            f"SET LOCAL hnsw.ef_search = {ef}",
            "SET LOCAL hnsw.iterative_scan = 'strict_order'",
        ]

    def upsert_data(self, data_list, ttl=0):
        if ttl:
            raise NotImplementedError("pgvector TTL writes are not supported")
        try:
            return super().upsert_data(data_list, ttl=0)
        except _WriteSchemaChanged:
            return super().upsert_data(data_list, ttl=0)

    def _dense_vector_guard(self, op):
        # pgvector does not index cosine zero vectors. Exact fallback must use
        # the same eligible set and avoid propagating their NaN distances.
        guard = super()._dense_vector_guard(op)
        return f"{guard} AND vector_norm(vector) > 0" if op == "<=>" else guard

    def _dense_filter_clause(self, op, where, filter_params):
        if op != "<=>" or not where:
            return super()._dense_filter_clause(op, where, filter_params)
        # SQL AND does not guarantee evaluation order. Keep the scalar predicate
        # visible to indexes, but fence the TOAST-reading norm behind CASE.
        return (
            f'({where}) AND "vector" IS NOT NULL AND '
            f"CASE WHEN ({where}) THEN vector_norm(vector) > 0 ELSE FALSE END",
            [*filter_params, *filter_params],
        )

    def _dense_candidate_query(self, index_name, where, filter_params, vector_text, op, budget):
        if op != "<=>":
            return super()._dense_candidate_query(
                index_name, where, filter_params, vector_text, op, budget
            )
        # PostgreSQL sorts NaN after finite distances in ascending order. Cosine
        # zero vectors therefore cannot displace any eligible top-budget row.
        # Filter after LIMIT to avoid norm/TOAST reads on scalar-rejected rows
        # and a second vector read on scalar exact plans. HNSW itself omits zeros.
        condition = f"({where}) AND " if where else ""
        # PostgreSQL 16 cannot match a second sort key to the HNSW ordering.
        # Keep candidate recall distance-only for ANN; final ranking sorts ties.
        order = "_ov_distance"
        if self._indexes[index_name]["_pg_index_type"] == "flat":
            order += ", _ov_candidate_id"
        return (
            'SELECT _ov_candidate_id FROM (SELECT "id" AS _ov_candidate_id, '
            f'"vector" {op} %s::vector AS _ov_distance '
            f"FROM public.{_quote_identifier(self._name)} "
            f'WHERE {condition}"vector" IS NOT NULL '
            f"ORDER BY {order} LIMIT %s) _ov_native_candidates "
            "WHERE _ov_distance <> 'NaN'::double precision",
            [vector_text, *filter_params, budget],
        )

    @read_operation
    def search_by_vector(
        self,
        index_name,
        dense_vector=None,
        limit=10,
        offset=0,
        filters=None,
        sparse_vector=None,
        output_fields=None,
        advance=None,
        return_detail_info=False,
    ):
        if dense_vector and limit and not self.has_index(index_name):
            raise FailedPreconditionError(f"pgvector index {index_name!r} is missing or invalid")
        if sparse_vector or advance is not None:
            return super().search_by_vector(
                index_name,
                dense_vector,
                limit,
                offset,
                filters,
                sparse_vector,
                output_fields,
                advance,
                return_detail_info,
            )
        _validate_search_parameters(limit, offset, output_fields)
        self._validate_ranked_filters(filters)
        if dense_vector is None or dense_vector == [] or limit == 0:
            return SearchResult(data=[])
        metric, sql, params = self._dense_search_sql(
            index_name, dense_vector, limit, offset, filters, output_fields
        )
        columns, rows = self._query_rows(sql, params, index_name)
        return self._dense_result(index_name, metric, columns, rows)

    def _dense_search_sql(
        self, index_name, dense_vector, limit, offset, filters, output_fields, *, projection=None
    ):
        vector = _validate_vector(dense_vector, self._dim)
        metric, op = self._resolve_distance_and_op(index_name)
        if projection is None:
            projection = self._select_output_columns(output_fields)
        vector_text = str(vector)
        if self._uses_enhanced_search(index_name):
            ctes, params = self._dense_candidate_ctes(
                index_name, vector_text, limit + offset, filters
            )
            return (
                metric,
                self._candidate_query_sql(
                    ctes,
                    f"SELECT {projection}, "
                    f"vector {op} %s::vector AS _ov_distance "
                    f"FROM {_quote_identifier(self._name)} "
                    "WHERE id IN (SELECT _ov_candidate_id FROM dense_candidates) "
                    f'ORDER BY vector {op} %s::vector, id COLLATE "C" LIMIT %s OFFSET %s',
                ),
                [*params, vector_text, vector_text, limit, offset],
            )
        else:
            where, params = _build_where_clause(
                self._normalize_filter_date_times(filters), self._array_fields
            )
            condition = f"({where}) AND " if where else ""
            return (
                metric,
                f"SELECT {projection}, "
                f"vector {op} %s::vector AS _ov_distance "
                f"FROM {_quote_identifier(self._name)} "
                f'WHERE {condition}"vector" IS NOT NULL '
                f"ORDER BY vector {op} %s::vector, id LIMIT %s OFFSET %s",
                [vector_text, *params, vector_text, limit, offset],
            )

    def _dense_result(self, index_name, metric, columns, rows):
        if self._uses_enhanced_search(index_name):
            columns, rows = self._consume_candidate_rows(columns, rows, index_name)
        items = []
        for row in rows:
            # NaN zero-vector distances sort last, so removing them after native
            # pagination cannot drop an otherwise eligible result at this offset.
            if metric == "cosine" and math.isnan(float(row[-1])):
                continue
            record = self._row_to_dict(row[:-1], columns[:-1])
            items.append(
                SearchItemResult(
                    id=record.pop("id"),
                    fields=record,
                    score=_distance_to_similarity(metric, row[-1]),
                )
            )
        return SearchResult(data=items)


class PgvectorCollectionAdapter(OpenGaussCollectionAdapter):
    """pgvector backend using PostgreSQL MVCC and pooled transactions."""

    _filtered_knn_schema: str | None

    mode = "pgvector"
    USE_CONTENT_FIELD = True
    _STRING_FIELD_BYTE_LIMIT = None
    _TEXT_FIELD_BYTE_LIMIT = None

    def __init__(
        self,
        collection_name,
        config: PgvectorConfig,
        index_name="default",
        distance_metric="cosine",
        *,
        defer_open=False,
    ):
        CollectionAdapter.__init__(self, _validate_identifier(collection_name), index_name)
        self._config = config
        self._distance_metric = distance_metric
        self._distributed = False
        self._shard_count = 0
        self._index_type = config.index_type
        self._build_params = {"m": config.m, "ef_construction": config.ef_construction}
        self._search_params = {"ef_search": config.ef_search}
        self._maintenance_work_mem_mb = 64
        self._parallel_workers = 0
        self._retrieval_config = {"candidate_limit": config.candidate_limit}
        self._sparse_weight = 0.0
        self._async_read_cache_lock = threading.Lock()
        self._async_read_cache_generation = 0
        self._connect(defer_open=defer_open)

    def make_async_reader(self):
        from .pgvector_async import AsyncDenseReader

        return AsyncDenseReader(self, self._async_connection_kwargs)

    async def async_upsert(self, data):
        from sqlalchemy.util.concurrency import greenlet_spawn

        async def write():
            count = 1 if isinstance(data, dict) else len(data)
            if count == 1:
                return await greenlet_spawn(self.upsert, data)
            collection = await greenlet_spawn(self.get_collection)
            batches = self._normalized_upsert_batches(data)

            def prepare():
                batch = next(batches)
                return batch, collection.prepare_upsert_data(batch)

            ids = []
            while len(ids) < count:
                batch, encoded = await asyncio.to_thread(prepare)
                try:
                    await greenlet_spawn(collection.upsert_prepared_data, encoded, {})
                except _WriteSchemaChanged:
                    encoded = await asyncio.to_thread(collection.prepare_upsert_data, batch)
                    await greenlet_spawn(collection.upsert_prepared_data, encoded, {})
                ids.extend(row["id"] for row in batch)
            return ids

        return await self._conn.run_on_runtime(write)

    def prepare_upsert(self, data):
        # 保存规范化后的输入；编码结果可能已丢弃当时还不存在的列。
        record = deepcopy(self._normalize_record_for_write(data))
        return self.get_collection().prepare_upsert_data([record]), record

    def upsert_prepared(self, prepared, acl_fields):
        encoded, record = prepared
        try:
            return super().upsert_prepared(encoded, acl_fields)
        except _WriteSchemaChanged:
            refreshed = encoded.collection.prepare_upsert_data([record])
            return super().upsert_prepared(refreshed, acl_fields)

    async def async_get(self, ids, *, output_fields=None):
        if not ids:
            return []

        async def fetch():
            raw = getattr(self, "_loaded_raw", None)
            if self._collection is None or raw is None or raw._replaced:
                from sqlalchemy.util.concurrency import greenlet_spawn

                await greenlet_spawn(self.get_collection)
                raw = self._loaded_raw
            pool = await self._conn.async_read_pool()
            connection = await pool.getconn()
            try:
                return raw, await self._native_get(
                    raw, connection, ids, output_fields=output_fields
                )
            finally:
                await pool.putconn(connection)

        raw, batches = await self._conn.run_on_runtime(fetch)

        def decode():
            records = []
            for columns, rows in batches:
                for row in rows:
                    record = raw._row_to_dict(row, columns)
                    record["id"] = record.pop("id", None)
                    records.append(self._normalize_record_for_read(record))
            return records

        return await asyncio.to_thread(decode) if len(ids) > 1 else decode()

    async def _native_get(self, raw, connection, ids, *, output_fields=None):
        if output_fields is None:
            select_columns = "*"
        elif len(output_fields) == 0:
            select_columns = _quote_identifier("id")
        else:
            physical_columns = set()
            if "content" in output_fields:
                async with connection.cursor() as cursor:
                    await cursor.execute(*raw._all_columns_query())
                    physical_columns = {row[0] for row in await cursor.fetchall()}
            select_columns = raw._select_output_columns(
                output_fields, physical_columns=physical_columns
            )

        batch_size = self._DATA_BATCH_SIZE or len(ids)
        batches = []
        for start in range(0, len(ids), batch_size):
            str_keys = [str(key) for key in ids[start : start + batch_size]]
            placeholders = ", ".join(["%s"] * len(str_keys))
            sql = f'SELECT {select_columns} FROM "{raw._name}" WHERE id IN ({placeholders})'
            async with connection.cursor() as cursor:
                await cursor.execute(sql, str_keys)
                batches.append(
                    (
                        [description.name for description in cursor.description],
                        await cursor.fetchall(),
                    )
                )

        return batches

    async def aclose(self):
        # The collection holds metadata; only the adapter owns pool leases.
        CollectionAdapter.close(self)
        if self._conn is not None:
            await self._conn.runtime.run(self._conn.aclose)

    def _connect(self, *, defer_open=False):
        if PGVECTOR_SPLIT_CONNECTION_FIELDS & self._config.model_fields_set:
            connection_kwargs = {
                "host": self._config.host,
                "port": self._config.port,
                "user": self._config.user,
                "password": self._config.password,
                "dbname": self._config.db_name,
                "sslmode": self._config.sslmode,
            }
        else:
            dsn = os.environ.get(self._config.dsn_env)
            if not dsn:
                raise ValueError(f"Set PostgreSQL DSN environment variable {self._config.dsn_env}")
            connection_kwargs = {"dsn": dsn}
        from .pgvector_async import _dense_runtime

        try:
            from .pgvector_operations import AsyncOperations, OperationLock
        except ImportError as error:
            raise ImportError(
                'Install the PostgreSQL driver: pip install "openviking[pgvector]"'
            ) from error

        self._async_connection_kwargs = connection_kwargs
        self._filtered_knn_schema = None
        self._load_lock = OperationLock(_dense_runtime)
        self._conn = AsyncOperations(
            _dense_runtime, connection_kwargs, self._config, self._initialize_catalog
        )
        if not defer_open:
            from openviking_cli.utils.async_utils import run_async

            run_async(_dense_runtime.run(self._conn.open))

    def _initialize_catalog(self):
        cursor = self._conn.cursor()
        try:
            cursor.execute("SELECT extversion FROM pg_extension WHERE extname = 'vector'")
            version = cursor.fetchone()
            if version is None:
                raise RuntimeError("Install pgvector and CREATE EXTENSION vector in this database")
            release = re.match(r"^(\d+)\.(\d+)\.(\d+)", version[0])
            if not release or tuple(map(int, release.groups())) < (0, 8, 0):
                raise RuntimeError("OpenViking requires pgvector >= 0.8.0")
            if self._config.search_implementation == "enhanced":
                self._filtered_knn_schema = self._discover_filtered_knn(cursor)
            cursor.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
                ("openviking.pgvector.catalog",),
            )
            _ensure_meta_table(self._conn)
        finally:
            cursor.close()

    def _discover_filtered_knn(self, cursor):
        # Exact signatures and extension dependency certify a capability, not
        # merely a same-named user function in search_path.
        cursor.execute("""
            SELECT n.nspname,
                   has_schema_privilege(n.oid, 'USAGE'),
                   has_function_privilege(p.oid, 'EXECUTE'),
                   has_function_privilege(v.oid, 'EXECUTE')
            FROM pg_extension e
            JOIN pg_namespace n ON n.oid = e.extnamespace
            JOIN pg_proc p ON p.pronamespace = n.oid
            JOIN pg_proc v ON v.pronamespace = n.oid
            JOIN pg_depend pd ON pd.classid = 'pg_proc'::regclass
                 AND pd.objid = p.oid AND pd.refclassid = 'pg_extension'::regclass
                 AND pd.refobjid = e.oid AND pd.deptype = 'e'
            JOIN pg_depend vd ON vd.classid = 'pg_proc'::regclass
                 AND vd.objid = v.oid AND vd.refclassid = 'pg_extension'::regclass
                 AND vd.refobjid = e.oid AND vd.deptype = 'e'
            WHERE e.extname = 'vector'
              AND current_setting('server_version_num')::integer / 10000 = 17
              AND p.proname = 'ov_filtered_knn'
              AND p.proargtypes = ARRAY[
                  'regclass'::regtype::oid, 'vector'::regtype::oid,
                  'jsonb'::regtype::oid, 'integer'::regtype::oid,
                  'jsonb'::regtype::oid]::oidvector
              AND p.prorettype = 'jsonb'::regtype
              AND p.provolatile = 's' AND NOT p.prosecdef
              AND p.proparallel = 'u' AND NOT p.proleakproof
              AND v.proname = 'ov_filtered_knn_version' AND v.pronargs = 0
              AND v.prorettype = 'integer'::regtype AND NOT v.prosecdef
              AND v.provolatile IN ('s', 'i')
        """)
        row = cursor.fetchone()
        if row:
            if not all(row[1:]):
                raise FailedPreconditionError("filtered_knn function/schema permissions missing")
            cursor.execute(f"SELECT {_quote_identifier(row[0])}.ov_filtered_knn_version()")
            if cursor.fetchone()[0] == 1:
                return row[0]
        raise FailedPreconditionError(
            "pgvector search_implementation='enhanced' envelope v1 capability is unavailable"
        )

    @classmethod
    def from_config(cls, config, *, defer_open=False):
        if config.pgvector is None:
            raise ValueError("pgvector configuration is required")
        adapter = cls(
            config.name or "context",
            config.pgvector,
            config.index_name or "default",
            config.distance_metric,
            defer_open=defer_open,
        )
        adapter._sparse_weight = config.sparse_weight
        return adapter

    def _validate_collection_meta(self, meta, table_exists):
        if not table_exists:
            raise RuntimeError("pgvector collection metadata exists but table is missing")
        if meta["_distance"] != self._distance_metric:
            raise ValueError("pgvector collection distance differs from configured distance")
        if self._dimension and meta["_dim"] != self._dimension:
            raise ValueError("pgvector collection dimension differs from configured dimension")
        if meta.get("_backend") != "pgvector":
            raise ValueError("Collection metadata belongs to a different backend")

    def _validate_index_meta(self, index):
        if not index:
            raise RuntimeError(f"pgvector configured index {self._index_name!r} is missing")
        if index["_pg_index_type"] != self._index_type:
            raise ValueError("pgvector index_type differs from the persisted index")
        if index["_distance"] != self._distance_metric:
            raise ValueError("pgvector index distance differs from configured distance")
        if self._index_type == "hnsw" and index["build_params"] != self._build_params:
            raise ValueError("pgvector build parameters differ; rebuild the index first")

    def _load_existing_collection_if_needed(self, *, require_index=True):
        with self._load_lock:
            if self._collection is not None:
                if not self._loaded_raw._replaced:
                    return
                self._collection = None
            meta = _load_collection_meta(self._conn, self._collection_name)
            if meta is None:
                return
            self._validate_collection_meta(meta, self._table_exists(self._collection_name))
            wrapped = self._wrap_collection(meta)
            if not require_index:
                # Deleting a collection must not require a usable ANN index.
                self._collection = wrapped
                return
            index = wrapped.get_index_meta_data(self._index_name)
            self._validate_index_meta(index)
            self._collection = wrapped

    def async_read_cache_generation(self) -> int:
        with self._async_read_cache_lock:
            return self._async_read_cache_generation

    def _invalidate_async_read_cache(self) -> None:
        # Readers hold validated SQL builders, not open transactions. Bumping the
        # generation makes the next query reload the catalog; a query already in
        # flight may still finish against the dropped table.
        with self._async_read_cache_lock:
            self._async_read_cache_generation += 1

    def drop_collection(self) -> bool:
        with self._load_lock:
            self._load_existing_collection_if_needed(require_index=False)
            dropped = super().drop_collection()
        if dropped:
            self._invalidate_async_read_cache()
        return dropped

    def create_collection(self, name, schema, *, distance, sparse_weight, index_name):
        # Session lock survives the catalog helper commits. Keeping this cursor
        # open pins the pool connection until initialization and unlock finish.
        _validate_identifier(name)
        if distance != self._distance_metric:
            raise ValueError("pgvector collection distance differs from configured distance")
        cursor = self._conn.cursor()
        locked = False
        try:
            if (
                self._config.search_implementation == "enhanced"
                and self._index_type == "hnsw"
                and distance == "cosine"
            ):
                # New collections also fail before any business-table DDL.
                _require_stored_nonzero_capability(cursor, self._filtered_knn_schema)
            cursor.execute(
                "SELECT pg_advisory_lock(hashtextextended(%s, 0))",
                ("openviking.pgvector.collection." + name,),
            )
            locked = True
            return super().create_collection(
                name,
                schema,
                distance=distance,
                sparse_weight=sparse_weight,
                index_name=index_name,
            )
        finally:
            try:
                self._conn.rollback()
                if locked:
                    cursor.execute(
                        "SELECT pg_advisory_unlock(hashtextextended(%s, 0))",
                        ("openviking.pgvector.collection." + name,),
                    )
                    self._conn.commit()
            finally:
                cursor.close()

    def _configure_pgvector_retrieval(self, raw):
        self._configure_retrieval(raw)
        raw._search_implementation = self._config.search_implementation
        raw._filtered_knn_schema = self._filtered_knn_schema
        raw._filtered_knn_options = self._config.filtered_knn_options

    def _wrap_collection(self, meta):
        raw = PgvectorCollection(
            self._conn, self._collection_name, meta, meta["_dim"], self._distance_metric
        )
        self._configure_pgvector_retrieval(raw)
        # Search settings can change without rebuilding the physical index.
        if self._index_name in raw._indexes:
            raw._indexes[self._index_name]["search_params"] = dict(self._search_params)
        self._loaded_raw = raw
        return Collection(raw)

    def _create_backend_collection(self, meta):
        meta = dict(meta)
        dim = next(
            (
                f.get("Dim") or f.get("Dimension") or f.get("dimension") or 0
                for f in meta["Fields"]
                if f["FieldType"] == "vector"
            ),
            0,
        )
        if not 1 <= dim <= 16000:
            raise ValueError("pgvector vector dimension must be between 1 and 16000")
        if self._index_type == "hnsw" and dim > 2000:
            raise ValueError("pgvector HNSW supports at most 2000 vector dimensions; use flat")
        # PostgreSQL has no DataVec bm25 AM. Keep content for read/migration;
        # OpenViking grep uses its existing filesystem fallback for this backend.
        meta.pop("FullText", None)
        meta.update(_dim=dim, _distance=self._distance_metric, _backend="pgvector")
        self._initializing_collection = None
        table_created = False

        def mark_created():
            nonlocal table_created
            table_created = True

        try:
            _create_collection_table(
                self._conn,
                self._collection_name,
                meta,
                dim,
                on_table_created=mark_created,
            )
            meta = _save_collection_meta(self._conn, self._collection_name, meta)
            wrapped = self._wrap_collection(meta)
            self._initializing_collection = wrapped
            return wrapped
        except Exception:
            if table_created:
                try:
                    self._execute_cleanup()
                except Exception as _log_error:
                    logger.info(
                        "pgvector_adapter: failed to clean up partially created collection %s error_type=%s",
                        short_hash(str(self._collection_name)),
                        type(_log_error).__name__,
                    )
            raise

    def _execute_cleanup(self):
        cursor = self._conn.cursor()
        try:
            cursor.execute(f"DROP TABLE {_quote_identifier(self._collection_name)}")
            cursor.execute(
                f"DELETE FROM {_quote_identifier(_META_TABLE)} WHERE table_name = %s",
                (self._collection_name,),
            )
            self._conn.commit()
        except Exception:
            self._conn.rollback()
            raise
        finally:
            cursor.close()
