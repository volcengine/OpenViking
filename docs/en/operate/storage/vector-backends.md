---
description: Configure and tune OpenViking vector database backends including PostgreSQL + pgvector (with directory filter indexing), NVIDIA cuVS GPU search, and BytePlus VikingDB.
---

# Vector Backends

OpenViking uses an embedded local vector store (`storage.vectordb.backend: "local"`) by default. Choose an alternative backend when you need shared multi-replica storage, GPU-accelerated dense search, or managed cloud indexing.

| Backend | `storage.vectordb.backend` | Multi-Replica Safe | Typical Use |
| --- | --- | --- | --- |
| Local (default) | `local` | No (exclusive workspace lock) | Single-node dev and small deployments |
| PostgreSQL + pgvector | `pgvector` | Yes (Cluster-level) | Existing PostgreSQL infrastructure, transactional upserts |
| NVIDIA cuVS | `cuvs` (or `local` + `auto_enable`) | No (embedded store + GPU index) | Single-node GPU acceleration for dense search |
| Volcengine / BytePlus VikingDB | `volcengine` / `vikingdb` | Yes (Cluster or Account-level) | Managed cloud vector database |
| Remote HTTP | `http` | Yes (Cluster or Account-level) | External vector service |

> Switching vector backends does **not** migrate existing local vectors. Reindex resources into the new collection (or restore from [OVPack Backup & Restore](backup-and-restore.md)) and verify before retiring the old store.

---

## PostgreSQL + pgvector

Stores collection metadata, dense vectors, scalar fields, and sparse postings in PostgreSQL via a bounded `psycopg2` pool.

### Setup

1. Install the Python dependency and enable **pgvector 0.8.0+** in the `public` schema:
   ```bash
   pip install 'openviking[pgvector]'
   ```
   ```sql
   CREATE EXTENSION IF NOT EXISTS vector;
   SELECT extversion FROM pg_extension WHERE extname = 'vector';
   ```
   The database role needs `public` schema access and table/index DDL permissions (concurrent initialization uses advisory locks and shared `_ov_collection_meta` / `_ov_index_<collection>` catalogs). Use separate databases or collection names for independent deployments, and never share collection names with openGauss.
2. Configure the PostgreSQL connection using either **split-field mode (recommended)** or **DSN mode** (mutually exclusive — configuring `dsn_env` explicitly conflicts with split fields; split fields pass `password` verbatim without URL escaping and expand `${ENV_VAR}` at load time):
   ```json
   {
     "storage": {
       "vectordb": {
         "backend": "pgvector",
         "name": "context",
         "dimension": 4096,
         "distance_metric": "cosine",
         "pgvector": {
           "host": "${OV_PG_HOST}",
           "port": 5432,
           "user": "${OV_PG_USER}",
           "password": "${OV_PG_PASSWORD}",
           "db_name": "openviking",
           "sslmode": "require",
           "index_type": "flat"
         }
       }
     }
   }
   ```
   For DSN mode instead, omit all split fields and export `OV_POSTGRES_DSN` (supports `sslmode`, `sslrootcert`, etc.):
   ```bash
   export OV_POSTGRES_DSN='host=127.0.0.1 port=5432 dbname=openviking user=ov password=CHANGE_ME'
   ```
3. Merge into `ov.conf` (Cluster-level only; Account-owned `vectordb` currently accepts only `http`, `volcengine`, and `vikingdb`):

```json
{
  "storage": {
    "vectordb": {
      "backend": "pgvector",
      "name": "context",
      "dimension": 4096,
      "distance_metric": "cosine",
      "pgvector": {
        "dsn_env": "OV_POSTGRES_DSN",
        "index_type": "flat",
        "connection_pool_min_size": 2,
        "connection_pool_max_size": 10,
        "connection_pool_write_size": 2
      }
    }
  }
}
```

### Index and Connection Pool Settings

| Setting (`pgvector.*`) | Default | Description |
| --- | --- | --- |
| `dsn_env` | `OV_POSTGRES_DSN` | Environment variable holding the DSN (DSN mode; mutually exclusive with split fields) |
| `host`, `port`, `user`, `password`, `db_name`, `sslmode` | `127.0.0.1`, `5432`, `postgres`, `""`, `openviking`, `prefer` | Split-field mode parameters (`password` passed verbatim with `${ENV_VAR}` expansion; `sslmode`: `disable`/`allow`/`prefer`/`require`/`verify-ca`/`verify-full`) |
| `index_type` | `flat` | Exact `flat` search or native `hnsw` ANN |
| `connection_pool_min_size` | `1` | Aggregate minimum connections per adapter |
| `connection_pool_max_size` | `10` | Aggregate maximum connections per adapter |
| `connection_pool_write_size` | `0` | Dedicated write connections carved out of max (`< max_size`; `0` keeps one shared pool) |
| `m` | `16` | HNSW connections per layer (`2`–`100`) |
| `ef_construction` | `64` | HNSW build candidate list (`4`–`1000`, at least `2 * m`) |
| `ef_search` | `100` | HNSW search candidate list (`1`–`1000`; takes effect on reconnect without rebuild) |
| `candidate_limit` | `1000` | Candidate budget per modality for sparse/hybrid/time-decay (`1`–`10000`) |

Key constraints:

- **Dimensions:** Full-precision `vector` supports 1–16000D for `flat`, but native HNSW supports at most **2000 dimensions**. Keep `index_type: "flat"` for 4096D embeddings (`halfvec`, binary quantization, and IVFFlat are not implemented).
- **Read/write pool split:** Setting `connection_pool_write_size > 0` isolates write waits from concurrent search saturation (10s wait timeout on each pool; pools do not borrow idle connections; restart server to apply).
- **Distance metrics:** Supports `cosine`, `l2`, `ip`, and `l1` (higher scores rank first). Cosine search excludes zero vectors from flat, HNSW, and hybrid dense candidates while sparse-only queries still accept them.
- **Boundaries:** Upsert batches are transactional; TTL writes and native BM25 are unsupported (grep falls back to the filesystem, content payload remains capped at 1 MB). Sharing pgvector alone does not make a local workspace multi-process safe (see [Self-Hosted Deployment](../deployment/self-hosted.md)).

### Native vs Enhanced Search Implementation

`pgvector.search_implementation` accepts `"native"` (default community pgvector SQL) or `"enhanced"` (ByteDance `ov_filtered_knn` envelope-v1 on PostgreSQL 17, full-precision HNSW up to 2000D). Legacy `filtered_knn` and `unfiltered_use_native` keys are removed.

- `enhanced` validates extension capabilities once during `_connect()` with no silent fallback—restart services after upgrading the database extension or toggling the setting.
- Dense pagination uses `candidate_k = limit + offset` and `search_width = max(configured, candidate_k)` with a hard ceiling of `100000` (exceeding it raises `ValueError` / SQLSTATE `22023`).
- `eligible_memory_limit` accepts 1 MiB–4 GiB on 64-bit builds (default 64 MiB; 1 GiB max on 32-bit).
- For the `_ov_vector_nonzero` stored-marker optimization on existing collections after upgrading `bd-pgvector`, run `collection.create_index("default", collection.get_index_meta_data("default"))` during a maintenance window (rewrites table rows and blocks writes; requires `TEMP`, table ownership, schema `USAGE`, and function `EXECUTE`).

```json
{
  "index_type": "hnsw",
  "search_implementation": "enhanced",
  "filtered_knn_options": {
    "mode": "adaptive",
    "exact_threshold": 1000,
    "search_width": 100,
    "max_graph_visits": 20000,
    "max_heap_fetches": 200000,
    "eligible_memory_limit": 67108864,
    "recover": false
  }
}
```

### Directory Filter Index Tuning

URI scope filtering compiles `PathScope(uri, depth)` (`depth < 0`: subtree, `0`: exact path, `> 0`: relative segments) alongside `account_id` and `level` (`0`=L0, `1`=L1, `2`=L2) using a normalized `CASE/btrim/rtrim` expression. An ordinary `uri` B-tree cannot serve that expression, forcing tenant-wide scans on selective L2 directory queries.

OpenViking does **not** create this index automatically. For large multi-tenant tables with narrow directory queries, evaluate this composite B-tree expression index (use `CREATE INDEX CONCURRENTLY` for online builds, verify with `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`, and remove with `DROP INDEX` if unneeded):

```sql
-- Replace public."context" with your actual collection table name
CREATE INDEX CONCURRENTLY context_account_uri_scope_idx
ON public."context" (
    account_id,
    (CASE
        WHEN uri IS NULL THEN NULL
        WHEN btrim(uri) = ''
          OR rtrim(btrim(uri), '/') = '' THEN '/'
        ELSE rtrim(btrim(uri), '/')
    END) text_pattern_ops
);

ANALYZE public."context";
```

This index markedly reduces scan cost for narrow subtrees and empty directories (while preserving exact flat search via Bitmap Scan), though tenant-root scans covering most of a tenant still process most tenant rows.

---

## NVIDIA cuVS (GPU Dense Search)

The `cuvs` backend keeps OpenViking's embedded record store, scalar/path prefilters, sparse retrieval, and recovery while offloading pure dense search to NVIDIA cuVS.

### Requirements and Installation

Requires Linux (`x86_64` or `aarch64`), a supported NVIDIA GPU (Ampere+ for source builds), compatible CUDA driver, and **Python 3.11+** (cuVS 26.06). Install matching your host CUDA major version (keep CuPy's `[ctk]` extra for CUDA headers):

```bash
# CUDA 12
pip install cuvs-cu12 'cupy-cuda12x[ctk]' --extra-index-url=https://pypi.nvidia.com

# CUDA 13
pip install cuvs-cu13 'cupy-cuda13x[ctk]' --extra-index-url=https://pypi.nvidia.com
```

### Explicit cuVS Mode vs Memory-Aware Auto Mode

- **Explicit `backend: "cuvs"`** fails fast if GPU/cuVS is unavailable. Start with exact `brute_force`, or switch to approximate `cagra` with `build_params` (`graph_degree`, `intermediate_graph_degree`, `build_algo: "nn_descent"`) and `search_params` (`itopk_size`, `search_width`):

```json
{
  "storage": {
    "workspace": "/data/openviking",
    "vectordb": {
      "backend": "cuvs",
      "distance_metric": "cosine",
      "cuvs": {
        "algorithm": "brute_force",
        "dtype": "float32",
        "max_concurrent_gpu_searches": 1,
        "micro_batching_enabled": false,
        "fallback_to_native": true,
        "filter_cache_size": 16
      }
    }
  }
}
```

- **Memory-aware Auto Mode (`backend: "local"` + `cuvs.auto_enable: true`)** opportunistically uses idle GPU memory and falls back cleanly to the native CPU index when free VRAM cannot fit `(estimated_payload * auto_memory_safety_factor) + auto_memory_reserve_mb` or when filtered candidate counts stay below `auto_filter_native_threshold` (default `2000`) / `auto_path_filter_native_threshold` (default `200`):

```json
{
  "storage": {
    "vectordb": {
      "backend": "local",
      "cuvs": {
        "auto_enable": true,
        "algorithm": "brute_force",
        "auto_memory_reserve_mb": 1024,
        "auto_memory_safety_factor": 2.0,
        "auto_filter_native_threshold": 2000,
        "auto_path_filter_native_threshold": 200,
        "auto_background_rebuild": true,
        "auto_rebuild_debounce_ms": 500
      }
    }
  }
}
```

Enabling `auto_background_rebuild` coalesces mutations over `auto_rebuild_debounce_ms` and serves queries from the native CPU index while building a new immutable GPU snapshot in the background. Internal Python callers running bulk loads can also wrap batches in `async with backend.bulk_ingest(ctx=ctx):` to defer rebuild scheduling until scope exit.

### Opt-In Micro-Batching, VRAM Footprint, and Limits

- **Request micro-batching (`brute_force` + `max_concurrent_gpu_searches: 1` only):** Set `micro_batching_enabled: true`, `micro_batching_max_batch_size` (`1`–`8`), and `micro_batching_max_wait_ms` (`0`–`100`) to coalesce concurrent queries sharing the same snapshot, prepared filter, and effective top-k into one GPU matrix call.
- **VRAM footprint:** Dominant payload is `N * D * 4` bytes for `float32` (`* 2` for explicit `float16`), plus ~`N * graph_degree * 4` bytes for CAGRA (and `N * intermediate_graph_degree * 4` during build), `ceil(N / 32) * 4` bytes per cached filter bitset, and ~327 MiB CUDA runtime baseline (for example, 1M × 1024D brute-force retains ~3.9 GiB).
- **Numerical & lifecycle limits:** Native CPU fallback uses per-vector `int8` quantization whereas cuVS uses `float32` or `float16`, so minor score/ordering differences are expected. Sparse/hybrid queries fall back to native when `fallback_to_native: true`. GPU indexes are **not persisted**—budget for rebuild time after restarts or mutations.
- **Smoke test (no VLM/embedding required):** `python examples/cuvs_smoke.py` (add `--algorithm cagra` or `--dtype float16`).

---

## BytePlus VikingDB (Self-Hosted Server)

To connect a self-hosted OpenViking server to BytePlus VikingDB in Asia Pacific (Johor, `ap-southeast-1`), use `backend: "volcengine"` and set **both** bare hostnames `console_host` and `data_host` (omitting either falls back to Volcengine's Johor host; `host` remains the API-key data endpoint and does not override AK/SK endpoints):

| Purpose | Bare Hostname |
| --- | --- |
| Collection & index management (`console_host`) | `vikingdb.ap-southeast-1.byteplusapi.com` |
| Data, search & embeddings (`data_host`) | `api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com` |

```json
{
  "storage": {
    "workspace": "./data",
    "vectordb": {
      "backend": "volcengine",
      "name": "openviking_context",
      "index_name": "context_index",
      "project": "default",
      "volcengine": {
        "region": "ap-southeast-1",
        "console_host": "vikingdb.ap-southeast-1.byteplusapi.com",
        "data_host": "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com",
        "ak": "<access-key>",
        "sk": "<secret-key>",
        "session_token": "<sts-token>"
      }
    }
  },
  "embedding": {
    "dense": {
      "provider": "vikingdb",
      "model": "bge-m3",
      "input": "text",
      "dimension": 1024,
      "region": "ap-southeast-1",
      "host": "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com",
      "ak": "<access-key>",
      "sk": "<secret-key>",
      "session_token": "<sts-token>"
    }
  }
}
```

Include `session_token` in both sections only for temporary STS credentials (omit for permanent keys; rotate AK, SK, and token together since OpenViking does not refresh STS credentials). Verify management, embedding, and data APIs separately, and configure a `vlm` provider separately for summaries and memory extraction. See [BytePlus VikingDB SDK Docs](https://docs.byteplus.com/en/docs/VikingDB/sdk_installation_and_initializationv2) for current models and hosts.

## Related Documentation

- [Storage, Cache, and Queue](storage-and-cache.md)
- [Self-Hosted Deployment](../deployment/self-hosted.md) and [Cloud Providers](../deployment/cloud-providers.md)
- [Server Configuration Reference](../../reference/config/server.md)
