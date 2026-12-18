---
description: OpenViking 服务端配置（ov.conf）的最小示例、各模块 JSON 配置与字段列表参考。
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
- **完整 JSON Schema**：[`ov.conf.schema.json`](/schemas/ov.conf.schema.json)（由 Pydantic 自动导出并受 CI 校验，可在编辑器 `json.schemas` 中关联获取补全）。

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

**`embedding` 字段列表**（通道为 `dense`、`sparse` 或 `hybrid`；开启混合检索用 `hybrid` 或 `dense` + `sparse` 并设 `storage.vectordb.sparse_weight > 0`）：

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `max_concurrent` | integer（`>= 1`） | `10` | 入库文档向量化最大并发（查询向量化不受限） |
| `max_retries` | integer（`>= 0`） | `3` | 瞬态错误重试次数（`429` 退避 `5s`–`120s`，其他 `0.5s`–`8s`） |
| `text_source` | `"content_only"` / `"summary_first"` | `"content_only"` | 文本向量化来源（原文优先或摘要优先） |
| `max_input_tokens` | integer | `4096` | 原文向量化估算 token 上限 |
| `circuit_breaker` | object | `failure_threshold: 5`、`reset_timeout: 60`、`max_reset_timeout: 600` | 连续瞬态失败熔断阈值及半开探测退避间隔（秒） |
| `<channel>.provider` | `volcengine`、`vikingdb`、`openai`、`azure`、`gemini`、`ollama`、`jina`、`voyage`、`dashscope`、`minimax`、`cohere`、`litellm`、`local` | `"local"` | 仅 `volcengine`、`vikingdb` 支持 `sparse`/`hybrid` |
| `<channel>.model` / `api_base` / `api_key` | string | — | 模型名、端点与密钥（`vikingdb` 使用 `ak`、`sk`、`region`） |
| `<channel>.dimension` | integer（`> 0`） | 模型默认 | 向量维度，必须与模型输出及向量集合一致（`local` 固定 `512`） |
| `<channel>.input` | `"text"` / `"multimodal"` | `"text"` | `"multimodal"` 支持文本、图片及以图搜图 |
| `<channel>.batch_size` | integer | — | 单次请求批大小 |
| `<channel>.encoding_format` / `extra_body` | `"float"`\|`"base64"` / object | — | 仅 OpenAI / Azure 兼容接口 |
| `<channel>.credentials` | array | `[]` | 有序主备凭据数组（索引 `0` 优先级最高） |

**`vlm` / `query_planner` 字段列表：**

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `volcengine`、`openai`、`openai-codex`、`kimi`、`glm`、`litellm` | — | 模型后端（`openai-codex` 走 Responses API） |
| `model` / `api_base` / `api_key` | string | — | 模型名、端点与密钥（Codex OAuth 可省略 `api_key`） |
| `thinking` | boolean | `false` | 火山方舟思考模式开关 |
| `temperature` | float / `null` | `null` | 采样温度（`null` 不传该字段，沿用服务端默认） |
| `reasoning_effort` | string | 未设置 | `openai`、`azure`、`kimi`、`glm`、`openai-codex` 推理强度 |
| `max_concurrent` / `max_retries` | integer | `32` / `3` | 最大并发与瞬态错误重试次数（`0` 关闭） |
| `timeout` / `keepalive_expiry` | float（秒） | `600.0` / SDK 默认 | 单次请求超时；OpenAI 兼容空闲连接保活（`0` 关闭复用） |
| `extra_headers` / `extra_request_body` | object | `{}` | 附加请求头与 Completion 请求体（如 Ollama `{"think": false}`） |
| `credentials` / `backup` | array / object | `[]` / `null` | 有序主备凭据数组（支持 `failback_timeout_seconds: 600`、`failback_request_count: 50`）；单层备用 VLM |
| `media.enabled` / `max_concurrent` / `video_fps` | bool / int / float | `false` / `2` / `1.0` | 音视频理解开关、并发与采样帧率（`0.2`–`5.0`；超时 `file_processing_timeout: 1800`） |

**`rerank` 字段列表：**

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `vikingdb`、`openai`、`cohere`、`litellm`、`jev` / `null` | `null` | 省略时按凭据推断；不支持 `credentials` 与 `max_retries` |
| `ak` / `sk` / `region` / `host` | string | `region: "cn-beijing"` | VikingDB 鉴权与数据面地址（BytePlus 设 `ap-southeast-1` 及对应 host） |
| `model_name` / `model_version` | string | `doubao-seed-rerank` / `251028` | VikingDB Rerank 模型名与版本 |
| `api_key` / `api_base` / `model` | string | — | OpenAI 兼容、Cohere、LiteLLM、Jev 凭据与端点 |
| `threshold` | float（`0.0`–`1.0`） | `0.1` | 最低重排分阈值（仅过滤重排分；请求级 `score_threshold` 优先） |
| `max_input_tokens` / `timeout` | int（`0` 或 `>= 128`）/ float | `0` / `30.0` | 每对 query-document 估算 token 上限（`0` 不截断）；请求超时（秒） |
| `api_url` / `mode` / `candidates_visible` | URL / `"noul"`\|`"choice"` / bool | `null` / `"noul"` / `false` | 仅 Jev（`choice` 建议设 `threshold: 0`） |

**主备凭据故障转移示例（`credentials`）：**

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

默认本地部署使用 `local` 文件/向量存储，并通过统一的 `storage.meta_store`（`sqlite`）托管 Account / Task / Watch / Compile 四类元数据（配置 `meta_store` 后无需再单独配置 `task_store` / `compile_store` / `watch_store` / `server.account_store`）：

```json
{
  "storage": {
    "workspace": "./data",
    "agfs": { "backend": "local" },
    "vectordb": { "backend": "local", "name": "context" },
    "meta_store": {
      "provider": "sqlite",
      "params": {
        "encryption_key": "${OV_META_ENCRYPTION_KEY}",
        "busy_timeout_ms": 5000
      }
    }
  }
}
```

**`storage` 与 `cache` 字段列表：**

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `storage.workspace` | path | `"./data"` | 本地数据根目录 |
| `storage.agfs.backend` | `"local"`、`"local_to_nas"`、`"s3"`、`"memory"` | `"local"` | 文件与元数据后端（`"local_to_nas"` 为挂载 NAS 启用并行 grep；`"s3"` 支持火山引擎 TOS 等） |
| `storage.agfs.s3` | object | — | `bucket`、`region`、`endpoint`、`access_key`、`secret_key`、`prefix`、`use_ssl: true`、`use_path_style`（TOS 设 `false`、MinIO/AWS 设 `true`）、`directory_marker_mode`（TOS 设 `"nonempty"`）、`cache_enabled`（多进程设 `false`） |
| `storage.agfs.cachefs` | object | `backend: "local"` | 查询结果缓存层，可设为 `backend: "cache"` 复用共享 Redis |
| `storage.agfs.coordination` | object | `provider: "memory"` | Watch 选主与版本号协调：`"memory"`、`"sqlite"`（禁放 NFS）、`"cache"`（多节点必填） |
| `storage.agfs.pathlock` | object | `provider: "filesystem"`、`lock_expire_secs: 30.0` | 路径锁：`"filesystem"`、`"memory"`、`"sqlite"`（禁放 NFS）、`"postgres"`（`postgres_dsn_env`）、`"cache"`（Redis） |
| `storage.agfs.queuefs` | object | `mode: "shared"`、`backend: "sqlite"` | 任务队列：`"sqlite"`、`"cache"`、`"postgres"`（`postgres_dsn_env`、`postgres_lease_seconds: 60`）、`"memory"` |
| `storage.agfs.backups` | object / `null` | `null` | V2 异步主备多写配置；详见[存储、缓存与队列](../../operate/storage/storage-and-cache.md) |
| `storage.vectordb.backend` | `local`、`volcengine`、`vikingdb`、`pgvector`、`cuvs`、`http`、`opengauss` | `"local"` | 向量后端（生产推荐火山引擎 VikingDB；BytePlus、`pgvector`、`cuVS` 示例见[向量后端](../../operate/storage/vector-backends.md)） |
| `storage.vectordb.name` / `project` | string | `"context"` / `"default"` | 集合名与项目名 |
| `storage.vectordb.distance_metric` / `dimension` | `"cosine"`\|`"l2"`\|`"ip"` / int | `"cosine"` / 跟随 Embedding | 距离度量与向量维度 |
| `storage.vectordb.sparse_weight` / `enable_path_glob` | float / bool | `0.0` / 后端默认 | 稀疏向量权重（`> 0` 启用混合检索）；远端 `path_glob`（VikingDB 默认开启） |
| `storage.meta_store` | `provider`: `"sqlite"` / `"http"` | 未设置（推荐单机配 `sqlite`） | 统一托管 Account / Task / Watch / Compile 四类元数据（必填 32 字节 base64 `encryption_key`；`http` 另配 `base_url`、`token`；不可与独立 Store 混配） |
| `storage.task_store` / `compile_store` / `watch_store` | `provider`: `sqlite`、`mysql`、`postgres`、`file` | 新部署 `task_store` 自动用 `sqlite`，其余默认 `file` | 仅需拆分不同数据库时单独配置（多实例共用同库与 `service_name`，SQL 见 `openviking/service/sql/`；`watch_store` 非 `file` 必填 `credential_encryption_key`） |
| `cache.instances.<name>` | `provider`: `"redis"` / `"dynamic"` | 须含 `default` | Redis `params`：`mode`（`standalone`/`cluster`/`sentinel`）、`endpoints`（`redis://`/`rediss://`）、`username`、`password_env`、`pool_size: 32`、`connect_timeout_ms: 10000`、`command_timeout_ms: 5000`（`> 0`）、`default_ttl_seconds: 300` |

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

**`server` 字段列表：**

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `host` / `port` | IP / integer | `"127.0.0.1"` / `1933` | HTTP 监听地址与端口 |
| `workers` | integer（`>= 1`） | `1` | Uvicorn worker 数（各 worker 加载相同 `roles`） |
| `roles` | `api`、`queue_worker`、`scheduler` 数组 | 全部三角色 | 可用 `--roles` 拆分进程；OAuth 与内嵌网关须**三角色同进程** |
| `auth_mode` / `root_api_key` | `"dev"`、`"api_key"`、`"trusted"`、`"oidc"`、`"ldap"` / string | 自动推断 / `null` | 鉴权模式与 Root API Key（见[身份认证](../../operate/security/authentication.md)） |
| `executor_threads` / `timeout_keep_alive` | integer | `64` / `5`（秒） | asyncio 线程池上限；空闲 keep-alive（应高于上游 LB 超时） |
| `cors_origins` / `profile_enabled` | string[] / bool | `["*"]` / `false` | 跨域来源白名单；允许请求 `profile=1` 输出性能剖析 |
| `with_bot` / `bot_api_url` | bool / URL | `false` / `"http://localhost:18790"` | 托管 VikingBot API 代理及地址 |
| `public_base_url` / `upload_signed_ttl_seconds` | URL / integer | `null` / `600`（秒） | MCP 对外基准 URL（`OPENVIKING_PUBLIC_BASE_URL` 优先）与签名有效期 |
| `temp_upload` | `default_mode`: `"local"` / `"shared"` | `"local"`、`512 MiB`、`12 h` | 临时上传模式（多副本须设 `"shared"`）与保留策略 |
| `enable_task_history_cleanup` / `gc_freeze_on_startup` | bool / bool | `true` / `true` | 每 5 分钟清理过期任务历史（只读副本设 `false`）；启动后 `gc.freeze()` |
| `agent_evolution.enabled` | boolean | `false` | 集群默认是否抽取 case / trajectory / experience |
| `account_store` | `file`、`postgres`、`mysql`、`redis_mysql`、`sqlite` | 由 `meta_store` 托管或默认 `"file"` | 仅未配 `storage.meta_store` 时单独指定（只读副本 `read_only: true`；关系型 SQL 见 `openviking/server/account_stores/sql/`，`credential_storage` 支持 `"hash"`/`"encrypted"`） |
| `user_config_defaults` | object | 内置默认 | 部署级用户默认项：`add_targets.{resource_uri, skill_uri}`、`memory_policy`、`privacy`、`auto_commit_policy`（`pending_token_threshold` `0`–`1000000`、`message_count_threshold` `0`–`1000`、`idle_timeout_seconds` `0` 或 `300`–`604800`、`keep_recent_count` `0`–`500`、`min_commit_interval_seconds` `0`–`604800`） |
| `tool_output_externalization` | object | `enabled: true` | 超长工具输出外置到 `tool-results/`：`threshold_chars: 20000`、`preview_chars: 2000`、`assistant_turn_inline_budget_chars: 100000`、`assistant_turn_preview_budget_chars: 10000`、`min_preview_chars: 1000`、`failure_mode`: `"preserve_raw"`/`"reject"`/`"preview_only"` |
| `observability.usage_audit` | `backend`: `"sqlite"` / `"postgres"` | `"sqlite"` | 用量与审计库；切 `"postgres"` 须预执行 `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql`（升级执行 `002_*`） |
| `usage_reporter` | `sinks`: `file_log` / `custom` | `enabled: false` | 记忆使用事件上报（`file_log` 配 `path`、`resource_id_env`、`rotation_interval_hours: 1`、`backup_count: 168`；按 `(tenant_id, object_id)` 去重） |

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

**字段列表：**

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `retrieval.enable_intent` / `apply_rerank_to_context` | bool / bool | `true` / `false` | 带 `session_id` 时做意图规划；在上下文配额前用 `rerank` 重排候选 |
| `retrieval.recall_intent_timeout_s` / `recall_rewrite_timeout_s` | float（秒） | `5.0` / `30.0` | 意图规划与摘要改写超时（超时均优雅回退） |
| `grep.engine` / `switch_to_remote_threshold` | `"auto"`\|`"fulltext"`\|`"fs"` / int | `"auto"` / `10000` | 达阈值切换远端全文筛选（失败回退文件系统；VikingDB 索引 `content` 截断至 **1 MB**，原文保留） |
| `glob.engine` / `switch_to_remote_threshold` | `"fs"`\|`"auto"` / int | `"fs"` / `100` | `"auto"` 在支持远端 `path_glob` 的后端按阈值切换 |
| `memory.extraction_enabled` / `session_skill_extraction_enabled` | bool / bool | `true` / `false` | 会话提交时抽取长期记忆 / 可复用 Skill |
| `memory.eager_prefetch` / `prefetch_search_topn` | bool / int | `true` / `5` | 抽取前预取已有记忆开关与条数 |
| `memory.custom_templates_dir` / `link_enabled` | path / bool | `""` / `false` | 自定义记忆模板目录；读写记忆链接元数据 |
| `memory.session_auto_commit` | `enabled`、`idle_backend`: `"local"`\|`"redis"` | `false` / `"local"` | 设为 `"redis"` 时必填顶层 `expiry`（`service_name`、`cache.instance` 须 `default_ttl_seconds: 0`、`shard_count: 128`、`publisher_separate_process: true`） |
| `queue_workers.<queue>.max_concurrent` | integer（`>= 1`） | `4`（`external_task: 10`） | 五类异步队列消费并发（修改须重启） |
| `parsers.pdf` | `strategy`: `"auto"`\|`"local"`\|`"mineru"` | `"auto"` | 可配 `mineru_endpoint`、`mineru_token`、`mineru_timeout: 300.0`、`mineru_bodys` |
| `parsers.code` | 白名单数组 | 公共代码托管 | `github_domains`、`gitlab_domains`、`azure_devops_domains`、`code_hosting_domains`（无 GitHub 外网可设环境变量 `TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL`） |
| `parsers.directory` | `preserve_structure` / `max_files` / `max_depth` / `max_concurrent` | `true` / `null` / `10` / `4` | 目录导入并发全事件循环共享；`max_files`/`max_depth` 在 Understanding 路由生效 |
| `parsers.feishu` / `anydoc` | object | `domain: "https://open.feishu.cn"` / `enabled: true` | 飞书文档与表格导入；Office/EPUB 解析（其余内置：`image`、`audio`、`video`、`markdown`、`html`、`text`、`webfeed`） |
| `parser_api` / `compile_api` / `bot.compile` / `rules` | object | 未启用 / 默认 | 外部 Understanding 解析 API、远程 Compile Runtime、Bot Compile 并发（受 `vlm.max_concurrent` 约束）与 Compiled Rule（见[规则（Beta）](../../features/rules.md)） |

## 加密与日志（`encryption` / `log`）

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": { "key_file": "~/.openviking/master.key" },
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

**字段列表：**

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `encryption.enabled` | boolean | `false` | 启用文件级 AES-GCM 静态加密（不自动加密存量明文） |
| `encryption.provider` | `"local"`、`"volcengine_kms"`、`"vault"` | `"local"` | 根密钥提供方（云上生产推荐 `volcengine_kms`，完整配置与迁移见[加密与公网代理](../../operate/security/encryption-and-proxy.md)） |
| `encryption.local` | `key_file` / `root_key`（64 位十六进制，互斥） | `~/.openviking/master.key` | 本地根密钥 |
| `encryption.volcengine_kms` | `key_id`、`region`、`access_key`、`secret_key`、`key_file` | `region: "cn-beijing"` | 火山引擎 KMS 参数 |
| `encryption.vault` | `address`、`token`、`mount_point`、`kv_mount_point`、`kv_version` | `transit` / `secret` / `1` | HashiCorp Vault Transit + KV 参数 |
| `encryption.api_key_hashing.enabled` | boolean | `false` | 仅文件账号存储：Argon2id 单向哈希保存 API Key（独立于文件加密） |
| `log.level` | `DEBUG`、`INFO`、`WARNING`、`ERROR`、`CRITICAL` | `"INFO"` | 统一控制 Python / Rust / C++ 日志阈值（原生组件改动须重启） |
| `log.output` | `"stdout"`、`"stderr"`、`"file"` 或路径 | `"stdout"` | `"file"` 写入 `{storage.workspace}/log/openviking.log` |
| `log.rotation` / `rotation_days` / `rotation_interval` | bool / int / `"midnight"`\|`"H"`\|`"D"`\|`"W0"`–`"W6"` | `true` / `3` / `"midnight"` | Python 日志轮转并通知 Rust 重开（固定格式：`%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s`） |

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
