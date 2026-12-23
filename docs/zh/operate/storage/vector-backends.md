---
description: 配置 OpenViking 向量后端，优先推荐火山引擎 / BytePlus VikingDB，并提供 PostgreSQL pgvector 与 NVIDIA cuVS 示例。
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

## 其他向量后端示例

### PostgreSQL + pgvector

安装 `pip install 'openviking[pgvector]'` 并在 PostgreSQL `public` schema 启用 **pgvector 0.8.0+**（`CREATE EXTENSION IF NOT EXISTS vector;`），仅支持集群级配置（不支持原生 BM25 与 TTL）：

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

- `connection_pool_max_size` 限制**通用异步池**的连接总数，`async_read_pool_size` 独立限制**异步只读连接**（稠密查询、顶层 `get`、以及 `fetch`、scalar/random/aggregate 等无需事务的读），两者默认均为 **64**。`connection_pool_write_size` 只从通用池上限中预留写连接。没有合并上限；两个默认 adapter 最多合计使用 256 条数据库连接。
- 例如，`max_connections=100` 且有两个 adapter 时，每个 adapter 将**两个上限都设为 20**，可给其他客户端及数据库保留连接合计留下 20 个名额。从将 `connection_pool_max_size` 作为总上限的配置升级时，请显式设置两个上限，以维持原有连接预算。
- pgvector 与 openGauss 未显式配置 `connection_pool_min_size` 时，使用 `min(32, connection_pool_max_size)`，存量较小上限配置仍然有效；显式最小值超过上限仍会报错。
- pgvector 使用统一 SQL runtime 事件循环；异步只读池按需建立 `autocommit=True` 连接，供稠密查询和无事务只读操作共享。显式设置 `async_read_pool_size: 0` 表示使用默认值 64。最小连接数仅对通用池生效。pgvector 的数据库操作全部使用 psycopg 3 异步池。
- 异步稠密查询在首次加载集合时读取并校验一次集合元数据、表身份（OID）和索引元数据，之后复用缓存的 SQL 构造器；正常热查询只发送一条取 TopK 的 `SELECT`（`BEGIN`、`SET LOCAL`、`COMMIT` 仍按搜索需要保留）。`output_fields` 显式请求的列直接进入搜索 SQL；实际表缺少 `content` 时返回数据库缺列错误，不再用 `NULL` 占位。搜索 SQL 耗时与连接池等待分别记录，超过 **500 ms** 记录慢查询并按集合限频触发索引诊断；只有确认 HNSW 索引缺失或无效时才告警，不会仅凭耗时推断。原生稠密查询在物理 HNSW 索引缺失时可能退化为顺序扫描；`search_implementation: "enhanced"`（`bd-pgvector`）会把物理 HNSW 索引传给 `ov_filtered_knn(...::regclass)`，索引缺失时直接抛出 PostgreSQL `UndefinedTable` 错误，不会回退顺序扫描。本实例成功删除集合后，下一次查询抛出 `CollectionNotFoundError`（`limit: 0` 也遵循此规则）；其他副本删除并同名重建后，已缓存的实例不会主动发现新表或新配置。
- `index_type`：`hnsw` 仅支持 ≤ **2000 维**（4096 维模型须用 `flat`）；也可用 `dsn_env` 替代分字段连接；`search_implementation: "enhanced"` 支持 `bd-pgvector`（PG 17 且 ≤ 2000 维 HNSW）。大表窄目录查询建议对 `(account_id, rtrim(btrim(uri), '/') text_pattern_ops)` 建复合索引。

### NVIDIA cuVS（单机 GPU 稠密检索）

安装 `cuvs-cu12` 与 `cupy-cuda12x[ctk]`（CUDA 13 用 `cu13`，Linux + NVIDIA GPU + Python 3.11+）。设为 `backend: "local"` 并开启 `cuvs.auto_enable: true` 时显存充足自动走 GPU、不足自动回退 CPU（显式 `backend: "cuvs"` 不可用时直接报错；GPU 索引不持久化，冒烟验证 `python examples/cuvs_smoke.py`）：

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

## 相关文档

- [存储、缓存与队列](storage-and-cache.md) · [自建服务部署](../deployment/self-hosted.md) · [服务端配置参考](../../reference/config/server.md)
