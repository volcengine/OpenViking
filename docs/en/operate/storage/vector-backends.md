---
description: Configure OpenViking vector backends, featuring Volcengine / BytePlus VikingDB plus concise PostgreSQL pgvector and NVIDIA cuVS examples.
---

# Vector Backends

OpenViking defaults to embedded local vector storage (`storage.vectordb.backend: "local"`). Switch to the backends below for multi-replica sharing, BM25/hybrid retrieval, GPU acceleration, or managed vector storage (switching does not migrate existing local vectors — reindex or migrate with [OVPack](backup-and-restore.md)):

| Backend | `backend` | Multi-Replica | Capabilities |
| --- | --- | --- | --- |
| **VikingDB (Volcengine / BytePlus)** | `volcengine` / `vikingdb` | Yes (cluster/account) | Dense + sparse hybrid, BM25 keywords, Item Search, remote `path_glob` |
| **PostgreSQL + pgvector** | `pgvector` | Yes (cluster-level) | Existing PostgreSQL infra, transactional batch upserts (no native BM25) |
| **NVIDIA cuVS** | `cuvs` (or `local` + `auto_enable`) | No (local disk + GPU) | Single-host GPU dense acceleration |
| **Local (default)** | `local` | No (exclusive lock) | Single-host dev and lightweight self-hosting |
| **Remote HTTP** | `http` | Yes (cluster/account) | Standalone remote vector service |

## VikingDB (Volcengine / BytePlus)

VikingDB is the flagship remote backend for multi-replica production and full-feature retrieval (**BM25 keywords**, **dense + sparse hybrid**, **Item Search**, and per-account vector DBs).

### Volcengine VikingDB (Mainland China)

Use `backend: "volcengine"` with your region and AK/SK (full cloud example: [`examples/cloud/GUIDE.md`](https://github.com/volcengine/OpenViking/blob/main/examples/cloud/GUIDE.md)):

```json
{
  "storage": {
    "workspace": "./data",
    "vectordb": {
      "backend": "volcengine",
      "name": "openviking_context",
      "index_name": "context_index",
      "project": "default",
      "distance_metric": "cosine",
      "sparse_weight": 0.3,
      "volcengine": {
        "region": "cn-beijing",
        "ak": "<your-volcengine-ak>",
        "sk": "<your-volcengine-sk>"
      }
    }
  }
}
```

- **Hybrid & ACL fields**: enable hybrid search with a `volcengine`/`vikingdb` `sparse` or `hybrid` embedding channel and `sparse_weight > 0`. Pre-created remote collections must declare ACL scalar fields (`acl_mode` string, plus indexed `list<string>` `acl_direct_grants` and `acl_inherited_grants` defaulting to `["none"]`).
- **Temporary STS credentials**: include `session_token` only for temporary STS tokens (OpenViking does not auto-refresh STS).

### BytePlus VikingDB (Global / `ap-southeast-1`)

For BytePlus VikingDB, keep `backend: "volcengine"` and set **both** `console_host` and `data_host` without protocol or path (omitting either falls back to Volcengine endpoints):

| Role | Hostname (`ap-southeast-1`) |
| --- | --- |
| Control plane (`volcengine.console_host`) | `vikingdb.ap-southeast-1.byteplusapi.com` |
| Data plane (`volcengine.data_host`) & `embedding.dense.host` | `api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com` |

## Other Vector Backend Examples

### PostgreSQL + pgvector

Install `pip install 'openviking[pgvector]'` and enable **pgvector 0.8.0+** in `public` (`CREATE EXTENSION IF NOT EXISTS vector;`). Cluster-level only (no native BM25 or TTL):

```json
{
  "storage": {
    "vectordb": {
      "backend": "pgvector",
      "name": "context",
      "dimension": 1024,
      "distance_metric": "cosine",
      "pgvector": {
        "host": "${OV_PG_HOST}",
        "port": 5432,
        "user": "${OV_PG_USER}",
        "password": "${OV_PG_PASSWORD}",
        "db_name": "openviking",
        "sslmode": "require",
        "index_type": "hnsw",
        "connection_pool_max_size": 64,
        "async_read_pool_size": 64,
        "connection_pool_write_size": 2
      }
    }
  }
}
```

- `connection_pool_max_size` limits **general-purpose async** connections; `async_read_pool_size` independently limits **async read-only connections** (dense queries, top-level `get`, and stateless reads such as `fetch`, scalar/random/aggregate). Both default to the number of **CPU cores**, for a combined maximum of **2 × CPU cores** (for example, a 32-core host defaults to 32 general-purpose plus 32 read-only connections, at most 64 total). A positive `connection_pool_write_size` reserves writes within the general-purpose limit only. There is no cross-pool combined limit; two default adapters can use up to **4 × CPU cores** database connections in total.
- For example, with `max_connections=100` and two adapters, setting **both** limits to 20 per adapter leaves 20 slots for other clients and PostgreSQL reservations. When upgrading from a configuration that treated `connection_pool_max_size` as a combined limit, set both limits explicitly to retain your previous connection budget.
- For pgvector and openGauss, an omitted `connection_pool_min_size` uses `min(32, connection_pool_max_size)`, so existing smaller maximums remain valid. An explicit minimum above the maximum is rejected.
- Pgvector uses one SQL runtime loop; the async read-only pool opens `autocommit=True` connections on demand and is shared by dense queries and stateless reads. An explicit `async_read_pool_size: 0` selects the CPU core default. The minimum applies only to the general-purpose pools. All pgvector database operations use psycopg 3 async pools.
- Each async dense query refreshes persisted collection metadata, table identity (OID), and index metadata before reusing a cached SQL builder. Queries after a completed collection drop raise `CollectionNotFoundError`, including `limit: 0`. A same-name collection recreated by another replica is loaded with its current schema and validated against the configured dimension, distance, index type, and HNSW build parameters. These catalog reads add per-query overhead; remeasure QPS and P99 when assessing performance.
- `index_type`: `hnsw` supports ≤ **2000 dims** (use `flat` for 4096-dim models); `dsn_env` is an alternative to split fields; `search_implementation: "enhanced"` enables `bd-pgvector` (PG 17, ≤ 2000-dim HNSW). For narrow-directory queries on large tables, add a composite index on `(account_id, rtrim(btrim(uri), '/') text_pattern_ops)`.

### NVIDIA cuVS (Single-Host GPU Dense Search)

Install `cuvs-cu12` and `cupy-cuda12x[ctk]` (`cu13` for CUDA 13; Linux + NVIDIA GPU + Python 3.11+). With `backend: "local"` and `cuvs.auto_enable: true`, queries use GPU when VRAM fits and fall back to CPU automatically (`backend: "cuvs"` fails fast without GPU; GPU indexes are non-persistent; smoke-test via `python examples/cuvs_smoke.py`):

```json
{
  "storage": {
    "vectordb": {
      "backend": "local",
      "cuvs": {
        "auto_enable": true,
        "algorithm": "brute_force",
        "auto_memory_reserve_mb": 1024,
        "auto_background_rebuild": true
      }
    }
  }
}
```

## Related Documentation

- [Storage, Cache, and Queues](storage-and-cache.md) · [Self-Hosted Deployment](../deployment/self-hosted.md) · [Server Configuration](../../reference/config/server.md)
