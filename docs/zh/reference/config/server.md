---
description: OpenViking 服务端配置（ov.conf）的常用完整配方、高频模块示例与全量 Schema 交互检索参考。
---

# 服务端配置（`ov.conf`）

OpenViking 服务端在启动时读取 JSON 配置文件 `ov.conf`。首次配置推荐运行 `openviking-server init`，保存后运行 `openviking-server doctor` 校验环境与模型连通性。

```bash
# 查找顺序：--config → OPENVIKING_CONFIG_FILE → ~/.openviking/ov.conf → /etc/openviking/ov.conf
export OPENVIKING_CONFIG_FILE=/path/to/ov.conf
openviking-server --config /path/to/ov.conf
```

- **环境变量**：`${NAME}` 在加载时替换为进程环境变量值，缺失时中止启动并仅提示变量名与键路径；`$NAME` 与 `${NAME:-default}` 原样保留。
- **修改生效**：`ov.conf` 仅在启动时读取；单 worker 服务支持在 Studio「服务端配置」点击**保存并重启**（含 `${NAME}`/`%VAR%` 时切文件模式编辑），多 worker 需通过部署平台重启。未知字段打印 `WARNING` 并忽略，**`gateway` 段除外**（校验失败）。
- **查阅方式**：上半部分提供直接可用的完整配方与高频模块示例；下半部分提供与 Pydantic 模型自动同步的[全量字段参考](#全量字段参考)（支持搜索与筛选）。

## 常用完整配置

启动前请在[火山方舟模型管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/model)开通模型并在 [API Key 管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)创建密钥（各套餐端点、默认模型与浏览器授权见[云服务接入](../../operate/deployment/cloud-providers.md)）。按部署形态选择一份直接复制：

::: code-group

```json [最小本地]
{
  "service_name": "openviking-server",
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "thinking": false
  },
  "storage": { "workspace": "./data" },
  "server": { "host": "127.0.0.1", "port": 1933 }
}
```

```json [火山云生产（单节点）]
{
  "service_name": "openviking-prod",
  "embedding": {
    "hybrid": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "thinking": false
  },
  "rerank": {
    "provider": "vikingdb",
    "ak": "${VOLCENGINE_AK}",
    "sk": "${VOLCENGINE_SK}",
    "host": "api-vikingdb.vikingdb.cn-beijing.volces.com",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028",
    "threshold": 0.1
  },
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "s3",
      "s3": {
        "bucket": "my-openviking-bucket",
        "region": "cn-beijing",
        "endpoint": "https://tos-s3-cn-beijing.volces.com",
        "access_key": "${TOS_ACCESS_KEY}",
        "secret_key": "${TOS_SECRET_KEY}",
        "use_path_style": false,
        "directory_marker_mode": "nonempty"
      }
    },
    "vectordb": {
      "backend": "volcengine",
      "name": "openviking_context",
      "index_name": "context_index",
      "project": "default",
      "sparse_weight": 0.3,
      "volcengine": {
        "region": "cn-beijing",
        "ak": "${VOLCENGINE_AK}",
        "sk": "${VOLCENGINE_SK}"
      }
    }
  },
  "encryption": {
    "enabled": true,
    "provider": "volcengine_kms",
    "volcengine_kms": {
      "key_id": "d926aa0d-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
      "region": "cn-beijing",
      "access_key": "${VOLCENGINE_AK}",
      "secret_key": "${VOLCENGINE_SK}",
      "key_file": "~/.openviking/openviking-volcengine-root-key.enc"
    },
    "api_key_hashing": { "enabled": true }
  },
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "auth_mode": "api_key",
    "root_api_key": "${OV_ROOT_API_KEY}",
    "public_base_url": "https://ov.your-domain.com"
  }
}
```

```json [多副本共享（高可用）]
{
  "service_name": "openviking-ha",
  "cache": {
    "instances": {
      "default": {
        "provider": "redis",
        "params": {
          "mode": "sentinel",
          "endpoints": ["redis://sentinel-1:26379", "redis://sentinel-2:26379"],
          "master_name": "mymaster",
          "password_env": "OPENVIKING_REDIS_PASSWORD",
          "default_ttl_seconds": 0
        }
      }
    }
  },
  "storage": {
    "agfs": {
      "backend": "s3",
      "s3": {
        "bucket": "my-openviking-bucket",
        "region": "cn-beijing",
        "endpoint": "https://tos-s3-cn-beijing.volces.com",
        "access_key": "${TOS_ACCESS_KEY}",
        "secret_key": "${TOS_SECRET_KEY}",
        "use_path_style": false,
        "directory_marker_mode": "nonempty",
        "cache_enabled": false
      },
      "coordination": { "provider": "cache", "instance": "default" },
      "pathlock": { "provider": "postgres", "postgres_dsn_env": "OV_PATHLOCK_PG_DSN", "lock_expire_secs": 30.0 },
      "queuefs": { "mode": "shared", "backend": "postgres", "postgres_dsn_env": "OV_QUEUE_PG_DSN", "postgres_lease_seconds": 60 }
    },
    "vectordb": {
      "backend": "volcengine",
      "name": "openviking_context",
      "project": "default",
      "volcengine": { "region": "cn-beijing", "ak": "${VOLCENGINE_AK}", "sk": "${VOLCENGINE_SK}" }
    },
    "task_store": {
      "provider": "postgres",
      "params": { "host": "${OV_PG_HOST}", "port": 5432, "user": "${OV_PG_USER}", "password": "${OV_PG_PASSWORD}", "database": "openviking", "sslmode": "require" }
    }
  },
  "memory": {
    "session_auto_commit": { "enabled": true, "idle_backend": "redis" }
  },
  "expiry": {
    "service_name": "openviking-ha",
    "cache": { "instance": "default" },
    "shard_count": 128
  },
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "workers": 2,
    "auth_mode": "api_key",
    "root_api_key": "${OV_ROOT_API_KEY}",
    "temp_upload": { "default_mode": "shared" },
    "account_store": {
      "provider": "postgres",
      "params": {
        "host": "${OV_PG_HOST}",
        "port": 5432,
        "user": "${OV_PG_USER}",
        "password": "${OV_PG_PASSWORD}",
        "database": "openviking",
        "credential_storage": "hash",
        "credential_lookup_key": "${OV_CREDENTIAL_KEY}"
      }
    }
  }
}
```

:::

## 高频模块配置

### 模型配置（`embedding` / `vlm` / `query_planner` / `rerank`）

四个模型段各自独立校验，未配置 `query_planner` 时回退 `vlm`，配置有效凭据即自动启用 `rerank`：

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "temperature": 0,
    "max_retries": 3,
    "thinking": false
  },
  "query_planner": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "thinking": false
  },
  "rerank": {
    "provider": "vikingdb",
    "ak": "${VOLCENGINE_AK}",
    "sk": "${VOLCENGINE_SK}",
    "host": "api-vikingdb.vikingdb.cn-beijing.volces.com",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028",
    "threshold": 0.1,
    "max_input_tokens": 0
  }
}
```

- **混合检索与音视频**：开启稠密 + 稀疏混合检索时，将 `embedding.dense` 换为 `embedding.hybrid` 并设 `storage.vectordb.sparse_weight > 0`；开启方舟音视频理解设 `vlm.media.enabled: true`（详见下方[全量字段参考](#全量字段参考)）。
- **主备凭据故障转移**：`embedding.{dense,sparse,hybrid}`、`vlm` 与 `query_planner` 均支持有序 `credentials` 数组（索引 `0` 最高优先；`rerank` 不支持）：

```json
{
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "credentials": [
      { "id": "primary", "api_key": "${ARK_API_KEY_PRIMARY}" },
      { "id": "backup", "api_key": "${ARK_API_KEY_BACKUP}" }
    ]
  }
}
```

<details>
<summary><b>其他模型提供商速查（OpenAI、Azure、Codex、Gemini、Kimi、GLM、Ollama 等）</b></summary>

| 用途 | `provider` | `api_base` / 鉴权 | 示例 `model` | 关键附加项 |
|---|---|---|---|---|
| Embedding | `vikingdb` | `ak`、`sk`、`region: "cn-beijing"` | `bge_large_zh` | 维度 `1024` |
| Embedding | `openai` / `azure` | `https://api.openai.com/v1` / Azure 端点 | `text-embedding-3-small` | `encoding_format: "float"`、`extra_body` |
| Embedding | `gemini` / `ollama` / `jina` / `voyage` | 对应 `api_key`（Ollama `http://127.0.0.1:11434/v1`） | `gemini-embedding-2` / `nomic-embed-text` | Gemini 配 `query_param`/`document_param` |
| Embedding | `local` | 需 `pip install "openviking[local-embed]"` | `bge-small-zh-v1.5-f16` | 固定维度 `512` |
| VLM | `openai` / `openai-codex` | `https://api.openai.com/v1` 或 Codex OAuth | `gpt-5.4` / `gpt-5.6-terra` | `reasoning_effort`；Codex OAuth 免 `api_key` |
| VLM | `kimi` / `glm` / `litellm`（Ollama） | 对应订阅端点或 `http://127.0.0.1:11434` | `kimi-code` / `glm-5v-turbo` / `ollama/llama3.1` | Ollama 设 `extra_request_body: {"think": false}` |
| Rerank | `openai` / `cohere` / `litellm` / `jev` | 对应 `api_key`（`openai` 另必填 `api_base`） | 按服务商填写 | `jev` 支持 `api_url`、`mode: "noul"\|"choice"` |

其余兼容提供商（`dashscope`、`minimax`、`cohere`、`litellm`）按对应 `provider` 与凭据填入即可；BytePlus ModelArk / VikingDB 端点见[云服务接入](../../operate/deployment/cloud-providers.md)。

</details>

### 存储、向量库与缓存（`storage` / `cache`）

为避免与运维文档重复，各后端的完整搭建与调优请直达对应专题页：

| 能力 | 推荐配置 | 专题与说明 |
|---|---|---|
| **对象存储（AGFS S3）** | 火山引擎 TOS（`use_path_style: false`、`directory_marker_mode: "nonempty"`） | 多进程设 `cache_enabled: false`；MinIO / AWS S3 保持 `use_path_style: true`；本地挂载 NAS 用 `backend: "local_to_nas"` |
| **向量数据库** | 火山引擎 VikingDB（`backend: "volcengine"`） | BytePlus Host、`pgvector`、NVIDIA `cuVS` 示例见[向量后端](../../operate/storage/vector-backends.md)；远端集合须预建 ACL 标量字段 |
| **缓存、多写、锁与队列** | 共享 Redis `cache` / PostgreSQL PathLock & QueueFS | V2 主备多写、CacheFS、PostgreSQL QueueFS 建表与权限见[存储、缓存与队列](../../operate/storage/storage-and-cache.md)（SQLite 锁/队列禁放 NFS） |
| **元数据统一存储** | `storage.meta_store`（`sqlite` 或 `http`） | 一次托管 Account / Task / Watch / Compile；独立拆分关系型存储建表 SQL 见 `openviking/service/sql/` |

### HTTP 服务、角色与默认策略（`server`）

> `server` 段由 `ServerConfig` 校验（独立于下方的 `ov.conf.schema.json`），核心字段与子配置集中如下。

| 字段 | 默认值 | 作用 |
|---|---|---|
| `server.host` / `port` / `workers` | `"127.0.0.1"` / `1933` / `1` | 监听地址、端口与 Uvicorn worker 数（各 worker 加载相同 `roles`） |
| `server.roles` | `["api", "queue_worker", "scheduler"]` | 可通过 `--roles` 拆分进程；OAuth 与内嵌网关须**三角色同进程** |
| `server.auth_mode` / `root_api_key` | 自动推断 / `null` | `"dev"`、`"api_key"`、`"trusted"`、`"oidc"`、`"ldap"`（见[身份认证](../../operate/security/authentication.md)） |
| `server.public_base_url` / `upload_signed_ttl_seconds` | `null` / `600` | MCP 上传/下载对外基准 URL（`OPENVIKING_PUBLIC_BASE_URL` 优先）与签名有效期 |
| `server.temp_upload.default_mode` | `"local"` | 多副本须设 `"shared"`（单次上限 `512 MiB`、保留 `12 h`） |
| `server.executor_threads` / `timeout_keep_alive` | `64` / `5` | 线程池上限与空闲 keep-alive（应高于上游 LB 超时） |
| `server.with_bot` / `bot_api_url` | `false` / `"http://localhost:18790"` | 托管 VikingBot 代理及地址 |
| `server.enable_task_history_cleanup` / `gc_freeze_on_startup` | `true` / `true` | 每 5 分钟清理过期任务历史（只读副本设 `false`）；启动后执行 `gc.freeze()` |
| `server.account_store` | `{"provider": "file"}` | 账号库支持 `file`（只读副本 `read_only: true`）、`postgres`、`mysql`、`redis_mysql`、`sqlite`（SQL 见 `openviking/server/account_stores/sql/`） |
| `server.user_config_defaults` | 内置默认 | 部署级用户默认项：`add_targets.{resource_uri, skill_uri}`、`memory_policy`、`privacy.{mode, restore}`、`auto_commit_policy`（`pending_token_threshold: 150000`、`message_count_threshold: 100`、`idle_timeout_seconds: 86400`、`keep_recent_count: 0`、`min_commit_interval_seconds: 0`） |
| `server.tool_output_externalization` | `enabled: true` | 超长工具输出外置到 `tool-results/`：`threshold_chars: 20000`、`preview_chars: 2000`、`assistant_turn_inline_budget_chars: 100000`、`assistant_turn_preview_budget_chars: 10000`、`min_preview_chars: 1000`、`failure_mode: "preserve_raw"` |
| `server.observability.usage_audit` | `backend: "sqlite"` | 切 `"postgres"` 须先执行 `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql`（升级执行 `002_*`） |
| `server.usage_reporter` | `enabled: false` | 记忆使用事件上报：内置 `file_log`（`path`、`resource_id_env`、`rotation_interval_hours: 1`、`backup_count: 168`）或 `custom`（`class_path`），下游按 `(tenant_id, object_id)` 去重 |

**角色职责（`server.roles`）**：`api` 承载 HTTP / MCP / Studio / `--with-bot`；`queue_worker` 消费 QueueFS 与到期回调；`scheduler` 执行 Watch / Compile / Session idle / 归档清理扫描与到期发布。所有节点均注册 `/health`、`/ready` 及鉴权的 `/api/v1/system/{status,wait,consistency}`；停机时先停生产者、排空消费者与写入再关依赖。

### 检索、解析器、加密与日志要点

- **检索与全文 Grep**：`retrieval.enable_intent` 控制带 `session_id` 的意图规划；`grep.engine` 默认 `"auto"`（达 `10000` 条切远端全文筛选，失败回退文件系统）；VikingDB 全文 Grep 将索引 `content` 截断至 **1 MB**（源文件完整保留）。
- **解析器与网络防护**：自建 GitHub Enterprise / GitLab 须加入 `parsers.code.{github_domains, gitlab_domains, azure_devops_domains, code_hosting_domains}`（亦支持顶层 `code`）。无 GitHub 外网时可设置环境变量 `TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL` 指向内置代理清单或自建镜像；`bot.compile` 并发受 `vlm.max_concurrent` 约束。
- **静态加密**：生产推荐 `encryption.provider: "volcengine_kms"`，Local / HashiCorp Vault 配置与存量迁移见[加密与公网代理](../../operate/security/encryption-and-proxy.md)。
- **日志格式**：`log` 统一控制 Python / Rust / C++ 输出（原生改动须重启），`output: "file"` 写入 `{storage.workspace}/log/openviking.log`，公共 `format` 精确值为 `%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s`。

### 运行时动态配置作用域

通过管理接口（`PATCH /api/v1/admin/configuration` 或账号级接口，三态语义：省略 = 不变，具体值 = 写入，`null` = 清除覆盖）仅可动态修改以下配置项，永不改写 `ov.conf`（详见[管理员 API](../api/admin.md)）：

| 作用域 | 配置项 | 生命周期 | 生效行为 |
|---|---|---|---|
| 集群 | `agent_evolution` | 动态 | 仅 ROOT 可更新，用作集群默认 |
| 账号 | `feishu`、`agent_evolution` | 动态 | ROOT 或本账号 ADMIN 可更新；账号未配 `feishu` 时回退集群，已配时仅 `domain` 回退 |
| 账号 | `github`、`acl` | 动态 | ROOT 或本账号 ADMIN 可更新，无集群回退 |
| 账号 | `output_language_override`、`memory.extraction_enabled` | 动态 | ROOT 或本账号 ADMIN 可更新；`null` 用集群默认，语言设为 `""` 强制自动检测 |
| 账号 | `vlm`、`query_planner`、`parser_api.api_key` | 动态 | 仅 ROOT 可读写；Planner 顺序：账号 `query_planner` → 账号 `vlm` → 集群 `query_planner` → 集群 `vlm` |
| 账号 | `embedding` | 混合 | 仅 ROOT；凭据/重试/并发/熔断动态更新，模型与向量空间仅创建账号时指定 |
| 账号 | `vectordb` | 仅创建时 | 仅 ROOT 创建账号时设置；仅支持远端 `volcengine`、`vikingdb`、`http` 且须预建集合 |

## 全量字段参考

下表直接由 CI 校验的 [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) 自动渲染，涵盖全部 `OpenVikingConfig` 字段、类型、默认值与说明（零手工遗漏）。按模块切换或输入关键词即时过滤，点击字段路径可复制：

<ConfigSchemaExplorer />

## 常见配置排障

| 现象 | 排查项 |
|---|---|
| `Invalid API key` | 核对 `api_key`、`api_base`（按量 vs 套餐端点）、账号权限及已导出的 `${NAME}` 环境变量 |
| `Vector dimension mismatch` | 确保 `embedding.*.dimension`、`storage.vectordb.dimension` 与模型输出及已有集合一致 |
| `VLM request timeout` | 检查网络连通性，调高 `vlm.timeout` 或降低 `vlm.max_concurrent` |
| `Rate limit exceeded`（`429`） | 降低 `embedding.max_concurrent` / `vlm.max_concurrent`，必要时提升配额 |
| PostgreSQL PathLock 异常 | 检查 `ragfs/postgres` 原生绑定、已导出 `postgres_dsn_env`、UTF8 编码与一致的 `service_name` |

## 相关文档

- [客户端配置（`ovcli.conf`）](./client.md) · [网关配置](./gateway.md)
- [`openviking-server` CLI 参考](../cli/openviking-server.md) · [云服务接入](../../operate/deployment/cloud-providers.md)
- [向量后端](../../operate/storage/vector-backends.md) · [存储与缓存](../../operate/storage/storage-and-cache.md) · [加密与公网代理](../../operate/security/encryption-and-proxy.md)
