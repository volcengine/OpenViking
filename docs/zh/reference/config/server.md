---
description: OpenViking 服务端配置（ov.conf）的完整字段表、模型提供商示例、存储后端、服务角色与启停规范。
---

# 服务端配置（`ov.conf`）

OpenViking 服务端在启动时读取 JSON 配置文件 `ov.conf`。首次配置建议运行 `openviking-server init`，保存后运行 `openviking-server doctor` 校验环境与模型连通性。

> **完整 JSON Schema**：[`ov.conf.schema.json`](/schemas/ov.conf.schema.json)（由 `OpenVikingConfig` Pydantic 模型自动导出并受 CI 校验）。版本升级时可直接对比该文件的 Git Diff 查看全部新增、变更与默认值调整，也可在编辑器（如 VS Code `json.schemas`）中关联以获得字段补全与校验。

## 文件加载、环境变量与作用域

`openviking-server` 按以下顺序查找 `ov.conf`：`--config /path/to/ov.conf` → `OPENVIKING_CONFIG_FILE` → `~/.openviking/ov.conf` → `/etc/openviking/ov.conf`。

- **环境变量替换**：加载时将 `${NAME}` 替换为对应进程环境变量值；变量未设置会中止启动，仅列出缺失变量名与配置键路径（不打印值）。不带花括号的 `$NAME` 和 `${NAME:-default}` 保持原样。
- **重载边界与 Studio 重启**：`ov.conf` 仅在启动时读取；修改 `embedding`、`vlm`、`query_planner`、`rerank`、`retrieval`、`storage`、`parsers`、`log` 或 `server` 需重启服务端（运行中的队列作业不会迁移）。单 worker `openviking-server` 支持在 Studio「服务端配置」点击**保存并重启**（通过 ROOT 专属 `GET /api/v1/admin/configuration?source=file` 与 `POST /api/v1/admin/restart`，携带 `{"revision":"<已保存文件的版本>"}`），返回 HTTP `202`、排空请求、停止托管 VikingBot 并原地替换进程；多 worker 与嵌入式 ASGI 需通过部署平台重启。含 `${NAME}`、`%VAR%` 或 `$`/`%` 字面量（含 `\u0024`/`\u0025`）时 Studio 表单只读，请切换文件模式编辑。
- **启动配置与运行时配置**：运行时管理接口永不改写 `ov.conf`。集群/账号动态覆盖经 `runtime_config` 持久化，通过 `GET/PATCH /api/v1/admin/configuration` 与 `GET/PATCH /api/v1/admin/accounts/{account_id}/configuration` 读写，PATCH 将变更包在 `{"settings": {...}}` 中并采用三态语义（省略 = 不变，具体值 = 写入/替换，`null` = 清除覆盖；对象递归合并，数组整体替换）。接口契约见[管理员 API](../api/admin.md)。

| 作用域 | 配置项 | 生命周期 | 生效行为 |
|---|---|---|---|
| 集群 | `agent_evolution` | 动态 | 仅 ROOT 可更新，用作集群默认。 |
| 账号 | `feishu`、`agent_evolution` | 动态 | ROOT 或本账号 ADMIN 可更新。账号未配 `feishu` 时用集群配置；已配时仅 `domain` 回退集群。 |
| 账号 | `github`、`acl` | 动态 | ROOT 或本账号 ADMIN 可更新，无集群回退。 |
| 账号 | `output_language_override`、`memory.extraction_enabled` | 动态 | ROOT 或本账号 ADMIN 可更新。未设/`null` 用集群默认；语言显式设为 `""` 强制自动检测。 |
| 账号 | `vlm`、`query_planner` | 动态 | 仅 ROOT 可读写；需 `model` 与非空 `credentials`（`timeout` 可选）。Planner 顺序：账号 `query_planner` → 账号 `vlm` → 集群 `query_planner` → 集群 `vlm`。 |
| 账号 | `parser_api.api_key` | 动态 | 仅 ROOT 可读写；远端鉴权失败时不回退集群密钥。 |
| 账号 | `embedding` | 混合 | 仅 ROOT。凭据、重试、并发、回切和熔断动态更新；模型身份、向量空间字段、`text_source` 和 `max_input_tokens` 仅创建账号时指定。 |
| 账号 | `vectordb` | 仅创建时 | 仅 ROOT 创建账号时设置；仅支持远端 `http`、`volcengine`、`vikingdb` 且需预建集合与索引。 |

## 最小示例

下文各节均为配置片段，应合并至同一份 `ov.conf`。`ov.conf` 与账号持久化配置中的未知字段会被忽略并输出启动 WARNING，**`gateway` 段除外**（未知字段直接校验失败）。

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

## 顶层配置

下文详述的顶层段：`embedding`、`vlm`、`query_planner`、`rerank`、`rules`、`retrieval`、`grep`、`glob`、`cache`、`storage`、`queue_workers`、`server`、`memory`、`expiry`、`parsers`、`parser_api`、`compile_api`、`bot`、`encryption`、`log`、`runtime_config`。其余顶层项：

| 配置项 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `service_name` | string | `"openviking-server"` | 部署标识，隔离协调状态、关系型存储与 Redis 命名空间；OTel 未配置时继承 |
| `default_account`、`default_user` | string | `"default"` | 服务上下文默认账号与默认用户 |
| `enable_default_resources` | boolean | `true` | 补齐缺省本地 Embedding/VectorDB 并预置默认账号目录；关闭后 `api_key` 模式可无集群资源启动（`dev`/`trusted` 仍需有效集群 VLM、Embedding、VectorDB） |
| `output_language_override` | string | `""` | 强制摘要与记忆输出语言（`""` 表示自动识别） |
| `allow_private_networks` | boolean | `false` | 允许抓取私网 URL（回环、链路本地、组播、保留与云元数据地址始终拒绝） |
| `semantic` | object | 内置默认值 | L0 摘要与 L1 概览生成长度限制 |
| `connector` | object | 未启用 | 外部 Connector 数据接入服务 |
| `git` | object | local | 快照版本后端（`local` 或 `s3`） |
| `telemetry` | object | 未启用 | OpenTelemetry 链路追踪 |
| `oauth` | object | 未启用 | MCP OAuth 2.1；见[OAuth 认证](../../operate/security/oauth.md) |
| `gateway` | object | 未启用 | 内嵌网关（严格校验字段）；见[网关配置](./gateway.md) |
| `prompts` | object | 内置模板 | 自定义 Prompt 模板目录；见[Prompt 定制](../../features/prompts.md) |
| `ingest` | object | 内置默认值 | 对话日志导入；见[日志导入](../../agents/log-ingestion.md) |

已弃用的无效果兼容字段：`auto_generate_l0`、`auto_generate_l1`、`default_search_mode`、`default_search_limit`。

## 模型配置

API 型 `embedding`、`vlm`、`query_planner` 和 `rerank` 共用部分字段（`provider`、`model`、`api_base`、`api_key`、`api_version`、`extra_headers`、`timeout`）；`extra_request_body` 适用于 VLM/Query Planner，`extra_body` 适用于 OpenAI/Azure Embedding。`max_retries`（针对 `429`、`5xx`、超时和连接错误执行 `0.5s`–`8s` 指数退避；`0` 关闭）适用于 `embedding`、`vlm` 和 `query_planner`（`rerank` 无此字段）。

**有序主备凭据（`credentials`）**：`vlm`、`query_planner` 和 `embedding.{dense,sparse,hybrid}` 支持有序 `credentials` 数组（索引 `0` 优先级最高；省略 `model` 继承父级；Embedding 条目需与父级维度及输入模式兼容）。Rerank 不支持 `credentials`。

```json
{
  "vlm": {
    "model": "gpt-5.4",
    "credentials": [
      { "id": "primary", "provider": "openai", "api_key": "${PRIMARY_API_KEY}" },
      { "id": "backup", "provider": "openai", "api_key": "${BACKUP_API_KEY}" }
    ]
  }
}
```

**火山方舟 / BytePlus ModelArk 按计费方式的端点与默认模型：**

| 接入方式 | `api_base` | 默认 Embedding 模型 | 默认 VLM 模型 |
|---|---|---|---|
| 火山方舟按量付费 | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-embedding-vision-251215` | `doubao-seed-2-1-lite-260915` |
| 火山方舟 Agent Plan | `https://ark.cn-beijing.volces.com/api/plan/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| 火山方舟 Coding Plan | `https://ark.cn-beijing.volces.com/api/coding/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| BytePlus ModelArk 按量付费 | `https://ark.ap-southeast.bytepluses.com/api/v3` | `skylark-embedding-vision-251215` | `seed-2-0-lite-260428` |
| BytePlus Coding Plan | `https://ark.ap-southeast.bytepluses.com/api/coding/v3` | `skylark-embedding-vision` | `dola-seed-2.0-lite` |

> 订阅套餐必须使用对应的套餐端点与无日期后缀模型名；调用按量端点 `/api/v3` 会按量计费而不扣减套餐额度。

### `embedding`

控制稠密（`dense`）、稀疏（`sparse`）与混合（`hybrid`）向量化。默认内置 `dense`（`provider: "local"`，`bge-small-zh-v1.5-f16`，固定维度 `512`）。更换 `model` 或 `dimension` 可能需要重建索引。混合检索需 `volcengine` 或 `vikingdb` 的 `sparse`/`hybrid` 并设置 `storage.vectordb.sparse_weight > 0`（无自动 BM25 回退）。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `max_concurrent` | integer（`>= 1`） | `10` | 文档向量化最大并发（查询向量化不受此限） |
| `max_retries` | integer（`>= 0`） | `3` | 瞬态错误最大重试次数（`429` 限流使用专用指数退避 `5s`–`120s` 加抖动；其他瞬态错误为 `0.5s`–`8s` 加抖动） |
| `text_source` | `"content_only"`、`"summary_first"` | `"content_only"` | 文本向量化来源（`summary_only` 已弃用，归一化为 `summary_first`） |
| `max_input_tokens` | integer | `4096` | `content_only` 或回退原文时的最大估算 token 数 |
| `circuit_breaker.{failure_threshold, reset_timeout, max_reset_timeout}` | int / float / float | `5` / `60` / `600` | 触发熔断并重新入队的连续失败次数；半开探测基础与最大退避间隔（秒） |
| `<channel>.provider` | `volcengine`、`openai`、`azure`、`vikingdb`、`jina`、`ollama`、`gemini`、`voyage`、`dashscope`、`minimax`、`cohere`、`litellm`、`local` | `"local"` | 通道为 `dense`、`sparse` 或 `hybrid`；仅 `volcengine` 和 `vikingdb` 支持 `sparse`/`hybrid` |
| `<channel>.model`、`api_key`、`api_base`、`api_version` | string | — | 模型/部署名与端点（`vikingdb` 使用 `ak`、`sk`、`region`、可选 `session_token`） |
| `<channel>.dimension` | integer（`> 0`） | 服务商默认 | 向量维度（Voyage 映射为 `output_dimension`；`local` 固定 `512`） |
| `<channel>.input`、`batch_size` | `"text"` / `"multimodal"`、int | `"text"` | `"multimodal"` 支持文本/图片/以图搜图；单次请求批大小 |
| `<channel>.encoding_format`、`extra_body` | `"float"`/`"base64"`、object | — | 仅 OpenAI/Azure（网关不支持 base64 时设 `"float"`；`extra_body` 如 OpenRouter 路由） |
| `<channel>.extra_headers`、`query_param`、`document_param` | object / string | — | 自定义请求头（如 MiniMax `GroupId`）与非对称检索参数（MiniMax、Gemini） |
| `<channel>.enable_fusion`、`res_level`、`max_video_frames` | bool / int / int | `false` / `2` / `16` | DashScope 多模态控制参数 |
| `<channel>.cache_dir`、`model_path` | path | `~/.cache/openviking/models` | 仅 `local` GGUF 提供商（需安装 `pip install "openviking[local-embed]"`） |

<details>
<summary><b>Embedding 提供商示例（DashScope、火山方舟 Hybrid、OpenAI、Azure、Gemini、Ollama、Jina、Voyage、VikingDB）</b></summary>

**阿里云百炼 DashScope** — `api_base` 仅填业务空间专属根地址（`https://<workspace-id>.<region>.maas.aliyuncs.com`，支持 `cn-beijing` / `ap-southeast-1` / `us-east-1` / `ap-northeast-1`；旧版 `https://dashscope.aliyuncs.com` 与 `https://dashscope-intl.aliyuncs.com` 仍兼容），OpenViking 按 `input` 自动拼接 `/compatible-mode/v1` 或多模态路径：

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

**火山方舟 Hybrid：**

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

**其他 Dense 提供商（`embedding.dense`）：**

| 提供商 | `api_base` / 鉴权 | 示例 `model` | `dimension` | 关键附加字段 |
|---|---|---|---|---|
| `openai` | `https://api.openai.com/v1`，`api_key` | `text-embedding-3-small` | `1536` | `encoding_format: "float"`、`extra_body` |
| `azure` | `https://<res>.openai.azure.com`，`api_key` | `<deployment>` | `3072` | `api_version: "2025-01-01-preview"`、`encoding_format: "float"` |
| `gemini` | `api_key`（需 `google-genai>=1.39.0`） | `gemini-embedding-2` | `3072` | `query_param: "RETRIEVAL_QUERY"`、`document_param: "RETRIEVAL_DOCUMENT"` |
| `ollama` | `http://127.0.0.1:11434/v1`，`api_key: "ollama"` | `nomic-embed-text` | `768` | — |
| `jina` | 默认，`api_key` | `jina-embeddings-v5-text-small` | `1024` | — |
| `voyage` | `https://api.voyageai.com/v1`，`api_key` | `voyage-4-lite` | `1024` | — |
| `vikingdb` | `ak`、`sk`、`region: "cn-beijing"` | `bge_large_zh` | `1024` | 可选 `session_token` |

</details>

### `vlm`

用于 L0/L1 摘要、记忆抽取及可选音视频理解的视觉语言模型。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `volcengine`、`openai`、`openai-codex`、`kimi`、`glm`、`litellm` | — | 后端（`openai-codex` 走 Responses API，支持 Codex OAuth 或显式 OpenAI API Key + `api_base`） |
| `model`、`api_key`、`api_base` | string / URL | — | 模型与端点（Codex OAuth 及 IAM/ADC LiteLLM 路由可省 `api_key`；Codex 配 API Key 时设 `https://api.openai.com/v1`） |
| `forward_api_key` | boolean | 自动 | 仅 LiteLLM：`true` 在 Bedrock Bearer Token 等原生路由中显式透传 `api_key` |
| `temperature` | float / `null` | `null` | 采样温度（`null` 不传该字段） |
| `thinking` | boolean | `false` | 火山方舟模型思考模式开关 |
| `reasoning_effort` | string | 未设置（GPT-5/o 系列默认 `"low"`） | `openai`、`azure`、`kimi`、`glm`、`openai-codex` 推理强度 |
| `max_concurrent`、`max_retries` | integer | `32` / `3` | 语义 LLM 最大并发与瞬态重试次数（`0` 关闭） |
| `timeout`、`keepalive_expiry` | float（秒） | `600.0` / SDK 默认 | 单次请求超时；OpenAI 兼容客户端空闲连接保活（`0` 关闭复用） |
| `extra_headers`、`extra_request_body` | object | `{}` | 自定义请求头（OpenRouter `HTTP-Referer`、OpenCode Go `x-opencode-session`）与附加 JSON 体（如 Ollama `{"think": false}`；Anthropic LiteLLM 拒绝控制类与调用方自有字段） |
| `credentials`、`failback_timeout_seconds`、`failback_request_count` | array / float / int | `[]` / `600` / `50` | 有序主备凭据（可覆盖 provider/model/endpoint/headers/body/`reasoning_effort`/`keepalive_expiry`）及回切阈值 |
| `backup` | object / `null` | `null` | 单层备用 VLM，用于可重试故障转移（不支持嵌套 `backup`） |
| `media.{enabled, max_concurrent, file_processing_timeout, file_poll_interval, video_fps}` | bool / int / float / float / float | `false` / `2` / `1800` / `3` / `1.0` | 音视频理解（复用凭据/重试/token 统计；`video_fps` `0.2`–`5.0`）。方舟支持 `MP3`/`WAV`/`AAC`/`M4A` 与 `MP4`/`AVI`/`MOV`（`store: false`，处理后尽力删除）；其余格式（`OGG`、`FLAC`、`OPUS`、`AC3`、`MKV`、`WEBM`、`FLV`、`WMV`、`TS`）按文件名建索引且不转码 |

<details>
<summary><b>VLM 提供商示例（DashScope、火山方舟媒体理解、OpenAI Codex、Kimi、GLM、Ollama）</b></summary>

**阿里云百炼 DashScope**（业务空间专属端点；旧版 `https://dashscope.aliyuncs.com/compatible-mode/v1` 仍兼容）：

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

**火山方舟开启音视频理解**（订阅套餐请对照上表改用对应 `api_base` 与模型名）：

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_key": "${ARK_API_KEY}",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "timeout": 1200,
    "media": { "enabled": true, "max_concurrent": 2, "video_fps": 1.0 }
  }
}
```

**其他 VLM 提供商（`vlm`）：**

| 场景 | `provider` | `api_base` | 示例 `model` | 关键字段 |
|---|---|---|---|---|
| OpenAI Codex（经 `init` OAuth 登录） | `openai-codex` | `https://chatgpt.com/backend-api/codex` | `gpt-5.6-terra` | `reasoning_effort: "xhigh"`（无需 `api_key`） |
| OpenAI Responses API（API Key） | `openai-codex` | `https://api.openai.com/v1` | `gpt-5.4` | `api_key`、`reasoning_effort: "medium"` |
| Kimi Coding 订阅 | `kimi` | `https://api.kimi.com/coding` | `kimi-code` | `api_key: "${KIMI_API_KEY}"` |
| GLM Coding Plan（视觉模型） | `glm` | `https://api.z.ai/api/coding/paas/v4` | `glm-4.6v` / `glm-5v-turbo` | `api_key: "${ZAI_API_KEY}"` |
| 通过 LiteLLM 接入 Ollama | `litellm` | `http://127.0.0.1:11434` | `ollama/llama3.1` | `api_key: "ollama"`、`extra_request_body: {"think": false}` |

</details>

### `query_planner`

可选轻量模型，用于 `search()` 意图分析、查询扩展和召回摘要改写（结构同 `vlm`，默认 `temperature: null`）。未配置时回退至 `vlm`；`auto` 召回改写需集群 `query_planner` 或账号 `query_planner`/`vlm`。本地 Ollama（`ollama pull guoxuter/ov_intent_analysis_sft:v7_q8` 或 `v4_q8`）自动匹配内置 Prompt：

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

无独立 `enabled` 开关，配置对应提供商所需凭据即启用。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `vikingdb`、`cohere`、`openai`、`litellm`、`jev` / `null` | `null` | 省略时按凭据推断；显式指定时校验必填凭据（`vikingdb`：`ak`+`sk`；`cohere`/`jev`：`api_key`；`openai`：`api_key`+`api_base`；`litellm`：`model`） |
| `ak`、`sk`、`host`、`model_name`、`model_version` | string | `doubao-seed-rerank` | VikingDB Rerank 凭据与模型 |
| `api_key`、`api_base`、`model`、`extra_headers` | string / object | — | 凭据与端点（`jev` 缺 `/v1/systemone` 时自动补全） |
| `api_url` | string / `null` | `null` | 仅 Jev：原样使用的完整 URL，优先于 `api_base`（如 `https://openrouter.ai/api/alpha/decisions`） |
| `mode`、`candidates_visible` | `"noul"`/`"choice"`、bool | `"noul"` / `false` | Jev 模式（`choice` 返回相对概率，建议设 `threshold: 0`；Noul `candidates_visible: true` 共享候选状态） |
| `threshold`、`max_input_tokens`、`timeout`、`log_payloads` | float / int / float / bool | `0.1` / `0` / `30.0` / `false` | 最低重排分（`0.0`–`1.0`，不过滤向量分；请求 `score_threshold` 优先）；token 上限（`0` 或 `>= 128`）；超时（秒）；Jev `DEBUG` 元数据日志 |

阿里云百炼业务空间专属 Rerank 示例（旧版 `https://dashscope.aliyuncs.com/compatible-api/v1/reranks` 仍兼容）：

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

Compiled Rule（Beta）专用模型与生命周期配置，见[规则（Beta）](../../features/rules.md)。`jev_rule_matcher` 未配置、不可用或失败时直接放行且不调 VLM（`decision=pass`/`judge=pass`，分数 `1.0`）。状态分为 `active`、`paused`（`PAUSE` 暂停检索且不过期）与 `archived`（`ARCHIVE` 开启保留计时）；空 `applies_when` 默认处处适用除非触发 `exception`。旧 `rule_matcher` 已移除。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `compiler`、`compiler_context_window` | VLM 配置 / `0` 或 `>= 2048` | `null` / `0` | 专用编译器（未设时回退账号 VLM；强制 `thinking=true`）；`0` 自动探测上下文窗口 |
| `scenario_irrelevance_threshold` | number（`0.5`–`1.0`） | `0.9` | Scenario 无关概率达到此值时跳过 |
| `archived_retention_days`、`archived_cleanup_interval_seconds`、`archived_cleanup_enabled` | int（`>= 1`）/ int（`>= 60`）/ bool | `30` / `2592000` / `true` | 归档保留天数、扫描间隔与定期清理开关 |
| `jev_rule_matcher.provider` | `typesafe`、`vercel`、`openrouter`、`custom` | `"typesafe"` | Jev Noul 匹配器（独立于 `rerank`）。默认 URL：`https://api.typesafe.ai/v1/systemone`、`https://ai-gateway.vercel.sh/typesafe/v1/systemone`、`https://openrouter.ai/api/v1/systemone`；默认模型 `jev-latest` / `typesafe-ai/jev` |
| `jev_rule_matcher.{api_key, api_base, model, timeout, extra_headers, log_payloads}` | string / URL / string / num / obj / bool | `timeout: 30`、`log_payloads: false` | `api_key` 必填；`custom` 必填 `api_base`（原样使用）与 `model`；`log_payloads` 在 `DEBUG` 记安全摘要 |

## 检索、Grep 与 Glob

- **`retrieval`**：`enable_intent`（`true`：`search()` 传 `session_id` 时执行意图分析/查询规划）、`apply_rerank_to_context`（`false`：在配额与 token 预算前用 `rerank` 重排 `search(mode="context")` 候选；图片检索保留向量分）、`recall_intent_timeout_s`（`5.0`，超时回退原查询）、`recall_rewrite_timeout_s`（`30.0`，超时返回空 `digest` 并保留 `rendered`）。
- **`grep`**（仅服务端生效，不支持单次请求覆盖）：

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `engine` | `"auto"`、`"fulltext"`、`"fs"` | `"auto"` | `"fs"` 走文件系统搜索；`"auto"` 在范围内记录数达到 `switch_to_remote_threshold` 时启用可用全文召回；`"fulltext"` 跳过计数直接优先尝试可用全文召回。`"auto"` 与 `"fulltext"` 在全文不可用或失败时均回退文件系统搜索 |
| `switch_to_remote_threshold` | integer（`>= 0`） | `10000` | `"auto"` 模式的记录数阈值，按当前账号与搜索 URI 子树统计（不限 L2；`0` 跳过计数；`"fs"`/`"fulltext"` 下不生效） |

```json
{ "grep": { "engine": "fulltext" } }
```

Session 搜索、内容投影及受委托数据访问范围仍走文件系统搜索；全文检索仅筛选候选文件，grep 最终对文件原文执行正则匹配。自定义 `CollectionAdapter` 可通过 `supports_fulltext_grep = True` 接入，通过 `USE_CONTENT_FIELD = True` 独立控制写入 `content`，通过可选 `fulltext_available()` 钩子返回 `True`/`False` 指示就绪状态（默认 `None` 沿用集合元数据与缓存），通过 `fulltext_candidate_limit`（默认 `100000`，触顶时返回 `candidate_limit_reached`）约束候选上限，并通过 `prepare_content_for_write()` 在写入向量库边界准备内容。VikingDB / Volcengine 全文 Grep 在最终 Adapter 载荷边界将 `content` 截断至 **1 MB**（源文件完整保留）；`opengauss`/`pgvector` 同样存储 `content`（`pgvector` Grep 回退文件系统）；`local`、`cuvs`、`http` 不写入 `content`。

- **`glob`**（仅服务端生效）：`engine`（默认 `"fs"`；`"auto"` 在 `storage.vectordb.enable_path_glob` 或后端默认允许且达到阈值时走远端 `path_glob`，失败回退文件系统）和 `switch_to_remote_threshold`（`100`；`0` 始终优先远端）。

## 缓存与存储

### `cache`

定义命名 `CacheRuntime` 实例，供 CacheFS、QueueFS（`backend="cache"`）、PathLock（`provider="cache"`）、AGFS 协调（`provider="cache"`）、多写元数据（`backups.provider="cache"`）、分布式 `expiry` 与 `redis_mysql` 账号存储共享；无消费模块选用时不建连。

- `instances`（object，必须包含 `default`）：每项含 `provider`（`"redis"` 或 `"dynamic"`；`pathlock`、`expiry`、`redis_mysql` 仅支持 `"redis"`）及 `params`（Redis：`mode` `standalone`/`cluster`/`sentinel`、`endpoints` `redis://` 或 `rediss://`、`username`、推荐 `password_env` 替代 `password`、`db` Cluster 须为 `0`、`master_name`、`sentinel_username`、`sentinel_password_env`、`pool_size`、`connect_timeout_ms`、`command_timeout_ms`、`default_ttl_seconds`、`tls_insecure_skip_verify`）。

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

### `storage` 根配置与 `storage.agfs`（RAGFS）

**`storage` 根字段**：`workspace`（`"./data"`）、`skip_process_lock`（`false`；跳过嵌入式 `local`/`cuvs` 的 `.openviking.lock`，不代表支持多进程写）、`parse_output.mode`（`"agfs"`/`"local"`）、`parse_output.local_root`（`null` 默认系统临时目录，提交后清理），以及 `agfs`、`vectordb`、`task_store`、`compile_store`、`watch_store`。

AGFS 通过进程内 Rust 绑定（`RAGFSBindingClient`）运行，旧版 AGFS HTTP 客户端配置已移除。

| `storage.agfs` 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `backend`、`timeout` | `"local"`、`"local_to_nas"`、`"s3"`、`"memory"` / float（秒） | `"local"` / `10.0` | 主文件与元数据后端；`"local_to_nas"` 挂载与 `"local"` 相同的本地目录，并为 grep 启用并行目录遍历（适用于本地挂载的 NAS 卷） |
| `cachefs.{backend, instance, shared_redis_ttl_seconds}` | `"local"`/`"cache"`、string、int | `"local"`、`"default"`、`0` | CacheFS 封装；与 QueueFS/PathLock/Expiry 共用 Redis 时的 TTL 覆盖（`0` 沿用默认）。见[存储与缓存](../../operate/storage/storage-and-cache.md) |
| `coordination.provider` | `"memory"`、`"sqlite"`、`"cache"` | `"memory"` | Watch 选主与语义版本号协调（`sqlite` 须本地 `sqlite_path`，禁放 EFS/NFS；`cache` 支持 `operation_timeout_ms` 默认 `5000`）。`watch_leader_provider: auto` 已移除，使用 MySQL/PostgreSQL/HTTP Watch 存储时须显式设置 `coordination.provider`（多节点 `"cache"`，单进程 `"memory"`）；旧显式 `local`/`cache` 仍兼容映射 |
| `pathlock.{provider, instance, sqlite_path, postgres_dsn_env, lock_expire_secs}` | `"filesystem"`、`"memory"`、`"sqlite"`、`"postgres"`、`"cache"` | `"filesystem"`、`"default"`、`{workspace}/_system/pathlock/pathlock.db`、`null`、`30.0` | 路径锁后端（`lock_expire_secs >= 1.0`；`lock_timeout_secs` 已弃用忽略）。旧 `storage.transaction` 已弃用（`lock_expire` 自动映射，`lock_timeout`/`redo_recovery_enabled` 警告忽略） |
| `queuefs.{mode, backend, instance, db_path, recover_stale_sec, busy_timeout_ms, postgres_dsn_env, postgres_lease_seconds}` | `mode`：`"shared"`/`"worker"`；`backend`：`"memory"`、`"sqlite"`、`"sqlite3"`、`"cache"`、`"postgres"` | `"shared"`、`"sqlite"`、`"default"`、`{workspace}/_system/queue/queue.db`、`0`、`5000`、`null`、`60` | 即使 `agfs.backend` 为 `local`、`local_to_nas`、`s3` 或 `memory`，QueueFS 默认仍为 `sqlite`（单改 PathLock 不会切走 SQLite 队列）。`db_path` 覆盖旧 `queue_db_path`；`postgres_lease_seconds` 范围 `10`–`86400` |
| `backups` | object / `null` | `null` | 异步 V2 多写备份（`initial_partitions: 16`、`checkpoint_interval_secs: 86400` 最小 `60`、`reconcile_existing_data: false`、`provider`：`"filesystem"`/`"cache"`、`items[]` 含 `name`、`backend`、`params`、可选 `encryption`） |
| `s3.{bucket, region, access_key, secret_key, endpoint, prefix, use_ssl, use_path_style, directory_marker_mode, normalize_encoding_chars, auto_detect_content_type, cache_enabled}` | S3 参数 | `use_ssl: true`、`use_path_style: true`、`directory_marker_mode: "empty"`、`normalize_encoding_chars: "?#%+@"`、`auto_detect_content_type: false`、`cache_enabled: true` | `agfs.backend = "s3"` 时生效。TOS VirtualHostStyle 设 `use_path_style: false`；`directory_marker_mode` 可选 `"empty"`/`"nonempty"`（TOS）/`"none"`；多进程强可见性设 `cache_enabled: false` |

可直接复用的对象存储（`storage.agfs.backend = "s3"`）示例（以火山引擎 TOS 为例；MinIO / AWS S3 保持 `use_path_style: true` 与 `directory_marker_mode: "empty"`；阿里云 OSS 建议设置 `"use_path_style": false` 并加 `"disable_batch_delete": true`）：

```json
{
  "storage": {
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

**PathLock 运维要点**：SQLite（`provider: "sqlite"`）采用 WAL + `synchronous=FULL`、100 ms 忙等（最多 3 次，退避 1 ms/4 ms）及原子过期冲突清理（含单次最多 256 条全局清理），所有同机进程须共用同一物理本地文件和 `service_name`（禁放 EFS/NFS/SMB）。PostgreSQL（`provider: "postgres"`）要求 PG 13+、UTF8、可写主库（远端用 `sslmode=require`），首次启动自动创建 `public.ov_pathlock_tokens` 与 `public.path_prefix_2048(text)`（初始化需 `CONNECT` 与 `public` `USAGE`/`CREATE`；运行需读写及 `EXECUTE`；独立迁移函数：`CREATE FUNCTION public.path_prefix_2048(text) RETURNS bytea LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS 'SELECT pg_catalog.substring(pg_catalog.convert_to($1, ''UTF8''), 1, 2048)';`）。切换 Provider 或升级 holder 租约前必须停掉全部参与进程。

### `storage.vectordb`

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `backend` | `local`、`cuvs`、`http`、`volcengine`、`vikingdb`、`opengauss`、`pgvector` | `"local"` | 向量后端；见[向量后端](../../operate/storage/vector-backends.md) |
| `name`、`project_name`、`url` | string / URL | `"context"`、`"default"`、`null` | 集合名、项目名（别名 `project`）、`http` 后端地址 |
| `distance_metric`、`dimension`、`sparse_weight`、`enable_path_glob` | `"cosine"`/`"l2"`/`"ip"`、int、float、bool/`null` | `"cosine"`、`0`（随 Embedding）、`0.0`、后端默认 | 距离度量、维度、混合稀疏权重（`> 0`）、远端 `path_glob`（`null` 仅在 `vikingdb`/`volcengine` 开启） |
| `volcengine` / `vikingdb` / `cuvs` / `pgvector` | object | — | 各后端专属连接与索引参数 |

`volcengine` 后端同时支持**火山引擎 VikingDB**（中国大陆）与 **BytePlus VikingDB**（全球服务——将 `console_host` 与 `data_host` 设为 BytePlus 主机名，如 `vikingdb.ap-southeast-1.byteplusapi.com` 与 `api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com`，详见[向量后端](../../operate/storage/vector-backends.md)）。远端集合须在启动前预建 ACL 标量字段（`acl_mode` 字符串，以及带标量索引的 `list<string>` `acl_direct_grants`、`acl_inherited_grants`，默认 `["none"]`）；本地后端自动补齐。

### 关系型存储（`task_store`、`compile_store`、`watch_store`）

三者默认 `{"provider": "file"}`，均支持 `sqlite`、`mysql`（`openviking[mysql]`）与 `postgres`（`openviking[postgres]`）。多实例须共用同库、表前缀与 `service_name`；切换后端不自动迁移历史数据。

| 存储 | 建表 SQL（MySQL / PostgreSQL） | 必填与关键 `params` |
|---|---|---|
| `task_store` | `openviking/service/sql/task_store_init.sql` + `changes/` / `task_store_postgres_init.sql` | `host`、`port`（`3306`/`5432`）、`user`、`password`、`database`、`table` 前缀（默认 `ov_tasks`，MySQL 最长 38 / PG 37），PG `maxsize`/`connect_timeout`/`sslmode`/`sslrootcert`/`sslcert`/`sslkey` |
| `compile_store` | `openviking/service/sql/compile_store_init.sql` + `changes/` / `compile_store_postgres_init.sql`（`*_postgres.sql`） | 同上连接参数；`table` 默认 `ov_compile`（MySQL 最长 51 / PG 47）；SQLite `path` 默认 `<workspace>/compile_store/compile.db` |
| `watch_store` | `openviking/service/sql/001_watch_tasks.sql` / `001_watch_tasks_postgres.sql`（PG 14+） | `sqlite`/`mysql`/`postgres` 必填 `credential_encryption_key`（base64 32 字节密钥，全节点一致）；`table` 默认 `ov_watch_tasks`；SQLite `path` `{workspace}/_system/watch/watch.db`、`busy_timeout_ms: 5000` |

> 异步任务状态（`add_resource`、`add_skill`、`session_commit`、`admin_reindex`）通过 `storage.task_store` 或统一的 `storage.meta_store` 选择存储后端（默认文件后端写入 AGFS `/local/{account_id}/_system/tasks/{user_id}/{task_id}.json`）。

## HTTP 服务、角色与生命周期（`server`）

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `host`、`port`、`workers` | IP / int / int（`>= 1`） | `"127.0.0.1"`、`1933`、`1` | 监听地址、端口与 Uvicorn worker 数（各 worker 加载相同 `roles`） |
| `roles` | `api`、`queue_worker`、`scheduler` 数组 | `["api", "queue_worker", "scheduler"]` | 可组合角色，命令行 `--roles` 覆盖 |
| `executor_threads`、`timeout_keep_alive` | int（`>= 0`）/ int（秒） | `64` / `5` | 每 worker asyncio 线程池上限（`0` 用默认）；空闲 keep-alive（应高于上游 LB 超时） |
| `auth_mode`、`root_api_key` | `"dev"`、`"api_key"`、`"trusted"`、`"oidc"`、`"ldap"` / string | `null` / `null` | `null` 时有非空 `root_api_key` 推断 `api_key`，否则 `dev`；`api_key`/`trusted` 必填 `root_api_key`。见[身份认证](../../operate/security/authentication.md) |
| `cors_origins`、`profile_enabled` | string[] / bool | `["*"]` / `false` | 允许跨域来源；允许请求 `profile=1` 输出 cProfile |
| `with_bot`、`bot_api_url` | bool / URL | `false` / `"http://localhost:18790"` | 托管 VikingBot 网关/代理及 OpenAPI 地址 |
| `public_base_url`、`upload_signed_ttl_seconds` | URL / int（秒） | `null` / `600` | MCP 上传/下载对外基准 URL（`OPENVIKING_PUBLIC_BASE_URL` 优先）及一次性签名令牌有效期 |
| `enable_task_history_cleanup`、`gc_freeze_on_startup` | bool / bool | `true` / `true` | 每 5 分钟清理过期 Task/Compile 历史（只读副本设 `false`，至少保留 1 个写节点开启）；启动后执行 `gc.freeze()` |
| `temp_upload.{default_mode, shared_max_size_bytes, ttl_seconds}` | `"local"`/`"shared"`、int、int | `"local"`、`536870912`（512 MiB）、`43200`（12 小时） | 临时上传模式、共享上限与保留时长（`0` 关闭清理） |
| `agent_evolution.enabled`、`user_config_defaults` | bool / object | `false` / 默认 | 集群默认是否抽取 case/trajectory/experience；部署级默认 `add_targets.{resource_uri, skill_uri}`、`memory_policy`、`auto_commit_policy`、`privacy`（`mode: "off"`、`restore: true`） |

### 可组合角色与启停顺序

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

- **`api`**：业务 HTTP/MCP 接口，以及按配置挂载的 Studio、OAuth 与内嵌网关。
- **`queue_worker`**：QueueFS 队列消费与分布式到期回调。
- **`scheduler`**：Watch、Compile、Session idle、归档规则清理扫描与分布式到期发布。
- **约束与生命周期**：所有节点均注册 `/health`、`/ready` 及鉴权的 `/api/v1/system/{status,wait,consistency}`（`/metrics` 按配置开启）；业务路由、MCP 与 `--with-bot` 须 `api` 角色。OAuth 与内嵌网关要求**三角色同进程**。内置 VikingBot Skill Compile 要求 `api` + `queue_worker` 同进程（拆分时两端均设 `compile_api.base_url`）。多进程部署须用共享存储；`scheduler` 按模块独立协调、无全局 leader。启动：初始化存储与账号 → 恢复任务 → 激活角色；`SIGINT`/`SIGTERM`：停生产者 → 排空消费者与写入 → 关依赖。嵌入式 Core：`initialize()` → 装配依赖 → `recover()` → `start_background()`（同一 task 进出 lifespan）。

### 账号存储、工具外置、审计与 `runtime_config`

- **`server.account_store`**：
  - `file`（默认）：AGFS JSON + 进程内索引；只读副本支持 `params.read_only: true`（配合只读挂载、`reconcile_system_assets_on_startup: false`、`api_key_watch_enabled`）。
  - `mysql` / `postgres`：需 `openviking[mysql]` 或 `openviking[postgres]`、顶层 `service_name` 及预建 SQL（MySQL：`openviking/server/account_stores/sql/init.sql` + `changes/`；PG：`sql/postgres/init.sql` + `changes/0002_user_frozen_files.sql`，支持 `maxsize: 10`、`connect_timeout: 10`、`sslmode: "prefer"`、`sslrootcert`、`sslcert`、`sslkey`）。默认 `credential_storage: "hash"` 未配密钥时保留 `sha256:v1`，配置 32 字节 base64 `credential_lookup_key` 或 `credential_encryption_key` 后通过 HKDF 派生 HMAC-SHA256 索引（双候选查询 + 条件轮转；转换旧哈希材料会使绑定该指纹的 OAuth Token 失效）；`"encrypted"` 用 AES-GCM，须配 `credential_encryption_key`。
  - `sqlite`：单机持久化本地库（需 `openviking[sqlite]` 与顶层 `service_name`）；`params` 含 `path`（`<storage.workspace>/_system/accounts.db`）、`busy_timeout_ms`（`5000`）、`maxsize`（`10`）、`credential_storage`（`"hash"`/`"encrypted"`）、`credential_encryption_key`。
  - `redis_mysql`：权威 `params.mysql` + Redis `params.cache.instance`（正整数 `default_ttl_seconds`，固定前缀 `ov:account-cache`）。
- **`storage.meta_store`**：统一配置四类元数据存储（Task、Watch、Compile、Account）：
  - `provider: "http"`：`params` 含 `base_url`、`token`、32 字节 base64 `encryption_key`（用于 AES-GCM 凭据、派生的 Task/Watch 字段密钥与带旧 SHA-256 回退的 HMAC 索引）、可选 `http_timeout_seconds: 30`，需搭配显式 `storage.agfs.coordination`（如 `{"provider": "cache", "instance": "default"}`）。
  - `provider: "sqlite"`：单机本地库（需 `openviking[sqlite]`；`params` 必填 32 字节 base64 `encryption_key` 保护 Watch 私有状态，可选 `busy_timeout_ms: 5000`），四库位于 `storage.workspace` 下（`_system/accounts.db`、`task_store/tasks.db`、`_system/watch/watch.db`、`compile_store/compile.db`），不支持 `read_only: true`。可选账号策略保留在 `server.account_store.bootstrap_default_account`。
- **`server.tool_output_externalization`**：超长会话工具输出外置到 `tool-results/` 并保留预览与 `tool_output_ref`。默认：`enabled: true`、`threshold_chars: 20000`、`preview_chars: 2000`、`assistant_turn_inline_budget_chars: 100000`、`assistant_turn_preview_budget_chars: 10000`、`min_preview_chars: 1000`、`aggregate_selection_strategy: "largest_first"`、`failure_mode: "preserve_raw"`（`"preserve_raw"` / `"reject"` / `"preview_only"`）。
- **`server.observability.usage_audit`**：`backend` 支持 `"sqlite"`（默认）与 `"postgres"`（需 `openviking[postgres]` 及 `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql`，v1 升级执行 `002_usage_audit_deletion_fence.sql`；参数含 `host`、`port`、`user`、`password`、`database`、`schema`、`maxsize: 10`、`connect_timeout: 10`、`lock_timeout_ms: 1000` `1..60000`、SSL 字段）。
- **`server.usage_reporter`**：从已提交会话提取 `experience.recall.count` / `experience.inject.count`，输出到 `file_log`（`path`、`resource_id_env`、`rotation_interval_hours: 1`、`backup_count: 168`）或 `custom`（`class_path`、`config`，实现 `async def write(self, *, events)`）；消费端按 `(tenant_id, object_id)` 去重。
- **`runtime_config`**（顶层）：`source`（默认 `"file"`，存 AGFS `/local/{account_id}/_system/setting.json` 与 `/local/_system/runtime_config/cluster.json`；或 `"memory"` / 自定义）、`module`（`null`）、`params`（`{}`）。每 30 秒轮询，24 小时未访问账号自动逐出缓存。

## 记忆、自动提交与分布式到期

### `memory`

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `custom_templates_dir`、`experimental_memory_switch` | path / bool | `""` / `false` | 自定义记忆模板目录（同名 `memory_type` 覆盖内置）；实验性模板开关 |
| `eager_prefetch`、`prefetch_search_topn` | bool / int（`>= 1`） | `true` / `5` | 抽取前预取已有记忆开关与条数 |
| `extraction_enabled`、`session_skill_extraction_enabled`、`link_enabled` | bool | `true` / `false` / `false` | 提交时抽取记忆/技能；读写记忆链接（`from_uri`、`to_uri`、`link_type`、`weight` `0`–`1`、`match_text`、`description`；当前仅元数据，检索不遍历） |
| `session_auto_commit.{enabled, idle_backend, check_interval_seconds, scan_rate_limit_files_per_second}` | bool / `"local"`\|`"redis"` / float / float | `false` / `"local"` / `600.0` / `2.0` | 自动提交总开关、本地扫描或 Redis `expiry`、最小扫描间隔（`> 0`）、每秒 `.meta.json` 读取上限（`> 0`） |

**单会话 `auto_commit_policy`**（经 `POST /api/v1/sessions`、`PATCH /api/v1/sessions/{id}/config` 或 `server.user_config_defaults.auto_commit_policy` 设置）：`pending_token_threshold`（`150000`，`0`–`1000000`）、`message_count_threshold`（`100`，`0`–`1000`）、`idle_timeout_seconds`（`86400`，`0` 关闭或 `300`–`604800`；全量归档并忽略 `keep_recent_count`）、`keep_recent_count`（`0`，`0`–`500`）、`min_commit_interval_seconds`（`0`，`0`–`604800`）。

### `expiry`

顶层分布式到期调度（`memory.session_auto_commit.idle_backend = "redis"` 时必填）。所选 `cache.instances.<instance>` 须为 `provider: "redis"` 且 `default_ttl_seconds: 0`；不支持旧 `expiry.redis`。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `service_name`、`cache.instance` | string / string | `""` / 必填 | 共享到期数据的稳定部署名（启用必填）及 Redis 实例名 |
| `publisher_separate_process`、`shard_count` | bool / int（`1`–`512`） | `true` / `128` | `scheduler` 是否独立子进程跑发布器（`false` 进程内）；逻辑分片数（全节点一致） |
| `session_consumer_concurrency`、`request_budget_seconds`、`max_inflight_requests` | int / num / int | `8` / `5` / `128` | 每 `queue_worker` 回调并发；单次存储操作预算（< owner 续租间隔）；最大进行中请求数 |

## 队列 Worker、解析器与外部服务

- **`queue_workers`**（正整数，修改须重启）：`external_parse.max_concurrent`（`4`，独立于 `vlm.media.max_concurrent`）、`add_resource.max_concurrent`（`4`）、`reindex.max_concurrent`（`4`）、`session_commit.max_concurrent`（`8`）、`external_task.max_concurrent`（`10`）。
- **`parsers`**：
  - `download_temp_dir`（`null` 默认系统临时目录，供下载、`ov_git_*`、`ov_zip_*` 使用）
  - `pdf`：`strategy`（`"auto"`/`"local"`/`"mineru"`）、`mineru_endpoint`（自托管 `/file_parse` 或托管 v4 `https://mineru.net/api/v4` + `mineru_token`）、`mineru_timeout`（`300.0`）、`mineru_bodys`
  - `code`：`code_summary_mode`（`"ast"`）、`extract_functions`（`true`）、`extract_classes`（`true`）、`max_token_limit`（`50000`），代码托管白名单 `github_domains`、`gitlab_domains`、`azure_devops_domains`、`code_hosting_domains`（亦支持顶层 `code`）
  - `directory`：`preserve_structure`（`true`）、`max_files`（`null`）、`max_depth`（`10`）、`max_concurrent`（`4`，事件循环全局共享；`max_files`/`max_depth` 仅 Understanding 目录路由生效）
  - `feishu`：`app_id`（`FEISHU_APP_ID`）、`app_secret`（`FEISHU_APP_SECRET`）、`domain`（`"https://open.feishu.cn"` 或 `"https://open.larksuite.com"`）、`max_rows_per_sheet`（`1000`）、`max_records_per_table`（`1000`）、`download_images`（`true`）
  - `anydoc`：`enabled`（`true`；`false` 拒绝 Office/EPUB）；内置解析器：`image`、`audio`、`video`、`markdown`、`html`、`text`、`webfeed`
- **`parser_api`**（外部 Understanding 解析 API）：`enable`（`false`）、`extensions`（`[]`，小写无前导点）、`host`（启用必填）、`api_key`（集群回退；多租户请按账号配 `settings.parser_api.api_key`）、`enable_feishu_url`（`false`）、`enable_resumable_upload`（`false`）、`upload_simple_max_bytes`（`536870912`）、`upload_part_size_bytes`（`8388608`）、`http_timeout_seconds`（`10.0`）、`response_timeout_seconds`（`1800`）、`poll_interval_ms`（`3000`）；设 `OV_RESOURCE_ID` 时附带 `X-OpenViking-Resource-Id`。
- **`compile_api`**：`base_url`（`""`，非空启用外部 Compile）、`gateway_token`（`""`，发送 `X-Gateway-Token`）、`http_timeout_seconds`（`10`）、`poll_interval_ms`（`30000`）。
- **`bot.compile`**：`worker_concurrency`（`3`，独立于 `vlm.max_concurrent`）、`map_concurrency`、`shuffle_concurrency`、`reduce_concurrency`（默认继承 `worker_concurrency`，正整数）、`shuffle_batch_size`（`4`，正整数且不可为 `null`）；全部编译任务总并发仍受 `vlm.max_concurrent` 约束。

## 加密与日志

### `encryption`

静态加密以租户独立密钥保护新写入文件，不自动加密已有明文。见[加密与公网代理](../../operate/security/encryption-and-proxy.md)。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `enabled`、`provider` | bool / `"local"`、`"vault"`、`"volcengine_kms"` | `false` / — | 启用文件级 AES 加密及根密钥提供商 |
| `api_key_hashing.enabled` | bool | `false` | 仅文件账号存储：Argon2id 单向哈希保存 API Key（独立于文件加密） |
| `local.{key_file, root_key}` | 路径 / 64 位十六进制串 | `~/.openviking/master.key` | 本地根密钥文件或内联 32 字节十六进制密钥（互斥） |
| `vault.{address, token, mount_point, key_name}` | string | `mount_point: "transit"`、`key_name: "openviking-root"` | HashiCorp Vault Transit 参数 |
| `volcengine_kms.{key_id, region, access_key, secret_key}` | string | `region: "cn-beijing"` | 火山引擎 KMS 参数 |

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

### `log`

统一控制 Python、Rust 和 C++ 日志（UTC 毫秒、单行 JSON 转义、无终端配色、缺失关联字段显示 `-`；原生组件改动须重启）。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `level` | `DEBUG`、`INFO`、`WARNING`、`ERROR`、`CRITICAL` | `"INFO"` | 大小写不敏感（兼容 `WARN`/`FATAL`；Rust 将 `CRITICAL` 映射为 `ERROR`） |
| `format` | 公共格式串 | 见下精确值 | 统一日志头；自定义格式校验失败（旧内置格式自动归一化） |
| `output` | `"stdout"`、`"stderr"`、`"file"` 或路径 | `"stdout"` | `"file"` 写入 `{storage.workspace}/log/openviking.log` |
| `rotation`、`rotation_days`、`rotation_interval` | bool / int / `"midnight"`、`"H"`、`"D"`、`"W0"`–`"W6"` | `true` / `3` / `"midnight"` | Python 文件轮转并通知 Rust 重开（C++ 文件输出不轮转） |

```text
%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s
```

## 常见配置排障

| 现象 | 排查项 |
|---|---|
| `Invalid API key` | 核对 `api_key`、`api_base`、账号权限及已导出的 `${NAME}` 环境变量 |
| `Vector dimension mismatch` | 确保 `embedding.*.dimension`、`storage.vectordb.dimension` 与模型输出及已有集合一致 |
| `VLM request timeout` | 检查网络连通性，调高 `vlm.timeout`、调整 `vlm.max_retries` 或降低 `vlm.max_concurrent` |
| `Rate limit exceeded`（`429`） | 降低 `embedding.max_concurrent` / `vlm.max_concurrent`，保留较小 `max_retries`（或 `0`），必要时提额 |
| PostgreSQL PathLock 异常 | 检查 native binding（`ragfs/postgres`）、已导出 `postgres_dsn_env`、UTF8 编码、角色权限与一致的 `service_name` |

## 相关文档

- [客户端配置（`ovcli.conf`）](./client.md)
- [网关配置](./gateway.md)
- [`openviking-server` CLI 参考](../cli/openviking-server.md)
- [自托管部署](../../operate/deployment/self-hosted.md)
- [存储与缓存](../../operate/storage/storage-and-cache.md)
- [向量后端](../../operate/storage/vector-backends.md)
