import json
import threading
from unittest.mock import Mock, patch

import pytest
from pydantic import ValidationError

from openviking.storage.expr import And, Eq, Or
from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb_adapters.opengauss.catalog import (
    _is_table_already_distributed,
    _load_collection_meta,
    _probe_distributed_workers,
)
from openviking.storage.vectordb_adapters.opengauss.collection import OpenGaussCollection
from openviking.storage.vectordb_adapters.opengauss.connection import _PooledConnectionProxy
from openviking.storage.vectordb_adapters.opengauss.sql import (
    _bounded_identifier,
    _build_where_clause,
    _coerce_sparse_vector,
    _coerce_vector,
    _index_meta_table_name,
    _is_undefined_table_error,
    _validate_identifier,
    _validate_vector,
)
from openviking.storage.vectordb_adapters.opengauss_adapter import (
    OpenGaussCollectionAdapter,
    _save_collection_meta,
)
from openviking_cli.exceptions import FailedPreconditionError, ResourceExhaustedError
from openviking_cli.utils.config.vectordb_config import (
    OpenGaussConfig,
    VectorDBBackendConfig,
    resolve_opengauss_index_spec,
)

INDEX_CASES = [
    ("hnsw", {"m": 16, "ef_construction": 64}, {"ef_search": 100}, "hnsw"),
    ("hnsw-pq", {"pq_m": 8, "pq_ksub": 256}, {}, "hnsw"),
    (
        "hnsw-rabitq",
        {"rabitq_refine_type": "FP32", "rabitq_fht": True},
        {"rbq_query_bits": 8, "rbq_refinek": 20},
        "hnsw",
    ),
    ("ivfflat", {"lists": 100}, {"probes": 10}, "ivfflat"),
    (
        "ivf-pq",
        {"lists": 100, "pq_m": 8, "pq_ksub": 256, "by_residual": True},
        {"probes": 10, "ivfpq_kreorder": 100},
        "ivfflat",
    ),
    (
        "ivf-rabitq",
        {"lists": 100, "rabitq_refine_type": "SQ8"},
        {"probes": 10, "rbq_query_bits": 8},
        "ivfflat",
    ),
    ("diskann", {"index_size": 50}, {"probes": 256}, "diskann"),
]


@pytest.fixture
def prepared_collection():
    coll = OpenGaussCollection.__new__(OpenGaussCollection)
    coll._name, coll._dim, coll._distributed = "context", 2, False
    coll._date_time_fields, coll._meta = set(), {}
    coll._lock, coll._conn = threading.RLock(), Mock()
    coll._conn.cursor.return_value.rowcount = 1
    coll._get_all_columns = Mock(side_effect=AssertionError("redundant catalog query"))
    coll._get_column_types = Mock(
        return_value={
            "id": "varchar",
            "vector": "USER-DEFINED",
            "acl_mode": "varchar",
            "acl_direct_grants": "jsonb",
            "tags": "jsonb",
        }
    )
    coll._materialize_pending_indexes = Mock()
    return coll


def test_prepared_upsert_owns_values_and_uses_one_catalog_query(prepared_collection):
    coll = prepared_collection
    data = {"id": "record", "vector": [1, 0], "tags": ["测试"]}
    prepared = coll.prepare_upsert_data([data])
    coll._get_column_types.assert_called_once()
    coll._conn.cursor.assert_not_called()
    data["vector"][0] = 99
    data["tags"].append("later")
    coll._get_column_types.side_effect = AssertionError("catalog query during commit")
    coll.upsert_prepared_data(
        prepared,
        {"acl_mode": "restricted", "acl_direct_grants": ["new"]},
    )
    sql, values = coll._conn.cursor.return_value.execute.call_args.args
    assert 'UPDATE "context"' in sql and '"acl_direct_grants" = %s::jsonb' in sql
    assert values == ['["测试"]', "[1.0,0.0]", "restricted", '["new"]', "record"]
    coll._conn.commit.assert_called_once()
    coll._conn.cursor.return_value.close.assert_called_once()


@pytest.mark.parametrize("case", ["identity", "schema", "rollback", "dimension", "unknown"])
def test_prepared_upsert_rejects_invalid_or_stale_writes(prepared_collection, case):
    coll = prepared_collection
    if case in {"dimension", "unknown"}:
        data = {"id": "record", **({"vector": [1]} if case == "dimension" else {"oops": 1})}
        with pytest.raises(ValueError):
            coll.prepare_upsert_data([data])
    else:
        prepared = coll.prepare_upsert_data([{"id": "record", "vector": [1, 0]}])
        if case == "rollback":
            coll._conn.cursor.return_value.execute.side_effect = RuntimeError("column dropped")
            with pytest.raises(RuntimeError, match="column dropped"):
                coll.upsert_prepared_data(prepared)
            coll._conn.rollback.assert_called_once()
            coll._conn.commit.assert_not_called()
            coll._conn.cursor.return_value.close.assert_called_once()
            return
        target = OpenGaussCollection.__new__(OpenGaussCollection) if case == "identity" else coll
        with pytest.raises(ValueError, match="different collection|unknown fields"):
            target.upsert_prepared_data(
                prepared,
                {"acl_inherited_grants": ["new"]} if case == "schema" else None,
            )
    coll._conn.cursor.assert_not_called()


@pytest.mark.parametrize("field", ["id", "account_id", "vector", "uri"])
def test_prepared_acl_overlay_cannot_replace_payload(field):
    adapter = OpenGaussCollectionAdapter.__new__(OpenGaussCollectionAdapter)
    adapter.get_collection = Mock()
    with pytest.raises(ValueError, match="only overlay ACL"):
        adapter.upsert_prepared(Mock(), {field: "replacement"})
    adapter.get_collection.assert_not_called()


@pytest.mark.parametrize(
    ("index_type", "build_params", "search_params", "access_method"), INDEX_CASES
)
def test_complete_index_matrix_generates_official_access_methods(
    index_type, build_params, search_params, access_method
):
    config = VectorDBBackendConfig(
        backend="opengauss",
        dimension=512,
        opengauss=OpenGaussConfig(
            index_type=index_type,
            build_params=build_params,
            search_params=search_params,
        ),
    )
    assert resolve_opengauss_index_spec(config.opengauss.index_type)[0] == access_method

    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._distance = "cosine"
    collection._distributed = False
    collection._indexes = {}
    collection._pending_indexes = {}
    index_meta = collection._normalized_index_meta(
        "default",
        {
            "VectorIndex": {"IndexType": index_type, "Distance": "cosine"},
            "build_params": config.opengauss.build_params,
            "search_params": config.opengauss.search_params,
        },
    )
    sql = collection._create_index_sql(index_meta)
    assert f"USING {access_method}" in sql
    assert "CREATE INDEX IF NOT EXISTS" not in sql
    if index_type.endswith("-pq"):
        assert "enable_pq = on" in sql
    if index_type.endswith("-rabitq"):
        assert "enable_rabitq = on" in sql

    collection._indexes["default"] = index_meta
    statements = collection._search_param_statements("default")
    assert all(statement.startswith("SET LOCAL ") for statement in statements)


def test_search_param_statements_propagate_to_dn_workers_in_distributed_mode():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._distance = "cosine"
    collection._distributed = False
    collection._indexes = {}
    collection._pending_indexes = {}
    index_meta = collection._normalized_index_meta(
        "default",
        {
            "VectorIndex": {"IndexType": "hnsw", "Distance": "cosine"},
            "search_params": {"ef_search": 100},
        },
    )
    collection._indexes["default"] = index_meta

    standalone_statements = collection._search_param_statements("default")
    assert standalone_statements == ["SET LOCAL hnsw_ef_search = 100"]

    # spq defaults to propagate_set_commands='none'; without propagation the
    # search parameters would never reach the DN shard scans.
    collection._distributed = True
    distributed_statements = collection._search_param_statements("default")
    assert distributed_statements == [
        "SET LOCAL spq.propagate_set_commands = 'local'",
        "SET LOCAL hnsw_ef_search = 100",
    ]


def test_runtime_create_index_rejects_diskann_pq():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._distance = "cosine"
    collection._distributed = False
    collection._dim = 8

    with pytest.raises(ValueError, match="Invalid openGauss index_type"):
        collection.create_index(
            "default",
            {
                "VectorIndex": {
                    "IndexType": "diskann-pq",
                    "Distance": "cosine",
                },
                "build_params": {"index_size": 50, "pq_m": 8},
            },
        )

    with pytest.raises(ValueError, match="[Dd]iskann|DiskANN"):
        collection.create_index(
            "default",
            {
                "VectorIndex": {
                    "IndexType": "diskann",
                    "Distance": "cosine",
                },
                "build_params": {"index_size": 50, "enable_pq": True, "pq_m": 8},
            },
        )


def test_config_rejects_unknown_and_incompatible_parameters():
    with pytest.raises(ValidationError, match="Unsupported openGauss"):
        OpenGaussConfig(index_type="hnsw", build_params={"lists": 100})
    with pytest.raises(ValidationError, match="cannot be enabled together"):
        OpenGaussConfig(
            index_type="hnsw",
            build_params={"enable_pq": True, "enable_rabitq": True},
        )
    config = VectorDBBackendConfig(
        backend="opengauss",
        dimension=513,
        opengauss=OpenGaussConfig(index_type="hnsw-pq", build_params={"pq_m": 8}),
    )
    assert config.dimension == 513  # DataVec validates PQ divisibility when building the index.


def test_identifiers_and_vectors_are_strictly_validated():
    assert _validate_identifier("context_01") == "context_01"
    with pytest.raises(ValueError, match="Invalid"):
        _validate_identifier('context"; DROP TABLE context; --')
    assert _validate_vector([1, 2.5, 3], 3) == [1.0, 2.5, 3.0]
    with pytest.raises(ValueError, match="dimension mismatch"):
        _validate_vector([1, 2], 3)
    with pytest.raises(ValueError, match="finite"):
        _validate_vector([1, float("nan"), 3], 3)


def test_training_index_metadata_is_persisted_as_pending_before_data_exists():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._dim = 8
    collection._distance = "cosine"
    collection._field_names = {"id", "vector"}
    collection._indexes = {}
    collection._pending_indexes = {}
    collection._persist_index_meta_and_scalar_indexes = Mock()
    collection._table_has_rows = Mock(return_value=False)
    collection._physical_index_definition = Mock(return_value=None)
    collection._execute = Mock()

    result = collection.create_index(
        "default",
        {
            "VectorIndex": {"IndexType": "ivf-pq", "Distance": "cosine"},
            "build_params": {"lists": 10, "pq_m": 8},
        },
    )

    assert result.get_name() == "default"
    assert "default" in collection._pending_indexes
    assert "default" not in collection._indexes
    pending_meta = collection._pending_indexes["default"]
    assert pending_meta["_state"] == "pending"
    collection._persist_index_meta_and_scalar_indexes.assert_called_once_with(
        "default", pending_meta
    )
    collection._execute.assert_not_called()


def test_pending_index_drops_conflicting_physical_definition():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._dim = 8
    collection._distance = "l2"
    collection._field_names = {"id", "vector"}
    collection._indexes = {"default": {"stale": True}}
    collection._pending_indexes = {}
    collection._persist_index_meta_and_scalar_indexes = Mock()
    collection._table_has_rows = Mock(return_value=False)
    collection._physical_index_definition = Mock(
        return_value="CREATE INDEX idx_context_default_vec ON context "
        "USING ivfflat (vector vector_cosine_ops) WITH (lists=10)"
    )
    collection._execute = Mock()

    collection.create_index(
        "default",
        {
            "VectorIndex": {"IndexType": "ivf-pq", "Distance": "l2"},
            "build_params": {"lists": 10, "pq_m": 8},
        },
    )

    collection._execute.assert_called_once()
    assert "DROP INDEX" in collection._execute.call_args.args[0]
    assert "default" in collection._pending_indexes
    assert "default" not in collection._indexes
    collection._persist_index_meta_and_scalar_indexes.assert_called_once()


def test_catalog_verification_failure_never_saves_metadata():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._indexes = {}
    collection._physical_index_definition = Mock(side_effect=[None, None])
    collection._execute = Mock()
    collection._lock = threading.RLock()
    collection._cursor = Mock(return_value=Mock())
    collection._conn = Mock()
    meta = collection._normalized_index_meta(
        "default",
        {"VectorIndex": {"IndexType": "hnsw", "Distance": "cosine"}},
    )
    collection._pending_indexes = {"default": meta}

    with patch.object(collection, "_persist_index_meta_and_scalar_indexes") as persist:
        with pytest.raises(RuntimeError, match="catalog verification failed"):
            collection._materialize_index("default", meta)
        persist.assert_not_called()
    assert "default" not in collection._indexes
    assert collection._pending_indexes == {"default": meta}


def test_materialized_index_is_not_published_before_metadata_persists():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._distance = "cosine"
    collection._distributed = False
    collection._maintenance_work_mem_mb = 64
    collection._indexes = {}
    collection._pending_indexes = {"default": {"_state": "pending"}}
    collection._lock = threading.RLock()
    collection._physical_index_definition = Mock(
        return_value=(
            "CREATE INDEX idx_context_default_vec ON context "
            "USING hnsw (vector vector_cosine_ops) "
            "WITH (m=16, ef_construction=64)"
        )
    )
    collection._apply_parallel_workers = Mock()
    collection._persist_index_meta_and_scalar_indexes = Mock(
        side_effect=RuntimeError("metadata failed")
    )
    meta = collection._normalized_index_meta(
        "default",
        {"VectorIndex": {"IndexType": "hnsw", "Distance": "cosine"}},
    )

    with pytest.raises(RuntimeError, match="metadata failed"):
        collection._materialize_index("default", meta)

    assert "default" not in collection._indexes
    assert "default" in collection._pending_indexes
    collection._persist_index_meta_and_scalar_indexes.assert_called_once_with("default", meta)


def test_pending_index_search_returns_empty_for_empty_collection():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._pending_indexes = {"default": {}}
    collection._bulk_ingest_depth = 0
    collection._materialize_index = Mock()
    collection._table_has_rows = Mock(return_value=False)
    collection.has_index = Mock(return_value=False)
    collection._dim = 1
    collection._field_names = {"id", "vector"}
    collection._array_fields = set()
    collection._date_time_fields = set()

    result = collection.search_by_vector("default", dense_vector=[1.0])

    assert result.data == []
    collection._materialize_index.assert_not_called()
    collection.has_index.assert_not_called()


def test_index_materialization_sets_transaction_local_build_memory():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._distance = "cosine"
    collection._distributed = False
    collection._maintenance_work_mem_mb = 128
    collection._indexes = {}
    collection._pending_indexes = {}
    collection._lock = threading.RLock()
    collection._physical_index_definition = Mock(
        side_effect=[
            None,
            "CREATE INDEX idx_context_default_vec ON context "
            "USING ivfflat (vector vector_cosine_ops) WITH (lists=1)",
        ]
    )
    collection._persist_index_meta_and_scalar_indexes = Mock()
    cursor = Mock()
    collection._cursor = Mock(return_value=cursor)
    collection._conn = Mock()
    meta = collection._normalized_index_meta(
        "default",
        {
            "VectorIndex": {"IndexType": "ivfflat", "Distance": "cosine"},
            "build_params": {"lists": 1},
        },
    )

    collection._materialize_index("default", meta)

    assert cursor.execute.call_args_list[0].args[0] == (
        'ALTER TABLE "context" RESET (parallel_workers)'
    )
    assert cursor.execute.call_args_list[1].args == ("SET LOCAL maintenance_work_mem = '128MB'",)
    create_index_sql = cursor.execute.call_args_list[2].args[0]
    assert create_index_sql.startswith("CREATE INDEX")
    assert '"idx_context_default_vec"' in create_index_sql
    assert collection._conn.commit.call_count == 2
    collection._conn.rollback.assert_not_called()
    assert cursor.close.call_count == 2
    collection._persist_index_meta_and_scalar_indexes.assert_called_once_with("default", meta)


def _adapter_without_connect(**overrides) -> OpenGaussCollectionAdapter:
    kwargs = {
        "collection_name": "context",
        "host": "127.0.0.1",
        "port": 5432,
        "user": "gaussdb",
        "password": "",
        "db_name": "openviking",
        "index_type": "hnsw",
        "distance_metric": "cosine",
    }
    kwargs.update(overrides)
    adapter_args = {key: kwargs.pop(key) for key in ("collection_name", "distance_metric")}
    if "index_name" in kwargs:
        adapter_args["index_name"] = kwargs.pop("index_name")
    if "distributed" in kwargs:
        kwargs["mode"] = "distributed" if kwargs.pop("distributed") else "standalone"
    with patch.object(OpenGaussCollectionAdapter, "_connect", return_value=None):
        return OpenGaussCollectionAdapter(**adapter_args, config=OpenGaussConfig(**kwargs))


def test_create_collection_rejects_unsafe_name_before_backend_ddl():
    adapter = _adapter_without_connect()
    adapter._create_backend_collection = Mock()
    with patch.object(adapter, "collection_exists", return_value=False):
        with pytest.raises(ValueError, match="Invalid openGauss collection name"):
            adapter.create_collection(
                'evil"; DROP TABLE t; --',
                {"Fields": []},
                distance="cosine",
                sparse_weight=0.0,
                index_name="default",
            )
    adapter._create_backend_collection.assert_not_called()


def test_index_definition_matches_tolerates_omitted_default_with_options():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._distance = "cosine"
    collection._indexes = {}
    collection._pending_indexes = {}
    meta = collection._normalized_index_meta(
        "default",
        {
            "VectorIndex": {"IndexType": "hnsw", "Distance": "cosine"},
            "build_params": {"m": 16, "ef_construction": 64},
        },
    )
    catalog_without_with = (
        "CREATE INDEX idx_context_default_vec ON context USING hnsw (vector vector_cosine_ops)"
    )
    catalog_with_defaults = catalog_without_with + " WITH (m=16, ef_construction=64)"
    catalog_with_conflict = catalog_without_with + " WITH (m=8, ef_construction=64)"
    catalog_wrong_opclass = (
        "CREATE INDEX idx_context_default_vec ON context USING hnsw (vector vector_l2_ops)"
    )

    assert collection._index_definition_matches(meta, catalog_without_with)
    assert collection._index_definition_matches(meta, catalog_with_defaults)
    assert not collection._index_definition_matches(meta, catalog_with_conflict)
    assert not collection._index_definition_matches(meta, catalog_wrong_opclass)

    custom_meta = collection._normalized_index_meta(
        "default",
        {
            "VectorIndex": {"IndexType": "hnsw", "Distance": "cosine"},
            "build_params": {"m": 32, "ef_construction": 128},
        },
    )
    catalog_missing_non_default_m = catalog_without_with + " WITH (ef_construction=128)"
    assert not collection._index_definition_matches(custom_meta, catalog_without_with)
    assert not collection._index_definition_matches(custom_meta, catalog_missing_non_default_m)
    assert collection._index_definition_matches(
        custom_meta,
        catalog_without_with + " WITH (m=32, ef_construction=128)",
    )
    assert collection._index_definition_matches(
        meta,
        catalog_without_with + " WITH (ef_construction=64)",
    )

    pq_meta = collection._normalized_index_meta(
        "default",
        {
            "VectorIndex": {"IndexType": "hnsw-pq", "Distance": "cosine"},
            "build_params": {"m": 16, "ef_construction": 64, "pq_m": 8},
        },
    )
    assert not collection._index_definition_matches(pq_meta, catalog_without_with)
    assert not collection._index_definition_matches(pq_meta, catalog_with_defaults)
    leftover_pq = (
        catalog_without_with + " WITH (m=16, ef_construction=64, enable_pq=on, pq_m=8, pq_ksub=256)"
    )
    leftover_rabitq = (
        catalog_without_with
        + " WITH (m=16, ef_construction=64, enable_rabitq=on, rabitq_refine_type=fp32)"
    )
    assert not collection._index_definition_matches(meta, leftover_pq)
    assert not collection._index_definition_matches(meta, leftover_rabitq)


def test_public_api_empty_or_compiles_to_sql_contradiction():
    adapter = _adapter_without_connect()

    compiled = adapter._compile_filter(Or([]))
    assert compiled == {"op": "or", "conds": []}
    sql, params = _build_where_clause(compiled)
    assert sql == "FALSE"
    assert params == []

    unfiltered = adapter._compile_filter(None)
    assert unfiltered == {}
    assert _build_where_clause(unfiltered) == ("", [])

    nested = adapter._compile_filter(And([Eq("id", "keep"), Or([])]))
    nested_sql, nested_params = _build_where_clause(nested)
    assert "FALSE" in nested_sql
    assert nested_params == ["keep"]


def test_select_projects_unstored_content_as_null():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._field_names = {"id", "uri", "vector", "content", "account_id"}
    collection._get_all_columns = Mock(return_value=["id", "uri", "vector", "account_id"])
    sql = collection._select_output_columns(["id", "uri", "content", "vector", "account_id"])
    assert sql == '"id", "uri", NULL AS "content", "vector", "account_id"'

    collection._field_names = {"id", "uri", "vector"}
    sql = collection._select_output_columns(["id", "uri", "content"])
    assert sql == '"id", "uri", NULL AS "content"'


def test_collection_update_uses_canonical_description_key():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._meta = {"Description": "old"}
    collection._dim = 8
    collection._lock = threading.RLock()
    collection._conn = Mock()
    cursor = collection._conn.cursor.return_value
    cursor.rowcount = 1
    stored = {"Description": "fresh", "_sparse_index": {"candidate_limit": 128}}
    cursor.fetchone.return_value = (json.dumps(stored),)

    def execute(sql, params=None):
        if sql.startswith("UPDATE"):
            stored.clear()
            stored.update(json.loads(params[0]))

    cursor.execute.side_effect = execute
    collection.update(description="new")

    assert collection._meta["Description"] == "new"
    assert "description" not in collection._meta
    persisted_meta = json.loads(cursor.execute.call_args.args[1][0])
    assert persisted_meta["Description"] == "new"
    assert stored == persisted_meta == collection._meta
    assert persisted_meta["_sparse_index"] == {"candidate_limit": 128}
    assert "FOR UPDATE" in cursor.execute.call_args_list[0].args[0]
    collection._conn.commit.assert_called_once_with()
    collection._conn.rollback.assert_not_called()
    cursor.close.assert_called_once_with()


def test_row_to_dict_normalizes_psycopg_vector_payloads():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    record = collection._row_to_dict(
        ("row-1", "[0.25, 0.5, 1]", '{"3": 0.75}'),
        ["id", "vector", "sparse_vector"],
    )
    assert record["id"] == "row-1"
    assert record["vector"] == [0.25, 0.5, 1.0]
    assert record["sparse_vector"] == {"3": 0.75}
    assert _coerce_vector(None) is None
    assert _coerce_vector([1, 2]) == [1.0, 2.0]
    assert _coerce_sparse_vector({"1": 1.0}) == {"1": 1.0}


def test_long_collection_name_fits_physical_sql_identifiers():
    raw_index = f"idx_{'c' * 50}_default_vec"
    assert len(raw_index) > 63

    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "c" * 50
    collection._distance = "cosine"
    collection._indexes = {}
    collection._pending_indexes = {}
    meta = collection._normalized_index_meta(
        "default",
        {"VectorIndex": {"IndexType": "hnsw", "Distance": "cosine"}},
    )
    physical = meta["_pg_index_name"]
    assert len(physical) <= 63
    assert _validate_identifier(physical) == physical
    assert physical == _bounded_identifier(raw_index)
    again = collection._normalized_index_meta(
        "default",
        {"VectorIndex": {"IndexType": "hnsw", "Distance": "cosine"}},
    )
    assert again["_pg_index_name"] == physical

    assert _bounded_identifier("idx_context_default_vec") == "idx_context_default_vec"
    assert _index_meta_table_name("context") == "_ov_index_context"
    long_collection = "n" * 54
    assert len(f"_ov_index_{long_collection}") > 63
    catalog = _index_meta_table_name(long_collection)
    assert len(catalog) <= 63
    assert _validate_identifier(catalog) == catalog


def test_reconnect_prefers_configured_distance_over_persisted_meta():
    adapter = _adapter_without_connect(distance_metric="l2")
    adapter._collection = None
    adapter._conn = Mock()
    adapter._table_exists = Mock(return_value=True)
    loaded = {"_dim": 8, "_distance": "cosine", "Fields": []}
    persisted = {**loaded, "_sparse_index": {"candidate_limit": 128}}
    cursor = adapter._conn.cursor.return_value
    cursor.rowcount = 1
    cursor.fetchone.return_value = (json.dumps(persisted),)

    def execute(sql, params=None):
        if sql.startswith("UPDATE"):
            persisted.clear()
            persisted.update(json.loads(params[0]))

    cursor.execute.side_effect = execute
    og_coll = Mock()
    og_coll._get_all_columns.return_value = ["id", "content", "vector"]

    with (
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter._load_collection_meta",
            return_value=loaded,
        ),
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter._ensure_meta_table",
        ),
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter.OpenGaussCollection",
            return_value=og_coll,
        ) as collection_cls,
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter.Collection",
            side_effect=lambda impl: impl,
        ),
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter._save_collection_meta",
            wraps=_save_collection_meta,
        ) as save_meta,
    ):
        adapter._load_existing_collection_if_needed()

    assert persisted["_distance"] == "l2"
    save_meta.assert_called_once_with(
        adapter._conn, "context", {"_distance": "l2"}, distributed=False
    )
    assert collection_cls.call_args.args[4] == "l2"
    assert collection_cls.call_args.args[2] == persisted
    assert persisted["_sparse_index"] == {"candidate_limit": 128}
    assert loaded["_distance"] == "cosine"
    assert "FOR UPDATE" in cursor.execute.call_args_list[0].args[0]
    adapter._conn.commit.assert_called_once_with()
    adapter._conn.rollback.assert_not_called()
    cursor.close.assert_called_once_with()


def test_reconnect_does_not_rewrite_meta_when_distance_matches():
    adapter = _adapter_without_connect(distance_metric="cosine")
    adapter._collection = None
    adapter._conn = Mock()
    adapter._table_exists = Mock(return_value=True)
    persisted = {"_dim": 8, "_distance": "cosine", "Fields": []}
    og_coll = Mock()
    og_coll._get_all_columns.return_value = ["id", "content", "vector"]

    with (
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter._load_collection_meta",
            return_value=persisted,
        ),
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter.OpenGaussCollection",
            return_value=og_coll,
        ),
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter.Collection",
            side_effect=lambda impl: impl,
        ),
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter._save_collection_meta",
        ) as save_meta,
    ):
        adapter._load_existing_collection_if_needed()

    save_meta.assert_not_called()


# ---------------------------------------------------------------------------
# Backend failures must propagate instead of masquerading as absence
# ---------------------------------------------------------------------------


class _UndefinedTableError(Exception):
    pgcode = "42P01"


class _PermissionDeniedError(Exception):
    pgcode = "42501"


def test_is_undefined_table_error_classification():
    assert _is_undefined_table_error(_UndefinedTableError("boom")) is True
    # A real SQLSTATE wins over any message text.
    assert _is_undefined_table_error(_PermissionDeniedError('relation "t" does not exist')) is False
    # Message text is not reliable enough to classify backend failures.
    assert _is_undefined_table_error(RuntimeError('relation "t" does not exist')) is False
    assert _is_undefined_table_error(RuntimeError("network timeout")) is False


def test_load_collection_meta_propagates_backend_errors():
    conn = Mock()
    cursor = Mock()
    conn.cursor.return_value = cursor

    def execute(sql, params=None):
        if sql.lstrip().startswith("SELECT"):
            raise RuntimeError("connection dropped")

    cursor.execute.side_effect = execute
    with pytest.raises(RuntimeError, match="connection dropped"):
        _load_collection_meta(conn, "context")
    conn.rollback.assert_called_once_with()


def test_load_collection_meta_returns_none_only_without_row():
    conn = Mock()
    cursor = Mock()
    conn.cursor.return_value = cursor
    cursor.fetchone.return_value = None

    assert _load_collection_meta(conn, "context") is None
    conn.rollback.assert_not_called()


def test_table_exists_propagates_backend_errors():
    adapter = _adapter_without_connect()
    conn = Mock()
    cursor = Mock()
    conn.cursor.return_value = cursor
    cursor.execute.side_effect = RuntimeError("permission denied")
    adapter._conn = conn

    with pytest.raises(RuntimeError, match="permission denied"):
        adapter._table_exists("context")
    conn.rollback.assert_called_once_with()


def test_sparse_and_hybrid_queries_rank_scoped_candidates_before_pagination():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._name = "context"
    collection._distributed = False
    collection._distance = "cosine"
    collection._dim = 2
    collection._meta = {}
    collection._field_names = {"id", "uri", "account_id", "vector", "sparse_vector", "updated_at"}
    collection._array_fields = set()
    collection._date_time_fields = {"updated_at"}
    collection._indexes = {"default": {"_distance": "cosine"}}
    collection._pending_indexes = {}
    collection._conn = Mock()
    collection.get_meta_data = Mock()
    collection.validate_sparse_index = Mock(return_value=True)
    collection._apply_search_params_on_cursor = Mock()
    adapter = _adapter_without_connect()
    adapter._collection = Collection(collection)
    scope = Eq("account_id", "acct-1")

    with pytest.raises(FailedPreconditionError, match="sparse.*disabled"):
        adapter.query(sparse_query_vector={"alpha": 1.0}, filter=scope)

    collection._meta = {
        "_sparse_index": {
            "sparse_enabled": True,
            "sparse_ready": True,
            "candidate_limit": 2,
            "sparse_weight": 0.5,
        }
    }
    cursor = collection._conn.cursor.return_value
    cursor.description = [
        (name,)
        for name in ("id", "uri", "_ov_dense_distance", "_ov_sparse_score", "_ov_decay_time")
    ]
    cursor.fetchall.return_value = [
        ("old", "/resources/old", None, 0.4, None),
        ("recent", "/resources/recent", None, 0.8, None),
    ]
    sparse = adapter.query(
        sparse_query_vector={"alpha": 1.0}, filter=scope, limit=2, output_fields=["uri"]
    )
    assert [record["id"] for record in sparse] == ["recent", "old"]
    assert [record["_score"] for record in sparse] == pytest.approx([0.8, 0.4])

    cursor.fetchall.return_value = [
        ("old", "/resources/old", 0.0, 0.4, 1767225600000),
        ("recent", "/resources/recent", 0.2, 0.8, 1768435200000),
    ]
    page = adapter.query(
        query_vector=[1.0, 0.0],
        sparse_query_vector={"alpha": 1.0},
        filter=scope,
        limit=1,
        offset=1,
        output_fields=["uri"],
        advance={"time_decay": {"protection": "0", "origin": "2026-01-15T00:00:00Z"}},
    )
    assert page == [
        {
            "id": "old",
            "uri": "viking://resources/old",
            "_score": pytest.approx(0.175),
            "_origin_score": pytest.approx(0.7),
            "_time_score": pytest.approx(0.25),
        }
    ]
    # Both recall branches must apply the account scope before ranking.
    assert cursor.execute.call_args.args[1].count("acct-1") == 2


def test_search_by_id_propagates_backend_errors():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._execute = Mock(side_effect=RuntimeError("connection dropped"))

    with pytest.raises(RuntimeError, match="connection dropped"):
        collection.search_by_id("default", "doc-1")


def test_search_by_id_applies_offset_after_excluding_source_record():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._execute = Mock(return_value=[("[1,0]",)])
    collection.search_by_vector = Mock(
        return_value=Mock(
            data=[
                Mock(id="doc-1"),
                Mock(id="neighbor-1"),
                Mock(id="neighbor-2"),
                Mock(id="neighbor-3"),
            ]
        )
    )

    result = collection.search_by_id("default", "doc-1", limit=2, offset=1)

    collection.search_by_vector.assert_called_once_with(
        "default",
        dense_vector=[1.0, 0.0],
        limit=4,
        offset=0,
        filters=None,
        output_fields=None,
    )
    assert [item.id for item in result.data] == ["neighbor-2", "neighbor-3"]


def test_drop_index_keeps_registry_when_database_drop_fails():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._indexes = {"default": {"_pg_index_name": "idx_context_default_vec"}}
    collection._pending_indexes = {}
    collection._lock = __import__("threading").RLock()
    collection._conn = Mock()
    cursor = Mock()
    cursor.execute.side_effect = RuntimeError("permission denied")
    collection._conn.cursor.return_value = cursor

    with pytest.raises(RuntimeError, match="permission denied"):
        collection.drop_index("default")

    assert "default" in collection._indexes


def test_drop_index_removes_ann_scalar_indexes_and_metadata_atomically():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._indexes = {
        "default": {
            "_pg_index_name": "idx_context_default_vec",
            "ScalarIndex": ["uri", "level"],
        }
    }
    collection._pending_indexes = {}
    collection._lock = threading.RLock()
    collection._conn = Mock()
    cursor = Mock()
    collection._conn.cursor.return_value = cursor

    collection.drop_index("default")

    executed_sql = [item.args[0] for item in cursor.execute.call_args_list]
    assert 'DROP INDEX IF EXISTS "idx_context_default_vec"' in executed_sql
    assert 'DROP INDEX IF EXISTS "idx_context_default_uri"' in executed_sql
    assert 'DROP INDEX IF EXISTS "idx_context_default_level"' in executed_sql
    assert any(sql.startswith("DELETE FROM") for sql in executed_sql)
    collection._conn.commit.assert_called_once_with()
    assert "default" not in collection._indexes


def test_update_index_accepts_scalar_field_list_and_removes_stale_indexes():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._field_names = {"id", "vector", "uri", "level"}
    collection._indexes = {
        "default": {
            "_pg_index_name": "idx_context_default_vec",
            "ScalarIndex": ["uri"],
        }
    }
    collection._pending_indexes = {}
    collection._lock = threading.RLock()
    collection._conn = Mock()
    collection._ensure_index_meta_table = Mock()
    cursor = Mock()
    cursor.fetchone.return_value = (json.dumps({}),)
    cursor.rowcount = 1
    cursor.fetchone.return_value = None
    collection._conn.cursor.return_value = cursor

    collection.update_index("default", ["level"], "updated")

    executed_sql = [item.args[0] for item in cursor.execute.call_args_list]
    assert 'DROP INDEX IF EXISTS "idx_context_default_uri"' in executed_sql
    assert any(sql.startswith('CREATE INDEX "idx_context_default_level"') for sql in executed_sql)
    assert collection._indexes["default"]["ScalarIndex"] == ["level"]
    assert collection._indexes["default"]["Description"] == "updated"


def test_update_index_empty_scalar_list_clears_indexes():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._field_names = {"id", "vector", "uri"}
    collection._indexes = {
        "default": {
            "_pg_index_name": "idx_context_default_vec",
            "ScalarIndex": ["uri"],
        }
    }
    collection._pending_indexes = {}
    collection._lock = threading.RLock()
    collection._conn = Mock()
    collection._ensure_index_meta_table = Mock()
    cursor = Mock()
    cursor.fetchone.return_value = (json.dumps({}),)
    cursor.rowcount = 1
    cursor.fetchone.return_value = None
    collection._conn.cursor.return_value = cursor

    collection.update_index("default", [])

    assert collection._indexes["default"]["ScalarIndex"] == []
    assert 'DROP INDEX IF EXISTS "idx_context_default_uri"' in [
        item.args[0] for item in cursor.execute.call_args_list
    ]


def test_create_collection_cleans_partial_collection_after_index_failure():
    adapter = _adapter_without_connect()
    adapter._collection = None
    partial_collection = Mock()
    partial_collection.create_index.side_effect = RuntimeError("index creation failed")

    def create_owned(*args, **kwargs):
        adapter._initializing_collection = partial_collection
        return partial_collection

    adapter._create_backend_collection = Mock(side_effect=create_owned)
    adapter._table_exists = Mock(return_value=False)

    with patch.object(adapter, "collection_exists", return_value=False):
        with pytest.raises(RuntimeError, match="index creation failed"):
            adapter.create_collection(
                "context",
                {"Fields": []},
                distance="cosine",
                sparse_weight=0.0,
                index_name="default",
            )

    partial_collection.drop.assert_called_once_with()
    assert adapter._collection is None


def test_create_collection_rejects_unregistered_orphan_table():
    adapter = _adapter_without_connect()
    adapter._conn = Mock()
    adapter._table_exists = Mock(return_value=True)

    with patch(
        "openviking.storage.vectordb_adapters.opengauss_adapter._load_collection_meta",
        return_value=None,
    ):
        with pytest.raises(RuntimeError, match="orphan table"):
            adapter.create_collection(
                "context",
                {"Fields": []},
                distance="cosine",
                sparse_weight=0.0,
                index_name="default",
            )


def test_distributed_conversion_failure_cleans_created_local_table():
    adapter = _adapter_without_connect(distributed=True)
    adapter._conn = Mock()
    cleanup_cursor = Mock()
    adapter._conn.cursor.return_value = cleanup_cursor
    meta = {
        "Fields": [
            {"FieldName": "vector", "FieldType": "vector", "Dim": 8},
        ]
    }

    def fail_after_table_creation(*args, **kwargs):
        kwargs["on_table_created"]()
        raise RuntimeError("distribution failed")

    with patch(
        "openviking.storage.vectordb_adapters.opengauss_adapter._create_collection_table",
        side_effect=fail_after_table_creation,
    ):
        with pytest.raises(RuntimeError, match="distribution failed"):
            adapter._create_backend_collection(meta)

    executed_sql = [item.args[0] for item in cleanup_cursor.execute.call_args_list]
    assert 'DROP TABLE IF EXISTS "context" CASCADE' in executed_sql
    adapter._conn.commit.assert_called_once_with()


def test_explicit_quantization_flags_require_training_data():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    for flag in ("enable_pq", "enable_rabitq"):
        meta = collection._normalized_index_meta(
            "default",
            {"VectorIndex": {"IndexType": "hnsw"}, "build_params": {flag: True}},
        )
        assert collection._index_requires_data(meta)
        assert flag not in meta["build_params"]
    assert not collection._index_requires_data(
        {
            "_pg_index_type": "hnsw",
            "_quantization": None,
            "build_params": {},
        }
    )


def test_update_data_rejects_missing_records_and_requires_primary_key():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    with pytest.raises(ValueError, match="primary key 'id'"):
        collection.update_data([{"uri": "viking://resources/new"}])

    collection._name = "context"
    collection._dim = 2
    collection._date_time_fields = set()
    collection._lock = threading.RLock()
    collection._conn = Mock()
    collection._get_all_columns = Mock(return_value=["id", "uri"])
    collection._get_column_types = Mock(return_value={"id": "character varying", "uri": "text"})
    cursor = Mock()
    cursor.fetchone.return_value = (json.dumps({}),)
    cursor.rowcount = 0
    collection._conn.cursor.return_value = cursor
    with pytest.raises(ValueError, match="record not found"):
        collection.update_data([{"id": "missing", "uri": "viking://resources/new"}])
    collection._conn.rollback.assert_called_once_with()


def test_update_data_preserves_unspecified_fields():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._dim = 2
    collection._date_time_fields = set()
    collection._lock = threading.RLock()
    collection._conn = Mock()
    collection._get_all_columns = Mock(return_value=["id", "uri", "level"])
    collection._get_column_types = Mock(
        return_value={"id": "character varying", "uri": "text", "level": "bigint"}
    )
    cursor = Mock()
    cursor.fetchone.return_value = (json.dumps({}),)
    cursor.rowcount = 1
    collection._conn.cursor.return_value = cursor

    updated_ids = collection.update_data([{"id": "doc-1", "level": 2}])

    update_sql, update_params = cursor.execute.call_args.args
    assert 'SET "level" = %s' in update_sql
    assert '"uri"' not in update_sql
    assert update_params == [2, "doc-1"]
    assert updated_ids == ["doc-1"]
    collection._conn.commit.assert_called_once_with()


def test_adapter_update_normalizes_all_uri_fields_before_write():
    adapter = _adapter_without_connect()
    adapter._collection = Mock()
    adapter._collection.update_data.return_value = ["doc-1"]
    record = {
        "id": "doc-1",
        "uri": "viking://resources/demo",
        "parent_uri": "viking://resources",
    }

    assert adapter.update_data([record]) == ["doc-1"]

    adapter._collection.update_data.assert_called_once_with(
        [
            {
                "id": "doc-1",
                "uri": "/resources/demo",
                "parent_uri": "/resources",
            }
        ]
    )
    assert record["uri"] == "viking://resources/demo"


def test_runtime_index_creation_reuses_config_validation():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._dim = 8
    collection._persist_index_meta_and_scalar_indexes = Mock()

    with pytest.raises(ValueError, match="cannot be enabled together"):
        collection.create_index(
            "invalid",
            {
                "VectorIndex": {"IndexType": "hnsw", "Distance": "cosine"},
                "build_params": {"enable_pq": True, "enable_rabitq": True},
            },
        )
    collection._persist_index_meta_and_scalar_indexes.assert_not_called()


def test_runtime_index_validation_preserves_parallel_workers():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._dim = 8
    collection._distance = "cosine"
    collection._field_names = {"id", "vector"}
    collection._indexes = {}
    collection._pending_indexes = {}
    collection._persist_index_meta_and_scalar_indexes = Mock()
    collection._table_has_rows = Mock(return_value=False)
    collection._physical_index_definition = Mock(return_value=None)

    collection.create_index(
        "default",
        {
            "VectorIndex": {"IndexType": "ivfflat", "Distance": "cosine"},
            "build_params": {"lists": 10},
            "parallel_workers": 4,
        },
    )

    assert collection._pending_indexes["default"]["parallel_workers"] == 4


def test_connection_proxy_discards_failed_transactions_without_retrying_commits():
    pool = Mock()
    closed_connection = Mock()
    closed_connection.closed = True
    transaction = Mock()
    transaction.closed = False
    transaction.commit.side_effect = RuntimeError("commit outcome unknown")
    recovered = Mock()
    recovered.closed = False
    pool.getconn.side_effect = [transaction, recovered]
    proxy = _PooledConnectionProxy(pool)
    proxy._local.connection = closed_connection
    proxy._local.cursor_count = 0

    cursor = proxy.cursor()
    pool.putconn.assert_called_once_with(closed_connection, close=True)
    cursor.execute("INSERT INTO example VALUES (1)")
    with pytest.raises(RuntimeError, match="commit outcome unknown"):
        proxy.commit()
    with pytest.raises(RuntimeError, match="transaction connection is broken"):
        proxy.commit()
    transaction.commit.assert_called_once()
    cursor.close()
    pool.putconn.assert_called_with(transaction, close=True)

    next_cursor = proxy.cursor()
    next_cursor.execute("SELECT 1")
    proxy.commit()
    next_cursor.close()
    recovered.commit.assert_called_once()
    pool.putconn.assert_called_with(recovered, close=False)
    proxy.close()


def test_connection_proxy_releases_connection_when_cursor_creation_fails():
    pool = Mock()
    connection = Mock()
    connection.closed = False
    connection.cursor.side_effect = RuntimeError("cursor failed")
    pool.getconn.return_value = connection
    proxy = _PooledConnectionProxy(pool)

    with pytest.raises(RuntimeError, match="cursor failed"):
        proxy.cursor()

    pool.putconn.assert_called_once_with(connection, close=False)
    assert proxy._local.connection is None
    assert proxy._local.cursor_count == 0


def test_connection_proxy_returns_connection_when_checkout_initialization_fails():
    pool = Mock()
    connection = Mock()
    type(connection).autocommit = property(fset=Mock(side_effect=RuntimeError("connection lost")))
    pool.getconn.return_value = connection
    proxy = _PooledConnectionProxy(pool)

    with pytest.raises(RuntimeError, match="connection lost"):
        proxy._checkout()

    pool.putconn.assert_called_once_with(connection, close=True)
    assert getattr(proxy._local, "connection", None) is None


def test_adapter_connect_closes_pool_when_metadata_initialization_fails():
    adapter = _adapter_without_connect()
    pool = Mock()
    with (
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter._create_connection_pool",
            return_value=pool,
        ),
        patch(
            "openviking.storage.vectordb_adapters.opengauss_adapter._ensure_meta_table",
            side_effect=RuntimeError("permission denied"),
        ),
    ):
        with pytest.raises(RuntimeError, match="permission denied"):
            adapter._connect()

    pool.closeall.assert_called_once_with()
    assert adapter._conn is None
    assert adapter._pool is None


@pytest.mark.parametrize("parallel_workers", [-1, 33, True, 1.5, "invalid"])
def test_runtime_index_validation_rejects_invalid_parallel_workers(parallel_workers):
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._dim = 8
    collection._distance = "cosine"
    collection._create_scalar_indexes = Mock()

    with pytest.raises((ValueError, ValidationError)):
        collection.create_index(
            "default",
            {
                "VectorIndex": {"IndexType": "hnsw", "Distance": "cosine"},
                "build_params": {"parallel_workers": parallel_workers},
            },
        )
    collection._create_scalar_indexes.assert_not_called()


@pytest.mark.parametrize("index_type", ["hnsw-pq", "hnsw-rabitq"])
def test_runtime_index_validation_rejects_quantized_l1(index_type):
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._dim = 8
    collection._distance = "l1"
    collection._create_scalar_indexes = Mock()

    with pytest.raises(ValueError, match="plain hnsw"):
        collection.create_index(
            "default",
            {
                "VectorIndex": {"IndexType": index_type, "Distance": "l1"},
            },
        )
    collection._create_scalar_indexes.assert_not_called()


def test_pending_index_metadata_survives_reconnect():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._indexes = {}
    collection._pending_indexes = {}
    collection._execute = Mock(
        return_value=[
            (
                "secondary",
                json.dumps(
                    {
                        "_state": "pending",
                        "_pg_index_name": "idx_context_secondary_vec",
                    }
                ),
            )
        ]
    )

    collection._load_index_meta()

    assert "secondary" in collection._pending_indexes
    assert "secondary" not in collection._indexes


def test_filter_delete_executes_direct_sql_without_implicit_limit():
    adapter = _adapter_without_connect()
    raw = OpenGaussCollection.__new__(OpenGaussCollection)
    raw._name = "context"
    raw._distributed = False
    raw.get_meta_data = Mock(
        return_value={"Fields": [{"FieldName": "account_id", "FieldType": "string"}]}
    )
    adapter._collection = Collection(raw)
    adapter._conn = Mock()
    cursor = adapter._conn.cursor.return_value
    cursor.rowcount = 100001
    deleted_rows = [(f"row-{index}",) for index in range(100001)]
    cursor.fetchall.return_value = deleted_rows
    cursor.fetchone.return_value = (False,)

    deleted_count = adapter.delete(filter=Eq("account_id", "acct-1"))

    assert deleted_count == 100001
    delete_sql, delete_params = cursor.execute.call_args_list[0].args
    assert delete_sql.startswith('DELETE FROM "context" WHERE')
    assert "ORDER BY id LIMIT %s" in delete_sql
    assert delete_params == ["acct-1", None]
    assert "RETURNING id" in delete_sql
    cursor.fetchall.assert_called_once_with()
    assert "information_schema.columns" in cursor.execute.call_args.args[0]
    assert cursor.execute.call_args.args[1] == ("context",)
    adapter._conn.commit.assert_called_once_with()
    adapter._conn.rollback.assert_not_called()
    cursor.close.assert_called_once_with()


def test_atomic_scalar_metadata_persistence_recovers_unique_race():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._field_names = {"id", "vector", "uri"}
    collection._lock = threading.RLock()
    collection._ensure_index_meta_table = Mock()
    collection._conn = Mock()
    first_cursor = Mock()
    retry_cursor = Mock()
    unique_error = RuntimeError("duplicate key")
    unique_error.pgcode = "23505"

    def first_execute(sql, params=None):
        if sql.startswith("UPDATE"):
            first_cursor.rowcount = 0
        elif sql.startswith("INSERT"):
            raise unique_error

    def retry_execute(sql, params=None):
        if sql.startswith("UPDATE"):
            retry_cursor.rowcount = 1

    first_cursor.execute.side_effect = first_execute
    retry_cursor.execute.side_effect = retry_execute
    collection._conn.cursor.side_effect = [first_cursor, retry_cursor]

    collection._persist_index_meta_and_scalar_indexes(
        "default",
        {"ScalarIndex": ["uri"], "_state": "pending"},
    )

    collection._conn.rollback.assert_called_once_with()
    collection._conn.commit.assert_called_once_with()
    assert any(
        item.args[0].startswith("CREATE INDEX IF NOT EXISTS")
        for item in retry_cursor.execute.call_args_list
    )
    assert any(item.args[0].startswith("UPDATE") for item in retry_cursor.execute.call_args_list)


def test_fulltext_pagination_completes_boundary_ties_or_fails_explicitly(monkeypatch):
    from openviking.storage.vectordb_adapters.opengauss import fulltext

    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._name = "context"
    collection._meta = {"FullText": [{"Field": "content"}]}
    collection._field_names = {"id", "content", "account_id"}
    collection._array_fields = set()
    collection._date_time_fields = set()
    collection._lock = threading.RLock()
    collection._conn = Mock()
    collection._get_all_columns = Mock(return_value=["id", "content", "account_id"])
    collection._get_column_types = Mock(return_value={"content": "text"})
    collection._execute = Mock(return_value=[(True, True, "bm25", "content", True, 1)])
    cursor = collection._conn.cursor.return_value
    cursor.description = [("id",), ("content",), ("_ov_fulltext_score",)]
    tied = [("a", "retrieval", 2.0), ("b", "retrieval", 2.0), ("c", "retrieval", 2.0)]
    # The initial native prefix can omit the smallest ID in a boundary tie.
    cursor.fetchall.side_effect = [tied[1:], tied, tied, tied]
    options = {
        "query": "retrieval",
        "limit": 1,
        "filters": {"op": "must", "field": "account_id", "conds": ["acct-1"]},
        "output_fields": ["content"],
    }
    first = collection.search_by_keywords("default", **options)
    second = collection.search_by_keywords("default", offset=1, **options)
    assert [first.data[0].id, second.data[0].id] == ["a", "b"]
    assert first.data[0].fields == {"content": "retrieval"}
    assert first.data[0].score == 2.0

    monkeypatch.setattr(fulltext, "_BM25_MAX_CANDIDATES", 4)
    cursor.fetchall.side_effect = [tied[1:], [*tied, ("d", "retrieval", 2.0)]]
    with pytest.raises(ResourceExhaustedError, match="boundary tie group"):
        collection.search_by_keywords("default", **options)
    collection._conn.rollback.assert_called_once()

    collection._execute.return_value = []
    with pytest.raises(FailedPreconditionError, match="ready"):
        collection.search_by_keywords("default", **options)


def test_healthy_index_query_ignores_unrelated_failing_pending_index():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._dim = 2
    collection._distance = "cosine"
    collection._field_names = {"id", "vector"}
    collection._array_fields = set()
    collection._date_time_fields = set()
    collection._indexes = {"default": {"_distance": "cosine"}}
    collection._pending_indexes = {"secondary": {"_distance": "cosine"}}
    collection._bulk_ingest_depth = 0
    collection._lock = threading.RLock()
    collection._conn = Mock()
    cursor = Mock()
    cursor.description = [("id",), ("vector",), ("_distance",)]
    cursor.fetchall.return_value = []
    collection._conn.cursor.return_value = cursor
    collection._table_has_rows = Mock(return_value=True)
    collection._materialize_index = Mock(side_effect=RuntimeError("secondary build failed"))
    collection.has_index = Mock(return_value=True)
    collection._apply_search_params_on_cursor = Mock()

    result = collection.search_by_vector("default", dense_vector=[1.0, 0.0])

    assert result.data == []
    collection._materialize_index.assert_not_called()


def test_upsert_does_not_report_committed_rows_as_failed_when_index_build_fails():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._dim = 2
    collection._field_names = {"id", "vector"}
    collection._date_time_fields = set()
    collection._lock = threading.RLock()
    collection._conn = Mock()
    cursor = Mock()
    cursor.fetchone.return_value = (json.dumps({}),)
    cursor.rowcount = 0
    collection._conn.cursor.return_value = cursor
    collection._get_all_columns = Mock(return_value=["id", "vector"])
    collection._get_column_types = Mock(
        return_value={"id": "character varying", "vector": "USER-DEFINED"}
    )
    collection._materialize_pending_indexes = Mock(
        side_effect=RuntimeError("index creation failed")
    )

    collection.upsert_data([{"id": "doc-1", "vector": [1.0, 0.0]}])

    collection._conn.commit.assert_called_once_with()
    collection._materialize_pending_indexes.assert_called_once_with()


def test_upsert_recovers_concurrent_insert_unique_race():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._dim = 2
    collection._field_names = {"id", "vector"}
    collection._date_time_fields = set()
    collection._lock = threading.RLock()
    collection._conn = Mock()
    cursor = Mock()
    cursor.fetchone.return_value = (json.dumps({}),)
    unique_error = RuntimeError("duplicate key")
    unique_error.pgcode = "23505"
    rowcounts = iter([0, 1])

    def execute(sql, params=None):
        if sql.startswith("UPDATE"):
            cursor.rowcount = next(rowcounts)
        elif sql.startswith("INSERT"):
            raise unique_error

    cursor.execute.side_effect = execute
    collection._conn.cursor.return_value = cursor
    collection._get_all_columns = Mock(return_value=["id", "vector"])
    collection._get_column_types = Mock(
        return_value={"id": "character varying", "vector": "USER-DEFINED"}
    )
    collection._materialize_pending_indexes = Mock()

    collection.upsert_data([{"id": "doc-1", "vector": [1.0, 0.0]}])

    executed_sql = [call.args[0] for call in cursor.execute.call_args_list]
    assert executed_sql == [
        'UPDATE "context" SET "vector" = %s::vector WHERE "id" = %s',
        "SAVEPOINT ov_upsert_insert",
        'INSERT INTO "context" ("id", "vector") VALUES (%s, %s::vector)',
        "ROLLBACK TO SAVEPOINT ov_upsert_insert",
        'UPDATE "context" SET "vector" = %s::vector WHERE "id" = %s',
        "RELEASE SAVEPOINT ov_upsert_insert",
    ]
    collection._conn.commit.assert_called_once_with()


def test_load_index_meta_tolerates_only_missing_catalog_table():
    collection = OpenGaussCollection.__new__(OpenGaussCollection)
    collection._distributed = False
    collection._distance = "cosine"
    collection._name = "context"
    collection._indexes = {}

    collection._execute = Mock(
        side_effect=_UndefinedTableError('relation "_ov_index_context" does not exist')
    )
    collection._load_index_meta()
    assert collection._indexes == {}

    collection._execute = Mock(side_effect=_PermissionDeniedError("permission denied"))
    with pytest.raises(_PermissionDeniedError):
        collection._load_index_meta()


def test_is_table_already_distributed_propagates_non_catalog_errors():
    conn = Mock()
    cursor = Mock()
    conn.cursor.return_value = cursor
    cursor.execute.side_effect = _UndefinedTableError('relation "pg_dist_partition" does not exist')
    assert _is_table_already_distributed(conn, "context") is False

    broken_conn = Mock()
    broken_cursor = Mock()
    broken_conn.cursor.return_value = broken_cursor
    broken_cursor.execute.side_effect = RuntimeError("node down")
    with pytest.raises(RuntimeError, match="node down"):
        _is_table_already_distributed(broken_conn, "context")
    broken_conn.rollback.assert_called_once_with()


def _probe_cursor(available, probe_rows=None, probe_error=None):
    cursor = Mock()
    executed = []

    def _execute(sql, params=None):
        executed.append(" ".join(sql.split()))
        if "FROM run_command_on_" in sql and probe_error is not None:
            raise probe_error

    cursor.execute.side_effect = _execute
    cursor.fetchone.return_value = available
    cursor.fetchall.return_value = probe_rows or []
    return cursor, executed


def test_probe_distributed_workers_prefers_shard_hosting_workers():
    cursor, executed = _probe_cursor(
        (True, True), [("10.93.0.3:5432", True, "1"), ("10.93.0.4:5432", True, "1")]
    )
    _probe_distributed_workers(cursor)
    assert any("FROM run_command_on_workers('SELECT 1')" in sql for sql in executed)
    assert not any("FROM run_command_on_all_nodes(" in sql for sql in executed)


def test_probe_distributed_workers_falls_back_to_all_nodes_probe():
    cursor, executed = _probe_cursor((False, True), [(1, True, "1"), (2, True, "1")])
    _probe_distributed_workers(cursor)
    assert any("FROM run_command_on_all_nodes('SELECT 1', true, false)" in sql for sql in executed)

    cursor, executed = _probe_cursor((False, False))
    _probe_distributed_workers(cursor)
    assert len(executed) == 1


def test_probe_distributed_workers_reports_unreachable_nodes():
    cursor, _ = _probe_cursor(
        (True, True), [("10.93.0.3:5432", True, "1"), ("10.93.0.4:5432", False, "timeout")]
    )
    with pytest.raises(RuntimeError, match=r"not reachable.*10\.93\.0\.4:5432"):
        _probe_distributed_workers(cursor)

    cursor, _ = _probe_cursor(
        (True, True),
        probe_error=RuntimeError("connection establishment for node 10.93.0.4:5432 failed"),
    )
    with pytest.raises(RuntimeError, match=r"not reachable.*10\.93\.0\.4:5432 failed"):
        _probe_distributed_workers(cursor)
