---
description: OpenViking 服务端配置（ov.conf）的最小示例与各模块 JSON 配置参考。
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
- **完整 JSON Schema**：[`ov.conf.schema.json`](/schemas/ov.conf.schema.json)（由 Pydantic 自动导出并受 CI 校验，可在编辑器 `json.schemas` 中关联获取全部字段补全）。

## 最小示例

启动前请在[火山方舟模型管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/model)开通模型并在 [API Key 管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)创建密钥（各套餐端点、默认模型与浏览器授权见[云服务接入](../../operate/deployment/cloud-providers.md)）：

```json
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

## 模型配置（`embedding` / `vlm` / `query_planner` / `rerank`）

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

- **混合检索与音视频**：开启稠密 + 稀疏混合检索时，将 `embedding.dense` 换为 `embedding.hybrid` 并设 `storage.vectordb.sparse_weight > 0`；开启方舟音视频理解设 `vlm.media.enabled: true`（`video_fps` 默认 `1.0`）。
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

## 存储与缓存（`storage` / `cache`）

默认本地文件与本地向量库（`backend: "local"`）。生产云上推荐使用 **火山引擎 TOS** + **火山引擎 VikingDB**：

```json
{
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
        "directory_marker_mode": "nonempty",
        "cache_enabled": false
      }
    },
    "vectordb": {
      "backend": "volcengine",
      "name": "openviking_context",
      "index_name": "context_index",
      "project": "default",
      "distance_metric": "cosine",
      "sparse_weight": 0.3,
      "volcengine": {
        "region": "cn-beijing",
        "ak": "${VOLCENGINE_AK}",
        "sk": "${VOLCENGINE_SK}"
      }
    }
  }
}
```

- **对象存储 / NAS**：MinIO、AWS S3 等保持 `use_path_style: true`、`directory_marker_mode: "empty"`；本地挂载 NAS 用 `agfs.backend: "local_to_nas"`。
- **其他向量后端**：BytePlus VikingDB、`pgvector`、NVIDIA `cuVS` 示例见[向量后端](../../operate/storage/vector-backends.md)；远端集合须预建 ACL 标量字段。
- **缓存、多写、锁与队列**：共享 Redis `cache`、V2 主备多写、PostgreSQL PathLock 与 QueueFS 详见[存储、缓存与队列](../../operate/storage/storage-and-cache.md)（SQLite 锁/队列禁放 NFS）。
- **元数据与任务存储**：可用 `storage.meta_store`（`sqlite` 或 `http`）统一托管 Account / Task / Watch / Compile，或分别配置 `task_store`、`compile_store`、`watch_store`（支持 `file`/`sqlite`/`mysql`/`postgres`，建表 SQL 见 `openviking/service/sql/`）。

## HTTP 服务、角色与默认策略（`server`）

```json
{
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "workers": 1,
    "roles": ["api", "queue_worker", "scheduler"],
    "auth_mode": "api_key",
    "root_api_key": "${OV_ROOT_API_KEY}",
    "public_base_url": "https://ov.your-domain.com",
    "cors_origins": ["*"],
    "temp_upload": { "default_mode": "local" },
    "account_store": { "provider": "file" },
    "user_config_defaults": {
      "privacy": { "mode": "off", "restore": true },
      "auto_commit_policy": {
        "pending_token_threshold": 150000,
        "message_count_threshold": 100,
        "idle_timeout_seconds": 86400,
        "keep_recent_count": 0
      }
    },
    "tool_output_externalization": {
      "enabled": true,
      "threshold_chars": 20000,
      "preview_chars": 2000,
      "failure_mode": "preserve_raw"
    }
  }
}
```

- **鉴权与角色**：`auth_mode` 支持 `"dev"`、`"api_key"`、`"trusted"`、`"oidc"`、`"ldap"`（见[身份认证](../../operate/security/authentication.md)）；`roles` 可通过 `--roles` 拆分为 `api`（HTTP/MCP/Studio/`--with-bot`）、`queue_worker`（队列消费）、`scheduler`（定时扫描），OAuth 与内嵌网关须**三角色同进程**。
- **账号与审计存储**：`account_store` 另支持 `postgres`、`mysql`、`redis_mysql`、`sqlite`（SQL 见 `openviking/server/account_stores/sql/`；只读副本设 `params.read_only: true`）；`observability.usage_audit` 默认 `sqlite`，切 `postgres` 需预执行 `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql`；`usage_reporter` 支持 `file_log` 或 `custom`（按 `(tenant_id, object_id)` 去重）。
- **多副本与调优**：多副本须设 `temp_upload.default_mode: "shared"`；只读副本设 `enable_task_history_cleanup: false`；`timeout_keep_alive`（默认 `5` 秒）应高于上游 LB 空闲超时。

## 检索、记忆与解析器（`retrieval` / `grep` / `memory` / `parsers`）

```json
{
  "retrieval": {
    "enable_intent": true,
    "apply_rerank_to_context": false
  },
  "grep": { "engine": "auto", "switch_to_remote_threshold": 10000 },
  "glob": { "engine": "fs", "switch_to_remote_threshold": 100 },
  "memory": {
    "extraction_enabled": true,
    "eager_prefetch": true,
    "session_skill_extraction_enabled": false,
    "session_auto_commit": { "enabled": false, "idle_backend": "local" }
  },
  "queue_workers": {
    "add_resource": { "max_concurrent": 4 },
    "external_parse": { "max_concurrent": 4 },
    "reindex": { "max_concurrent": 4 },
    "session_commit": { "max_concurrent": 4 },
    "external_task": { "max_concurrent": 10 }
  },
  "parsers": {
    "pdf": { "strategy": "auto", "mineru_endpoint": null, "mineru_token": null },
    "code": { "github_domains": ["github.com", "github.example.com"] },
    "directory": { "preserve_structure": true, "max_depth": 10, "max_concurrent": 4 },
    "feishu": { "app_id": "${FEISHU_APP_ID}", "app_secret": "${FEISHU_APP_SECRET}", "domain": "https://open.feishu.cn" },
    "anydoc": { "enabled": true }
  }
}
```

- **全文 Grep**：`grep.engine: "auto"` 在范围内记录数达阈值时切远端全文筛选（失败回退文件系统）；VikingDB 全文 Grep 将索引 `content` 截断至 **1 MB**（源文件完整保留）。
- **分布式自动提交**：`memory.session_auto_commit.idle_backend: "redis"` 须配顶层 `expiry`（引用 `default_ttl_seconds: 0` 的 Redis `cache` 实例）。
- **代码托管与离线语法包**：自建 GitLab / Azure DevOps 加入 `parsers.code.{gitlab_domains, azure_devops_domains, code_hosting_domains}`；无 GitHub 外网时设置 `TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL` 指向内置代理清单或自建镜像。
- **外部扩展服务**：支持外部 `parser_api`（Understanding 解析）、`compile_api`（远程 Compile Runtime）、`bot.compile`（并发受 `vlm.max_concurrent` 约束）及 `rules`（Compiled Rule，见[规则（Beta）](../../features/rules.md)）。

## 加密与日志（`encryption` / `log`）

```json
{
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
  "log": {
    "level": "INFO",
    "output": "file",
    "rotation": true,
    "rotation_days": 3,
    "rotation_interval": "midnight"
  }
}
```

- **加密提供方**：生产推荐 `volcengine_kms`；Local / HashiCorp Vault 配置及存量明文迁移见[加密与公网代理](../../operate/security/encryption-and-proxy.md)。
- **日志格式**：`log` 统一控制 Python / Rust / C++ 输出（原生改动须重启），`output: "file"` 写入 `{storage.workspace}/log/openviking.log`，固定格式为 `%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s`。

## 运行时动态配置作用域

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

## 常见配置排障

| 现象 | 排查项 |
|---|---|
| `Invalid API key` | 核对 `api_key`、`api_base`（按量 vs 套餐端点）、账号权限及已导出的 `${NAME}` 环境变量 |
| `Vector dimension mismatch` | 确保 `embedding.*.dimension`、`storage.vectordb.dimension` 与模型输出及已有集合一致 |
| `VLM request timeout` | 检查网络连通性，调高 `vlm.timeout` 或降低 `vlm.max_concurrent` |
| `Rate limit exceeded`（`429`） | 降低 `embedding.max_concurrent` / `vlm.max_concurrent`，必要时提升配额 |
| PostgreSQL PathLock 异常 | 检查 `ragfs/postgres` 原生绑定、已导出 `postgres_dsn_env`、UTF8 编码与一致的 `service_name` |

## 相关文档

- [客户端配置（`ovcli.conf`）](./client.md) · [网关配置](./gateway.md) · [完整 JSON Schema](/schemas/ov.conf.schema.json)
- [`openviking-server` CLI 参考](../cli/openviking-server.md) · [云服务接入](../../operate/deployment/cloud-providers.md)
- [向量后端](../../operate/storage/vector-backends.md) · [存储与缓存](../../operate/storage/storage-and-cache.md) · [加密与公网代理](../../operate/security/encryption-and-proxy.md)
