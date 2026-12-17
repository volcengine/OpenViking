---
description: 配置和调优 OpenViking 向量后端，涵盖 PostgreSQL + pgvector（含目录过滤索引优化）、NVIDIA cuVS GPU 加速与 BytePlus VikingDB。
---

# 向量后端

OpenViking 默认使用本地嵌入式向量存储（`storage.vectordb.backend: "local"`）。当需要多副本共享存储、GPU 加速稠密检索或云托管向量库时，可按场景切换以下后端。

| 后端 | `storage.vectordb.backend` | 支持多副本共享 | 适用场景 |
| --- | --- | --- | --- |
| Local（默认） | `local` | 否（独占 workspace 锁） | 单机开发与轻量自建 |
| PostgreSQL + pgvector | `pgvector` | 是（集群级） | 复用既有 PostgreSQL 基础设施、事务级批量写入 |
| NVIDIA cuVS | `cuvs`（或 `local` + `auto_enable`） | 否（本地持久化 + GPU 索引） | 单机 GPU 加速稠密向量检索 |
| 火山引擎 / BytePlus VikingDB | `volcengine` / `vikingdb` | 是（集群级或账号级） | 云托管向量数据库 |
| 远程 HTTP | `http` | 是（集群级或账号级） | 外部独立向量服务 |

> 切换向量后端**不会**自动迁移已有本地向量。请在新集合中重建索引（或通过 [OVPack 备份与恢复](backup-and-restore.md)迁移）并验收后再下线旧存储。

---

## PostgreSQL + pgvector

通过有界的 `psycopg2` 连接池将 collection 元数据、稠密向量、标量字段和稀疏倒排记录存入 PostgreSQL。

### 安装与配置

1. 安装可选依赖并在 `public` schema 启用 **pgvector 0.8.0+**：
   ```bash
   pip install 'openviking[pgvector]'
   ```
   ```sql
   CREATE EXTENSION IF NOT EXISTS vector;
   SELECT extversion FROM pg_extension WHERE extname = 'vector';
   ```
   连接账号需具备 `public` schema 访问权限及建表/建索引权限（并发初始化由 advisory lock 串行化，元数据保存在 `_ov_collection_meta` 与 `_ov_index_<collection>`）。独立部署请使用不同数据库或集合名，切勿与 openGauss 共用集合名。
2. 选择 **分字段模式（推荐）** 或 **DSN 模式**配置 PostgreSQL 连接（两者互斥，显式配置 `dsn_env` 与分字段冲突；分字段模式原样传递含特殊字符的 `password` 且加载时自动展开 `${ENV_VAR}`）：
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
   若使用 DSN 模式，省略所有分字段并在环境变量中配置 `OV_POSTGRES_DSN`（支持 `sslmode`、`sslrootcert` 等参数）：
   ```bash
   export OV_POSTGRES_DSN='host=127.0.0.1 port=5432 dbname=openviking user=ov password=CHANGE_ME'
   ```
3. 合并到 `ov.conf`（仅支持集群级；账号级独立 `vectordb` 当前仅接受 `http`、`volcengine`、`vikingdb`）：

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

### 索引与连接池参数

| 参数（`pgvector.*`） | 默认值 | 说明 |
| --- | --- | --- |
| `dsn_env` | `OV_POSTGRES_DSN` | 保存 DSN 的环境变量名（DSN 模式，与分字段互斥） |
| `host`、`port`、`user`、`password`、`db_name`、`sslmode` | `127.0.0.1`、`5432`、`postgres`、`""`、`openviking`、`prefer` | 分字段模式参数（`password` 原样传递并支持 `${ENV_VAR}` 展开；`sslmode` 可选 `disable`/`allow`/`prefer`/`require`/`verify-ca`/`verify-full`） |
| `index_type` | `flat` | 精确 `flat` 检索或原生 `hnsw` 近似检索 |
| `connection_pool_min_size` | `1` | 每个 adapter 的最小总连接数 |
| `connection_pool_max_size` | `10` | 每个 adapter 的最大总连接数 |
| `connection_pool_write_size` | `0` | 从最大连接数中预留给写池的连接数（需 `< max_size`；`0` 表示共享池） |
| `m` | `16` | HNSW 每层连接数（`2`–`100`） |
| `ef_construction` | `64` | HNSW 构建候选列表（`4`–`1000`，至少 `2 * m`） |
| `ef_search` | `100` | HNSW 检索候选列表（`1`–`1000`，重连即生效无需重建） |
| `candidate_limit` | `1000` | sparse/hybrid/时间衰减每路候选数上限（`1`–`10000`） |

关键限制：

- **维度上限：** 全精度 `vector` 在 `flat` 下支持 1–16000 维，但原生 HNSW 最多支持 **2000 维**。4096 维模型请保持 `index_type: "flat"`（暂未实现 `halfvec`、二值量化和 IVFFlat）。
- **读写分池：** 设置 `connection_pool_write_size > 0` 可隔离高并发读导致的写连接等待（每池保留 10 秒等待超时，两池不互借连接，重启生效）。
- **距离度量：** 支持 `cosine`、`l2`、`ip`、`l1`（分数越高越靠前）。Cosine 检索从 flat、HNSW 和 hybrid 稠密候选中排除零向量，纯 sparse 查询仍保留。
- **能力边界：** 批量 upsert 支持事务回滚；不支持 TTL 写入与原生 BM25（grep 走文件系统回退，content 仍限 1 MB）。仅共享 pgvector 不能让本地 workspace 支持多进程并发（见[自建服务部署](../deployment/self-hosted.md)）。

### 原生与增强检索实现

`pgvector.search_implementation` 仅接受 `"native"`（默认社区 pgvector SQL）和 `"enhanced"`（字节跳动增强版 `ov_filtered_knn` envelope-v1，支持 PostgreSQL 17 及 ≤2000 维全精度 HNSW）。旧配置 `filtered_knn` 和 `unfiltered_use_native` 已移除。

- `enhanced` 在 `_connect()` 时校验扩展能力且不自动回退；升级扩展或切换模式后须重启服务。
- 稠密分页使用 `candidate_k = limit + offset` 与 `search_width = max(配置值, candidate_k)`，硬上限为 `100000`（超限抛出 `ValueError` / SQLSTATE `22023`）。
- `eligible_memory_limit` 在 64 位扩展下接受 1 MiB–4 GiB（默认 64 MiB；32 位上限 1 GiB）。
- 升级 `bd-pgvector` 后，如需为存量集合启用 `_ov_vector_nonzero` 存储标记优化，在维护窗口显式执行 `collection.create_index("default", collection.get_index_meta_data("default"))`（会重写表并阻塞写入，需 `TEMP`、表所有权、schema `USAGE` 和函数 `EXECUTE` 权限）。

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

### 目录过滤复合表达式索引调优

路径过滤会将 `PathScope(uri, depth)`（`depth < 0`：子树，`0`：精确路径，`> 0`：相对层级）与 `account_id`、`level`（`0`=L0、`1`=L1、`2`=L2）编译为带 `CASE/btrim/rtrim` 归一化表达式的 SQL。普通 `uri` B-tree 索引无法命中该表达式，导致 L2 窄目录查询退化为整租户扫描。

OpenViking **不会**自动创建该索引。大规模多租户表若存在大量窄目录过滤查询，可在评估后手动构建复合表达式索引（线上建议 `CREATE INDEX CONCURRENTLY`，配合 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` 验证，不需要时用 `DROP INDEX` 回退）：

```sql
-- 将 public."context" 替换为实际 collection 表名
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

该索引可显著降低窄目录与空目录扫描开销（flat 检索仍可通过 Bitmap Scan 命中并保持精确），但覆盖整个租户根目录的查询收益有限。

---

## NVIDIA cuVS（GPU 稠密向量检索）

`cuvs` 后端沿用本地持久化存储、标量/路径预过滤、稀疏检索和故障恢复，仅将纯稠密向量检索交给 NVIDIA cuVS。

### 环境与安装

需要 Linux（`x86_64` 或 `aarch64`）、受支持的 NVIDIA GPU（源码构建要求 Ampere+）、兼容 CUDA 驱动及 **Python 3.11+**（cuVS 26.06）。按宿主机 CUDA 大版本安装（保留 CuPy 的 `[ctk]` 以提供 CUDA 头文件）：

```bash
# CUDA 12
pip install cuvs-cu12 'cupy-cuda12x[ctk]' --extra-index-url=https://pypi.nvidia.com

# CUDA 13
pip install cuvs-cu13 'cupy-cuda13x[ctk]' --extra-index-url=https://pypi.nvidia.com
```

### 显式 cuVS 模式与显存感知自动模式

- **显式 `backend: "cuvs"`** 在 GPU/cuVS 不可用时直接报错。建议先以 `brute_force` 验证精确检索，数据量增大后再切 `cagra`（传入 `build_params`：`graph_degree`、`intermediate_graph_degree`、`build_algo: "nn_descent"` 与 `search_params`：`itopk_size`、`search_width`）：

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

- **显存感知自动模式（`backend: "local"` + `cuvs.auto_enable: true`）** 在空闲显存足够容纳 `(预估占用 * auto_memory_safety_factor) + auto_memory_reserve_mb` 时自动使用 GPU，显存不足或过滤候选数不超过 `auto_filter_native_threshold`（默认 `2000`）/ `auto_path_filter_native_threshold`（默认 `200`）时平滑回退到原生 CPU 索引：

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

开启 `auto_background_rebuild` 后，连续写入会按 `auto_rebuild_debounce_ms` 合并为后台异步重建，期间查询走原生 CPU 索引不排队。内部 Python 批量导入方也可用 `async with backend.bulk_ingest(ctx=ctx):` 延迟至退出 `with` 上下文块时触发一次重建。

### 请求微批处理、显存估算与使用限制

- **请求微批处理（仅支持 `brute_force` 且 `max_concurrent_gpu_searches: 1`）：** 开启 `micro_batching_enabled: true`，设置 `micro_batching_max_batch_size`（`1`–`8`）与 `micro_batching_max_wait_ms`（`0`–`100`），可将同快照、同过滤器和同 top-k 的并发请求合批为一次 GPU 矩阵检索。
- **显存估算：** 常驻向量占用为 `N * D * 4` 字节（`float32`）或 `* 2`（显式 `float16`）；CAGRA 另需约 `N * graph_degree * 4` 字节（构建期需 `N * intermediate_graph_degree * 4`），每条缓存 filter bitset 约 `ceil(N / 32) * 4` 字节，另加约 327 MiB CUDA 上下文基线（如 100 万 × 1024 维 brute-force 常驻约 3.9 GiB）。
- **数值与生命周期限制：** 原生 CPU 回退采用逐向量 `int8` 量化，而 cuVS 采用 `float32`/`float16`，因此微小分数与排序差异属预期行为。Sparse/hybrid 查询在 `fallback_to_native: true` 时回退原生索引。GPU 索引**不持久化**，进程重启或写入后需计入从本地存储重建的耗时。
- **最小验证（无需 VLM/Embedding）：** `python examples/cuvs_smoke.py`（可附加 `--algorithm cagra` 或 `--dtype float16`）。

---

## BytePlus VikingDB（自建服务端接入）

自建开源 OpenViking 服务端连接亚太（柔佛 `ap-southeast-1`）BytePlus VikingDB 时，使用 `backend: "volcengine"` 并**同时**配置不含协议与路径的 `console_host` 和 `data_host`（省略任一字段会回退到火山引擎柔佛端点；已有 `host` 仅用于 API Key 数据面，不覆盖 AK/SK 端点）：

| 用途 | 主机名 |
| --- | --- |
| Collection 与 Index 管理（`console_host`） | `vikingdb.ap-southeast-1.byteplusapi.com` |
| 数据写入、检索与 Embedding（`data_host`） | `api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com` |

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

仅在使用临时 STS 凭据时于两处同时填写 `session_token`（长期凭据省略；过期时须同步替换 AK、SK 与 Token，OpenViking 不会自动刷新 STS）。请分别验证管理面、Embedding 与数据面权限，并单独配置 `vlm` 以支持摘要与记忆提取。最新模型与端点见 [BytePlus VikingDB SDK 文档](https://docs.byteplus.com/en/docs/VikingDB/sdk_installation_and_initializationv2)。

## 相关文档

- [存储、缓存与队列](storage-and-cache.md)
- [自建服务部署](../deployment/self-hosted.md) 与 [云服务接入](../deployment/cloud-providers.md)
- [服务端配置参考](../../reference/config/server.md)
