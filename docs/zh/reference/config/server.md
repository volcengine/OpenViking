---
description: OpenViking 服务端配置（ov.conf）的完整配置结构、JSON 示例与字段参考。
---

# 服务端配置（`ov.conf`）

OpenViking 服务端在启动时读取 JSON 配置文件 `ov.conf`。首次配置建议运行 `openviking-server init`，保存后运行 `openviking-server doctor` 校验环境与模型连通性。

```bash
# 查找顺序：--config → OPENVIKING_CONFIG_FILE → ~/.openviking/ov.conf → /etc/openviking/ov.conf
export OPENVIKING_CONFIG_FILE=/path/to/ov.conf
openviking-server --config /path/to/ov.conf
```

- **环境变量替换**：`${NAME}` 在加载时替换为进程环境变量值，缺失时中止启动并仅列出变量名与键路径；`$NAME` 与 `${NAME:-default}` 保持原样。
- **修改生效边界**：`ov.conf` 仅在启动时读取。单 worker 服务支持在 Studio「服务端配置」点击**保存并重启**（`POST /api/v1/admin/restart`，含 `${NAME}`/`%VAR%` 时请切换文件模式编辑）；多 worker 或嵌入式 ASGI 需通过部署平台重启。
- **完整 JSON Schema**：[`ov.conf.schema.json`](/schemas/ov.conf.schema.json)（由 `OpenVikingConfig` 自动导出并受 CI 校验），建议在编辑器 `json.schemas` 中关联获取补全与校验。

## 配置结构

以下展示常用顶层分组（非可直接运行的完整文件）。首次启动请直接复制文末[最小示例](#最小示例)，后续按需将各节 JSON 片段合并至同一份 `ov.conf`：

```json
{
  "service_name": "openviking-server",
  "embedding": {},
  "vlm": {},
  "query_planner": {},
  "rerank": {},
  "rules": {},
  "retrieval": {},
  "grep": {},
  "glob": {},
  "cache": {},
  "storage": {},
  "server": {},
  "memory": {},
  "expiry": {},
  "queue_workers": {},
  "parsers": {},
  "encryption": {},
  "log": {}
}
```

未配置的可选模块使用默认值；未知字段会被忽略并打印启动 `WARNING`，**`gateway` 段除外**（未知字段直接校验失败）。

## 顶层配置

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `service_name` | string | `"openviking-server"` | 部署标识，隔离协调状态、关系型存储与 Redis 命名空间（OTel 未单独配置时继承） |
| `default_account` | string | `"default"` | 服务上下文默认账号 |
| `default_user` | string | `"default"` | 服务上下文默认用户 |
| `enable_default_resources` | boolean | `true` | 补齐默认本地 Embedding/VectorDB 并预置默认账号；关闭后 `api_key` 模式可无集群资源启动 |
| `output_language_override` | string | `""` | 强制摘要与记忆输出语言（`""` 表示自动检测） |
| `allow_private_networks` | boolean | `false` | 允许抓取私网 URL（回环、链路本地、组播、保留与云元数据地址始终拒绝） |
| `semantic` | object | 内置默认值 | L0 摘要与 L1 概览生成长度限制 |
| `git` | object | `local` | 快照版本后端（`local` 或 `s3`）；见[快照](../../features/snapshots.md) |
| `connector` | object | 未启用 | 外部 Connector 数据接入服务 |
| `telemetry` | object | 未启用 | OpenTelemetry 链路追踪 |
| `oauth` | object | 未启用 | MCP OAuth 2.1；见[OAuth 认证](../../operate/security/oauth.md) |
| `gateway` | object | 未启用 | 内嵌网关（严格校验字段）；见[网关配置](./gateway.md) |
| `prompts` | object | 内置模板 | 自定义 Prompt 目录；见[Prompt 定制](../../features/prompts.md) |
| `ingest` | object | 内置默认值 | 对话日志导入；见[日志导入](../../agents/log-ingestion.md) |
| `runtime_config` | object | `{"source": "file"}` | 运行时覆盖持久化来源：`source`（`"file"`/`"memory"`/自定义）、`module`、`params`（每 30 秒轮询，24 小时未访问账号逐出缓存） |

### 运行时动态配置作用域

通过管理接口（`PATCH /api/v1/admin/configuration` 或账号级接口，采用三态语义：省略 = 不变，具体值 = 写入，`null` = 清除覆盖）仅可动态修改下表配置项，永不改写 `ov.conf`（详见[管理员 API](../api/admin.md)）：

| 作用域 | 配置项 | 生命周期 | 生效行为 |
|---|---|---|---|
| 集群 | `agent_evolution` | 动态 | 仅 ROOT 可更新，用作集群默认 |
| 账号 | `feishu`、`agent_evolution` | 动态 | ROOT 或本账号 ADMIN 可更新；账号未配 `feishu` 时回退集群，已配时仅 `domain` 回退 |
| 账号 | `github`、`acl` | 动态 | ROOT 或本账号 ADMIN 可更新，无集群回退 |
| 账号 | `output_language_override`、`memory.extraction_enabled` | 动态 | ROOT 或本账号 ADMIN 可更新；`null` 用集群默认，语言设为 `""` 强制自动检测 |
| 账号 | `vlm`、`query_planner`、`parser_api.api_key` | 动态 | 仅 ROOT 可读写；Planner 顺序：账号 `query_planner` → 账号 `vlm` → 集群 `query_planner` → 集群 `vlm` |
| 账号 | `embedding` | 混合 | 仅 ROOT；凭据/重试/并发/熔断动态更新，模型身份与向量空间仅创建账号时指定 |
| 账号 | `vectordb` | 仅创建时 | 仅 ROOT 创建账号时设置；仅支持远端 `volcengine`、`vikingdb`、`http` 且须预建集合 |

## 模型配置

API 型 `embedding`、`vlm`、`query_planner` 和 `rerank` 复用部分字段名但各自独立校验。默认以火山方舟与 VikingDB 为例——配置前请在[火山方舟模型管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/model)开通模型并在 [API Key 管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)创建密钥（各套餐端点、默认模型与浏览器授权向导见[云服务接入](../../operate/deployment/cloud-providers.md)）：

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

| 公共字段 / 路径 | 适用模块 | 作用 |
|---|---|---|
| `provider`、`model`、`api_base`、`api_key` | Embedding、VLM、Query Planner、Rerank | 模型服务商、模型名、端点地址与密钥 |
| `api_version` | Embedding、VLM、Query Planner | Azure 等服务的 API 版本 |
| `extra_headers` | Embedding、VLM、Query Planner、Rerank | 自定义附加 HTTP 请求头 |
| `extra_request_body` | VLM、Query Planner | 附加 Completion 请求体（如 Ollama `{"think": false}`） |
| `extra_body` | `embedding.{dense,sparse,hybrid}` | 附加 Embedding 请求体（仅 OpenAI / Azure 兼容网关） |
| `timeout` | VLM、Query Planner、Rerank | 单次请求超时（秒） |
| `max_retries` | Embedding、VLM、Query Planner | 瞬态错误（`429`/`5xx`/超时/连接失败）重试次数（默认 `3`，`0` 关闭；Rerank 无此字段） |
| `credentials` | Embedding、VLM、Query Planner | 有序主备凭据数组（索引 `0` 优先级最高，省略 `model` 继承父级；Rerank 不支持） |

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

### `embedding`

默认内置本地 Dense 模型（`provider: "local"`，`bge-small-zh-v1.5-f16`，维度 `512`）。开启稠密 + 稀疏混合检索时配置 `hybrid`（或 `dense` + `sparse`）并将 `storage.vectordb.sparse_weight > 0`：

```json
{
  "embedding": {
    "max_concurrent": 10,
    "max_retries": 3,
    "text_source": "content_only",
    "max_input_tokens": 4096,
    "circuit_breaker": {
      "failure_threshold": 5,
      "reset_timeout": 60,
      "max_reset_timeout": 600
    },
    "hybrid": {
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

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `max_concurrent` | integer（`>= 1`） | `10` | 入库文档向量化最大并发（查询向量化不受此限） |
| `max_retries` | integer（`>= 0`） | `3` | 瞬态错误重试次数（`429` 指数退避 `5s`–`120s`，其他 `0.5s`–`8s`） |
| `text_source` | `"content_only"` / `"summary_first"` | `"content_only"` | 文本向量化来源（原文优先或摘要优先；`summary_only` 已弃用并归一化为 `summary_first`） |
| `max_input_tokens` | integer | `4096` | 使用原文向量化时的最大估算 token 数 |
| `circuit_breaker.failure_threshold` | integer | `5` | 连续瞬态失败达到此次数后熔断并重新入队 |
| `circuit_breaker.reset_timeout` | float（秒） | `60` | 熔断后进入半开探测的基础等待间隔 |
| `circuit_breaker.max_reset_timeout` | float（秒） | `600` | 连续探测失败时的最大退避间隔 |
| `<channel>.provider` | `volcengine`、`vikingdb`、`openai`、`azure`、`gemini`、`ollama`、`jina`、`voyage`、`dashscope`、`minimax`、`cohere`、`litellm`、`local` | `"local"` | 通道为 `dense`/`sparse`/`hybrid`（仅 `volcengine`、`vikingdb` 支持 `sparse`/`hybrid`） |
| `<channel>.dimension` | integer（`> 0`） | 模型默认 | 向量维度，必须与模型输出和已有向量集合一致（`local` 固定 `512`） |
| `<channel>.input` | `"text"` / `"multimodal"` | `"text"` | `"multimodal"` 支持文本、图片及以图搜图 |
| `<channel>.batch_size` | integer | — | 单次请求批大小 |
| `<channel>.encoding_format` | `"float"` / `"base64"` | SDK 默认 | 仅 OpenAI / Azure（上游网关不支持 base64 时设 `"float"`） |
| `<channel>.query_param` / `document_param` | string | — | 非对称检索参数（如 Gemini、MiniMax） |
| `<channel>.cache_dir` / `model_path` | path | `~/.cache/openviking/models` | 仅 `local` GGUF（需安装 `pip install "openviking[local-embed]"`） |

<details>
<summary><b>其他 Embedding 提供商参考（VikingDB、OpenAI、Azure、Gemini、Ollama、Jina、Voyage、Local）</b></summary>

| `provider` | `api_base` / 鉴权 | 示例 `model` | `dimension` | 关键附加字段 |
|---|---|---|---|---|
| `vikingdb` | `ak`、`sk`、`region: "cn-beijing"` | `bge_large_zh` | `1024` | 可选 `session_token` |
| `openai` | `https://api.openai.com/v1`，`api_key` | `text-embedding-3-small` | `1536` | `encoding_format: "float"`、`extra_body` |
| `azure` | `https://<res>.openai.azure.com`，`api_key` | `<deployment>` | `3072` | `api_version: "2025-01-01-preview"` |
| `gemini` | `api_key`（需 `google-genai>=1.39.0`） | `gemini-embedding-2` | `3072` | `query_param`、`document_param` |
| `ollama` | `http://127.0.0.1:11434/v1`，`api_key: "ollama"` | `nomic-embed-text` | `768` | — |
| `jina` / `voyage` | `api_key`（Voyage 配 `https://api.voyageai.com/v1`） | `jina-embeddings-v5-text-small` / `voyage-4-lite` | `1024` | — |
| `local` | 需 `pip install "openviking[local-embed]"` | `bge-small-zh-v1.5-f16` | `512` | `cache_dir`、`model_path` |

其余兼容提供商（`dashscope`、`minimax`、`cohere`、`litellm`）按对应 `provider`、`api_base` 与凭据配置即可，专有字段见 JSON Schema。

</details>

### `vlm` 与 `query_planner`

`vlm` 负责 L0/L1 摘要、记忆抽取和可选音视频理解；`query_planner` 使用相同结构，负责意图分析、查询扩展与召回改写，未配置时回退 `vlm`（也可部署本地微调 Ollama 模型 `ollama/guoxuter/ov_intent_analysis_sft:v7_q8`，自动匹配内置 Prompt）。

开启火山方舟音视频理解示例：

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "model": "doubao-seed-2-1-lite-260915",
    "timeout": 1200,
    "media": {
      "enabled": true,
      "max_concurrent": 2,
      "video_fps": 1.0
    }
  }
}
```

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `volcengine`、`openai`、`openai-codex`、`kimi`、`glm`、`litellm` | — | VLM 后端（`openai-codex` 走 Responses API，支持 Codex OAuth 或显式 OpenAI Key） |
| `thinking` | boolean | `false` | 火山方舟思考模式开关 |
| `temperature` | float / `null` | `null` | 采样温度（`null` 不传该字段，沿用服务端默认） |
| `reasoning_effort` | string | 未设置（GPT-5/o 系列默认 `"low"`） | `openai`、`azure`、`kimi`、`glm`、`openai-codex` 推理强度 |
| `forward_api_key` | boolean | 自动 | 仅 LiteLLM：`true` 在 Bedrock Bearer Token 等原生路由显式透传 `api_key` |
| `max_concurrent` | integer | `32` | 语义 LLM 最大并发 |
| `max_retries` | integer（`>= 0`） | `3` | 瞬态错误重试次数（`0` 关闭） |
| `timeout` | float（秒） | `600.0` | 单次请求超时 |
| `keepalive_expiry` | float（秒） | SDK 默认 | OpenAI 兼容客户端空闲连接保活（`0` 关闭复用） |
| `backup` | object / `null` | `null` | 单层备用 VLM 配置（可重试故障自动切换，不支持嵌套） |
| `failback_timeout_seconds` | float（秒） | `600` | `credentials` 主凭据恢复回切时间窗口 |
| `failback_request_count` | integer | `50` | `credentials` 主凭据恢复回切请求数阈值 |
| `media.enabled` | boolean | `false` | 开启音视频理解（方舟支持 `MP3`/`WAV`/`AAC`/`M4A` 与 `MP4`/`AVI`/`MOV`，其余格式按文件名建索引） |
| `media.max_concurrent` | integer | `2` | 音视频理解并发上限 |
| `media.video_fps` | float（`0.2`–`5.0`） | `1.0` | 视频采样帧率 |
| `media.file_processing_timeout` | float（秒） | `1800` | Provider 侧媒体预处理最长等待时间 |
| `media.file_poll_interval` | float（秒） | `3.0` | Provider 侧媒体预处理轮询间隔 |

<details>
<summary><b>其他 VLM 提供商参考（OpenAI、Codex、Kimi、GLM、Ollama）</b></summary>

| 场景 | `provider` | `api_base` | 示例 `model` | 关键字段 |
|---|---|---|---|---|
| OpenAI / 兼容接口 | `openai` | `https://api.openai.com/v1` | `gpt-5.4` | `api_key`、`reasoning_effort` |
| OpenAI Codex（OAuth / API Key） | `openai-codex` | `https://chatgpt.com/backend-api/codex` 或 `https://api.openai.com/v1` | `gpt-5.6-terra` / `gpt-5.4` | OAuth 无需 `api_key`；支持 `reasoning_effort` |
| Kimi Coding / GLM Coding | `kimi` / `glm` | `https://api.kimi.com/coding` / `https://api.z.ai/api/coding/paas/v4` | `kimi-code` / `glm-5v-turbo` | `api_key` |
| 本地 Ollama（经 LiteLLM） | `litellm` | `http://127.0.0.1:11434` | `ollama/llama3.1` | `api_key: "ollama"`、`extra_request_body: {"think": false}` |

</details>

### `rerank`

无独立开关，配置对应提供商凭据即启用（火山引擎 VikingDB 完整配置见上方[模型配置](#模型配置)；连接 BytePlus 时设 `region: "ap-southeast-1"`、`host: "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com"`）。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `vikingdb`、`openai`、`cohere`、`litellm`、`jev` / `null` | `null` | 省略时按凭据推断；显式指定时校验必填凭据 |
| `ak`、`sk`、`region`、`host` | string | `region: "cn-beijing"` | VikingDB 鉴权与数据面地址 |
| `model_name`、`model_version` | string | `doubao-seed-rerank` / `251028` | VikingDB Rerank 模型名与版本 |
| `api_key`、`api_base`、`model` | string | — | OpenAI 兼容、Cohere、LiteLLM、Jev 凭据与端点 |
| `api_url` | URL / `null` | `null` | 仅 Jev：原样使用的完整 URL，优先于 `api_base` |
| `mode` | `"noul"` / `"choice"` | `"noul"` | 仅 Jev（`choice` 返回相对概率，建议设 `threshold: 0`） |
| `candidates_visible` | boolean | `false` | 仅 Jev Noul：`true` 共享全部候选状态 |
| `threshold` | float（`0.0`–`1.0`） | `0.1` | 最低重排分阈值（仅过滤重排分，不过滤向量分；请求 `score_threshold` 优先） |
| `max_input_tokens` | integer（`0` 或 `>= 128`） | `0` | 每对 query-document 的最大估算 token（`0` 不截断） |
| `timeout` | float（秒） | `30.0` | 单次重排请求超时 |
| `log_payloads` | boolean | `false` | 仅 Jev：`DEBUG` 级别记录安全摘要（不记正文） |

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

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `compiler` | VLM 配置 / `null` | `null` | 专用规则编译器（省略回退账号 VLM，强制 `thinking=true`） |
| `compiler_context_window` | `0` 或 integer（`>= 2048`） | `0` | 编译器上下文窗口（`0` 自动探测） |
| `scenario_irrelevance_threshold` | number（`0.5`–`1.0`） | `0.9` | Scenario 无关概率达到该值时跳过 |
| `archived_retention_days` | integer（`>= 1`） | `30` | 归档规则物理删除保留天数 |
| `archived_cleanup_interval_seconds` | integer（`>= 60`） | `2592000` | 归档规则清理扫描周期（秒） |
| `archived_cleanup_enabled` | boolean | `true` | 是否定期清理过期归档规则 |
| `jev_rule_matcher.provider` | `typesafe`、`vercel`、`openrouter`、`custom` | `"typesafe"` | Jev Noul 匹配器（未配置或不可用时直接放行，不调 VLM） |
| `jev_rule_matcher.api_key` | string | 必填 | Jev 服务商 API Key |
| `jev_rule_matcher.api_base` / `model` | URL / string | 随 provider | `custom` 必填；其余按 provider 使用默认端点与模型 |
| `jev_rule_matcher.timeout` / `log_payloads` | float / bool | `30.0` / `false` | 请求超时（秒）及 `DEBUG` 安全摘要日志 |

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

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `retrieval.enable_intent` | boolean | `true` | `search()` 传入 `session_id` 时执行意图分析与查询规划 |
| `retrieval.apply_rerank_to_context` | boolean | `false` | 在配额与 token 预算前用 `rerank` 重排 `search(mode="context")` 候选 |
| `retrieval.recall_intent_timeout_s` | float（秒） | `5.0` | 意图分析超时（超时回退原查询） |
| `retrieval.recall_rewrite_timeout_s` | float（秒） | `30.0` | 召回摘要改写超时（超时返回空 `digest` 并保留 `rendered`） |
| `grep.engine` | `"auto"` / `"fulltext"` / `"fs"` | `"auto"` | `"auto"` 达阈值启用远端全文筛选；`"fulltext"` 始终优先远端；失败回退文件系统 |
| `grep.switch_to_remote_threshold` | integer（`>= 0`） | `10000` | `"auto"` 按账号与子树统计的切换阈值（`0` 跳过计数） |
| `glob.engine` | `"fs"` / `"auto"` | `"fs"` | `"auto"` 在支持远端 `path_glob` 的后端（如 VikingDB）按阈值切换 |
| `glob.switch_to_remote_threshold` | integer（`>= 0`） | `100` | `glob` 切换至远端索引的阈值 |

> VikingDB 全文 Grep 仅用于筛选候选文件，最终对原文做精确正则匹配；索引写入 `content` 截断至 **1 MB**（源文件完整保留）。Session 与受委托范围始终走文件系统。

## 存储与缓存

### `storage` 基础与 AGFS

```json
{
  "storage": {
    "workspace": "./data",
    "skip_process_lock": false,
    "parse_output": {
      "mode": "agfs",
      "local_root": null
    },
    "agfs": {
      "backend": "local",
      "timeout": 10.0
    },
    "vectordb": {
      "backend": "local"
    }
  }
}
```

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `storage.workspace` | path | `"./data"` | 本地数据根目录 |
| `storage.skip_process_lock` | boolean | `false` | 跳过嵌入式本地向量库 `.openviking.lock`（不代表支持多进程写） |
| `storage.parse_output.mode` | `"agfs"` / `"local"` | `"agfs"` | Parser 中间产物落盘位置（`"local"` 可避免写入共享 AGFS，提交后自动清理） |
| `storage.parse_output.local_root` | path / `null` | 系统临时目录 | `parse_output.mode = "local"` 时的根目录 |
| `storage.agfs.backend` | `"local"`、`"local_to_nas"`、`"s3"`、`"memory"` | `"local"` | 文件与元数据主后端（`"local_to_nas"` 为挂载 NAS 启用并行 grep 目录遍历） |
| `storage.agfs.timeout` | float（秒） | `10.0` | AGFS 操作超时 |
| `storage.agfs.backups` | object / `null` | `null` | V2 异步主备多写配置；见[存储、缓存与队列](../../operate/storage/storage-and-cache.md) |

### 对象存储（火山引擎 TOS / S3 兼容）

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

| `storage.agfs.s3` 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `bucket`、`region` | string | 必填 | 存储桶名称与地域 |
| `endpoint` | URL | — | 对象存储 S3 兼容端点（火山引擎 TOS 示例：`https://tos-s3-cn-beijing.volces.com`） |
| `access_key`、`secret_key` | string | — | 访问密钥（推荐 `${ENV_VAR}` 注入） |
| `prefix` | string | `""` | 对象键前缀 |
| `use_ssl` | boolean | `true` | 启用 HTTPS |
| `use_path_style` | boolean | `true` | 火山引擎 TOS 等虚拟主机风格设 `false`；MinIO / AWS S3 保持 `true` |
| `directory_marker_mode` | `"empty"` / `"nonempty"` / `"none"` | `"empty"` | 目录占位对象写入方式（火山引擎 TOS 建议 `"nonempty"`） |
| `normalize_encoding_chars` | string | `"?#%+@"` | 路径中需做编码归一化的特殊字符集 |
| `auto_detect_content_type` | boolean | `false` | 上传时自动探测 `Content-Type` |
| `disable_batch_delete` | boolean | `false` | 禁用 S3 批量删除接口（兼容不支持 `DeleteObjects` 的后端） |
| `cache_enabled` | boolean | `true` | S3 客户端元数据缓存（多进程强可见性须设 `false`） |

### 协调层、路径锁与任务队列（`coordination` / `pathlock` / `queuefs`）

```json
{
  "storage": {
    "agfs": {
      "coordination": {
        "provider": "cache",
        "instance": "default",
        "operation_timeout_ms": 5000
      },
      "pathlock": {
        "provider": "postgres",
        "postgres_dsn_env": "OV_PATHLOCK_PG_DSN",
        "lock_expire_secs": 30.0
      },
      "queuefs": {
        "mode": "shared",
        "backend": "postgres",
        "postgres_dsn_env": "OV_QUEUE_PG_DSN",
        "postgres_lease_seconds": 60
      }
    }
  }
}
```

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `agfs.coordination.provider` | `"memory"`、`"sqlite"`、`"cache"` | `"memory"` | Watch 选主与版本号协调（多节点须设 `"cache"`；`"sqlite"` 禁放 NFS/EFS） |
| `agfs.coordination.instance` / `sqlite_path` / `operation_timeout_ms` | string / path / int | `"default"` / 本地默认 / `5000` | `cache` 实例名、`sqlite` 路径与操作超时 |
| `agfs.pathlock.provider` | `"filesystem"`、`"memory"`、`"sqlite"`、`"postgres"`、`"cache"` | `"filesystem"` | 路径锁后端（`"sqlite"` 禁放 NFS；`"postgres"` 要求 PG 13+ UTF8 主库，首次启动自动建表） |
| `agfs.pathlock.instance` | string | `"default"` | `provider: "cache"` 使用的 Redis 实例 |
| `agfs.pathlock.sqlite_path` | path | `{workspace}/_system/pathlock/pathlock.db` | SQLite 共享锁库绝对路径（同机容器须挂载同一物理文件） |
| `agfs.pathlock.postgres_dsn_env` | string | `null` | `provider: "postgres"` 必填，保存 DSN 的环境变量名（远程用 `sslmode=require`） |
| `agfs.pathlock.lock_expire_secs` | float（`>= 1.0`） | `30.0` | 锁租约过期时长（秒）；切换 Provider 前须停掉全部参与进程 |
| `agfs.queuefs.mode` | `"shared"` / `"worker"` | `"shared"` | 多实例竞争消费须设 `"shared"` |
| `agfs.queuefs.backend` | `"sqlite"`、`"cache"`、`"postgres"`、`"memory"` | `"sqlite"` | 队列后端（无论 `agfs.backend` 为何，默认始终为 `sqlite`；单改 PathLock 不会切走队列） |
| `agfs.queuefs.db_path` | path | `{workspace}/_system/queue/queue.db` | SQLite 队列库路径 |
| `agfs.queuefs.busy_timeout_ms` / `recover_stale_sec` | int / int | `5000` / `0` | SQLite 忙等毫秒数与过期处理中消息回收阈值（秒） |
| `agfs.queuefs.postgres_dsn_env` / `postgres_lease_seconds` | string / int（`10`–`86400`） | `null` / `60` | PostgreSQL QueueFS 环境变量名与消费者租约时长；详见[存储、缓存与队列](../../operate/storage/storage-and-cache.md) |

### 向量数据库（`storage.vectordb`）

**火山引擎 VikingDB（生产推荐）：**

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

> 连接 **BytePlus VikingDB** 沿用 `backend: "volcengine"`，额外同时填写 `volcengine.console_host`（`vikingdb.ap-southeast-1.byteplusapi.com`）与 `volcengine.data_host`（`api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com`）。远端集合须预建 ACL 标量字段（`acl_mode` 字符串，以及带索引的 `list<string>` `acl_direct_grants`、`acl_inherited_grants`，默认 `["none"]`）。

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `backend` | `volcengine`、`vikingdb`、`local`、`pgvector`、`cuvs`、`http`、`opengauss` | `"local"` | 向量后端；`pgvector` 与 `cuvs` 示例见[向量后端](../../operate/storage/vector-backends.md) |
| `name` | string | `"context"` | 集合名称 |
| `project` | string | `"default"` | 项目名称（别名 `project_name`） |
| `url` | URL / `null` | `null` | `http` 远程向量服务地址 |
| `distance_metric` | `"cosine"` / `"l2"` / `"ip"` | `"cosine"` | 距离度量方式 |
| `dimension` | integer | `0`（跟随 Embedding） | 向量维度 |
| `sparse_weight` | float | `0.0` | 稀疏向量权重（`> 0` 启用混合检索） |
| `enable_path_glob` | boolean / `null` | 后端默认 | 远端 `path_glob` 开关（VikingDB 默认开启） |

### 共享缓存（`cache`）

顶层 `cache.instances`（须含 `default`）供 CacheFS、QueueFS、PathLock、协调层、多写元数据、分布式 `expiry` 与 `redis_mysql` 共用；无模块引用时不建连。完整架构与迁移见[存储、缓存与队列](../../operate/storage/storage-and-cache.md)。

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
      "cachefs": { "backend": "cache", "instance": "default", "shared_redis_ttl_seconds": 0 },
      "queuefs": { "backend": "cache", "instance": "default" },
      "coordination": { "provider": "cache", "instance": "default" },
      "pathlock": { "provider": "cache", "instance": "default", "lock_expire_secs": 30.0 }
    }
  }
}
```

| `cache.instances.<name>` 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `provider` | `"redis"` / `"dynamic"` | — | `pathlock`、`expiry`、`redis_mysql` 仅支持 `"redis"`；`"dynamic"` 加载 C ABI `.so` |
| `params.mode` | `"standalone"` / `"cluster"` / `"sentinel"` | `"standalone"` | Redis 拓扑模式（Cluster 须 `db: 0`） |
| `params.endpoints` | string[] | 必填 | `redis://` 明文或 `rediss://` TLS 地址列表 |
| `params.username` / `password_env` | string | — | 鉴权用户名及密码环境变量名（推荐替代明文 `password`） |
| `params.master_name` / `sentinel_username` / `sentinel_password_env` | string | — | Sentinel 模式主组名与哨兵凭据 |
| `params.pool_size` | integer | `32` | 连接池大小 |
| `params.connect_timeout_ms` / `command_timeout_ms` | integer（`> 0`） | `10000` / `5000` | 建连与命令超时（拒绝 `0`） |
| `params.default_ttl_seconds` | integer（`>= 0`） | `300` | 默认 TTL（秒；供 `expiry` 使用时须设 `0`） |
| `params.tls_insecure_skip_verify` | boolean | `false` | 跳过 TLS 证书校验（仅测试环境） |

### 元数据与任务存储（`meta_store` / 独立关系型存储）

**方式一：统一 `storage.meta_store`**（一次配置 Account / Task / Watch / Compile 四类元数据，勿与独立 Store 混配；支持 `"sqlite"` 单机本地库或 `"http"` 外部服务）：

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

```json
{
  "storage": {
    "meta_store": {
      "provider": "http",
      "params": {
        "base_url": "https://meta.example.com",
        "token": "${OV_META_TOKEN}",
        "encryption_key": "${OV_META_ENCRYPTION_KEY}",
        "http_timeout_seconds": 30
      }
    }
  }
}
```

> `sqlite` 模式下四库自动落于 `storage.workspace`（`_system/accounts.db`、`task_store/tasks.db`、`_system/watch/watch.db`、`compile_store/compile.db`），不支持 `read_only: true`；`http` 模式须搭配显式 `storage.agfs.coordination`。

**方式二：分别配置关系型存储**（`task_store`、`compile_store`、`watch_store` 默认 `"file"`，支持 `sqlite`、`mysql`、`postgres`，多实例须共用同库与 `service_name`）：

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
        "maxsize": 10,
        "connect_timeout": 10,
        "sslmode": "require"
      }
    }
  }
}
```

| 存储 | 建表 SQL（MySQL / PostgreSQL） | 默认表前缀 / SQLite 路径 / 专属要求 |
|---|---|---|
| `task_store` | `openviking/service/sql/task_store_init.sql` / `task_store_postgres_init.sql` | 表前缀 `ov_tasks`；PG 支持 `sslrootcert`/`sslcert`/`sslkey` |
| `compile_store` | `openviking/service/sql/compile_store_init.sql` / `compile_store_postgres_init.sql` | 表前缀 `ov_compile`；SQLite 默认 `<workspace>/compile_store/compile.db` |
| `watch_store` | `openviking/service/sql/001_watch_tasks.sql` / `001_watch_tasks_postgres.sql`（PG 14+） | 表前缀 `ov_watch_tasks`；非 `file` 后端必填 32 字节 base64 `credential_encryption_key` |

## HTTP 服务、角色与账号（`server`）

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

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `host` | IP / hostname | `"127.0.0.1"` | HTTP 监听地址 |
| `port` | integer | `1933` | HTTP 监听端口 |
| `workers` | integer（`>= 1`） | `1` | Uvicorn worker 进程数（各 worker 加载相同 `roles`） |
| `roles` | `api`、`queue_worker`、`scheduler` 数组 | 全部三角色 | 进程职责角色，命令行 `--roles` 覆盖 |
| `auth_mode` | `"dev"`、`"api_key"`、`"trusted"`、`"oidc"`、`"ldap"` / `null` | `null` | 鉴权模式（`null` 时有 `root_api_key` 推断 `api_key`，否则 `dev`）；见[身份认证](../../operate/security/authentication.md) |
| `root_api_key` | string / `null` | `null` | Root API Key |
| `executor_threads` | integer（`>= 0`） | `64` | 每 worker asyncio 线程池上限（`0` 用 Python 默认） |
| `timeout_keep_alive` | integer（秒） | `5` | 空闲 HTTP keep-alive 超时（应高于上游 LB 超时） |
| `cors_origins` | string[] | `["*"]` | 允许跨域来源 |
| `profile_enabled` | boolean | `false` | 允许请求附带 `profile=1` 输出性能剖析 |
| `with_bot` | boolean | `false` | 启用托管 VikingBot API 代理 |
| `bot_api_url` | URL | `"http://localhost:18790"` | VikingBot OpenAPI 地址 |
| `public_base_url` | URL / `null` | `null` | MCP 上传/下载对外基准 URL（`OPENVIKING_PUBLIC_BASE_URL` 优先） |
| `upload_signed_ttl_seconds` | integer（秒） | `600` | 一次性签名上传/下载令牌有效期 |
| `temp_upload.default_mode` | `"local"` / `"shared"` | `"local"` | 临时上传模式（多副本部署须设 `"shared"`） |
| `temp_upload.shared_max_size_bytes` | integer | `536870912`（512 MiB） | 共享临时上传单次大小上限 |
| `temp_upload.ttl_seconds` | integer（`>= 0`） | `43200`（12 小时） | 临时上传保留时长（`0` 关闭清理） |
| `enable_task_history_cleanup` | boolean | `true` | 每 5 分钟清理过期任务历史（只读副本设 `false`，至少保留 1 个写节点开启） |
| `gc_freeze_on_startup` | boolean | `true` | 启动初始化完成后执行 `gc.freeze()` |
| `agent_evolution.enabled` | boolean | `false` | 集群默认是否抽取 case / trajectory / experience |

### 可组合角色与启停（`server.roles`）

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

| 角色 | 职责与挂载范围 |
|---|---|
| `api` | 业务 HTTP / MCP 接口、Studio、OAuth、内嵌网关与 `--with-bot` |
| `queue_worker` | QueueFS 队列消费与分布式到期回调 |
| `scheduler` | Watch、Compile、Session idle、归档规则清理扫描与到期任务发布 |

- 所有节点均暴露 `/health`、`/ready` 及鉴权的 `/api/v1/system/{status,wait,consistency}`（`/metrics` 按配置开启）。
- OAuth 或内嵌网关要求**三角色同进程**；拆分运行 VikingBot Skill Compile 时，两端均须配置 `compile_api.base_url`。
- 启停顺序：启动（初始化存储与账号 → 恢复任务 → 激活角色）；`SIGINT`/`SIGTERM`（停生产者 → 排空消费者与写入 → 关依赖）。

### 账号存储（`server.account_store`）

```json
{
  "service_name": "production",
  "server": {
    "account_store": {
      "provider": "postgres",
      "bootstrap_default_account": true,
      "params": {
        "host": "${OV_PG_HOST}",
        "port": 5432,
        "user": "${OV_PG_USER}",
        "password": "${OV_PG_PASSWORD}",
        "database": "openviking",
        "maxsize": 10,
        "connect_timeout": 10,
        "sslmode": "require",
        "credential_storage": "hash",
        "credential_lookup_key": "${OV_CREDENTIAL_KEY}"
      }
    }
  }
}
```

| Provider | 依赖与建表 SQL | 关键参数 |
|---|---|---|
| `file`（默认） | AGFS JSON + 进程内索引 | `read_only: true`（配合 `server.api_key_watch_enabled: true` 供只读副本使用） |
| `postgres` | `openviking[postgres]`；`openviking/server/account_stores/sql/postgres/init.sql` + `changes/0002_user_frozen_files.sql` | 必填顶层 `service_name`；支持 `maxsize`、`connect_timeout`、`sslmode`/`sslrootcert`/`sslcert`/`sslkey`、`credential_storage`（`"hash"`/`"encrypted"`）、`credential_lookup_key`/`credential_encryption_key` |
| `mysql` | `openviking[mysql]`；`openviking/server/account_stores/sql/init.sql` + `changes/` | 同上 `service_name` 与凭据参数 |
| `redis_mysql` | `mysql` + 顶层 Redis `cache` | `params.mysql` + `params.cache.instance`（前缀 `ov:account-cache`） |
| `sqlite` | `openviking[sqlite]` | 单机本地库，默认 `<storage.workspace>/_system/accounts.db`、`busy_timeout_ms: 5000` |

### 用户默认配置与自动提交策略（`server.user_config_defaults`）

部署级用户默认项支持 `add_targets`、`memory_policy`、`privacy` 与 `auto_commit_policy`（用户级配置优先）：

```json
{
  "server": {
    "user_config_defaults": {
      "add_targets": {
        "resource_uri": "viking://resources",
        "skill_uri": "viking://agent/skills"
      },
      "privacy": {
        "mode": "off",
        "restore": true
      },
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

| `auto_commit_policy` 字段 | 默认值 | 取值范围 | 作用 |
|---|---|---|---|
| `pending_token_threshold` | `150000` | `0`–`1000000` | 待提交 token 严格超过该值时自动提交 |
| `message_count_threshold` | `100` | `0`–`1000` | 待提交 live 消息数严格超过该值时自动提交 |
| `idle_timeout_seconds` | `86400` | `0`（关闭）或 `300`–`604800` | 会话空闲超时提交（全量归档并忽略 `keep_recent_count`） |
| `keep_recent_count` | `0` | `0`–`500` | 阈值提交后保留不归档的最近 live 消息数 |
| `min_commit_interval_seconds` | `0` | `0`–`604800` | 两次自动提交最小间隔（节流） |

### 工具输出外置（`server.tool_output_externalization`）

将超长会话工具输出外置到 `tool-results/` 并保留预览与 `tool_output_ref`：

```json
{
  "server": {
    "tool_output_externalization": {
      "enabled": true,
      "threshold_chars": 20000,
      "preview_chars": 2000,
      "assistant_turn_inline_budget_chars": 100000,
      "assistant_turn_preview_budget_chars": 10000,
      "min_preview_chars": 1000,
      "aggregate_selection_strategy": "largest_first",
      "failure_mode": "preserve_raw"
    }
  }
}
```

| 字段 | 默认值 | 作用 |
|---|---|---|
| `enabled` | `true` | 启用工具输出外置 |
| `threshold_chars` | `20000` | 单条输出超过此字符数时外置 |
| `preview_chars` | `2000` | 单条输出的预览目标字符数 |
| `assistant_turn_inline_budget_chars` | `100000` | 同一 assistant turn 内联总预算 |
| `assistant_turn_preview_budget_chars` | `10000` | 同一 turn 内各输出共享的预览总预算 |
| `min_preview_chars` | `1000` | 单条预览分配下限 |
| `aggregate_selection_strategy` | `"largest_first"` | 缩减内联大小时优先外置较大输出 |
| `failure_mode` | `"preserve_raw"` | 外置失败策略：`"preserve_raw"`（保留原文）、`"reject"`（报错）、`"preview_only"`（仅留预览） |

### 用量审计与事件上报（`usage_audit` / `usage_reporter`）

```json
{
  "server": {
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
          "schema": "openviking_usage_audit",
          "maxsize": 10,
          "connect_timeout": 10,
          "lock_timeout_ms": 1000,
          "sslmode": "require"
        }
      }
    },
    "usage_reporter": {
      "enabled": true,
      "extractors": ["memory_usage"],
      "sinks": [
        {
          "type": "file_log",
          "config": {
            "path": "/var/log/openviking_usage/usage.log",
            "resource_id_env": "OV_RESOURCE_ID",
            "rotation_interval_hours": 1,
            "backup_count": 168
          }
        }
      ]
    }
  }
}
```

- `usage_audit` 默认 `backend: "sqlite"`；切 `"postgres"` 需安装 `openviking[postgres]` 并预执行 `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql`（v1 升级执行 `002_usage_audit_deletion_fence.sql`）。
- `usage_reporter` 另支持 `type: "custom"`（配置 `class_path` 实现 `async def write(self, *, events)`）；消费端按 `(tenant_id, object_id)` 复合键去重。

## 记忆与分布式到期（`memory` / `expiry`）

```json
{
  "memory": {
    "custom_templates_dir": "",
    "experimental_memory_switch": false,
    "eager_prefetch": true,
    "prefetch_search_topn": 5,
    "extraction_enabled": true,
    "session_skill_extraction_enabled": false,
    "link_enabled": false,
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
    "session_consumer_concurrency": 8,
    "request_budget_seconds": 5.0,
    "max_inflight_requests": 128
  }
}
```

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `memory.custom_templates_dir` | path | `""` | 自定义记忆模板目录（同名 `memory_type` 覆盖内置） |
| `memory.experimental_memory_switch` | boolean | `false` | 启用实验性记忆模板 |
| `memory.eager_prefetch` / `prefetch_search_topn` | bool / int（`>= 1`） | `true` / `5` | 抽取前预取已有记忆开关与条数 |
| `memory.extraction_enabled` | boolean | `true` | 会话提交时抽取长期记忆 |
| `memory.session_skill_extraction_enabled` | boolean | `false` | 会话提交时抽取可复用 Skill |
| `memory.link_enabled` | boolean | `false` | 读写记忆链接元数据（当前检索不遍历） |
| `memory.session_auto_commit.enabled` | boolean | `false` | 自动提交总开关（单会话阈值见上方 `auto_commit_policy`） |
| `memory.session_auto_commit.idle_backend` | `"local"` / `"redis"` | `"local"` | 设为 `"redis"` 时必填顶层 `expiry`，所用 Redis 实例须设 `default_ttl_seconds: 0` |
| `memory.session_auto_commit.check_interval_seconds` | float（`> 0`） | `600.0` | 本地扫描最小间隔（秒） |
| `memory.session_auto_commit.scan_rate_limit_files_per_second` | float（`> 0`） | `2.0` | 每秒 `.meta.json` 扫描速率上限 |
| `expiry.service_name` / `cache.instance` | string / string | `""` / 必填 | 共享到期数据的稳定部署名与 Redis 实例名 |
| `expiry.publisher_separate_process` | boolean | `true` | `scheduler` 是否独立子进程跑发布器（`false` 进程内） |
| `expiry.shard_count` | integer（`1`–`512`） | `128` | 逻辑分片数（全节点必须一致） |
| `expiry.session_consumer_concurrency` | integer | `8` | 每 `queue_worker` 到期回调并发 |
| `expiry.request_budget_seconds` / `max_inflight_requests` | float / int | `5.0` / `128` | 单次存储操作预算与最大进行中请求数 |

## 队列 Worker、解析器与外部服务

### `queue_workers` 与 `parsers`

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
    "download_temp_dir": null,
    "pdf": {
      "strategy": "auto",
      "mineru_endpoint": "https://mineru.net/api/v4",
      "mineru_token": "${MINERU_TOKEN}",
      "mineru_timeout": 300.0,
      "mineru_bodys": { "backend": "hybrid-auto-engine", "lang_list": ["ch"] }
    },
    "code": {
      "github_domains": ["github.com", "github.example.com"],
      "gitlab_domains": ["gitlab.com"],
      "azure_devops_domains": ["dev.azure.com"],
      "code_hosting_domains": ["github.com", "gitlab.com", "gitee.com"],
      "max_token_limit": 50000
    },
    "directory": {
      "preserve_structure": true,
      "max_files": null,
      "max_depth": 10,
      "max_concurrent": 4
    },
    "feishu": {
      "app_id": "${FEISHU_APP_ID}",
      "app_secret": "${FEISHU_APP_SECRET}",
      "domain": "https://open.feishu.cn",
      "max_rows_per_sheet": 1000,
      "max_records_per_table": 1000,
      "download_images": true
    },
    "anydoc": { "enabled": true }
  }
}
```

| 解析器 / 字段 | 作用与关键说明 |
|---|---|
| `download_temp_dir` | 下载、`ov_git_*`、`ov_zip_*` 临时目录（默认系统临时目录） |
| `pdf` | `strategy` 支持 `"auto"`（先 MinerU 失败回退本地）、`"local"`、`"mineru"`；`mineru_bodys` 透传 MinerU 附加参数 |
| `code` | 私有代码托管白名单（`github_domains`、`gitlab_domains`、`azure_devops_domains`、`code_hosting_domains`；亦支持顶层 `code`）。无 GitHub 外网时可设置环境变量 `TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL` 指向内置代理清单或自建镜像 |
| `directory` | `max_concurrent`（`4`）全事件循环共享；`max_files`/`max_depth` 仅在启用 Understanding 目录路由时生效 |
| `feishu` | 飞书文档与表格导入（`domain` 支持 `https://open.feishu.cn` 或 `https://open.larksuite.com`） |
| `anydoc` | Office 与 EPUB 解析（`enabled: false` 拒绝此类格式）；其余内置解析器：`image`、`audio`、`video`、`markdown`、`html`、`text`、`webfeed` |

### 外部解析 API、远程 Compile 与 Bot Compile

```json
{
  "parser_api": {
    "enable": true,
    "host": "https://parser.example.com",
    "api_key": "${PARSER_API_KEY}",
    "extensions": ["pdf", "docx", "pptx"],
    "enable_feishu_url": false,
    "enable_resumable_upload": false,
    "upload_simple_max_bytes": 536870912,
    "upload_part_size_bytes": 8388608,
    "http_timeout_seconds": 10.0,
    "response_timeout_seconds": 1800,
    "poll_interval_ms": 3000
  },
  "compile_api": {
    "base_url": "https://compile.example.com",
    "gateway_token": "${COMPILE_GATEWAY_TOKEN}",
    "http_timeout_seconds": 10,
    "poll_interval_ms": 30000
  },
  "bot": {
    "compile": {
      "worker_concurrency": 3,
      "map_concurrency": 3,
      "shuffle_concurrency": 3,
      "reduce_concurrency": 3,
      "shuffle_batch_size": 4
    }
  }
}
```

- 多租户部署请按账号配置 `settings.parser_api.api_key`（远端鉴权失败不回退集群密钥）；设 `OV_RESOURCE_ID` 时自动附带 `X-OpenViking-Resource-Id`。
- `bot.compile` 中 `map`/`shuffle`/`reduce_concurrency` 省略时默认继承 `worker_concurrency`，总并发仍受 `vlm.max_concurrent` 约束。

## 加密与日志（`encryption` / `log`）

### `encryption`

静态加密按租户独立密钥保护新写入文件，不自动加密存量明文（完整配置、Local/Vault 示例与迁移见[加密与公网代理](../../operate/security/encryption-and-proxy.md)）：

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
    "api_key_hashing": {
      "enabled": true
    }
  }
}
```

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `enabled` | boolean | `false` | 启用文件级 AES-GCM 静态加密 |
| `provider` | `"volcengine_kms"`、`"local"`、`"vault"` | `"local"` | 根密钥提供商（生产推荐火山引擎 KMS） |
| `volcengine_kms.{key_id, region, access_key, secret_key, key_file}` | string | `region: "cn-beijing"` | 火山引擎 KMS 密钥与本地密文根密钥缓存路径 |
| `local.{key_file, root_key}` | path / 64 位十六进制串 | `~/.openviking/master.key` | 本地根密钥文件或内联 32 字节密钥（互斥） |
| `vault.{address, token, mount_point, kv_mount_point, kv_version, root_key_name, encrypted_root_key_key}` | string / int | `transit` / `secret` / `1` | HashiCorp Vault Transit + KV 参数 |
| `api_key_hashing.enabled` | boolean | `false` | 仅文件账号存储：Argon2id 单向哈希保存 API Key（独立于文件加密） |

### `log`

统一控制 Python、Rust 与 C++ 日志（UTC 毫秒、单行 JSON 转义；原生组件改动须重启）：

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

| 字段 | 类型 / 可选值 | 默认值 | 作用 |
|---|---|---|---|
| `level` | `DEBUG`、`INFO`、`WARNING`、`ERROR`、`CRITICAL` | `"INFO"` | 大小写不敏感（兼容 `WARN`/`FATAL`；Rust 将 `CRITICAL` 映射为 `ERROR`） |
| `format` | 公共格式串 | 见下精确值 | 统一日志头（自定义格式校验失败，旧内置格式自动归一化） |
| `output` | `"stdout"`、`"stderr"`、`"file"` 或路径 | `"stdout"` | `"file"` 写入 `{storage.workspace}/log/openviking.log` |
| `rotation` | boolean | `true` | Python 文件轮转并通知 Rust 重开（C++ 文件输出不轮转） |
| `rotation_days` | integer | `3` | 保留轮转文件数量 |
| `rotation_interval` | `"midnight"`、`"H"`、`"D"`、`"W0"`–`"W6"` | `"midnight"` | 轮转周期 |

公共 `format` 精确值：

```text
%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s
```

## 最小示例

启动前在[火山方舟模型管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/model)开通模型并在 [API Key 管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)创建密钥（或运行 `openviking-server init` 自动生成）：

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
- [向量后端](../../operate/storage/vector-backends.md) · [存储与缓存](../../operate/storage/storage-and-cache.md)
