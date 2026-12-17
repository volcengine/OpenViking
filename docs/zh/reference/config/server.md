---
description: OpenViking 服务端配置（ov.conf）的完整示例、模型提供商、存储后端、服务角色与运维参数参考。
---

# 服务端配置（`ov.conf`）

OpenViking 服务端启动时读取 JSON 配置文件 `ov.conf`。首次配置建议运行 `openviking-server init`，保存后运行 `openviking-server doctor` 校验环境与模型连通性。

> **完整 JSON Schema**：[`ov.conf.schema.json`](/schemas/ov.conf.schema.json)（由 `OpenVikingConfig` 自动导出并受 CI 校验）。建议在编辑器中通过 `json.schemas` 关联该文件获取字段补全与校验。

## 最小示例

以下为最小可运行 `ov.conf`（需先在[火山方舟控制台](https://console.volcengine.com/ark/region:ark+cn-beijing/model)开通模型并在 [API Key 管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)创建密钥，或执行 `openviking-server init` 浏览器授权，详见[云服务接入](../../operate/deployment/cloud-providers.md)）。下文各节均为独立片段，按需合并到同一份配置中；未知字段会被忽略并打印启动 `WARNING`，**`gateway` 段除外**（未知字段直接校验失败）。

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

## 加载顺序、环境变量与作用域

**文件查找顺序**：`--config /path/to/ov.conf` → `OPENVIKING_CONFIG_FILE` → `~/.openviking/ov.conf` → `/etc/openviking/ov.conf`。

- **环境变量替换**：`${NAME}` 在加载时替换为进程环境变量，缺失时中止启动并仅输出变量名与键路径；`$NAME` 与 `${NAME:-default}` 原样保留。
- **修改生效方式**：`ov.conf` 仅在启动时读取；单 worker 服务支持在 Studio「服务端配置」点击**保存并重启**（`POST /api/v1/admin/restart`，含 `${NAME}`/`%VAR%` 字面量时请切换文件模式编辑），多 worker 需通过部署平台重启。
- **运行时覆盖**：动态管理接口（`PATCH /api/v1/admin/configuration` 或账号级接口）永不改写 `ov.conf`，变更持久化到 `runtime_config`，采用三态语义（省略 = 不变，具体值 = 写入/替换，`null` = 清除覆盖），详见[管理员 API](../api/admin.md)。

| 作用域 | 配置项 | 生命周期 | 生效行为 |
|---|---|---|---|
| 集群 | `agent_evolution` | 动态 | 仅 ROOT 可更新，用作集群默认 |
| 账号 | `feishu`、`agent_evolution` | 动态 | ROOT 或本账号 ADMIN 可更新；账号未配 `feishu` 时回退集群，已配时仅 `domain` 回退集群 |
| 账号 | `github`、`acl` | 动态 | ROOT 或本账号 ADMIN 可更新，无集群回退 |
| 账号 | `output_language_override`、`memory.extraction_enabled` | 动态 | ROOT 或本账号 ADMIN 可更新；`null` 用集群默认，语言设为 `""` 强制自动检测 |
| 账号 | `vlm`、`query_planner`、`parser_api.api_key` | 动态 | 仅 ROOT 可读写；Planner 顺序：账号 `query_planner` → 账号 `vlm` → 集群 `query_planner` → 集群 `vlm` |
| 账号 | `embedding` | 混合 | 仅 ROOT；凭据/重试/并发/熔断动态更新，模型与向量空间仅创建账号时指定 |
| 账号 | `vectordb` | 仅创建时 | 仅 ROOT 创建账号时设置；仅支持远端 `volcengine`、`vikingdb`、`http` 且须预建集合与索引 |

## 顶层配置

下文专节说明：`embedding`、`vlm`、`query_planner`、`rerank`、`rules`、`retrieval`、`grep`、`glob`、`cache`、`storage`、`server`、`memory`、`expiry`、`queue_workers`、`parsers`、`parser_api`、`compile_api`、`bot`、`encryption`、`log`、`runtime_config`。其余顶层项：

| 配置项 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `service_name` | string | `"openviking-server"` | 部署标识，隔离协调状态、关系型存储与 Redis 命名空间 |
| `default_account`、`default_user` | string | `"default"` | 默认账号与默认用户 |
| `enable_default_resources` | boolean | `true` | 补齐默认本地 Embedding/VectorDB 与默认账号；关闭后 `api_key` 模式可无集群资源启动 |
| `output_language_override` | string | `""` | 强制摘要与记忆输出语言（`""` 自动识别） |
| `allow_private_networks` | boolean | `false` | 允许抓取私网 URL（回环、链路本地、云元数据地址始终拒绝） |
| `semantic`、`connector`、`git`、`telemetry` | object | 内置默认 / 未启用 | L0/L1 长度限制、外部 Connector、快照版本后端（`local`/`s3`）、OTel 链路追踪 |
| `oauth`、`gateway`、`prompts`、`ingest` | object | 未启用 / 默认 | 见 [OAuth](../../operate/security/oauth.md)、[网关配置](./gateway.md)、[Prompt 定制](../../features/prompts.md)、[日志导入](../../agents/log-ingestion.md) |

## 模型配置

### 火山方舟 / BytePlus ModelArk 端点与默认模型

配置前请在[火山方舟模型管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/model)开通对应模型并在 [API Key 管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)创建密钥（也可用 `openviking-server init` 一键授权，详见[云服务接入](../../operate/deployment/cloud-providers.md)）。最新模型与向量化说明见[方舟模型发布记录](https://docs.volcengine.com/docs/ark/model-release-announcement?lang=zh)与[向量化文档](https://docs.volcengine.com/docs/ark/vectorization?lang=zh)。

| 接入方式 | `api_base` | 默认 Embedding 模型 | 默认 VLM 模型 |
|---|---|---|---|
| 火山方舟按量付费 | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-embedding-vision-251215` | `doubao-seed-2-1-lite-260915` |
| 火山方舟 Agent Plan | `https://ark.cn-beijing.volces.com/api/plan/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| 火山方舟 Coding Plan | `https://ark.cn-beijing.volces.com/api/coding/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| BytePlus ModelArk 按量付费 | `https://ark.ap-southeast.bytepluses.com/api/v3` | `skylark-embedding-vision-251215` | `seed-2-0-lite-260428` |
| BytePlus Coding Plan | `https://ark.ap-southeast.bytepluses.com/api/coding/v3` | `skylark-embedding-vision` | `dola-seed-2.0-lite` |

> 订阅套餐必须使用对应的套餐端点与无日期后缀模型名；请求 `/api/v3` 会按量计费而不扣减套餐额度。

**主备凭据故障转移（`credentials`）**：`vlm`、`query_planner` 与 `embedding.{dense,sparse,hybrid}` 均支持有序 `credentials` 数组（索引 `0` 优先级最高；省略 `model` 继承父级；Rerank 不支持）：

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

### `embedding`

控制 `dense`、`sparse` 与 `hybrid` 向量化（默认内置本地 `bge-small-zh-v1.5-f16`，维度 `512`）。开启混合检索需搭配 `volcengine` 或 `vikingdb` 的 `hybrid`/`sparse` 通道，并设 `storage.vectordb.sparse_weight > 0`。

**火山方舟 Hybrid（推荐）：**

```json
{
  "embedding": {
    "hybrid": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024,
      "input": "multimodal"
    },
    "max_concurrent": 10,
    "max_retries": 3
  }
}
```

**火山引擎 VikingDB Embedding：**

```json
{
  "embedding": {
    "dense": {
      "provider": "vikingdb",
      "model": "bge_large_zh",
      "dimension": 1024,
      "ak": "${VOLCENGINE_AK}",
      "sk": "${VOLCENGINE_SK}",
      "region": "cn-beijing"
    }
  }
}
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `<channel>.provider` | `"local"` | `volcengine`、`vikingdb`、`openai`、`azure`、`gemini`、`ollama`、`jina`、`voyage`、`dashscope`、`minimax`、`cohere`、`litellm`、`local`（仅 `volcengine`/`vikingdb` 支持 `sparse`/`hybrid`） |
| `<channel>.dimension` / `input` / `batch_size` | 随模型 / `"text"` / — | 向量维度（`local` 固定 `512`）；`"multimodal"` 支持图文与以图搜图；单次批大小 |
| `max_concurrent` / `max_retries` | `10` / `3` | 文档向量化并发上限与瞬态重试次数（`429` 退避 `5s`–`120s`，其他 `0.5s`–`8s`） |
| `text_source` / `max_input_tokens` | `"content_only"` / `4096` | `"content_only"` 或 `"summary_first"`；单条估算 token 上限 |
| `circuit_breaker.{failure_threshold, reset_timeout, max_reset_timeout}` | `5` / `60` / `600` | 连续失败熔断阈值及半开探测退避间隔（秒） |

<details>
<summary><b>其他 Embedding 提供商简表（OpenAI、Azure、Gemini、Ollama、Jina、Voyage 等）</b></summary>

| `provider` | `api_base` / 鉴权 | 示例 `model` | `dimension` | 关键附加字段 |
|---|---|---|---|---|
| `openai` | `https://api.openai.com/v1`，`api_key` | `text-embedding-3-small` | `1536` | `encoding_format: "float"`、`extra_body` |
| `azure` | `https://<res>.openai.azure.com`，`api_key` | `<deployment>` | `3072` | `api_version: "2025-01-01-preview"`、`encoding_format: "float"` |
| `gemini` | `api_key`（需 `google-genai>=1.39.0`） | `gemini-embedding-2` | `3072` | `query_param`、`document_param` |
| `ollama` | `http://127.0.0.1:11434/v1`，`api_key: "ollama"` | `nomic-embed-text` | `768` | — |
| `jina` / `voyage` | `api_key`（Voyage 配 `https://api.voyageai.com/v1`） | `jina-embeddings-v5-text-small` / `voyage-4-lite` | `1024` | — |
| `local` | 需 `pip install "openviking[local-embed]"` | `bge-small-zh-v1.5-f16` | `512` | `cache_dir`、`model_path` |

其余兼容提供商（`dashscope`、`minimax`、`cohere`、`litellm`）按 `provider` 与 `api_base` 填入对应凭据即可，专属参数见 JSON Schema。

</details>

### `vlm`

用于 L0/L1 摘要、记忆抽取及音视频理解的视觉语言模型。

**火山方舟（含可选音视频理解 `media`）：**

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "model": "doubao-seed-2-1-lite-260915",
    "thinking": false,
    "max_concurrent": 32,
    "max_retries": 3,
    "timeout": 600,
    "media": {
      "enabled": true,
      "max_concurrent": 2,
      "video_fps": 1.0
    }
  }
}
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `provider` | — | `volcengine`、`openai`、`openai-codex`、`kimi`、`glm`、`litellm` |
| `thinking` / `temperature` / `reasoning_effort` | `false` / `null` / 未设 | 火山方舟思考模式开关；采样温度；OpenAI/Kimi/GLM/Codex 推理强度 |
| `max_concurrent` / `max_retries` / `timeout` | `32` / `3` / `600.0` | 并发上限、瞬态重试次数与单次请求超时（秒） |
| `credentials` / `failback_timeout_seconds` / `failback_request_count` | `[]` / `600` / `50` | 有序主备凭据及主凭据回切阈值 |
| `backup` | `null` | 单层备用 VLM 配置（不支持嵌套） |
| `extra_headers` / `extra_request_body` / `keepalive_expiry` | `{}` / `{}` / SDK 默认 | 自定义请求头、附加 JSON 体与空闲连接保活（秒，`0` 关闭复用） |
| `media.{enabled, max_concurrent, file_processing_timeout, file_poll_interval, video_fps}` | `false` / `2` / `1800` / `3` / `1.0` | 音视频理解（`video_fps` `0.2`–`5.0`）；方舟支持 `MP3`/`WAV`/`AAC`/`M4A` 与 `MP4`/`AVI`/`MOV` |

<details>
<summary><b>其他 VLM 提供商简表（OpenAI、Codex、Kimi、GLM、Ollama）</b></summary>

| 场景 | `provider` | `api_base` | 示例 `model` | 关键字段 |
|---|---|---|---|---|
| OpenAI / 兼容接口 | `openai` | `https://api.openai.com/v1` | `gpt-5.4` | `api_key`、`reasoning_effort` |
| OpenAI Codex（OAuth / API Key） | `openai-codex` | `https://chatgpt.com/backend-api/codex` 或 `https://api.openai.com/v1` | `gpt-5.6-terra` / `gpt-5.4` | OAuth 无需 `api_key`；支持 `reasoning_effort` |
| Kimi Coding / GLM Coding | `kimi` / `glm` | `https://api.kimi.com/coding` / `https://api.z.ai/api/coding/paas/v4` | `kimi-code` / `glm-5v-turbo` | `api_key` |
| 本地 Ollama（经 LiteLLM） | `litellm` | `http://127.0.0.1:11434` | `ollama/llama3.1` | `api_key: "ollama"`、`extra_request_body: {"think": false}` |

</details>

### `query_planner`

可选轻量模型，用于 `search()` 意图分析、查询扩展和召回摘要改写（字段与 `vlm` 相同，未配置时回退 `vlm`）。可用火山方舟轻量模型，或部署 OpenViking 微调的本地 Ollama 模型（自动匹配内置 Prompt）：

```json
{
  "query_planner": {
    "provider": "litellm",
    "model": "ollama/guoxuter/ov_intent_analysis_sft:v7_q8",
    "api_base": "http://127.0.0.1:11434",
    "temperature": 0.0,
    "timeout": 60,
    "extra_request_body": { "think": false }
  }
}
```

### `rerank`

无独立开关，填入凭据即启用。

**火山引擎 VikingDB Rerank（推荐）：**

```json
{
  "rerank": {
    "provider": "vikingdb",
    "ak": "${VOLCENGINE_AK}",
    "sk": "${VOLCENGINE_SK}",
    "region": "cn-beijing",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028",
    "threshold": 0.1,
    "timeout": 30
  }
}
```

> 连接 BytePlus VikingDB 时补充 `"region": "ap-southeast-1"` 与 `"host": "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com"`。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `provider` | `null`（按凭据推断） | `vikingdb`、`openai`、`cohere`、`litellm`、`jev` |
| `ak` / `sk` / `region` / `host` / `model_name` / `model_version` | `cn-beijing` / `doubao-seed-rerank` / `251028` | VikingDB Rerank 凭据与模型 |
| `api_key` / `api_base` / `model` / `extra_headers` | — | OpenAI 兼容、Cohere、LiteLLM、Jev 凭据与端点 |
| `threshold` / `max_input_tokens` / `timeout` | `0.1` / `0` / `30.0` | 最低重排分（`0.0`–`1.0`）；输入 token 上限（`0` 或 `>= 128`）；超时秒数 |
| `api_url` / `mode` / `candidates_visible` / `log_payloads` | `null` / `"noul"` / `false` / `false` | 仅 Jev（`mode` 可选 `"noul"`/`"choice"`） |

### `rules`

Compiled Rule（Beta）专用编译器、归档清理与 Jev 匹配器配置（详见[规则（Beta）](../../features/rules.md)）：

```json
{
  "rules": {
    "compiler": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "model": "doubao-seed-2-1-lite-260915"
    },
    "compiler_context_window": 0,
    "scenario_irrelevance_threshold": 0.9,
    "archived_retention_days": 30,
    "archived_cleanup_enabled": true,
    "jev_rule_matcher": {
      "provider": "typesafe",
      "api_key": "${JEV_API_KEY}",
      "timeout": 30
    }
  }
}
```

- `compiler` 省略时回退账号 VLM（强制 `thinking=true`）；`compiler_context_window: 0` 自动探测窗口。
- `jev_rule_matcher.provider` 支持 `typesafe`、`vercel`、`openrouter`、`custom`（`custom` 必填 `api_base` 与 `model`）；未配置或调用失败时直接放行（不调 VLM）。

## 检索、Grep 与 Glob

```json
{
  "retrieval": {
    "enable_intent": true,
    "apply_rerank_to_context": false,
    "recall_intent_timeout_s": 5.0,
    "recall_rewrite_timeout_s": 30.0
  },
  "grep": {
    "engine": "auto",
    "switch_to_remote_threshold": 10000
  },
  "glob": {
    "engine": "fs",
    "switch_to_remote_threshold": 100
  }
}
```

| 配置项 | 可选值 / 默认值 | 说明 |
|---|---|---|
| `retrieval.enable_intent` / `apply_rerank_to_context` | `true` / `false` | `search()` 传 `session_id` 时做意图规划；在上下文配额前用 `rerank` 重排候选 |
| `retrieval.recall_intent_timeout_s` / `recall_rewrite_timeout_s` | `5.0` / `30.0` | 意图规划与摘要改写超时（超时均优雅回退，不阻断检索） |
| `grep.engine` / `switch_to_remote_threshold` | `"auto"`（`"auto"`/`"fulltext"`/`"fs"`） / `10000` | `"auto"` 在范围记录数达阈值时走远端全文筛选；`"fulltext"` 始终优先远端；失败回退文件系统 |
| `glob.engine` / `switch_to_remote_threshold` | `"fs"`（`"fs"`/`"auto"`） / `100` | `"auto"` 在支持远端 `path_glob` 的后端（如 VikingDB）上按阈值切换 |

> VikingDB 全文 Grep 仅用于候选筛选，最终仍对原文做正则匹配；索引写入 `content` 截断至 **1 MB**（源文件完整保留）。Session 与受委托范围始终走文件系统。

## 缓存与存储

### `cache`（共享 `CacheRuntime`）

顶层 `cache.instances`（必须含 `default`）供 CacheFS、QueueFS、PathLock、AGFS 协调、多写元数据、分布式 `expiry` 与 `redis_mysql` 共享；无模块引用时不建连。

```json
{
  "service_name": "production",
  "cache": {
    "instances": {
      "default": {
        "provider": "redis",
        "params": {
          "mode": "sentinel",
          "endpoints": ["redis://sentinel-1:26379", "redis://sentinel-2:26379"],
          "master_name": "mymaster",
          "password_env": "OPENVIKING_REDIS_PASSWORD",
          "pool_size": 32,
          "connect_timeout_ms": 1000,
          "command_timeout_ms": 1000,
          "default_ttl_seconds": 300
        }
      }
    }
  },
  "storage": {
    "agfs": {
      "cachefs": { "backend": "cache", "instance": "default" },
      "queuefs": { "backend": "cache", "instance": "default" },
      "coordination": { "provider": "cache", "instance": "default" },
      "pathlock": { "provider": "cache", "instance": "default", "lock_expire_secs": 30.0 }
    }
  }
}
```

- `provider` 支持 `"redis"`（`mode`：`standalone` / `cluster` / `sentinel`；TLS 用 `rediss://`；`command_timeout_ms` 须 `> 0`）或 `"dynamic"`（C ABI `.so`，仅支持 CacheFS/QueueFS）。完整架构见[存储、缓存与队列](../../operate/storage/storage-and-cache.md)。

### `storage.agfs`（文件与对象存储）

**火山引擎 TOS 对象存储示例（推荐，S3 兼容）：**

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
        "prefix": "openviking",
        "use_ssl": true,
        "use_path_style": false,
        "directory_marker_mode": "nonempty",
        "cache_enabled": false
      }
    }
  }
}
```

> 其他 S3 兼容存储按需调整少量字段即可：如 MinIO / AWS S3 保持 `use_path_style: true`、`directory_marker_mode: "empty"`；单机开发用默认 `backend: "local"`，本地挂载 NAS 用 `"local_to_nas"`。

**分布式锁、队列与多写备份示例：**

```json
{
  "storage": {
    "agfs": {
      "backend": "local",
      "coordination": { "provider": "cache", "instance": "default" },
      "pathlock": { "provider": "postgres", "postgres_dsn_env": "OV_PATHLOCK_PG_DSN", "lock_expire_secs": 30.0 },
      "queuefs": { "mode": "shared", "backend": "postgres", "postgres_dsn_env": "OV_QUEUE_PG_DSN", "postgres_lease_seconds": 60 },
      "backups": {
        "initial_partitions": 16,
        "checkpoint_interval_secs": 86400,
        "provider": "filesystem",
        "items": [{ "name": "dr-backup", "backend": "local", "params": { "workspace": "./data/backup" } }]
      }
    }
  }
}
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `storage.workspace` / `skip_process_lock` / `parse_output.mode` | `"./data"` / `false` / `"agfs"` | 数据目录；跳过 `.openviking.lock`（不代表支持多进程写）；解析中间产物位置（`"agfs"`/`"local"`） |
| `agfs.backend` / `timeout` | `"local"` / `10.0` | `"local"`、`"local_to_nas"`（并行目录遍历）、`"s3"`、`"memory"` |
| `agfs.cachefs.{backend, instance, shared_redis_ttl_seconds}` | `"local"` / `"default"` / `0` | 查询缓存层；与 QueueFS/PathLock 共用 Redis 时可缩短缓存 TTL |
| `agfs.coordination.provider` | `"memory"` | Watch 选主与版本号协调：`"memory"`、`"sqlite"`（禁放 NFS/EFS）、`"cache"`（多节点必填） |
| `agfs.pathlock.provider` | `"filesystem"` | `"filesystem"`、`"memory"`、`"sqlite"`（禁放 NFS）、`"postgres"`（PG 13+ UTF8，自动建表）、`"cache"`（Redis） |
| `agfs.queuefs.{mode, backend}` | `"shared"` / `"sqlite"` | `mode`：`"shared"`/`"worker"`；`backend`：`"sqlite"`、`"cache"`、`"postgres"`、`"memory"`（默认始终为 `sqlite`） |

### `storage.vectordb`

**火山引擎 VikingDB 示例（生产推荐）：**

```json
{
  "storage": {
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

> 连接 **BytePlus VikingDB** 时沿用 `backend: "volcengine"`，额外同时设置 `volcengine.console_host`（`vikingdb.ap-southeast-1.byteplusapi.com`）与 `volcengine.data_host`（`api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com`）。远端集合须预建 ACL 标量字段（`acl_mode` 字符串及带索引的 `list<string>` `acl_direct_grants`、`acl_inherited_grants`，默认 `["none"]`）。

**其他后端简例（`pgvector` / `local` + `cuvs`），详见[向量后端](../../operate/storage/vector-backends.md)：**

```json
{
  "storage": {
    "vectordb": {
      "backend": "pgvector",
      "name": "context",
      "dimension": 1024,
      "pgvector": {
        "host": "${OV_PG_HOST}",
        "port": 5432,
        "user": "${OV_PG_USER}",
        "password": "${OV_PG_PASSWORD}",
        "db_name": "openviking",
        "index_type": "hnsw"
      }
    }
  }
}
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `backend` | `"local"` | `volcengine`、`vikingdb`、`local`、`pgvector`、`cuvs`、`http`、`opengauss` |
| `name` / `project` / `distance_metric` | `"context"` / `"default"` / `"cosine"` | 集合名、项目名与距离度量（`"cosine"`/`"l2"`/`"ip"`） |
| `dimension` / `sparse_weight` / `enable_path_glob` | `0`（随 Embedding）/ `0.0` / 后端默认 | 维度、稀疏权重（`> 0` 启用混合检索）、远端 `path_glob`（VikingDB 默认开启） |

### 元数据与任务存储（`meta_store` / 关系型存储）

**方式一：统一 `storage.meta_store`**（一次配置 Account、Task、Watch、Compile 四类元数据，支持 `"sqlite"` 单机或 `"http"` 外部元数据服务）：

```json
{
  "storage": {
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

> `provider: "http"` 需配置 `base_url`、`token`、32 字节 base64 `encryption_key` 与显式 `storage.agfs.coordination`。

**方式二：分别配置关系型存储**（`task_store`、`compile_store`、`watch_store` 默认 `"file"`，均支持 `sqlite`、`mysql`、`postgres`，多实例须共用同库与 `service_name`）：

```json
{
  "storage": {
    "task_store": {
      "provider": "postgres",
      "params": {
        "host": "${OV_PG_HOST}",
        "port": 5432,
        "user": "${OV_PG_USER}",
        "password": "${OV_PG_PASSWORD}",
        "database": "openviking",
        "table": "ov_tasks",
        "sslmode": "require"
      }
    }
  }
}
```

| 存储 | 建表 SQL（MySQL / PostgreSQL） | 专属要求 |
|---|---|---|
| `task_store` | `openviking/service/sql/task_store_init.sql` / `task_store_postgres_init.sql` | 默认表前缀 `ov_tasks` |
| `compile_store` | `openviking/service/sql/compile_store_init.sql` / `compile_store_postgres_init.sql` | 默认表前缀 `ov_compile` |
| `watch_store` | `openviking/service/sql/001_watch_tasks.sql` / `001_watch_tasks_postgres.sql`（PG 14+） | 非 `file` 后端必填 32 字节 base64 `credential_encryption_key` |

## HTTP 服务、角色与账号（`server`）

**生产 `server` 基础配置示例：**

```json
{
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "workers": 2,
    "roles": ["api", "queue_worker", "scheduler"],
    "auth_mode": "api_key",
    "root_api_key": "${OV_ROOT_API_KEY}",
    "public_base_url": "https://ov.your-domain.com",
    "cors_origins": ["*"],
    "temp_upload": {
      "default_mode": "shared",
      "shared_max_size_bytes": 536870912,
      "ttl_seconds": 43200
    }
  }
}
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `host` / `port` / `workers` | `"127.0.0.1"` / `1933` / `1` | 监听地址、端口与 Uvicorn worker 数 |
| `roles` | `["api", "queue_worker", "scheduler"]` | 可拆分角色（`--roles` 覆盖）：`api`（HTTP/MCP/Studio）、`queue_worker`（队列消费）、`scheduler`（定时扫描） |
| `auth_mode` / `root_api_key` | 自动推断 / `null` | `"dev"`、`"api_key"`、`"trusted"`、`"oidc"`、`"ldap"`（见[身份认证](../../operate/security/authentication.md)） |
| `executor_threads` / `timeout_keep_alive` | `64` / `5` | 线程池上限与空闲 keep-alive（应高于上游 LB 超时） |
| `with_bot` / `bot_api_url` | `false` / `"http://localhost:18790"` | 托管 VikingBot 代理及地址 |
| `public_base_url` / `upload_signed_ttl_seconds` | `null` / `600` | MCP 对外基准 URL（`OPENVIKING_PUBLIC_BASE_URL` 优先）与签名有效期 |
| `enable_task_history_cleanup` / `gc_freeze_on_startup` | `true` / `true` | 每 5 分钟清理过期任务历史（只读副本设 `false`）；启动后执行 `gc.freeze()` |
| `agent_evolution.enabled` / `user_config_defaults` | `false` / 默认 | 集群默认是否抽取 case/trajectory/experience；部署级用户默认策略（含 `privacy`、`auto_commit_policy`） |

> 角色约束：OAuth 与内嵌网关要求**三角色同进程**；拆分运行 VikingBot Skill Compile 时两端须配 `compile_api.base_url`。

**账号存储（`server.account_store`）**：默认 `"file"`（只读副本配 `params.read_only: true`），生产多实例支持 `postgres`、`mysql`、`redis_mysql`、`sqlite`（建表 SQL 位于 `openviking/server/account_stores/sql/`）：

```json
{
  "server": {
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

**超长工具输出外置、用量审计与事件上报：**

```json
{
  "server": {
    "tool_output_externalization": {
      "enabled": true,
      "threshold_chars": 20000,
      "preview_chars": 2000,
      "failure_mode": "preserve_raw"
    },
    "observability": {
      "usage_audit": {
        "enabled": true,
        "backend": "postgres",
        "postgres": {
          "host": "${OV_PG_HOST}",
          "port": 5432,
          "user": "${OV_PG_USER}",
          "password": "${OV_PG_PASSWORD}",
          "database": "openviking",
          "lock_timeout_ms": 1000
        }
      }
    },
    "usage_reporter": {
      "enabled": true,
      "sinks": [
        {
          "type": "file_log",
          "config": { "path": "./data/log/usage.jsonl", "rotation_interval_hours": 1, "backup_count": 168 }
        }
      ]
    }
  },
  "runtime_config": { "source": "file" }
}
```

> `usage_audit` 默认 `sqlite`，切 `postgres` 须先执行 `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql`（升级执行 `002_usage_audit_deletion_fence.sql`）；`usage_reporter` 另支持 `type: "custom"`（指定 `class_path`）。

## 记忆、自动提交与分布式到期（`memory` / `expiry`）

```json
{
  "memory": {
    "extraction_enabled": true,
    "eager_prefetch": true,
    "prefetch_search_topn": 5,
    "session_skill_extraction_enabled": false,
    "session_auto_commit": {
      "enabled": true,
      "idle_backend": "redis",
      "check_interval_seconds": 600.0,
      "scan_rate_limit_files_per_second": 2.0
    }
  },
  "expiry": {
    "service_name": "production",
    "cache": { "instance": "default" },
    "publisher_separate_process": true,
    "shard_count": 128,
    "session_consumer_concurrency": 8
  },
  "server": {
    "user_config_defaults": {
      "auto_commit_policy": {
        "pending_token_threshold": 150000,
        "message_count_threshold": 100,
        "idle_timeout_seconds": 86400,
        "keep_recent_count": 0,
        "min_commit_interval_seconds": 0
      }
    }
  }
}
```

- `memory.session_auto_commit.idle_backend` 默认 `"local"`；设为 `"redis"` 时必填顶层 `expiry`，所选 `cache.instances.<name>` 须为 `provider: "redis"` 且 `default_ttl_seconds: 0`。
- `auto_commit_policy` 支持在会话创建/更新接口覆盖（`idle_timeout_seconds` 为 `0` 关闭或 `300`–`604800`）。

## 队列 Worker、解析器与外部服务

**并发与内置解析器示例：**

```json
{
  "queue_workers": {
    "add_resource": { "max_concurrent": 4 },
    "external_parse": { "max_concurrent": 4 },
    "reindex": { "max_concurrent": 4 },
    "session_commit": { "max_concurrent": 4 },
    "external_task": { "max_concurrent": 10 }
  },
  "parsers": {
    "pdf": {
      "strategy": "auto",
      "mineru_endpoint": "https://mineru.net/api/v4",
      "mineru_token": "${MINERU_TOKEN}",
      "mineru_timeout": 300.0
    },
    "code": {
      "extract_functions": true,
      "extract_classes": true,
      "max_token_limit": 50000
    },
    "directory": {
      "preserve_structure": true,
      "max_depth": 10,
      "max_concurrent": 4
    },
    "feishu": {
      "app_id": "${FEISHU_APP_ID}",
      "app_secret": "${FEISHU_APP_SECRET}",
      "domain": "https://open.feishu.cn",
      "download_images": true
    },
    "anydoc": { "enabled": true }
  }
}
```

**外部解析服务、远程 Compile 与 Bot Compile 并发示例：**

```json
{
  "parser_api": {
    "enable": true,
    "host": "https://parser.example.com",
    "api_key": "${PARSER_API_KEY}",
    "extensions": ["pdf", "docx", "pptx"],
    "enable_feishu_url": false,
    "response_timeout_seconds": 1800
  },
  "compile_api": {
    "base_url": "https://compile.example.com",
    "gateway_token": "${COMPILE_GATEWAY_TOKEN}",
    "poll_interval_ms": 30000
  },
  "bot": {
    "compile": {
      "worker_concurrency": 3,
      "shuffle_batch_size": 4
    }
  }
}
```

> 多租户场景下建议按账号配置 `settings.parser_api.api_key`；`bot.compile` 的总并发仍受 `vlm.max_concurrent` 约束。

## 加密与日志（`encryption` / `log`）

### `encryption`

静态加密按租户独立密钥保护新写入文件，不自动加密存量明文（详见[加密与公网代理](../../operate/security/encryption-and-proxy.md)）。

**火山引擎 KMS（生产推荐）：**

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
  }
}
```

**本地密钥简例**（其他自建 KMS 如 HashiCorp `vault` 见[加密与公网代理](../../operate/security/encryption-and-proxy.md)）：

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": { "key_file": "~/.openviking/master.key" },
    "api_key_hashing": { "enabled": true }
  }
}
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` / `provider` | `false` / `"local"` | 启用文件级 AES-GCM 加密；提供方支持 `"volcengine_kms"`、`"local"`、`"vault"` |
| `api_key_hashing.enabled` | `false` | 仅文件账号存储：Argon2id 单向哈希保存 API Key（独立于文件加密） |

### `log`

统一控制 Python、Rust 和 C++ 日志（UTC 毫秒、单行转义；原生组件改动须重启）：

```json
{
  "log": {
    "level": "INFO",
    "output": "file",
    "rotation": true,
    "rotation_days": 3,
    "rotation_interval": "midnight"
  }
}
```

- `level`：`DEBUG`、`INFO`、`WARNING`、`ERROR`、`CRITICAL`；`output`：`"stdout"`、`"stderr"`、`"file"`（写入 `{storage.workspace}/log/openviking.log`）或自定义路径；`rotation_interval`：`"midnight"`、`"H"`、`"D"`、`"W0"`–`"W6"`。

## 常见配置排障

| 现象 | 排查项 |
|---|---|
| `Invalid API key` | 核对 `api_key`、`api_base`（按量 vs 套餐端点）、账号权限及已导出的 `${NAME}` 环境变量 |
| `Vector dimension mismatch` | 确保 `embedding.*.dimension`、`storage.vectordb.dimension` 与模型输出及已有集合一致 |
| `VLM request timeout` | 检查网络连通性，调高 `vlm.timeout` 或降低 `vlm.max_concurrent` |
| `Rate limit exceeded`（`429`） | 降低 `embedding.max_concurrent` / `vlm.max_concurrent`，必要时提升方舟配额 |
| PostgreSQL PathLock 异常 | 检查 `ragfs/postgres` 原生绑定、已导出 `postgres_dsn_env`、UTF8 编码与一致的 `service_name` |

## 相关文档

- [客户端配置（`ovcli.conf`）](./client.md) · [网关配置](./gateway.md)
- [`openviking-server` CLI 参考](../cli/openviking-server.md) · [自托管部署](../../operate/deployment/self-hosted.md)
- [向量后端](../../operate/storage/vector-backends.md) · [存储与缓存](../../operate/storage/storage-and-cache.md)
