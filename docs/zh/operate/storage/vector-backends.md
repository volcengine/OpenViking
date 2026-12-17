---
description: 配置和调优 OpenViking 向量后端，涵盖 VikingDB（火山引擎与 BytePlus）、PostgreSQL + pgvector（含目录过滤索引优化）与 NVIDIA cuVS GPU 加速。
---

# 向量后端

OpenViking 默认使用本地嵌入式向量库（`storage.vectordb.backend: "local"`）。需要多副本共享、BM25/混合检索、GPU 加速或云托管向量库时，按场景切换以下后端（切换不自动迁移旧向量，须重建索引或用 [OVPack](backup-and-restore.md) 迁移）：

| 后端 | `backend` | 多副本共享 | 特性支持 |
| --- | --- | --- | --- |
| **VikingDB（火山引擎 / BytePlus）** | `volcengine` / `vikingdb` | 是（集群级/账号级） | 稠密 + 稀疏混合检索、BM25 关键词检索、Item 聚合、远端 `path_glob` |
| **PostgreSQL + pgvector** | `pgvector` | 是（集群级） | 复用既有 PostgreSQL、事务级批量写入（不含原生 BM25） |
| **NVIDIA cuVS** | `cuvs`（或 `local` + `auto_enable`） | 否（本地存储 + GPU） | 单机 GPU 加速稠密检索 |
| **Local（默认）** | `local` | 否（独占 workspace 锁） | 单机开发与轻量自建 |
| **远程 HTTP** | `http` | 是（集群级/账号级） | 独立远程向量服务 |

## VikingDB（火山引擎 / BytePlus）

VikingDB 是生产多副本与全功能检索（**BM25 关键词检索**、**Hybrid 稠密+稀疏混合检索**、**Item 聚合检索**及账号级独立向量库）的首选远端后端。

### 火山引擎 VikingDB（中国大陆）

使用 `backend: "volcengine"` 并填写地域与 AK/SK（完整云上示例见 [`examples/cloud/GUIDE.md`](https://github.com/volcengine/OpenViking/blob/main/examples/cloud/GUIDE.md)）：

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

- **混合检索与 ACL 预建字段**：开启混合检索时配置 `embedding` 的 `volcengine`/`vikingdb` `sparse` 或 `hybrid` 通道并将 `sparse_weight > 0`；远端预建集合须包含 ACL 标量字段（`acl_mode` 字符串，以及带标量索引的 `list<string>` `acl_direct_grants`、`acl_inherited_grants`，默认 `["none"]`）。
- **临时 STS 凭据**：仅在使用临时密钥时补充 `session_token`（OpenViking 不自动刷新 STS，过期须同步轮换 AK/SK/Token）。

### BytePlus VikingDB（全球 / 亚太柔佛）

连接 BytePlus（如 `ap-southeast-1`）沿用 `backend: "volcengine"`，额外**同时**配置不含协议与路径的 `console_host` 与 `data_host`（省略任一字段会回退至火山引擎端点）：

| 用途 | 主机名（`ap-southeast-1`） |
| --- | --- |
| 管理面（`volcengine.console_host`） | `vikingdb.ap-southeast-1.byteplusapi.com` |
| 数据面（`volcengine.data_host`）与 `embedding.dense.host` | `api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com` |

## PostgreSQL + pgvector

安装 `pip install 'openviking[pgvector]'` 并在 PostgreSQL `public` schema 启用 **pgvector 0.8.0+**（`CREATE EXTENSION IF NOT EXISTS vector;`）。推荐使用**分字段模式**（与 `dsn_env` 互斥，`password` 原样传递并自动展开 `${ENV_VAR}`；仅支持集群级配置）：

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

| 关键参数（`pgvector.*`） | 默认值 | 说明 |
| --- | --- | --- |
| `dsn_env` | `OV_POSTGRES_DSN` | DSN 模式环境变量名（与分字段互斥） |
| `index_type` | `flat` | `flat`（1–16000 维）或 `hnsw`（≤ **2000 维**；4096 维须保持 `flat`） |
| `connection_pool_min_size` / `max_size` / `write_size` | `1` / `10` / `0` | 读写连接池；`write_size > 0` 隔离高并发写等待（需 `< max_size`） |
| `m` / `ef_construction` / `ef_search` | `16` / `64` / `100` | HNSW 构建与检索参数（`ef_search` 重连生效） |
| `search_implementation` | `native` | `native`（社区 SQL）或 `enhanced`（`bd-pgvector` `ov_filtered_knn`，支持 PG 17 且 ≤2000 维 HNSW，不自动回退） |

- **能力边界**：支持 `cosine`/`l2`/`ip`/`l1` 与事务批量 upsert；不支持 TTL 与原生 BM25（`grep` 走文件系统回退）。
- **窄目录过滤索引调优**：多租户大表频繁执行 L2 窄目录查询时，可手动建复合表达式索引（线上建议 `CREATE INDEX CONCURRENTLY` 并 `ANALYZE`）：

```sql
CREATE INDEX CONCURRENTLY context_account_uri_scope_idx
ON public."context" (
    account_id,
    (CASE WHEN uri IS NULL THEN NULL
          WHEN btrim(uri) = '' OR rtrim(btrim(uri), '/') = '' THEN '/'
          ELSE rtrim(btrim(uri), '/') END) text_pattern_ops
);
```

## NVIDIA cuVS（GPU 稠密检索）

沿用本地持久化存储与标量/稀疏过滤，仅将纯稠密检索交由 GPU（需 Linux、NVIDIA GPU、CUDA 驱动与 Python 3.11+）：

```bash
pip install cuvs-cu12 'cupy-cuda12x[ctk]' --extra-index-url=https://pypi.nvidia.com  # CUDA 13 用 cu13
```

- **显式模式（`backend: "cuvs"`）**：GPU 不可用直接报错；先用 `algorithm: "brute_force"` 验证，大规模数据可切 `cagra`；`brute_force` + `max_concurrent_gpu_searches: 1` 支持开启 `micro_batching_enabled` 合批检索。
- **显存感知自动模式（`backend: "local"` + `cuvs.auto_enable: true`）**：显存充足时自动走 GPU，不足或候选数低于阈值（默认 `2000` / 路径过滤 `200`）平滑回退 CPU，配合 `auto_background_rebuild: true` 防抖重建：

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

> 注意：GPU 索引**不持久化**（重启或写入后需重建）；100 万 × 1024 维 `float32` 常驻显存约 3.9 GiB；最小冒烟验证 `python examples/cuvs_smoke.py`。

## 相关文档

- [存储、缓存与队列](storage-and-cache.md) · [自建服务部署](../deployment/self-hosted.md) · [服务端配置参考](../../reference/config/server.md)
