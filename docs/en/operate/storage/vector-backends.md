---
description: Configure and tune OpenViking vector backends, including VikingDB (Volcengine and BytePlus), PostgreSQL + pgvector (with directory-filtering index), and NVIDIA cuVS GPU acceleration.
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

## PostgreSQL + pgvector

Install `pip install 'openviking[pgvector]'` and enable **pgvector 0.8.0+** in `public` (`CREATE EXTENSION IF NOT EXISTS vector;`). Split-field mode is recommended (mutually exclusive with `dsn_env`; `password` preserves special chars and expands `${ENV_VAR}`; cluster-level only):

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
        "index_type": "flat",
        "connection_pool_max_size": 10,
        "connection_pool_write_size": 2
      }
    }
  }
}
```

| Key Field (`pgvector.*`) | Default | Notes |
| --- | --- | --- |
| `dsn_env` | `OV_POSTGRES_DSN` | Env var holding DSN (mutually exclusive with split fields) |
| `index_type` | `flat` | `flat` (1–16000 dim) or `hnsw` (≤ **2000 dim**; keep `flat` for 4096-dim models) |
| `connection_pool_min_size` / `max_size` / `write_size` | `1` / `10` / `0` | Dedicated write pool when `write_size > 0` (must be `< max_size`) |
| `m` / `ef_construction` / `ef_search` | `16` / `64` / `100` | HNSW build & search knobs (`ef_search` applies on reconnect) |
| `search_implementation` | `native` | `native` (community SQL) or `enhanced` (`bd-pgvector` `ov_filtered_knn`, PG 17, ≤2000-dim HNSW, no auto-fallback) |

- **Limits**: supports `cosine`/`l2`/`ip`/`l1` and transactional batch upsert; no TTL or native BM25 (`grep` falls back to filesystem).
- **Narrow-directory index tuning**: for large multi-tenant tables with frequent L2 directory-filtered queries, add this composite expression index (`CREATE INDEX CONCURRENTLY` + `ANALYZE`):

```sql
CREATE INDEX CONCURRENTLY context_account_uri_scope_idx
ON public."context" (
    account_id,
    (CASE WHEN uri IS NULL THEN NULL
          WHEN btrim(uri) = '' OR rtrim(btrim(uri), '/') = '' THEN '/'
          ELSE rtrim(btrim(uri), '/') END) text_pattern_ops
);
```

## NVIDIA cuVS (GPU Dense Retrieval)

Keeps local persistence and scalar/sparse filtering while offloading dense vector search to GPU (requires Linux, NVIDIA GPU, CUDA driver, Python 3.11+):

```bash
pip install cuvs-cu12 'cupy-cuda12x[ctk]' --extra-index-url=https://pypi.nvidia.com  # cu13 for CUDA 13
```

- **Explicit mode (`backend: "cuvs"`)**: fails fast if GPU/cuVS is unavailable; start with `algorithm: "brute_force"`, switch to `cagra` at larger scale; `brute_force` + `max_concurrent_gpu_searches: 1` supports `micro_batching_enabled`.
- **VRAM-aware auto mode (`backend: "local"` + `cuvs.auto_enable: true`)**: activates GPU when free VRAM fits and falls back smoothly to CPU on low VRAM or small filtered sets (defaults `2000` / path `200`), with debounced background rebuilds:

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
        "auto_background_rebuild": true
      }
    }
  }
}
```

> Notes: GPU indexes are **not persisted** (rebuild on restart/writes); 1M × 1024-dim `float32` uses ~3.9 GiB VRAM; smoke-test with `python examples/cuvs_smoke.py`.

## Related Documentation

- [Storage, Cache, and Queues](storage-and-cache.md) · [Self-Hosted Deployment](../deployment/self-hosted.md) · [Server Configuration](../../reference/config/server.md)
