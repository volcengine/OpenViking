---
description: OpenViking 服务端配置（ov.conf）的完整字段表、模型提供商示例、存储后端、服务角色与启停规范。
---

# 服务端配置（`ov.conf`）

OpenViking 服务端在启动时读取 JSON 配置文件 `ov.conf`。首次配置建议运行 `openviking-server init`，保存后运行 `openviking-server doctor` 校验环境与模型连通性。

## 文件位置与加载规则

`openviking-server` 按以下顺序查找 `ov.conf`：

1. `--config /path/to/ov.conf`
2. 环境变量 `OPENVIKING_CONFIG_FILE`
3. `~/.openviking/ov.conf`
4. `/etc/openviking/ov.conf`

```bash
export OPENVIKING_CONFIG_FILE=/path/to/ov.conf
openviking-server --config /path/to/ov.conf
```

### 环境变量替换

文件读取时会将 `${NAME}` 替换为对应环境变量的值。若引用的变量未设置，启动会立即失败，错误信息仅列出缺失变量名与配置键路径，不打印变量值。不带花括号的 `$NAME` 和 `${NAME:-default}` 语法不会被替换，保持原样。

### 重载边界与 Studio 重启

服务端只在启动时读取 `ov.conf`，不监听文件变更。修改 `embedding`、`vlm`、`query_planner`、`rerank`、`retrieval`、`storage`、`parsers`、`log` 或 `server` 配置后需重启服务；正在运行的队列作业不会迁移到新配置。

单 worker 启动的 `openviking-server` 支持在 Studio「服务端配置」页面点击**保存并重启**（通过 ROOT 专属的 `GET /api/v1/admin/configuration?source=file` 与 `POST /api/v1/admin/restart`，请求体携带 `{"revision":"<已保存文件的版本>"}`）。服务端校验文件与版本后返回 HTTP `202`，排空活跃请求、停止托管的 VikingBot，并沿用原解释器、参数、环境变量和工作目录替换当前进程。多 worker 或嵌入式 ASGI 部署不支持页面重启，请通过部署平台重启。

当配置文件包含 `${NAME}`、Windows `%VAR%` 引用或 `$` / `%` 字面量（含 `\u0024`、`\u0025`）时，Studio 表单模式只读，请切换至文件模式编辑原文。

### 配置作用域与动态更新

OpenViking 将配置分为两层：

- **启动配置（`ov.conf`）**：定义进程基线和运行时配置源。运行时管理接口永远不会改写 `ov.conf`。
- **运行时配置**：按集群（Cluster）和账号（Account）作用域独立持久化，通过 `GET/PATCH /api/v1/admin/configuration` 和 `GET/PATCH /api/v1/admin/accounts/{account_id}/configuration` 读写。

| 作用域 | 配置项 | 生命周期 | 生效行为 |
|---|---|---|---|
| 集群 | `agent_evolution` | 动态 | 仅 ROOT 可更新，用作集群默认值。 |
| 账号 | `feishu`、`agent_evolution` | 动态 | ROOT 或本账号 ADMIN 可更新。账号未配 `feishu` 时使用集群配置；已配时仅 `domain` 回退集群。 |
| 账号 | `github`、`acl` | 动态 | ROOT 或本账号 ADMIN 可更新，无集群回退。 |
| 账号 | `output_language_override`、`memory.extraction_enabled` | 动态 | ROOT 或本账号 ADMIN 可更新。未设或 `null` 使用集群默认；语言显式设为 `""` 表示强制自动检测。 |
| 账号 | `vlm`、`query_planner` | 动态 | 仅 ROOT 可读写。需提供 `model` 与非空 `credentials`，`timeout` 可选。Query Planner 解析顺序：账号 `query_planner` → 账号 `vlm` → 集群 `query_planner` → 集群 `vlm`。 |
| 账号 | `parser_api.api_key` | 动态 | 仅 ROOT 可读写。配置后外部解析仅使用该账号凭据，远端鉴权失败时不回退集群密钥。 |
| 账号 | `embedding` | 混合 | 仅 ROOT 可操作。凭据、重试、并发、回切和熔断支持动态更新；模型身份、向量空间字段、`text_source` 和 `max_input_tokens` 仅创建账号时指定。 |
| 账号 | `vectordb` | 仅创建时 | 仅 ROOT 可在创建账号时设置，且仅支持远端后端 `http`、`volcengine`、`vikingdb`；远端集合与索引需提前预建。 |

PATCH 请求将变更包在 `{"settings": {...}}` 中，采用三态语义：省略字段保持不变、具体值写入或替换、`null` 清除该作用域的覆盖。对象递归合并，数组整体替换。接口契约见 [管理与访问控制 API](../api/admin-and-acl.md)。

## 最小示例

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
  "storage": {
    "workspace": "./data"
  },
  "server": {
    "host": "127.0.0.1",
    "port": 1933
  }
}
```

下文各节的示例均为配置片段，应合并到同一份 `ov.conf` 中，不要整文件覆盖。为兼容版本升级，`ov.conf` 和账号持久化配置会忽略未知字段并在启动时输出 WARNING 列出未被采用的字段；**`gateway` 段除外**，该段出现未知字段会直接校验失败。

## 顶层配置

| 配置项 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `service_name` | string | `"openviking-server"` | 部署名称，隔离协调状态、关系型表数据和 Redis 命名空间；OTel 未单独配置时继承该值 |
| `default_account` | string | `"default"` | 服务上下文默认账号 |
| `default_user` | string | `"default"` | 服务上下文默认用户 |
| `enable_default_resources` | boolean | `true` | 补齐缺省本地 Embedding/VectorDB 并预置默认账号目录。关闭后 `api_key` 模式可在无集群资源时启动（`dev` 与 `trusted` 仍要求集群模型和向量库有效） |
| `output_language_override` | string | `""` | 强制摘要与记忆输出语言；空字符串表示自动识别 |
| `allow_private_networks` | boolean | `false` | 允许抓取私网 URL（回环、链路本地、组播、保留地址和云元数据地址始终拒绝） |
| `embedding` | object | 内置 `local` Dense 模型 | 向量化配置，默认使用 `local` / `bge-small-zh-v1.5-f16` |
| `vlm` | object | 空 | 内容理解、摘要、记忆抽取和可选音视频理解 |
| `query_planner` | object / `null` | `null` | 检索意图分析与召回改写专用模型，未配置时回退到 `vlm` |
| `rerank` | object | 未启用 | 检索结果重排 |
| `rules` | object | 空 | 规则编译与适用性判断的专用模型及保留策略 |
| `retrieval` | object | 内置默认值 | 意图分析、Context 重排与召回超时 |
| `grep` | object | 内置默认值 | 内容模式搜索（Grep）引擎 |
| `glob` | object | 内置默认值 | 路径通配（Glob）引擎 |
| `cache` | object | 未启用 | 供缓存消费模块共享的命名 `CacheRuntime` 实例 |
| `storage` | object | 本地存储 | 工作目录、AGFS/RAGFS、VectorDB 与 Task/Watch/Compile 存储 |
| `queue_workers` | object | 内置默认值 | QueueFS 消费 worker 并发度 |
| `server` | object | 本地开发模式 | HTTP 服务、鉴权、角色、账号存储、临时上传与可观测性 |
| `memory` | object | 内置默认值 | 记忆/技能抽取、记忆链接与自动提交控制 |
| `expiry` | object | 未启用 | 基于 Redis 的分布式到期调度 |
| `parsers` | object | 内置默认值 | PDF、代码、媒体、Office/EPUB、目录、飞书与订阅源解析器 |
| `semantic` | object | 内置默认值 | L0 摘要与 L1 概览生成长度限制 |
| `parser_api` | object | 未启用 | 外部 Understanding 文件解析 API |
| `compile_api` | object | 未启用 | 外部 Compile 任务 API |
| `connector` | object | 未启用 | 外部 Connector 数据接入服务 |
| `bot` | object | 内置默认值 | 内置 VikingBot 配置，含 `bot.compile` 并发控制 |
| `encryption` | object | 未启用 | 文件级 AES 加密与 Argon2id API Key 哈希 |
| `git` | object | local | 快照版本后端（`local` 或 `s3`） |
| `log` | object | stdout `INFO` | 统一的 Python、Rust 和 C++ 日志配置 |
| `telemetry` | object | 未启用 | OpenTelemetry 链路追踪 |
| `oauth` | object | 未启用 | MCP OAuth 2.1；见[OAuth 认证](../../operate/security/oauth.md) |
| `gateway` | object | 未启用 | 内嵌 OpenViking 网关；未知字段会报错，见[网关配置](./gateway.md) |
| `prompts` | object | 内置模板 | 自定义 Prompt 模板目录；见[Prompt 定制](../../guides/features/prompts.md) |
| `ingest` | object | 内置默认值 | 本地对话日志导入；见[日志导入](../../guides/agents/log-ingestion.md) |
| `runtime_config` | object | `{"source":"file"}` | 动态集群与账号配置的持久化源 |

`auto_generate_l0`、`auto_generate_l1`、`default_search_mode` 和 `default_search_limit` 为已弃用的兼容字段，加载时不报错但无运行时效果。

## 模型配置

API 型 `embedding`、`vlm`、`query_planner` 和 `rerank` 复用部分字段名，但各模块 schema 相互独立。

| 字段 / 路径 | 适用模块 | 作用 |
|---|---|---|
| `provider`、`model`、`api_base`、`api_key` | Embedding、VLM、Query Planner、Rerank | 模型服务、端点地址与凭据 |
| `api_version` | Embedding、VLM、Query Planner | API 版本（如 Azure OpenAI） |
| `extra_headers` | Embedding、VLM、Query Planner、Rerank | 附加 HTTP 请求头 |
| `extra_request_body` | VLM、Query Planner | 附加 Completion JSON 请求体字段 |
| `extra_body` | `embedding.dense` / `sparse` / `hybrid` | 附加 Embedding JSON 请求体字段（OpenAI / Azure） |
| `timeout` | VLM、Query Planner、Rerank | 单次 HTTP 请求超时（秒） |
| `max_retries` | `embedding`、`vlm`、`query_planner` | 瞬态错误重试次数（`429`、`5xx`、超时、连接失败；指数退避 `0.5s`–`8s`；`0` 关闭）。Rerank 无此字段 |

### 有序主备凭据（`credentials`）

`vlm`、`query_planner` 以及 `embedding.{dense,sparse,hybrid}` 均支持有序 `credentials` 数组，索引 `0` 优先级最高，后续条目用于自动故障切换。条目省略 `model` 时继承父级 `model`；Embedding 备选条目必须与父级向量维度和输入语义兼容。Rerank 不支持 `credentials` 数组。

```json
{
  "vlm": {
    "model": "gpt-5.4",
    "credentials": [
      { "id": "primary", "provider": "openai", "api_key": "${PRIMARY_API_KEY}" },
      { "id": "backup", "provider": "openai", "api_key": "${BACKUP_API_KEY}" }
    ]
  },
  "embedding": {
    "dense": {
      "model": "text-embedding-3-small",
      "dimension": 1536,
      "credentials": [
        { "id": "primary", "provider": "openai", "api_key": "${PRIMARY_API_KEY}" },
        { "id": "backup", "provider": "openai", "api_key": "${BACKUP_API_KEY}" }
      ]
    }
  }
}
```

### `embedding`

控制稠密（dense）、稀疏（sparse）与混合（hybrid）向量化。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `max_concurrent` | integer（`>= 1`） | `10` | 文档向量化最大并发数（检索查询的向量化不受此限制） |
| `max_retries` | integer（`>= 0`） | `3` | 瞬态错误最大重试次数 |
| `text_source` | `"content_only"`、`"summary_first"` | `"content_only"` | 文本文件向量化来源（`summary_only` 为已弃用别名，加载时归一化为 `summary_first`） |
| `max_input_tokens` | integer | `4096` | 发送原文向量化时的最大估算 token 数 |
| `circuit_breaker.failure_threshold` | integer | `5` | 触发熔断并将任务重新入队的连续瞬态失败次数 |
| `circuit_breaker.reset_timeout` | float（秒） | `60` | 熔断半开探测基础间隔 |
| `circuit_breaker.max_reset_timeout` | float（秒） | `600` | 探测失败后指数退避的最大等待时间 |
| `dense` / `sparse` / `hybrid` | object | `dense`（`local`） | 通道配置（字段见下表） |

**通道字段（`embedding.dense` / `sparse` / `hybrid`）：**

| 字段 | 类型 / 可选值 | 作用 |
|---|---|---|
| `provider` | `volcengine`、`openai`、`azure`、`vikingdb`、`jina`、`ollama`、`gemini`、`voyage`、`dashscope`、`minimax`、`cohere`、`litellm`、`local` | 向量化服务商。仅 `volcengine` 和 `vikingdb` 支持 `sparse` / `hybrid`，其余均为纯 dense |
| `model` | string | 模型名称或 Azure 部署名称 |
| `api_key`、`api_base`、`api_version` | string | 端点与凭据（`vikingdb` 使用 `ak`、`sk`、`region` 与可选 `session_token`） |
| `dimension` | integer（`> 0`） | 向量维度（Voyage 映射为 `output_dimension`；内置 `local` 固定 `512`），需与已有向量集合一致 |
| `input` | `"text"` / `"multimodal"` | 输入类型；`"multimodal"` 支持文本、图片和以图搜图 |
| `batch_size` | integer | 单次请求批大小 |
| `encoding_format` | `"float"` / `"base64"` | 仅 OpenAI / Azure；上游网关无法反序列化 base64 时设为 `"float"` |
| `extra_body` | object | 仅 OpenAI / Azure；合并至请求体（如 OpenRouter 路由偏好） |
| `extra_headers` | object | 自定义请求头（如 MiniMax `GroupId`） |
| `query_param`、`document_param` | string | 非对称检索参数（如 MiniMax `query`/`db`、Gemini 任务类型） |
| `enable_fusion`、`res_level`、`max_video_frames` | bool / int / int | DashScope 多模态参数（默认 `false`、`2`、`16`） |
| `cache_dir`、`model_path` | path | 仅 `local` GGUF 提供商；默认缓存目录 `~/.cache/openviking/models`（需安装 `pip install "openviking[local-embed]"`） |

更换模型或 `dimension` 可能导致与现有集合不兼容并需要重建索引。混合检索需同时配置支持的 `sparse`/`hybrid` 提供商并设置 `storage.vectordb.sparse_weight > 0`，系统不会在纯 dense 模式下自动回退为 BM25 稀疏向量。

<details>
<summary><b>Embedding 提供商配置示例（火山方舟、OpenAI、Azure、DashScope、Gemini、Ollama、Jina、Voyage、Hybrid）</b></summary>

**火山方舟 / BytePlus ModelArk（按计费方式区分端点与模型名）：**

| 接入方式 | `api_base` | 默认 Embedding 模型 | 默认 VLM 模型 |
|---|---|---|---|
| 火山方舟按量付费 | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-embedding-vision-251215` | `doubao-seed-2-1-lite-260915` |
| 火山方舟 Agent Plan | `https://ark.cn-beijing.volces.com/api/plan/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| 火山方舟 Coding Plan | `https://ark.cn-beijing.volces.com/api/coding/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| BytePlus ModelArk 按量付费 | `https://ark.ap-southeast.bytepluses.com/api/v3` | `skylark-embedding-vision-251215` | `seed-2-0-lite-260428` |
| BytePlus Coding Plan | `https://ark.ap-southeast.bytepluses.com/api/coding/v3` | `skylark-embedding-vision` | `dola-seed-2.0-lite` |

> 订阅套餐必须使用对应的套餐端点与无日期后缀模型名；使用按量端点 `/api/v3` 不会扣减套餐额度。

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024,
      "input": "multimodal",
      "batch_size": 32
    }
  }
}
```

```json
{
  "embedding": {
    "hybrid": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024
    }
  }
}
```

**OpenAI / OpenAI 兼容端点：**

```json
{
  "embedding": {
    "dense": {
      "provider": "openai",
      "api_base": "https://api.openai.com/v1",
      "api_key": "${OPENAI_API_KEY}",
      "model": "text-embedding-3-small",
      "dimension": 1536,
      "encoding_format": "float"
    }
  }
}
```

**Azure OpenAI：**

```json
{
  "embedding": {
    "dense": {
      "provider": "azure",
      "api_base": "https://your-resource.openai.azure.com",
      "api_version": "2025-01-01-preview",
      "api_key": "${AZURE_OPENAI_API_KEY}",
      "model": "your-embedding-deployment",
      "dimension": 3072,
      "encoding_format": "float"
    }
  }
}
```

**DashScope（阿里云百炼）：**`api_base` 仅填业务空间专属根地址（如 `https://<workspace-id>.cn-beijing.maas.aliyuncs.com`，支持 `cn-beijing` / `ap-southeast-1` / `us-east-1` / `ap-northeast-1`；旧版共享根地址 `https://dashscope.aliyuncs.com` 与 `https://dashscope-intl.aliyuncs.com` 仍兼容），OpenViking 会按 `input` 模式自动拼接 `/compatible-mode/v1` 或多模态路径。

```json
{
  "embedding": {
    "dense": {
      "provider": "dashscope",
      "api_base": "https://your-workspace-id.cn-beijing.maas.aliyuncs.com",
      "api_key": "${DASHSCOPE_API_KEY}",
      "model": "text-embedding-v4",
      "dimension": 1024,
      "input": "text"
    }
  }
}
```

**Gemini（需 `google-genai>=1.39.0` 或 `openviking[gemini-async]`）：**

```json
{
  "embedding": {
    "dense": {
      "provider": "gemini",
      "api_key": "${GOOGLE_API_KEY}",
      "model": "gemini-embedding-2",
      "dimension": 3072,
      "query_param": "RETRIEVAL_QUERY",
      "document_param": "RETRIEVAL_DOCUMENT"
    }
  }
}
```

**Ollama 本地服务：**

```json
{
  "embedding": {
    "dense": {
      "provider": "ollama",
      "api_base": "http://127.0.0.1:11434/v1",
      "api_key": "ollama",
      "model": "nomic-embed-text",
      "dimension": 768
    }
  }
}
```

**Jina / Voyage / VikingDB：**

```json
{
  "embedding": {
    "dense": {
      "provider": "jina",
      "api_key": "${JINA_API_KEY}",
      "model": "jina-embeddings-v5-text-small",
      "dimension": 1024
    }
  }
}
```

```json
{
  "embedding": {
    "dense": {
      "provider": "voyage",
      "api_base": "https://api.voyageai.com/v1",
      "api_key": "${VOYAGE_API_KEY}",
      "model": "voyage-4-lite",
      "dimension": 1024
    }
  }
}
```

```json
{
  "embedding": {
    "dense": {
      "provider": "vikingdb",
      "model": "bge_large_zh",
      "ak": "${VOLC_AK}",
      "sk": "${VOLC_SK}",
      "region": "cn-beijing",
      "dimension": 1024
    }
  }
}
```

</details>

### `vlm`

用于 L0/L1 语义摘要、记忆抽取以及可选音视频理解的视觉语言模型。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `volcengine`、`openai`、`openai-codex`、`kimi`、`glm`、`litellm` | — | VLM 后端（`openai-codex` 走 Responses API，支持 Codex OAuth 或显式 OpenAI API Key + `api_base`） |
| `model` | string | — | 模型名或推理接入点 ID |
| `api_key` | string | — | API Key；`openai-codex` OAuth 模式及使用 IAM/ADC 凭据的 `litellm` 路由可省略 |
| `api_base` | URL | 服务商默认 | API 地址；`openai-codex` 使用标准 OpenAI API Key 时设为 `https://api.openai.com/v1` |
| `forward_api_key` | boolean | 自动 | 仅 LiteLLM；使用 Bedrock Bearer Token 等 API Key 路由时设为 `true` 显式透传 |
| `temperature` | float / `null` | `null` | 采样温度；`null` 表示不传该字段以沿用服务端默认 |
| `thinking` | boolean | `false` | 火山方舟模型思考模式开关 |
| `reasoning_effort` | string | 未设置（GPT-5/o 系列默认 `"low"`） | `openai`、`azure`、`kimi`、`glm` 与 `openai-codex` 的推理强度 |
| `max_concurrent` | integer | `32` | 语义 LLM 调用最大并发数 |
| `max_retries` | integer | `3` | 瞬态错误最大重试次数（`0` 关闭） |
| `timeout` | float（`> 0`，秒） | `600.0` | 单次 HTTP 请求超时 |
| `keepalive_expiry` | float（`>= 0`，秒） | SDK 默认 | OpenAI 兼容客户端空闲连接保活时间（`0` 关闭复用） |
| `extra_headers` | object | `{}` | 自定义请求头（如 OpenRouter `HTTP-Referer`、OpenCode Go `x-opencode-session`） |
| `extra_request_body` | object | `{}` | 附加 JSON 请求体字段（如 Ollama `{"think": false}`）；Anthropic LiteLLM 路由会拒绝控制类与调用方自有字段 |
| `credentials` | array | `[]` | 有序主备凭据列表（可覆盖 `provider`、`model`、`api_key`、`api_base`、`api_version`、`extra_headers`、`extra_request_body`、`reasoning_effort`、`keepalive_expiry`） |
| `failback_timeout_seconds` | float | `600` | 故障切换后尝试回切高优先级凭据的时间阈值 |
| `failback_request_count` | integer | `50` | 在备选凭据连续成功多少次后尝试回切 |
| `backup` | object | `null` | 单层备用 VLM 配置，用于可重试错误的自动故障转移（不支持多层嵌套） |
| `media.enabled` | boolean | `false` | 启用基于当前 VLM 的音视频理解（复用凭据、重试与 token 统计） |
| `media.max_concurrent` | integer | `2` | 音视频理解最大并发调用数 |
| `media.file_processing_timeout` | float（秒） | `1800` | 服务商侧文件预处理最长等待时间 |
| `media.file_poll_interval` | float（秒） | `3` | 预处理状态轮询间隔 |
| `media.video_fps` | float（`0.2`–`5.0`） | `1.0` | 传给火山方舟的视频抽帧率 |

当前火山方舟音视频理解支持 `MP3`、`WAV`、`AAC`、`M4A`（音频）与 `MP4`、`AVI`、`MOV`（视频）；其余可入库格式（`OGG`、`FLAC`、`OPUS`、`AC3`、`MKV`、`WEBM`、`FLV`、`WMV`、`TS`）保留原文件并按文件名建索引，不做转码。上传至 Ark Files API 的文件沿用方舟默认保留策略，响应存储默认关闭并在处理后尽力删除远端文件。

<details>
<summary><b>VLM 提供商配置示例（火山方舟、DashScope、OpenAI、Codex OAuth / API Key、Kimi、GLM、Ollama）</b></summary>

**阿里云百炼 DashScope（OpenAI 兼容模式，需填业务空间专属端点或旧版 `https://dashscope.aliyuncs.com/compatible-mode/v1`）：**

```json
{
  "vlm": {
    "provider": "openai",
    "api_base": "https://your-workspace-id.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    "api_key": "${DASHSCOPE_API_KEY}",
    "model": "qwen3.5-plus"
  }
}
```

**OpenAI Codex（OAuth 模式，先运行 `openviking-server init` 完成登录/导入）：**

```json
{
  "vlm": {
    "provider": "openai-codex",
    "model": "gpt-5.6-terra",
    "api_base": "https://chatgpt.com/backend-api/codex",
    "reasoning_effort": "xhigh"
  }
}
```

**OpenAI Responses API（使用标准 API Key）：**

```json
{
  "vlm": {
    "provider": "openai-codex",
    "api_key": "${OPENAI_API_KEY}",
    "api_base": "https://api.openai.com/v1",
    "model": "gpt-5.4",
    "reasoning_effort": "medium"
  }
}
```

**Kimi Coding 订阅：**

```json
{
  "vlm": {
    "provider": "kimi",
    "model": "kimi-code",
    "api_key": "${KIMI_API_KEY}",
    "api_base": "https://api.kimi.com/coding"
  }
}
```

**GLM Coding Plan（需要图片理解时请选择 `glm-4.6v` 或 `glm-5v-turbo` 等视觉模型）：**

```json
{
  "vlm": {
    "provider": "glm",
    "model": "glm-4.6v",
    "api_key": "${ZAI_API_KEY}",
    "api_base": "https://api.z.ai/api/coding/paas/v4"
  }
}
```

**通过 LiteLLM 接入 Ollama：**

```json
{
  "vlm": {
    "provider": "litellm",
    "api_key": "ollama",
    "model": "ollama/llama3.1",
    "api_base": "http://127.0.0.1:11434",
    "extra_request_body": {
      "think": false
    }
  }
}
```

**火山方舟开启音视频理解（订阅套餐请改用对应套餐的 `api_base` 与模型名）：**

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_key": "${ARK_API_KEY}",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "timeout": 1200,
    "max_retries": 3,
    "media": {
      "enabled": true,
      "max_concurrent": 2,
      "file_processing_timeout": 1800,
      "file_poll_interval": 3,
      "video_fps": 1.0
    }
  }
}
```

</details>

### `query_planner`

可选轻量模型，用于 `search()` 意图分析、查询扩展和召回摘要改写。配置结构与 `vlm` 相同（支持 `credentials` 且 `temperature` 默认 `null`）。未配置或为空时回退至 `vlm`；`auto` 模式的召回改写需要配置集群级 `query_planner` 或账号级 `query_planner`/`vlm` 覆盖。

使用本地 Ollama 模型（`ollama pull guoxuter/ov_intent_analysis_sft:v7_q8`，亦兼容 `v4_q8`）时，OpenViking 会自动匹配内置专用 Prompt，无需手动覆盖 `prompts.templates_dir`：

```json
{
  "query_planner": {
    "provider": "litellm",
    "model": "ollama/guoxuter/ov_intent_analysis_sft:v7_q8",
    "api_base": "http://127.0.0.1:11434",
    "temperature": 0.0,
    "timeout": 60,
    "extra_request_body": {
      "think": false
    }
  }
}
```

### `rerank`

检索结果重排模型。无单独 `enabled` 开关，配置好对应提供商所需凭据即启用。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `vikingdb`、`cohere`、`openai`、`litellm`、`jev` / `null` | `null` | 服务类型；省略时按凭据推断。显式指定时启动校验必填凭据（`vikingdb` 需 `ak`+`sk`；`cohere`/`jev` 需 `api_key`；`openai` 需 `api_key`+`api_base`；`litellm` 需 `model`） |
| `ak`、`sk`、`host`、`model_name`、`model_version` | string | `doubao-seed-rerank` | VikingDB Rerank 凭据与模型字段 |
| `api_key`、`api_base`、`model`、`extra_headers` | string / object | — | `openai`、`cohere`、`litellm`、`jev` 凭据与端点（`jev` 缺少 `/v1/systemone` 时自动补全） |
| `api_url` | string / `null` | `null` | 仅 Jev：完整请求地址，原样使用并优先于 `api_base`（如 `https://openrouter.ai/api/alpha/decisions`） |
| `mode` | `"noul"`、`"choice"`、`null` | `"noul"` | Jev 模式：`noul` 逐条独立打分；`choice` 横向比较返回相对概率（建议设 `threshold: 0`） |
| `candidates_visible` | boolean | `false` | 仅 Jev Noul：`false` 隔离各候选；`true` 共享候选状态 |
| `threshold` | float（`0.0`–`1.0`） | `0.1` | 最低重排分数阈值；仅过滤模型重排分（不过滤向量分），请求参数 `score_threshold` 优先 |
| `max_input_tokens` | integer（`0` 或 `>= 128`） | `0` | 单组 query-document pair 最大估算 token 数（`0` 不截断） |
| `timeout` | float（秒） | `30.0` | 单次 HTTP 请求超时 |
| `log_payloads` | boolean | `false` | 仅 Jev：`log.level=DEBUG` 时输出安全请求/响应摘要（不含正文） |

（以下以阿里云百炼业务空间专属 Rerank 端点为例；旧版共享端点 `https://dashscope.aliyuncs.com/compatible-api/v1/reranks` 仍兼容。）

```json
{
  "rerank": {
    "provider": "openai",
    "api_key": "${RERANK_API_KEY}",
    "api_base": "https://your-workspace-id.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks",
    "model": "qwen3-rerank",
    "timeout": 120,
    "max_input_tokens": 2048,
    "threshold": 0.1
  }
}
```

### `rules`

Compiled Rule（Beta）的专用模型与生命周期配置，详见 [规则（Beta）](../../guides/features/rules.md)。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `jev_rule_matcher` | object / `null` | `null` | 用于 Scenario 过滤和 Rule 适用性判断的 Jev System One Noul 模型（独立于 `rerank`） |
| `compiler` | VLM 配置 / `null` | `null` | 专用 Rule Compiler，未设时回退账号 VLM；编译强制以 `thinking=true` 调用，需模型支持思考模式 |
| `compiler_context_window` | `0` 或 integer `>= 2048` | `0` | Compiler 上下文窗口（`0` 自动探测） |
| `scenario_irrelevance_threshold` | number（`0.5`–`1.0`） | `0.9` | Scenario 无关概率达到该值时跳过 |
| `archived_retention_days` | integer（`>= 1`） | `30` | 已归档 Rule 物理删除前的保留天数 |
| `archived_cleanup_interval_seconds` | integer（`>= 60`） | `2592000` | 已归档 Rule 定期清理间隔 |
| `archived_cleanup_enabled` | boolean | `true` | 是否开启已归档 Rule 定期清理 |

**`rules.jev_rule_matcher` 字段与提供商默认值：**

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `typesafe`、`vercel`、`openrouter`、`custom` | `"typesafe"` | 选择默认地址（`https://api.typesafe.ai/v1/systemone`、`https://ai-gateway.vercel.sh/typesafe/v1/systemone`、`https://openrouter.ai/api/v1/systemone`）和默认模型（`jev-latest` / `typesafe-ai/jev`） |
| `api_key` | string | 必填 | 提供商 API Key |
| `api_base` | URL / `null` | 服务商默认 | 完整 POST URL，原样使用不追加后缀；`custom` 必填 |
| `model` | string / `null` | 服务商默认 | 模型名或 Endpoint ID；`custom` 必填 |
| `timeout` | number（秒） | `30` | HTTP 超时 |
| `extra_headers` | object / `null` | `null` | 附加请求头（可覆盖服务商默认头） |
| `log_payloads` | boolean | `false` | `log.level=DEBUG` 时输出安全摘要（不含任务与规则正文） |

`jev_rule_matcher` 未配置、不可用或失败时，Scenario 与 Rule 判断直接放行且不调用 VLM（`decision=pass` / `judge=pass`，分数 `1.0`）。Rule 状态分为 `active`、`paused`、`archived`（`PAUSE` 暂停检索且不过期；`ARCHIVE` 需明确删除意图并开始保留计时）；空 `applies_when` 表示除非触发 `exception` 否则一律适用。旧 `rule_matcher` 字段已移除。

## 检索、Grep 与 Glob

### `retrieval`

| 字段 | 类型 | 默认值 | 作用 |
|---|---|---|---|
| `enable_intent` | boolean | `true` | `search()` 传入 `session_id` 时是否执行意图分析与查询规划 |
| `apply_rerank_to_context` | boolean | `false` | 是否用 `rerank` 在配额与 token 预算之前统一重排 `search(mode="context")` 候选（需可用 `rerank`；图片检索保持向量分） |
| `recall_intent_timeout_s` | float（秒） | `5.0` | 会话意图分析与上下文查询扩展超时（超时回退原始查询） |
| `recall_rewrite_timeout_s` | float（秒） | `30.0` | 召回摘要改写超时（超时返回空 `digest` 并保留 `rendered`） |

### `grep`

仅服务端生效，不支持单次请求覆盖。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `engine` | `"auto"`、`"fulltext"`、`"fs"` | `"auto"` | `"fs"` 使用文件系统搜索；`"auto"` 在范围内记录数达到 `switch_to_remote_threshold` 且全文检索可用时使用全文候选；`"fulltext"` 跳过记录数判断，优先尝试可用的全文检索。`"auto"` 和 `"fulltext"` 在全文能力不可用或召回失败时均回退文件系统搜索 |
| `switch_to_remote_threshold` | integer（`>= 0`） | `10000` | `"auto"` 模式的记录数阈值，统计当前账号、搜索 URI 及其子树范围内的记录（不限定 L2）。计数达到或超过阈值时选择可用的全文检索；设为 `0` 跳过计数；在 `"fs"` 和 `"fulltext"` 模式下不生效 |

希望小范围搜索也优先尝试全文检索时，可配置：

```json
{
  "grep": {
    "engine": "fulltext"
  }
}
```

Session 搜索、需要内容投影或受委托数据访问范围约束的请求仍走文件系统搜索。全文检索仅提供候选文件，grep 最终仍对文件原文执行正则匹配。

自定义 `CollectionAdapter` 可通过 `supports_fulltext_grep = True` 启用该路径。需要在写入时存储 `content` 的 Adapter 可设置 `USE_CONTENT_FIELD = True`（内容存储与全文读取能力相互独立）。可选的 `fulltext_available()` 钩子返回 `True` 或 `False` 表示服务是否就绪（默认 `None` 沿用现有集合元数据检查和缓存）。`fulltext_candidate_limit` 限制当前账号 Adapter 的候选召回数量（默认 `100000`），达到实际预算时 grep 结果包含 `candidate_limit_reached`。`prepare_content_for_write()` 在写入向量库边界准备内容，grep 仍对文件原文匹配。

对于 VikingDB / Volcengine 全文 Grep，OpenViking 会写入 `content` 文本字段用于 BM25 召回，源文件保留完整内容，仅在最终写入向量库 Adapter 载荷时将该字段截断至 **1 MB**。SQL 后端（`opengauss`、`pgvector`）同样保存 `content`，其中 `pgvector` Grep 走文件系统回退；`local`、`cuvs`、`http` 不写入该字段。

### `glob`

仅服务端生效，不支持单次请求覆盖。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `engine` | `"fs"` / `"auto"` | `"fs"` | `"auto"` 在 `storage.vectordb.enable_path_glob`（或后端默认）允许且数量达到阈值时走远端 `path_glob`，失败则回退文件系统扫描 |
| `switch_to_remote_threshold` | integer（`>= 0`） | `100` | 切换至远端 `path_glob` 的记录数阈值（`0` 表示始终优先远端） |

## 缓存与存储

### `cache`

顶层 `cache` 定义命名 `CacheRuntime` 实例，供 CacheFS、QueueFS（`backend="cache"`）、PathLock（`provider="cache"`）、AGFS 协调（`provider="cache"`）、多写元数据（`backups.provider="cache"`）、分布式 `expiry` 和 `redis_mysql` 账号存储复用。若无任何模块选用缓存实例，不会建立连接。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `instances` | object | 启用消费模块时必填 | 命名运行时提供商，必须包含 `default` |
| `instances.<name>.provider` | `"redis"` / `"dynamic"` | 必填 | 提供商类型（`pathlock`、`expiry` 和 `redis_mysql` 仅支持 `"redis"`） |
| `instances.<name>.params` | object | `{}` | Redis 连接参数：`mode`（`standalone`/`cluster`/`sentinel`）、`endpoints`（`redis://` 或 `rediss://`）、`username`、`password_env`（推荐替代 `password`）、`db`（Cluster 必须为 `0`）、`master_name`、`sentinel_username`、`sentinel_password_env`、`pool_size`、`connect_timeout_ms`、`command_timeout_ms`、`default_ttl_seconds`、`tls_insecure_skip_verify` |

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
          "connect_timeout_ms": 1000,
          "command_timeout_ms": 1000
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

### `storage` 根配置

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `workspace` | path | `"./data"` | 本地工作目录 |
| `skip_process_lock` | boolean | `false` | 跳过本地向量后端（`local`、`cuvs`）的 `.openviking.lock` 独占进程锁；跳过不代表支持多进程并发写 |
| `parse_output.mode` | `"agfs"` / `"local"` | `"agfs"` | 解析中间产物的存储后端 |
| `parse_output.local_root` | path / `null` | 系统临时目录 | 本地解析产物根目录（内容提交后自动清理） |
| `agfs` | object | 本地 RAGFS | 文件存储、缓存、路径锁、队列、协调与多写备份 |
| `vectordb` | object | 本地存储 | 向量数据库后端 |
| `task_store` | object | `{"provider":"file"}` | 持久化 Task/Work 存储（`file`、`sqlite`、`mysql`、`postgres`） |
| `compile_store` | object | `{"provider":"file"}` | Compile 配置与运行历史存储（`file`、`sqlite`、`mysql`、`postgres`） |
| `watch_store` | object | `{"provider":"file"}` | Watch 元数据与运行租约状态存储（`file`、`sqlite`、`mysql`、`postgres`） |

### `storage.agfs`（RAGFS）

AGFS 通过进程内 Rust 绑定（`RAGFSBindingClient`）访问文件系统，不再支持旧版 AGFS HTTP 客户端模式。

| 子段 / 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `backend` | `"local"`、`"local_to_nas"`、`"s3"`、`"memory"` | `"local"` | 主文件与元数据存储后端；`"local_to_nas"` 挂载与 `"local"` 相同的本地目录，并为 grep 额外启用并行目录遍历（适用于单文件 I/O 延迟占主导的本地挂载 NAS 卷） |
| `timeout` | float（秒） | `10.0` | 操作超时 |
| `cachefs.backend` | `"local"` / `"cache"` | `"local"` | 是否启用 CacheFS 封装；见[存储与缓存](../../operate/storage/storage-and-cache.md) |
| `cachefs.instance` | string | `"default"` | `cache.instances` 实例名 |
| `cachefs.shared_redis_ttl_seconds` | integer | `0` | 与 QueueFS/PathLock/Expiry 共用 Redis 时的 TTL 覆盖（`0` 沿用默认） |
| `coordination.provider` | `"memory"`、`"sqlite"`、`"cache"` | `"memory"` | Watch 选主与语义任务版本号协调（`sqlite` 需本地磁盘 `sqlite_path`，禁放 EFS/NFS；`cache` 支持 `operation_timeout_ms` 默认 `5000`）。替代已弃用的 `watch_leader_provider` |
| `pathlock.provider` | `"filesystem"`、`"memory"`、`"sqlite"`、`"postgres"`、`"cache"` | `"filesystem"` | 路径锁存储后端（详情见下文） |
| `pathlock.instance` | string | `"default"` | `provider="cache"` 时选择的 Redis 实例 |
| `pathlock.sqlite_path` | 绝对路径 / `null` | `{workspace}/_system/pathlock/pathlock.db` | 同机本地磁盘 SQLite 锁库路径（禁放 EFS/NFS/SMB） |
| `pathlock.postgres_dsn_env` | 环境变量名 / `null` | `null` | `postgres` 必填，指向包含 PostgreSQL URL 或 key/value DSN 的环境变量名 |
| `pathlock.lock_expire_secs` | float（`>= 1.0`） | `30.0` | 过期锁租约时长（`lock_timeout_secs` 已弃用并忽略） |
| `queuefs.mode` | `"shared"` / `"worker"` | `"shared"` | `/queue` 共享队列或 `/queue/worker-<index\|pid>` 隔离队列 |
| `queuefs.backend` | `"memory"`、`"sqlite"`、`"sqlite3"`、`"cache"`、`"postgres"` | `"sqlite"` | QueueFS 后端（即使主 AGFS 后端为 `local`、`local_to_nas`、`s3` 或 `memory`，QueueFS 默认仍为 `sqlite`；单独修改 PathLock 不会改变默认 SQLite 队列） |
| `queuefs.instance` | string | `"default"` | `backend="cache"` 时选择的 Redis 实例 |
| `queuefs.db_path` | path / `null` | `{workspace}/_system/queue/queue.db` | SQLite 队列库路径（优先于旧字段 `storage.agfs.queue_db_path`） |
| `queuefs.recover_stale_sec` | integer | `0` | 仅 SQLite：启动时恢复滞留超过 N 秒的 `processing` 消息（`0` 恢复全部） |
| `queuefs.busy_timeout_ms` | integer | `5000` | SQLite 忙等待超时（毫秒） |
| `queuefs.postgres_dsn_env` | 环境变量名 / `null` | `null` | `backend="postgres"` 必填；见[存储与缓存](../../operate/storage/storage-and-cache.md) |
| `queuefs.postgres_lease_seconds` | integer（`10`–`86400`） | `60` | PostgreSQL QueueFS 消费租约秒数 |
| `backups` | object / `null` | `null` | 异步 V2 多写备份（`initial_partitions` 默认 `16`、`checkpoint_interval_secs` 默认 `86400` 最小 `60`、`reconcile_existing_data` 默认 `false`、`provider` 可选 `"filesystem"`/`"cache"`、`items[]` 含 `name`、`backend`、`params` 与可选 `encryption`） |

**PathLock 运维要点：**

- **SQLite（`provider: "sqlite"`）**：采用 WAL + `synchronous=FULL`，单次忙等 100 ms（最多 3 次尝试，退避 1 ms / 4 ms），在加锁事务内原子清理过期冲突锁（另含每次最多 256 条的全局增量清理）。所有同机参与进程必须访问同一物理本地文件并使用相同 `service_name`，严禁置于 EFS/NFS/SMB。
- **PostgreSQL（`provider: "postgres"`）**：要求 PostgreSQL 13+、UTF8 编码且连接可写主库（不可走只读副本，无需插件），远端连接请使用 `sslmode=require`。首次启动自动创建 `public.ov_pathlock_tokens`、`public.path_prefix_2048(text)` 与索引（初始化角色需 `CONNECT` 和 `public` `USAGE`/`CREATE`；运行角色需表读写与函数 `EXECUTE`）。如需迁移角色预建辅助函数：
  ```sql
  CREATE FUNCTION public.path_prefix_2048(text) RETURNS bytea
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS 'SELECT pg_catalog.substring(pg_catalog.convert_to($1, ''UTF8''), 1, 2048)';
  ```
- **切换 Provider 或升级 holder 租约**：必须先停止全部参与进程（含队列 worker），禁止在同一批文件上混用不同锁 Provider 或新旧版本协议。
- **已弃用的 `storage.transaction`**：请迁移至 `storage.agfs.pathlock`。新字段未设时 `lock_expire` 自动映射，`lock_timeout` 与 `redo_recovery_enabled` 输出警告并忽略。

**`storage.agfs.s3` 字段（当 `agfs.backend = "s3"`）：**

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `bucket`、`region`、`access_key`、`secret_key` | string | `null` | 桶名、区域与密钥 |
| `endpoint` | URL 或主机名 | `null` | 自定义 S3 端点（裸主机名按 `use_ssl` 自动补全 `https://` 或 `http://`） |
| `prefix` | string | `""` | 对象键前缀 |
| `use_ssl` | boolean | `true` | 是否启用 HTTPS |
| `use_path_style` | boolean | `true` | MinIO/SeaweedFS 用 `true`；TOS 等 VirtualHostStyle 服务用 `false` |
| `directory_marker_mode` | `"empty"`、`"nonempty"`、`"none"` | `"empty"` | 零字节目录对象（`empty`）、TOS 等所需的非空对象（`nonempty`）或纯前缀模式（`none`） |
| `normalize_encoding_chars` | string | `"?#%+@" ` | 需按 `!HH` 十六进制转义的字符集（设 `""` 关闭；中文等 Unicode 保持不变） |
| `auto_detect_content_type` | boolean | `false` | 按扩展名自动设置对象 `Content-Type` |
| `cache_enabled` | boolean | `true` | 本地 S3 目录/stat 缓存；多进程共享写且要求立即可见时设为 `false` |

### `storage.vectordb`

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `backend` | `local`、`cuvs`、`http`、`volcengine`、`vikingdb`、`opengauss`、`pgvector` | `"local"` | 向量数据库后端；见[向量后端](../../operate/storage/vector-backends.md) |
| `name` | string | `"context"` | 集合名 |
| `url` | URL / `null` | `null` | `http` 后端的服务地址 |
| `project_name` | string | `"default"` | 项目名（别名 `project`） |
| `distance_metric` | `"cosine"`、`"l2"`、`"ip"` | `"cosine"` | 向量距离度量 |
| `dimension` | integer | 跟随 Embedding（`0`） | 向量维度 |
| `sparse_weight` | float | `0.0` | 混合索引稀疏权重（`> 0` 生效） |
| `enable_path_glob` | boolean / `null` | 后端默认 | 是否启用远端 `path_glob`（`null` 时 `vikingdb`/`volcengine` 开启，其余内置后端关闭） |
| `volcengine` / `vikingdb` / `cuvs` / `pgvector` | object | — | 各后端专属连接与索引配置 |

`volcengine` 后端可连接两种托管 VikingDB 服务，使用相同的后端类型和配置字段：**火山引擎 VikingDB**（中国大陆服务）与 **BytePlus VikingDB**（全球服务；连接 BytePlus 时需将 `console_host` 与 `data_host` 设置为 BytePlus 主机名，例如 `vikingdb.ap-southeast-1.byteplusapi.com` 与 `api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com`，含 Embedding 的完整配置见[向量后端](../../operate/storage/vector-backends.md)）。

对于远端集合（如火山引擎 VikingDB），需在启动前预建 ACL 标量字段（`acl_mode` 字符串，以及带标量索引的 `list<string>` 字段 `acl_direct_grants`、`acl_inherited_grants`，默认值 `["none"]`）；本地后端会在启动时自动补齐并重建索引。

### 关系型元数据存储（`task_store`、`compile_store`、`watch_store`）

三者默认均为单进程 `{"provider": "file"}`，均支持 `sqlite`、`mysql`（需 `openviking[mysql]`）与 `postgres`（需 `openviking[postgres]`）。共享数据的多实例必须使用相同数据库、表前缀和顶层 `service_name`；切换后端不会自动迁移历史记录。

| 存储 | 支持后端 | 建表 SQL（MySQL / PostgreSQL） | 必填与关键 `params` |
|---|---|---|---|
| `task_store` | `file`、`sqlite`、`mysql`、`postgres` | `openviking/service/sql/task_store_init.sql` + `changes/`（MySQL）；`task_store_postgres_init.sql`（PG） | `host`、`port`（`3306`/`5432`）、`user`、`password`、`database`、`table` 前缀（默认 `ov_tasks`，MySQL 最长 38 字符 / PG 最长 37 字符），PG 支持 `maxsize`/`connect_timeout`/`sslmode`/`sslrootcert`/`sslcert`/`sslkey` |
| `compile_store` | `file`、`sqlite`、`mysql`、`postgres` | `openviking/service/sql/compile_store_init.sql`（MySQL）；`compile_store_postgres_init.sql`（PG） | 同上连接参数；`table` 默认 `ov_compile`（MySQL 最长 51 字符 / PG 最长 47 字符）；SQLite `path` 默认 `<workspace>/compile_store/compile.db` |
| `watch_store` | `file`、`sqlite`、`mysql`、`postgres` | `openviking/service/sql/001_watch_tasks.sql`（MySQL）；`001_watch_tasks_postgres.sql`（PG 14+） | `sqlite`/`mysql`/`postgres` 必填 `credential_encryption_key`（base64 编码的 32 字节密钥，所有节点一致）；`table` 默认 `ov_watch_tasks`；SQLite `path` 默认 `{workspace}/_system/watch/watch.db`，`busy_timeout_ms` 默认 `5000` |

> **Task Tracker 持久化**：异步任务状态（`add_resource`、`add_skill`、`session_commit`、`admin_reindex`）写入 AGFS 的 `/local/{account_id}/_system/tasks/{user_id}/{task_id}.json`。旧 `storage.task_tracker` 字段会被记录警告并忽略。

## HTTP 服务、角色与生命周期（`server`）

### `server` 核心配置

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `host` | IP / hostname | `"127.0.0.1"` | 监听地址 |
| `port` | integer | `1933` | 监听端口 |
| `workers` | integer（`>= 1`） | `1` | Uvicorn worker 进程数（各进程加载相同 `roles`） |
| `roles` | `api`、`queue_worker`、`scheduler` 数组 | `["api", "queue_worker", "scheduler"]` | 可组合的服务角色，命令行 `--roles` 可覆盖 |
| `executor_threads` | integer（`>= 0`） | `64` | 每个 worker 的 asyncio 默认线程池上限（`0` 沿用 Python 默认） |
| `timeout_keep_alive` | integer（秒） | `5` | 空闲 HTTP keep-alive 超时，建议高于上游网关/负载均衡空闲超时 |
| `auth_mode` | `"dev"`、`"api_key"`、`"trusted"`、`"oidc"`、`"ldap"` / `null` | `null` | 鉴权模式（`null` 时有非空 `root_api_key` 则推断为 `api_key`，否则 `dev`）。见[身份认证](../../operate/security/authentication.md) |
| `root_api_key` | string / `null` | `null` | Root 密钥；`api_key` 与 `trusted` 模式必填（空字符串非法） |
| `cors_origins` | string[] | `["*"]` | 允许的跨域来源 |
| `profile_enabled` | boolean | `false` | 是否允许请求通过 `profile=1` 返回 cProfile 性能数据 |
| `with_bot` | boolean | `false` | 启用托管 VikingBot 网关与代理 |
| `bot_api_url` | URL | `"http://localhost:18790"` | VikingBot OpenAPI 地址 |
| `public_base_url` | URL / `null` | `null` | 对外基准 URL，用于 MCP 上传/下载指引（环境变量 `OPENVIKING_PUBLIC_BASE_URL` 优先） |
| `upload_signed_ttl_seconds` | integer（秒） | `600` | MCP 签名上传/下载一次性令牌有效期 |
| `enable_task_history_cleanup` | boolean | `true` | 每 5 分钟清理过期 Task/Compile 历史；只读副本设为 `false`（至少保留一个写节点开启） |
| `gc_freeze_on_startup` | boolean | `true` | 启动初始化完成后执行 `gc.freeze()`，退出 lifespan 时自动解冻 |
| `temp_upload.default_mode` | `"local"` / `"shared"` | `"local"` | 临时上传默认存储模式 |
| `temp_upload.shared_max_size_bytes` | integer（字节） | `536870912`（512 MiB） | `shared` 模式单次上传上限 |
| `temp_upload.ttl_seconds` | integer（秒） | `43200`（12 小时） | 本地与共享临时上传保留时长（`0` 关闭清理） |
| `agent_evolution.enabled` | boolean | `false` | 集群启动默认开关，控制是否从会话抽取 case、trajectory 与 experience |
| `user_config_defaults` | object | 见下说明 | 部署级默认值：`add_targets.{resource_uri, skill_uri}`、`memory_policy`、`auto_commit_policy`、`privacy`（默认 `mode: "off"`、`restore: true`） |

### 服务角色与启停生命周期

`server.roles` 支持 `api`、`queue_worker`、`scheduler` 的任意非空组合（默认全开），可通过命令行 `--roles` 覆盖：

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

| 角色 | 运行职责 |
|---|---|
| `api` | 业务 HTTP 与 MCP 接口；按配置挂载 Studio、OAuth 与内嵌网关 |
| `queue_worker` | QueueFS 队列任务消费与分布式到期回调 |
| `scheduler` | Watch、Compile、Session idle、归档规则清理扫描及分布式到期发布 |

- **通用路由**：所有节点均注册 `/health`、`/ready` 及需鉴权的 `/api/v1/system/status`、`/api/v1/system/wait`、`/api/v1/system/consistency`（`/metrics` 按配置开启）。其余业务路由、MCP 与 `--with-bot` 均要求 `api` 角色。
- **同进程约束**：
  - 启用 OAuth 或内嵌网关（`gateway.enabled: true`）时，要求**三个角色同进程部署**，以保证账号与用户删除完整。
  - 使用内置 VikingBot 运行 Skill Compile 要求 `api` 与 `queue_worker` 同进程；拆分角色时，两端需配置 `compile_api.base_url` 指向共享 Compile Runtime。
  - 多进程部署要求使用共享存储；本地存储带独占进程锁。`scheduler` 按模块独立协调，无全局统一 leader。
- **启停顺序**：启动依次准备存储与账号能力、恢复任务、激活角色。收到 `SIGINT`/`SIGTERM` 时先停生产者、排空消费者和写入、再关闭依赖（排空失败会保留依赖，退出脚本须等待清理完成）。嵌入式 Core 按 `initialize()` → 依赖装配 → `recover()` → `start_background()` 执行，lifespan 启停须在同一 task 内完成。

### `server.account_store`

| `provider` | 部署说明 |
|---|---|
| `file`（默认） | AGFS JSON 注册表配合进程内索引。支持 `params.read_only: true` 供只读副本使用（需配合只读挂载、`reconcile_system_assets_on_startup: false` 与 `api_key_watch_enabled`） |
| `mysql` | 需 `openviking[mysql]`、顶层 `service_name`，并预先执行 `openviking/server/account_stores/sql/init.sql` 及 `changes/`；运行时不自动建表或迁移 |
| `postgres` | 需 `openviking[postgres]`、顶层 `service_name`，并预先执行 `openviking/server/account_stores/sql/postgres/init.sql` 与 `changes/0002_user_frozen_files.sql`。支持 `maxsize`（`10`）、`connect_timeout`（`10`）、`sslmode`（`prefer`）、`sslrootcert`、`sslcert`、`sslkey` |
| `redis_mysql` | 需 `openviking[mysql]`。`params.mysql` 为权威数据源；`params.cache.instance` 选择 `cache.instances` 中的 Redis 实例（需正整数 `default_ttl_seconds`，键前缀固定为 `ov:account-cache`） |

MySQL 和 PostgreSQL 账号存储默认使用 `credential_storage: "hash"`（带版本的 SHA-256 摘要，不落盘明文）。设为 `"encrypted"` 时以 AES-GCM 密文保存，需配置 `credential_encryption_key`（base64 编码的 32 字节密钥）。

### `server.tool_output_externalization`

将超长的会话工具输出外置到会话的 `tool-results/` 存储，并在消息中保留预览与 `tool_output_ref`。

| 字段 | 默认值 | 作用 |
|---|---|---|
| `enabled` | `true` | 是否启用外置 |
| `threshold_chars` | `20000` | 单条输出超过该字符数即外置 |
| `preview_chars` | `2000` | 单条输出的目标预览字符数 |
| `assistant_turn_inline_budget_chars` | `100000` | 单轮助手消息内联工具输出总预算 |
| `assistant_turn_preview_budget_chars` | `10000` | 单轮预览分配总预算 |
| `min_preview_chars` | `1000` | 单条输出最小预览下限 |
| `aggregate_selection_strategy` | `"largest_first"` | 当前唯一支持策略（优先外置较大输出） |
| `failure_mode` | `"preserve_raw"` | 存储失败处理：`"preserve_raw"`、`"reject"` 或 `"preview_only"` |

### `server.observability.usage_audit` 与 `server.usage_reporter`

- **`server.observability.usage_audit.backend`**：支持 `"sqlite"`（默认）与 `"postgres"`。PostgreSQL 需安装 `openviking[postgres]` 并一次性执行 `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql`（v2 schema；预览版 v1 升级执行 `002_usage_audit_deletion_fence.sql`）。连接字段支持 `host`、`port`、`user`、`password`、`database`、`schema`（1–63 位小写标识符）、`maxsize`（`10`）、`connect_timeout`（`10`）、`lock_timeout_ms`（`1000`，范围 `1..60000`）、`sslmode`、`sslrootcert`、`sslcert`、`sslkey`。
- **`server.usage_reporter`**：从已提交会话的 tool parts 提取记忆用量事件（`experience.recall.count`、`experience.inject.count`）。内置 `file_log` sink（`path`、`resource_id_env`、`rotation_interval_hours: 1`、`backup_count: 168`）并支持 `custom` sink（`class_path`、`config`，实现 `async def write(self, *, events)`）。下游消费应按 `(tenant_id, object_id)` 复合键去重。

### `runtime_config`

顶层段（与 `server` 并列），决定动态集群与账号配置的持久化源：

| 字段 | 默认值 | 作用 |
|---|---|---|
| `source` | `"file"` | `"file"`（存 AGFS `/local/{account_id}/_system/setting.json` 与 `/local/_system/runtime_config/cluster.json`）、`"memory"` 或已注册的自定义源名称 |
| `module` | `null` | 用于注册自定义配置源的可选 Python 模块名 |
| `params` | `{}` | 传给自定义源工厂的参数 |

配置管理器每 30 秒轮询集群与已缓存账号配置，24 小时未访问的账号会从缓存逐出。

## 记忆、自动提交与分布式到期

### `memory`

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `custom_templates_dir` | path | `""` | 自定义记忆模板目录（同名 `memory_type` 覆盖内置模板） |
| `experimental_memory_switch` | boolean | `false` | 是否启用实验性记忆模板 |
| `eager_prefetch` | boolean | `true` | 抽取前是否预取并读取已有记忆 |
| `prefetch_search_topn` | integer（`>= 1`） | `5` | 预取读取的检索条数 |
| `extraction_enabled` | boolean | `true` | 会话提交时是否抽取长期记忆 |
| `session_skill_extraction_enabled` | boolean | `false` | 会话提交时是否同时抽取可复用技能 |
| `link_enabled` | boolean | `false` | 是否生成并解析记忆链接（`from_uri`、`to_uri`、归一化 `link_type`、`weight` `0`–`1`、`match_text`、`description`；当前仅写入元数据，检索不遍历） |
| `session_auto_commit.enabled` | boolean | `false` | 自动会话提交与空闲扫描总开关 |
| `session_auto_commit.idle_backend` | `"local"` / `"redis"` | `"local"` | 本地元数据扫描或基于 Redis 的分布式 `expiry` |
| `session_auto_commit.check_interval_seconds` | float（`> 0`） | `600.0` | 本地空闲扫描两轮之间的最小间隔 |
| `session_auto_commit.scan_rate_limit_files_per_second` | float（`> 0`） | `2.0` | 本地扫描每秒最多读取的 `.meta.json` 数量 |

**单会话 `auto_commit_policy` 字段**（通过 `POST /api/v1/sessions`、`PATCH /api/v1/sessions/{id}/config` 或 `server.user_config_defaults.auto_commit_policy` 设置）：

| 字段 | 类型 | 默认值 | 范围 | 作用 |
|---|---|---|---|---|
| `pending_token_threshold` | int | `150000` | `0`–`1000000` | 待提交 token 超过此值触发自动提交 |
| `message_count_threshold` | int | `100` | `0`–`1000` | 未提交活跃消息数超过此值触发自动提交 |
| `idle_timeout_seconds` | int | `86400` | `0`（关闭）或 `300`–`604800` | 空闲超时秒数；触发时全量归档并忽略 `keep_recent_count` |
| `keep_recent_count` | int | `0` | `0`–`500` | 阈值触发提交时保留的最近活跃消息数 |
| `min_commit_interval_seconds` | int | `0` | `0`–`604800` | 两次自动提交的最小节流间隔（秒） |

### `expiry`

顶层分布式到期调度配置（当 `memory.session_auto_commit.idle_backend = "redis"` 时启用）。所选 `cache.instances.<instance>` 必须为 `provider: "redis"` 且设置 `default_ttl_seconds: 0`。不支持旧 `expiry.redis` 字段，请将连接字段迁移至 `cache.instances.<instance>.params`（地址带 `redis://` 或 `rediss://` 协议且超时改用毫秒）。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `service_name` | string | `""` | 共享到期数据的稳定部署名称（启用时必填） |
| `cache.instance` | string | 必填 | `cache.instances` 中的 Redis 实例名 |
| `publisher_separate_process` | boolean | `true` | `scheduler` 节点是否以独立子进程托管发布器（`false` 在主进程内运行） |
| `shard_count` | integer（`1`–`512`） | `128` | 逻辑分片数，同命名空间所有节点必须一致 |
| `session_consumer_concurrency` | integer（`>= 1`） | `8` | 每个 `queue_worker` 的会话到期回调并发数 |
| `request_budget_seconds` | number | `5` | 单次到期存储操作总预算（须短于 owner 续租间隔） |
| `max_inflight_requests` | integer | `128` | 到期存储最大并发进行中请求数 |

## 队列 Worker、解析器与外部服务

### `queue_workers`

所有 `max_concurrent` 均须为正整数，修改后需重启服务：

| 配置路径 | 默认值 | 作用范围 |
|---|---|---|
| `queue_workers.external_parse.max_concurrent` | `4` | 并发消费的 ExternalParse 作业数（独立于 `vlm.media.max_concurrent`） |
| `queue_workers.add_resource.max_concurrent` | `4` | 并发消费的 AddResource 作业数 |
| `queue_workers.reindex.max_concurrent` | `4` | 并发消费的异步 Reindex 根作业数 |
| `queue_workers.session_commit.max_concurrent` | `8` | 并发消费的 SessionCommit 作业数 |
| `queue_workers.external_task.max_concurrent` | `10` | 并发消费的外部异步任务数 |

### `parsers`

| 子段 / 字段 | 关键选项与默认值 |
|---|---|
| `parsers.download_temp_dir` | 内置下载、Git checkout（`ov_git_*`）与解压（`ov_zip_*`）临时目录，默认 `null`（系统临时目录） |
| `parsers.pdf` | `strategy`：`"auto"`（默认）/ `"local"` / `"mineru"`；`mineru_endpoint`（自托管用 `/file_parse`，托管 v4 用 `https://mineru.net/api/v4` 并配 `mineru_token`）、`mineru_timeout`（`300.0`）、`mineru_bodys` |
| `parsers.code` | `code_summary_mode`（`"ast"`）、`extract_functions`（`true`）、`extract_classes`（`true`）、`max_token_limit`（`50000`）。代码托管白名单：`github_domains`、`gitlab_domains`、`azure_devops_domains`、`code_hosting_domains`（亦支持顶层 `code`） |
| `parsers.directory` | `preserve_structure`（`true`）、`max_files`（`null`）、`max_depth`（`10`）、`max_concurrent`（`4`，事件循环内全局共享）。`max_files` 与 `max_depth` 仅在启用 Understanding 目录路由时生效 |
| `parsers.feishu` | `app_id`（`FEISHU_APP_ID`）、`app_secret`（`FEISHU_APP_SECRET`）、`domain`（`"https://open.feishu.cn"`，国际版 Lark 用 `"https://open.larksuite.com"`）、`max_rows_per_sheet`（`1000`）、`max_records_per_table`（`1000`）、`download_images`（`true`） |
| `parsers.anydoc` | `enabled`（`true`）；设为 `false` 时拒绝 Office/EPUB 格式 |
| `parsers.image`、`audio`、`video`、`markdown`、`html`、`text`、`webfeed` | 内置格式解析与文本分段默认配置 |

### `parser_api`、`compile_api` 与 `bot.compile`

- **`parser_api`**（外部 Understanding 解析 API）：`enable`（`false`）、`extensions`（`[]`，小写无前导点）、`host`（启用时必填）、`api_key`（集群回退密钥；多租户部署请为各账号配置 `settings.parser_api.api_key`）、`enable_feishu_url`（`false`）、`enable_resumable_upload`（`false`）、`upload_simple_max_bytes`（`536870912`）、`upload_part_size_bytes`（`8388608`）、`http_timeout_seconds`（`10.0`）、`response_timeout_seconds`（`1800`）、`poll_interval_ms`（`3000`）。配置 `OV_RESOURCE_ID`（或 `server.ttl_adapter.config.resource_id`）时附带 `X-OpenViking-Resource-Id`。
- **`compile_api`**（外部 Compile 服务）：`base_url`（`""`，非空即启用）、`gateway_token`（`""`，配置后发送 `X-Gateway-Token`）、`http_timeout_seconds`（`10`）、`poll_interval_ms`（`30000`）。
- **`bot.compile`**（内置 VikingBot 资源编译并发）：`map_concurrency`、`shuffle_concurrency`、`reduce_concurrency`（默认继承 `vlm.max_concurrent`，正整数）、`shuffle_batch_size`（默认 `4`，正整数且不可为 `null`）。所有编译任务共享 `vlm.max_concurrent` 上限。

## 加密与日志

### `encryption`

静态加密使用租户独立密钥保护新写入文件，已有明文文件不会自动回填加密。详见[加密与公网代理](../../operate/security/encryption-and-proxy.md)。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `enabled` | boolean | `false` | 是否启用文件级 AES 加密 |
| `provider` | `"local"`、`"vault"`、`"volcengine_kms"` | — | 根密钥提供商 |
| `api_key_hashing.enabled` | boolean | `false` | 仅文件账号存储：使用 Argon2id 单向哈希保存 API Key（独立于文件加密） |
| `local.key_file` / `local.root_key` | 路径 / 64 位十六进制字符串 | `~/.openviking/master.key` | 本地根密钥文件或内联 32 字节十六进制密钥（二者互斥） |
| `vault.{address, token, mount_point, key_name}` | string | `mount_point: "transit"`、`key_name: "openviking-root"` | HashiCorp Vault Transit 引擎参数 |
| `volcengine_kms.{key_id, region, access_key, secret_key}` | string | `region: "cn-beijing"` | 火山引擎 KMS 参数 |

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "key_file": "~/.openviking/master.key"
    },
    "api_key_hashing": {
      "enabled": true
    }
  }
}
```

### `log`

统一控制 `openviking-server` 的 Python、Rust 和 C++ 日志。时间采用 UTC 毫秒，单行 JSON 转义，无终端配色，缺失关联字段显示 `-`。原生组件日志改动需重启生效。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `level` | `DEBUG`、`INFO`、`WARNING`、`ERROR`、`CRITICAL` | `"INFO"` | 大小写不敏感（兼容 `WARN`、`FATAL`；Rust 将 `CRITICAL` 映射为 `ERROR`） |
| `format` | 公共格式字符串 | 见下文 | Python/Rust/C++ 统一日志头；自定义格式会校验失败（旧内置格式自动转换） |
| `output` | `"stdout"`、`"stderr"`、`"file"` 或文件路径 | `"stdout"` | `"file"` 写入 `{storage.workspace}/log/openviking.log` |
| `rotation` | boolean | `true` | Python 文件轮转并通知 Rust 重新打开文件 |
| `rotation_days` | integer | `3` | Python 保留的轮转文件数量 |
| `rotation_interval` | `"midnight"`、`"H"`、`"D"`、`"W0"`–`"W6"` | `"midnight"` | Python 轮转周期（C++ 文件输出不参与轮转） |

公共格式精确值：

```text
%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s
```

## 常见配置排障

| 现象 | 排查项 |
|---|---|
| `Invalid API key` | 核对 `api_key`、`api_base`、账号权限及 `${NAME}` 环境变量是否已导出 |
| `Vector dimension mismatch` | 确保 `embedding.*.dimension`、`storage.vectordb.dimension` 与模型输出及已有集合一致 |
| `VLM request timeout` | 检查网络连通性，调高 `vlm.timeout`、适度增加 `vlm.max_retries`，或批量导入时降低 `vlm.max_concurrent` |
| `Rate limit exceeded`（`429`） | 先降低 `embedding.max_concurrent` / `vlm.max_concurrent`，保留较小 `max_retries`（或设 `0` 快速失败），必要时提升配额 |
| PostgreSQL PathLock 异常 | 检查 native binding（`ragfs/postgres`）、各节点是否导出 `postgres_dsn_env`、UTF8 编码、角色权限与一致的 `service_name` |

## 相关文档

- [客户端配置（`ovcli.conf`）](./client.md)
- [网关配置](./gateway.md)
- [`openviking-server` CLI 参考](../cli/openviking-server.md)
- [自托管部署](../../operate/deployment/self-hosted.md)
- [存储与缓存](../../operate/storage/storage-and-cache.md)
- [向量后端](../../operate/storage/vector-backends.md)
