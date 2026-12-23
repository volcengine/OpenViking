import json
import os
import uuid
from urllib.parse import unquote, urlparse

import psycopg2
import pytest

from openviking.storage.vectordb_adapters.opengauss.retrieval import OpenGaussRetrievalMixin
from openviking.storage.vectordb_adapters.opengauss_adapter import OpenGaussCollectionAdapter
from openviking_cli.utils.config.vectordb_config import OpenGaussConfig

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("dsn_env", ["OPENVIKING_OPENGAUSS_STANDALONE_DSN", "OV_PGVECTOR_TEST_DSN"])
def test_sparse_storage_validation_priority_and_scope(dsn_env):
    dsn = os.getenv(dsn_env)
    if not dsn:
        pytest.skip(f"{dsn_env} is not configured")
    if dsn_env == "OV_PGVECTOR_TEST_DSN":
        import psycopg as driver
    else:
        driver = psycopg2
    collection = OpenGaussRetrievalMixin()
    collection._name = "sparse_validation"
    connection = driver.connect(dsn)
    try:
        with connection.cursor() as cur:
            cur.execute("CREATE TEMP TABLE sparse_validation (id text, sparse_vector jsonb)")
            at_limit = {str(i): 1 for i in range(4096)}
            cur.executemany(
                "INSERT INTO sparse_validation VALUES (%s, %s::jsonb)",
                [
                    ("null", None),
                    ("empty", "{}"),
                    ("limit", json.dumps({**at_limit, "z": 0})),
                    ("type", "[]"),
                    ("weight", '{"t":"bad"}'),
                    ("negative", '{"t":-1}'),
                    ("term", '{"":1}'),
                    ("bytes", json.dumps({"界" * 86: 1})),
                    ("large", json.dumps({**at_limit, "z": 1})),
                ],
            )
            validate = collection._validate_sparse_storage_on_cursor
            validate(cur, ["null", "empty", "limit"])
            with pytest.raises(ValueError, match="must be a JSON object or SQL NULL"):
                validate(cur)
            for key in ["weight", "negative", "term", "bytes"]:
                with pytest.raises(ValueError, match="terms/weights are invalid"):
                    validate(cur, ["large", key])
            with pytest.raises(ValueError, match="exceeds 4096 nonzeros"):
                validate(cur, ["large"])
    finally:
        connection.close()


@pytest.mark.parametrize("dsn_env", ["OPENVIKING_OPENGAUSS_STANDALONE_DSN", "OV_PGVECTOR_TEST_DSN"])
def test_sparse_incremental_postings_helpers_on_real_database(dsn_env):
    dsn = os.getenv(dsn_env)
    if not dsn:
        pytest.skip(f"{dsn_env} is not configured")
    if dsn_env == "OV_PGVECTOR_TEST_DSN":
        import psycopg as driver
    else:
        driver = psycopg2
    collection = OpenGaussRetrievalMixin()
    collection._name = "sparse_incremental"
    postings = collection._sparse_posting_table_name()
    connection = driver.connect(dsn)
    try:
        with connection.cursor() as cur:
            cur.execute("CREATE TEMP TABLE sparse_incremental (id text, sparse_vector jsonb)")
            cur.execute(
                f'CREATE TEMP TABLE "{postings}" ('
                "id text, term text, weight double precision, PRIMARY KEY (id, term))"
            )
            cur.executemany(
                "INSERT INTO sparse_incremental VALUES (%s, %s::jsonb)",
                [
                    ("a", json.dumps({"keep": 2, "change": 3, "drop": 4})),
                    ("b", json.dumps({"keep": 1})),
                ],
            )
            collection._insert_sparse_postings_on_cursor(cur, ["a", "b"])
            cur.execute(
                "UPDATE sparse_incremental SET sparse_vector = %s::jsonb WHERE id = %s",
                (json.dumps({"keep": 2, "change": 5, "add": 7, "drop": 0}), "a"),
            )
            collection._delete_stale_sparse_postings_on_cursor(cur, ["a"])
            collection._update_sparse_postings_on_cursor(cur, ["a"])
            collection._insert_sparse_postings_on_cursor(cur, ["a"])
            cur.execute(f'SELECT id, term, weight FROM "{postings}" ORDER BY id, term')
            assert cur.fetchall() == [
                ("a", "add", 7.0),
                ("a", "change", 5.0),
                ("a", "keep", 2.0),
                ("b", "keep", 1.0),
            ]
            connection.commit()
    finally:
        connection.close()


def _adapter_from_dsn(index_type: str, mode: str) -> OpenGaussCollectionAdapter:
    environment_name = (
        "OPENVIKING_OPENGAUSS_DISTRIBUTED_DSN"
        if mode == "distributed"
        else "OPENVIKING_OPENGAUSS_STANDALONE_DSN"
    )
    raw_dsn = os.getenv(environment_name)
    if not raw_dsn:
        pytest.skip(f"{environment_name} is not configured")
    parsed = urlparse(raw_dsn)
    build_params = {
        "hnsw": {"m": 16, "ef_construction": 64},
        "hnsw-pq": {"m": 16, "ef_construction": 64, "pq_m": 8},
        "hnsw-rabitq": {"m": 16, "ef_construction": 64, "rabitq_refine_type": "FP32"},
        "ivfflat": {"lists": 1},
        "ivf-pq": {"lists": 1, "pq_m": 8},
        "ivf-rabitq": {"lists": 1},
        "diskann": {"index_size": 50},
    }[index_type]
    return OpenGaussCollectionAdapter(
        collection_name=f"ov_validation_{uuid.uuid4().hex[:8]}",
        config=OpenGaussConfig(
            host=parsed.hostname or "127.0.0.1",
            port=parsed.port or 5432,
            user=unquote(parsed.username or "gaussdb"),
            password=unquote(parsed.password or ""),
            db_name=parsed.path.lstrip("/") or "omm",
            mode="distributed" if mode == "distributed" else "standalone",
            shard_count=4,
            index_type=index_type,
            build_params=build_params,
            search_params={"ef_search": 40} if index_type.startswith("hnsw") else {"probes": 8},
        ),
    )


@pytest.mark.parametrize(
    "index_type",
    ["hnsw", "hnsw-pq", "hnsw-rabitq", "ivfflat", "ivf-pq", "ivf-rabitq", "diskann"],
)
def test_standalone_real_index_and_ann_plan(index_type):
    adapter = _adapter_from_dsn(index_type, "standalone")
    collection_name = adapter._collection_name
    try:
        schema = {
            "CollectionName": collection_name,
            "Fields": [
                {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
                {"FieldName": "uri", "FieldType": "path"},
                {"FieldName": "vector", "FieldType": "vector", "Dim": 8},
            ],
            "ScalarIndex": ["uri"],
        }
        assert adapter.create_collection(
            collection_name,
            schema,
            distance="cosine",
            sparse_weight=0,
            index_name="default",
        )
        adapter.begin_bulk_ingest()
        adapter.upsert(
            [
                {
                    "id": f"item-{number}",
                    "uri": f"viking://resources/{number}",
                    "vector": [float(number == position) for position in range(8)],
                }
                for number in range(8)
            ]
        )
        adapter.end_bulk_ingest()
        collection = adapter.get_collection()
        assert collection.has_index("default")
        fetched = adapter.get(["item-0"])
        assert isinstance(fetched[0]["vector"], list)
        assert len(fetched[0]["vector"]) == 8

        cursor = adapter._conn.cursor()
        cursor.execute(
            "SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND tablename=%s AND indexname=%s",
            (collection_name, f"idx_{collection_name}_default_vec"),
        )
        index_definition = cursor.fetchone()[0]
        assert "USING " in index_definition
        cursor.execute("SET enable_seqscan=off")
        cursor.execute(
            f'EXPLAIN SELECT id FROM "{collection_name}" ORDER BY vector <=> %s::vector LIMIT 3',
            ("[1,0,0,0,0,0,0,0]",),
        )
        plan = "\n".join(row[0] for row in cursor.fetchall())
        adapter._conn.commit()
        cursor.close()
        assert f"Ann Index Scan using idx_{collection_name}_default_vec" in plan
    finally:
        adapter.drop_collection()
        adapter.close()


def test_database_constraint_error_preserves_driver_cause():
    adapter = _adapter_from_dsn("hnsw", "standalone")
    name = adapter._collection_name
    adapter._build_params = {"m": 1, "ef_construction": 64}
    try:
        with pytest.raises(RuntimeError, match="Failed to create openGauss ANN index") as caught:
            adapter.create_collection(
                name,
                {
                    "CollectionName": name,
                    "Fields": [
                        {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
                        {"FieldName": "vector", "FieldType": "vector", "Dim": 8},
                    ],
                },
                distance="cosine",
                sparse_weight=0,
                index_name="default",
            )
        cause = caught.value.__cause__
        assert isinstance(cause, psycopg2.Error)
        assert cause.pgcode
        assert str(cause).strip() in str(caught.value)
    finally:
        adapter.close()


def test_distributed_hnsw_real_catalog_and_plan():
    adapter = _adapter_from_dsn("hnsw", "distributed")
    collection_name = adapter._collection_name
    try:
        schema = {
            "CollectionName": collection_name,
            "Fields": [
                {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
                {"FieldName": "vector", "FieldType": "vector", "Dim": 8},
            ],
        }
        assert adapter.create_collection(
            collection_name,
            schema,
            distance="cosine",
            sparse_weight=0,
            index_name="default",
        )
        adapter.upsert(
            [
                {
                    "id": f"item-{number}",
                    "vector": [float(number == position) for position in range(8)],
                }
                for number in range(8)
            ]
        )
        cursor = adapter._conn.cursor()
        cursor.execute(
            "SELECT partmethod FROM pg_dist_partition WHERE logicalrelid=%s::regclass",
            (collection_name,),
        )
        assert cursor.fetchone() is not None
        cursor.execute("SET enable_seqscan=off")
        cursor.execute(
            f'EXPLAIN SELECT id FROM "{collection_name}" ORDER BY vector <=> %s::vector LIMIT 3',
            ("[1,0,0,0,0,0,0,0]",),
        )
        plan = "\n".join(row[0] for row in cursor.fetchall())
        adapter._conn.commit()
        cursor.close()
        assert "Ann Index Scan" in plan
    finally:
        adapter.drop_collection()
        adapter.close()


@pytest.mark.parametrize(
    ("index_type", "build_params"),
    [
        ("hnsw", {"enable_pq": True}),
        ("hnsw", {"enable_rabitq": True}),
        ("hnsw-pq", {"pq_m": 8}),
        ("hnsw-rabitq", {"rabitq_refine_type": "FP32"}),
        ("ivfflat", {"lists": 1}),
        ("ivf-pq", {"lists": 1, "pq_m": 8}),
        ("ivf-rabitq", {"lists": 1}),
        ("diskann", {"index_size": 50}),
    ],
)
def test_distributed_non_plain_hnsw_is_rejected_without_orphan_table(
    index_type,
    build_params,
):
    raw_dsn = os.getenv("OPENVIKING_OPENGAUSS_DISTRIBUTED_DSN")
    if not raw_dsn:
        pytest.skip("OPENVIKING_OPENGAUSS_DISTRIBUTED_DSN is not configured")
    parsed = urlparse(raw_dsn)
    collection_name = f"ov_validation_{uuid.uuid4().hex[:8]}"

    with pytest.raises(
        ValueError,
        match="supports only plain HNSW",
    ):
        OpenGaussCollectionAdapter(
            collection_name=collection_name,
            config=OpenGaussConfig(
                host=parsed.hostname or "127.0.0.1",
                port=parsed.port or 5432,
                user=unquote(parsed.username or "gaussdb"),
                password=unquote(parsed.password or ""),
                db_name=parsed.path.lstrip("/") or "postgres",
                mode="distributed" if True else "standalone",
                shard_count=4,
                index_type=index_type,
                build_params=build_params,
            ),
        )

    connection = psycopg2.connect(raw_dsn)
    cursor = connection.cursor()
    cursor.execute(
        "SELECT COUNT(*) FROM information_schema.tables "
        "WHERE table_schema=current_schema() AND table_name=%s",
        (collection_name,),
    )
    assert cursor.fetchone()[0] == 0
    connection.commit()
    cursor.close()
    connection.close()
