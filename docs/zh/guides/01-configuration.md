# 配置模型与服务

本文用于选择模型、组合配置示例和理解生效范围。只查字段时，请看[服务端配置字段](../configuration/01-server.md)或[客户端配置字段](../configuration/02-client.md)；首次部署从[部署路径](00-overview.md)开始。

OpenViking 使用 JSON 配置文件（`ov.conf`）进行设置。配置文件支持 Embedding、VLM、Rerank、存储、解析器等多个模块的配置。

本页供配置服务端时查阅。只连接已有服务端时，使用 [CLI 配置指南](../getting-started/05-cli-setup.md)，无需在客户端配置模型或存储。

首次配置可以运行下面的向导。已有配置时，按要调整的能力查找对应段落，将示例字段合并到现有 JSON 对象中；不要用一个局部示例覆盖整份文件。修改 `ov.conf` 后需重启服务，运行时可修改的少数字段见下文。

首次配置推荐优先使用：

```bash
openviking-server init
openviking-server doctor
```

向导配置 Embedding 和 VLM。API 型 Provider 需要填写凭证；`OpenAI Codex` 支持导入已有鉴权或登录。

`enable_default_resources` 默认为 `true`，补齐缺省的本地 Embedding/VectorDB，并预置默认 Account 目录。`false` 关闭这些默认行为，显式 Cluster 资源仍生效。系统文件按 `reconcile_system_assets_on_startup` 同步。

`dev` 和 `trusted` 要求 Cluster VLM、Embedding、VectorDB 配置完整合法。关闭默认资源后，`api_key` 可在没有 Cluster 资源时启动，由 ROOT 在 [Account 创建配置](../api/08-admin.md#account-configuration-接口参考)中提供资源。`api_key` 和 `trusted` 仅在 Cluster 资源合法时自动创建默认 Account 记录。

## 快速开始

在用户配置目录 `~/.openviking/` 下创建 `ov.conf`：

```json
{
  "service_name": "openviking-server",
  "storage": {
    "workspace": "./data",
    "vectordb": {
      "name": "context",
      "backend": "local"
    },
    "agfs": {
      "backend": "local"
    }
  },
  "embedding": {
    "dense": {
      "api_base" : "<api-endpoint>",
      "api_key"  : "<your-api-key>",
      "provider" : "<provider-type>",
      "dimension": 1024,
      "model"    : "<model-name>"
    }
  },
  "vlm": {
    "api_base" : "<api-endpoint>",
    "api_key"  : "<your-api-key>",
    "provider" : "<provider-type>",
    "model"    : "<model-name>"
  }
}

```

如果 `provider` 是 `openai-codex`，并且 Codex OAuth 已经就绪，则 `vlm.api_key` 可以省略。将 `vlm.api_base` 设为 `https://api.openai.com/v1` 时，也支持标准 OpenAI API Key；参见 [VLM 配置](#vlm)。

顶层 `service_name` 默认是 `"openviking-server"`，用于隔离 coordination 状态和
使用 cache 的模块的 Redis 命名空间。OTel 的 `service_name` 显式配置时保持原值，省略时继承该值。

### ov.conf 的有序凭据数组

`vlm` 和 `query_planner` 支持有序的 `credentials` 数组；Embedding 在已配置的 `dense`、`sparse` 或 `hybrid` 节内支持同样的数组。索引 0 优先级最高，后续元素提供故障切换凭据。模型配置节仍是 JSON 对象，原有单凭据配置继续兼容。

将以下字段合并到你的 `ov.conf`，并在启动服务前设置 `PRIMARY_API_KEY` 和 `BACKUP_API_KEY`：

```json
{
  "vlm": {
    "model": "your-vlm-model",
    "credentials": [
      {"id": "primary", "provider": "openai", "api_key": "${PRIMARY_API_KEY}"},
      {"id": "backup", "provider": "openai", "api_key": "${BACKUP_API_KEY}"}
    ]
  },
  "embedding": {
    "dense": {
      "model": "text-embedding-3-small",
      "dimension": 1536,
      "credentials": [
        {"id": "primary", "provider": "openai", "api_key": "${PRIMARY_API_KEY}"},
        {"id": "backup", "provider": "openai", "api_key": "${BACKUP_API_KEY}"}
      ]
    }
  }
}
```

每项凭据可以独立指定 provider、模型及连接字段；未指定模型时使用父级的 `model`。Embedding 凭据必须与父级模型的向量维度和输入语义兼容。`query_planner.credentials` 使用与 VLM 相同的格式。Rerank 仍使用单配置，不支持 `credentials` 数组。

## 配置范围与生效方式

OpenViking 的配置分为两个层级：

- **启动配置**从 `ov.conf` 读取，用于定义进程基线和运行时配置源。修改后需要重启服务；运行时配置接口不会改写 `ov.conf`。
- **运行时配置**由配置源按 Cluster 和 Account 作用域分别持久化，可以通过 Admin API 修改。

只有显式声明为运行时字段的配置，才会暴露在运行时配置 API 中。当前可修改范围如下：

| 范围 | 配置 | 生命周期 | 生效说明 |
| --- | --- | --- | --- |
| Cluster | `agent_evolution` | 动态配置 | ROOT 可通过 Admin API 修改，作为集群默认值使用。 |
| Account | `feishu`、`agent_evolution` | 动态配置 | ROOT 或该 Account 的 ADMIN 可修改。Agent Evolution 为兼容旧行为保留已废弃的 Cluster 整段回退。Feishu 默认值由业务解析器处理：Account 未设置时使用 Cluster；设置后仅 `domain` 来自 Cluster。 |
| Account | `github`、`acl` | 动态配置 | ROOT 或该 Account 的 ADMIN 可修改；不回退到 Cluster。 |
| Account | `output_language_override`、`memory.extraction_enabled` | 动态配置 | ROOT 或该 Account 的 ADMIN 可修改。生成内容使用任务所属 Account 的配置，未配置时由业务层使用 Cluster 默认值。 |
| Account | `vlm`、`query_planner` | 动态配置 | 仅 ROOT 可读写。每段已配置的模型配置都必须包含 `model` 和非空 `credentials` 数组，`timeout` 可选；ADMIN 无法读取或修改这两段配置。 |
| Account | `parser_api.api_key` | 动态配置 | 仅 ROOT 可读写。已配置的段必须包含非空白 Key；外部解析使用任务所属 Account 的凭证。 |
| Account | `embedding` | 部分动态 | 仅 ROOT 可读写。凭证、重试、并发、故障回切和熔断参数可动态修改；模型身份、向量空间字段、文本来源和输入 token 上限仅能在创建时设置。 |
| Account | `vectordb` | 仅创建时配置 | 仅 ROOT 可在 Account 创建请求的 `settings` 中设置，后续新增、修改和重置均被拒绝。Account 专属连接仅支持 `http`、`volcengine`、`vikingdb`、`qdrant` 远端后端。 |

Cluster 的 `embedding`、`vlm`、`query_planner`、`memory`、`feishu`、存储、解析器、检索等普通配置仍然是启动配置。Account 的 `memory` 仅开放 `extraction_enabled`。

Account 与 Cluster 配置分别存储和发布。Account 未配置时是否使用 Cluster
属于业务默认行为，不是配置框架中的隐式继承。VLM 业务解析器负责这项策略：
Account 未配置 VLM 时使用 Cluster VLM；Account 已配置时，模型服务身份来自
Account，并按 VLM 业务规则组合部分 Cluster 运行参数。Account 设置 `timeout`
时覆盖 Cluster 的值，未设置或重置后使用 Cluster 的值。Query Planner 的选择顺序为
Account `query_planner`、Account `vlm`、Cluster `query_planner`、Cluster `vlm`。

向量配置解析器会联合校验有效的 Embedding 和 VectorDB 配置。Account
`embedding: {}` 是合法配置；未声明 Account 模型模式时使用 Cluster 模型绑定。
Account 凭证和显式 VectorDB 连接必须独立提供连接与鉴权字段。远端集合、索引和
访问授权需要由外部预先创建。修改 embedding 凭证不会迁移历史向量，调用方需要
保证模型兼容。

处理 Account 业务的代码必须通过 `VLMResolver` 解析模型配置，并把得到的
`VLMConfig` 显式传给下层函数。`ClusterVLMResolver` 仅限启动、诊断和离线评测
等依赖组装入口使用。CI 架构测试会拒绝其他生产模块新增对 Cluster VLM
或 Query Planner 配置的直接读取。

修改运行时配置使用以下接口：

```http
GET   /api/v1/admin/configuration
PATCH /api/v1/admin/configuration

GET   /api/v1/admin/accounts/{account_id}/configuration
PATCH /api/v1/admin/accounts/{account_id}/configuration
```

请求体使用 `settings` 包装 PATCH 文档：

```json
{
  "settings": {
    "agent_evolution": {
      "enabled": true
    }
  }
}
```

PATCH 采用三态语义：字段缺失表示不修改，具体值表示设置或替换，`null`
表示从当前作用域删除该值。对象递归合并，数组整体替换。响应主要返回该作用域
的显式配置；Account configuration 额外保证 `agent_evolution.enabled` 为实际生效值，
其他字段不补全默认值。声明式 `fallback` 已废弃，只支持整段
配置，且仅用于兼容旧行为；新功能需要在业务解析器中实现 Cluster 默认值。
详见 [Admin API - 运行时配置](../api/08-admin.md#runtime-configuration)。

## Account 内容生成配置

创建 Account 时应在 `settings` 中显式提供所需默认值，也可以通过 Account
配置接口更新：

```json
{
  "settings": {
    "output_language_override": "en",
    "memory": {"extraction_enabled": false}
  }
}
```

语言字段未配置或为 `null` 时使用 Cluster 语言；显式 `""` 启用自动语言判断，
即使 Cluster 指定了语言也不使用它。语言标识沿用现有生成规则。这项配置覆盖
文本资源摘要、目录 overview、Working Memory、记忆抽取和手动记忆整理。
图片摘要提示词保持原有语言行为；音视频摘要优先使用媒体自身语言，仅在媒体语言
无法识别时使用配置语言兜底。

`memory` 整段未配置或为 `null` 时使用 Cluster 抽取开关。整段存在时使用其
`extraction_enabled`，程序默认值为 `true`；`{}` 或删除最后一个字段会保留
这个程序默认值。`false` 关闭 SessionCommit 长期记忆抽取；开启时仍遵守 user/peer
策略。Working Memory 和手动 `compile --skill memory` 仍可使用。

语言生成和抽取开关判断分别在需要时读取各自的 Account 配置；再次执行读取
更新后的配置。排队任务保存 owner 身份，不保存这些配置值。
显式 Account 配置不随 Cluster 默认值改变。

## Account Embedding 与 VectorDB

ROOT 可在创建 Account 时配置 `settings.embedding` 和 `settings.vectordb`，
两者使用 Account 专用白名单模型。Account 与 Cluster 配置分别保存，向量业务
resolver 为 Account 未设置的值应用 Cluster 默认。Provider 连接只能通过完整
`credentials` binding 提交，不能跨 Account/Cluster 拼接。配置查询只返回
Account 配置。

VectorDB 创建后不可修改。新旧 Account 均可轮换完整 Embedding
credentials/deployment binding，并更新重试、并发、failback 和熔断参数；
外层 model 身份及其他向量空间字段仅创建时可设。兼容 endpoint 更新不打断
在途调用，也不会自动重建历史向量。

Account 独立配置的 VectorDB 仅支持远端 backend；Account 不能选择 local/cuvs，
也不能设置本地路径、cuVS 调优或自定义 adapter 参数。未设置 VectorDB 的
Account 复用 Cluster 连接并保留数据过滤。远端资源由外部控制面提前创建。权限与 PATCH 规则见
[Admin 配置 API](../api/08-admin.md#runtime-configuration)。

## 配置示例

<details>
<summary><b>火山引擎（豆包模型）</b></summary>

```json
{
  "embedding": {
    "dense": {
      "api_base" : "https://ark.cn-beijing.volces.com/api/v3",
      "api_key"  : "your-volcengine-api-key",
      "provider" : "volcengine",
      "dimension": 1024,
      "model"    : "doubao-embedding-vision-251215",
      "input": "multimodal"
    }
  },
  "vlm": {
    "api_base" : "https://ark.cn-beijing.volces.com/api/v3",
    "api_key"  : "your-volcengine-api-key",
    "provider" : "volcengine",
    "model"    : "doubao-seed-2-0-lite-260428"
  }
}
```

</details>

<details>
<summary><b>OpenAI 模型</b></summary>

```json
{
  "embedding": {
    "dense": {
      "api_base" : "https://api.openai.com/v1",
      "api_key"  : "your-openai-api-key",
      "provider" : "openai",
      "dimension": 1536,
      "model"    : "text-embedding-3-small"
    }
  },
  "vlm": {
    "api_base" : "https://api.openai.com/v1",
    "api_key"  : "your-openai-api-key",
    "provider" : "openai",
    "model"    : "gpt-5.4"
  }
}
```

</details>

<details>
<summary><b>火山引擎 Embedding + Codex VLM</b></summary>

使用 `openviking-server init` 完成 Codex 登录/导入后，再执行 `openviking-server doctor`。

```json
{
  "embedding": {
    "dense": {
      "api_base" : "https://ark.cn-beijing.volces.com/api/v3",
      "api_key"  : "your-volcengine-api-key",
      "provider" : "volcengine",
      "dimension": 1024,
      "model"    : "doubao-embedding-vision-251215"
    }
  },
  "vlm": {
    "provider" : "openai-codex",
    "model"    : "gpt-5.6-terra",
    "api_base" : "https://chatgpt.com/backend-api/codex",
    "reasoning_effort": "xhigh"
  }
}
```

OpenAI 已于 2026 年 8 月 31 日[停止在 ChatGPT 登录的 Codex 中提供 `gpt-5.4`](https://learn.chatgpt.com/docs/models#deprecated-codex-models)。已有配置需将 `ov.conf` 中的 `vlm.model` 改为 `gpt-5.6-terra` 并重启服务；升级 OpenViking 不会自动修改已保存的模型设置。此次退役不影响使用 API Key 的 `provider: "openai"`。

</details>

<details>
<summary><b>火山引擎 Embedding + Kimi Coding VLM</b></summary>

```json
{
  "embedding": {
    "dense": {
      "api_base" : "https://ark.cn-beijing.volces.com/api/v3",
      "api_key"  : "your-volcengine-api-key",
      "provider" : "volcengine",
      "dimension": 1024,
      "model"    : "doubao-embedding-vision-251215"
    }
  },
  "vlm": {
    "provider" : "kimi",
    "model"    : "kimi-code",
    "api_key"  : "your-kimi-subscription-api-key",
    "api_base" : "https://api.kimi.com/coding"
  }
}
```

`kimi` 会自动应用 Kimi Coding 的默认配置，包括默认的 Kimi Coding User-Agent。

</details>

<details>
<summary><b>火山引擎 Embedding + GLM Coding Plan VLM</b></summary>

```json
{
  "embedding": {
    "dense": {
      "api_base" : "https://ark.cn-beijing.volces.com/api/v3",
      "api_key"  : "your-volcengine-api-key",
      "provider" : "volcengine",
      "dimension": 1024,
      "model"    : "doubao-embedding-vision-251215"
    }
  },
  "vlm": {
    "provider" : "glm",
    "model"    : "glm-4.6v",
    "api_key"  : "your-zai-api-key",
    "api_base" : "https://api.z.ai/api/coding/paas/v4"
  }
}
```

如果 OpenViking 需要处理图片，请使用 `glm-4.6v` 或 `glm-5v-turbo` 这类支持视觉输入的模型。

</details>

## 配置部分

### embedding

用于向量搜索的 Embedding 模型配置，支持 dense、sparse 和 hybrid 三种模式。

#### Dense Embedding

```json
{
  "embedding": {
    "max_concurrent": 10,
    "max_retries": 3,
    "text_source": "content_only",
    "max_input_tokens": 4096,
    "dense": {
      "provider": "volcengine",
      "api_key": "your-api-key",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024,
      "input": "multimodal",
      "batch_size": 32
    }
  }
}
```

**参数**

| 参数 | 类型 | 说明 |
|------|------|------|
| `max_concurrent` | int | 入库文档 Embedding 请求的最大并发数（`embedding.max_concurrent`，默认：`10`；必须 `>= 1`）。检索查询的 Embedding 请求不受此限制 |
| `max_retries` | int | Embedding provider 瞬时错误的最大重试次数（`embedding.max_retries`，默认：`3`；`0` 表示禁用重试） |
| `text_source` | str | 文本文件向量化时使用的文本来源。`content_only` 读取原文内容；`summary_first` 优先使用摘要，没有摘要时回退到原文；`summary_only` 已弃用，作为 `summary_first` 的兼容别名；旧配置仍可加载，会记录警告并归一为 `summary_first`。默认：`content_only` |
| `max_input_tokens` | int | 使用原文内容向量化时，发送给 embedding 模型的最大估算 token 数。默认：`4096` |
| `provider` | str | `"openai"`、`"azure"`、`"volcengine"`、`"vikingdb"`、`"jina"`、`"ollama"`、`"gemini"`、`"voyage"`、`"dashscope"`、`"minimax"`、`"cohere"`、`"litellm"` 或 `"local"` |
| `api_key` | str | API Key |
| `model` | str | 模型名称 |
| `dimension` | int | 向量维度；Voyage 对应 `output_dimension` |
| `input` | str | 输入类型：`"text"` 或 `"multimodal"` |
| `batch_size` | int | 批量请求大小 |
| `encoding_format` | str | （仅 OpenAI / Azure）Embedding 值的传输格式：`"float"` 或 `"base64"`。留空时使用 OpenAI Python SDK 默认值；当上游网关无法正确处理 base64 embedding payload 时，可设置为 `"float"`。 |
| `extra_body` | object | （仅 OpenAI / Azure）合并进每次 embedding 请求体的额外 JSON 字段。适用于接受厂商专有字段的 OpenAI 兼容网关，例如 OpenRouter 的 provider 路由 `{"provider": {"sort": "latency"}}`。发生冲突时，显式设置的 `query_param`/`document_param` 键优先。 |

`embedding.max_retries` 仅对瞬时错误生效，例如 `429`、`5xx`、超时和连接错误；`400`、`401`、`403`、`AccountOverdue` 这类永久错误不会自动重试。`429` 限流错误采用专用指数退避，从 `5s` 起步、封顶 `120s`，并带随机抖动；其他瞬时错误的退避从 `0.5s` 起步、封顶 `8s`，并带随机抖动。

#### Embedding 熔断（Circuit Breaker）

当 embedding provider 出现连续瞬时错误（如 `429`、`5xx`）时，OpenViking 会触发熔断，在一段时间内暂停调用 provider，并将 embedding 任务重新入队。超过基础 `reset_timeout` 后进入 HALF_OPEN，允许一次探测请求；如果探测失败，则下一次 `reset_timeout` 翻倍（上限为 `max_reset_timeout`）。

```json
{
  "embedding": {
    "circuit_breaker": {
      "failure_threshold": 5,
      "reset_timeout": 60,
      "max_reset_timeout": 600
    }
  }
}
```

| 参数 | 类型 | 说明 |
|------|------|------|
| `circuit_breaker.failure_threshold` | int | 连续失败多少次后熔断（默认：`5`） |
| `circuit_breaker.reset_timeout` | float | 基础恢复等待时间（秒，默认：`60`） |
| `circuit_breaker.max_reset_timeout` | float | 指数退避后的最大恢复等待时间（秒，默认：`600`） |

**可用模型**

| 模型 | 维度 | 输入类型 | 说明 |
|------|------|----------|------|
| `doubao-embedding-vision-251215` | 1024 | multimodal | 推荐 |
| `doubao-embedding-250615` | 1024 | text | 仅文本 |

使用 `input: "multimodal"` 时，OpenViking 可以嵌入文本、图片（PNG、JPG 等）和混合内容。以图搜图需要该模式；纯文本 embedding 模型仍会索引图片 summary，但不能接收图片查询。

Hybrid 是否支持图片取决于 dense 通道。图文完整输入进入 dense，sparse 只接收文字；纯图输入跳过 sparse。Volcengine hybrid 对纯文本保留一次合并请求，对图文分别请求多模态 dense 和文本 sparse。dense 模型和维度应与索引中已有的向量保持兼容。

**支持的 provider:**
- `openai`: OpenAI Embedding API
- `azure`: Azure OpenAI Embedding API
- `volcengine`: 火山引擎 Embedding API
- `vikingdb`: VikingDB Embedding API
- `jina`: Jina AI Embedding API
- `ollama`: Ollama 本地 OpenAI 兼容 Embedding API
- `voyage`: Voyage AI Embedding API
- `minimax`: MiniMax Embedding API
- `cohere`: Cohere Embedding API
- `gemini`: Google Gemini Embedding API（仅文本；需安装 `google-genai>=1.39.0`）
- `dashscope`: DashScope（阿里通义）Embedding API
- `litellm`: LiteLLM Embedding API
- `local`: 本地 GGUF embedding 模型

**OpenAI 兼容 provider 的 JSON float embedding 示例:**

```json
{
  "embedding": {
    "dense": {
      "provider": "openai",
      "api_key": "your-api-key",
      "api_base": "https://your-openai-compatible-endpoint/v1",
      "model": "text-embedding-3-large",
      "dimension": 3072,
      "encoding_format": "float"
    }
  }
}
```

`encoding_format` 是可选字段，只会传给 `provider: "openai"` 和 `provider: "azure"`。留空时使用 OpenAI Python SDK 默认行为；如果 OpenAI 兼容上游网关无法正确反序列化 base64 embedding payload，可设置为 `"float"`。

**OpenRouter provider 路由示例:**

```json
{
  "embedding": {
    "dense": {
      "provider": "openai",
      "api_key": "your-openrouter-api-key",
      "api_base": "https://openrouter.ai/api/v1",
      "model": "qwen/qwen3-embedding-8b",
      "dimension": 4096,
      "extra_body": {
        "provider": {
          "sort": "latency"
        }
      }
    }
  }
}
```

`extra_body` 会合并进每次 embedding 请求，因此无需改动代码即可调优接受厂商专有字段的 OpenAI 兼容网关（例如 OpenRouter 的 provider 路由偏好）。该字段只会传给 `provider: "openai"` 和 `provider: "azure"`。

**Azure OpenAI provider 的 JSON float embedding 示例:**

```json
{
  "embedding": {
    "dense": {
      "provider": "azure",
      "api_key": "your-azure-api-key",
      "api_base": "https://your-resource-name.openai.azure.com",
      "api_version": "2025-01-01-preview",
      "model": "your-embedding-deployment-name",
      "dimension": 3072,
      "encoding_format": "float"
    }
  }
}
```

对于 Azure OpenAI，`model` 必须填写 Azure 中配置的 embedding deployment name。

**minimax provider 配置示例:**

```json
{
  "embedding": {
    "dense": {
      "provider": "minimax",
      "api_key": "your-minimax-api-key",
      "model": "embo-01",
      "dimension": 1536,
      "query_param": "query",
      "document_param": "db",
      "extra_headers": {
        "GroupId": "your-group-id"
      }
    }
  }
}
```

**vikingdb provider 配置示例:**

使用临时 VikingDB 凭证时，还需设置 `session_token`。BytePlus 的端点与已验证的模型配置见
[BytePlus VikingDB 配置指南](28-byteplus-vikingdb.md)。

```json
{
  "embedding": {
    "dense": {
      "provider": "vikingdb",
      "model": "bge_large_zh",
      "ak": "your-access-key",
      "sk": "your-secret-key",
      "region": "cn-beijing",
      "dimension": 1024
    }
  }
}
```

**jina provider 配置示例:**

```json
{
  "embedding": {
    "dense": {
      "provider": "jina",
      "api_key": "jina_xxx",
      "model": "jina-embeddings-v5-text-small",
      "dimension": 1024
    }
  }
}
```

可用 Jina 模型:
- `jina-embeddings-v5-text-small`: 677M 参数, 1024 维, 最大序列长度 32768 (默认)
- `jina-embeddings-v5-text-nano`: 239M 参数, 768 维, 最大序列长度 8192

**Voyage provider 配置示例：**

```json
{
  "embedding": {
    "dense": {
      "provider": "voyage",
      "api_key": "pa-xxx",
      "api_base": "https://api.voyageai.com/v1",
      "model": "voyage-4-lite",
      "dimension": 1024
    }
  }
}
```

可使用 `voyage-4-lite`、`voyage-4`、`voyage-4-large` 等文本模型。可用模型与维度见 [Voyage 文本 Embedding 文档](https://docs.voyageai.com/docs/embeddings)。

省略 `dimension` 时，OpenViking 按内置模型表（`voyage-3`、`voyage-3-large`、`voyage-3.5`、`voyage-3.5-lite`、`voyage-4`、`voyage-4-lite`、`voyage-4-large`、`voyage-code-3`、`voyage-context-3`、`voyage-finance-2`、`voyage-law-2`）选择维度；未识别的模型回退为 1024。使用新模型时，请显式填写其支持的输出维度。当前适配器发送普通文本 `input`，不传递 Voyage 的 `input_type`，也不支持量化输出或需要专用上下文接口的调用方式。

**本地部署 (GGUF/MLX):** Jina 嵌入模型是开源的, 在 [Hugging Face](https://huggingface.co/jinaai) 上提供 GGUF 和 MLX 格式。可以使用任何 OpenAI 兼容的推理服务器 (如 llama.cpp、MLX、vLLM) 本地运行, 并将 `api_base` 指向本地端点:

```json
{
  "embedding": {
    "dense": {
      "provider": "jina",
      "api_key": "local",
      "api_base": "http://localhost:8080/v1",
      "model": "jina-embeddings-v5-text-nano",
      "dimension": 768
    }
  }
}
```

获取 API Key: https://jina.ai

**gemini provider 配置示例:**

SDK 1.39.0 起提供所需的客户端上下文管理器和关闭方法，用于在所属事件循环内完成异步嵌入请求及清理。启用此 provider 前，请升级固定在旧版本的 SDK。

> **注意：** 需要在服务端环境安装 `google-genai>=1.39.0`——uv 安装：`uv tool install openviking --upgrade --with "google-genai>=1.39.0"`；pip 安装：`pip install "google-genai>=1.39.0"`。异步批量嵌入改用 extra：`uv tool install "openviking[gemini-async]" --upgrade` 或 `pip install "openviking[gemini-async]"`。

```json
{
  "embedding": {
    "dense": {
      "provider": "gemini",
      "api_key": "your-google-api-key",
      "model": "gemini-embedding-2",
      "dimension": 3072
    }
  }
}
```

可用 Gemini 嵌入模型:
- `gemini-embedding-2`: 8192 token 输入限制, 1–3072 输出维度 (MRL)
- `gemini-embedding-001`: 2048 token 输入限制, 1–3072 输出维度 (MRL)
- `text-embedding-004`: 2048 token 输入限制, 768 输出维度（固定）

推荐维度: `768`、`1536` 或 `3072`（默认: `3072`）。

稳定版 Gemini Embedding 2 不接受 `task_type` 请求字段，而是使用文档规定的文本任务指令。
配置 `query_param` 或 `document_param` 后，OpenViking 会自动添加相应指令。如果修改已有索引的
embedding 模型，除非 provider 明确保证两个向量空间兼容，否则应重新生成该索引的向量。

获取 API Key: https://aistudio.google.com/apikey

**DashScope（阿里通义）provider 配置示例:**

```json
{
  "embedding": {
    "dense": {
      "provider": "dashscope",
      "api_key": "${DASHSCOPE_API_KEY}",
      "model": "text-embedding-v4",
      "dimension": 1024,
      "input": "text"
    }
  }
}
```

**可用 DashScope 模型:**

| 模型 | 维度 | 输入类型 | 说明 |
|------|------|----------|------|
| `text-embedding-v3` | 1024 | text | 针对中文优化 |
| `text-embedding-v4` | 1024 | text | 针对中文优化 |
| `tongyi-embedding-vision-plus` | 1152 | multimodal | 支持通过 `enable_fusion` 启用融合向量 |
| `tongyi-embedding-vision-flash` | 768 | multimodal | 更快，成本更低 |
| `qwen3-vl-embedding` | 2560 | multimodal | 文本 + 图像 + 视频 |
| `qwen2.5-vl-embedding` | 1024 | multimodal | 文本 + 图像 + 视频 |

**输入和多模态参数**:

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `input` | str | `"multimodal"` | 嵌入模式：`"text"` 或 `"multimodal"` |
| `enable_fusion` | bool | `false` | 为 `tongyi-embedding-vision-*` 模型启用融合向量 |
| `res_level` | int | `2` | 图像分辨率级别（1=高，2=中，3=低） |
| `max_video_frames` | int | `16` | 视频最大嵌入帧数 |

**端点选择** — DashScope 为中国区（`cn`）和国际区（`intl`）提供 `api_base` 默认值:

| 区域 | `api_base` | 说明 |
|------|-----------|------|
| 中国 | `https://dashscope.aliyuncs.com`（默认） | 推荐中国大陆用户使用 |
| 国际 | `https://dashscope-intl.aliyuncs.com` | 推荐中国境外用户使用 |

如果使用自定义网关，`api_base` 应填写网关根地址。OpenViking 会根据
输入模式自动追加 endpoint 路径，因此不要在 `api_base` 中包含
`/compatible-mode/v1`（文本模式）或
`/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding`
（多模态模式）。

获取 API Key: https://dashscope.console.aliyun.com/api-key

**非对称检索**（索引和查询使用不同的 task type）:

```json
{
  "embedding": {
    "dense": {
      "provider": "gemini",
      "api_key": "your-google-api-key",
      "model": "gemini-embedding-2",
      "dimension": 3072,
      "query_param": "RETRIEVAL_QUERY",
      "document_param": "RETRIEVAL_DOCUMENT"
    }
  }
}
```

支持的 task type: `RETRIEVAL_QUERY`、`RETRIEVAL_DOCUMENT`、`SEMANTIC_SIMILARITY`、`CLASSIFICATION`、`CLUSTERING`、`CODE_RETRIEVAL_QUERY`、`QUESTION_ANSWERING`、`FACT_VERIFICATION`。

#### 本地 provider（`local`）

未配置 `dense`、`sparse` 或 `hybrid` embedding 时（包括省略 `embedding`），OpenViking 默认选择 `dense: {"provider": "local", "model": "bge-small-zh-v1.5-f16"}`。该 GGUF 模型输出 512 维向量，无需 API Key。

安装本地推理依赖：

```bash
pip install "openviking[local-embed]"
```

首次使用时，OpenViking 将模型下载到 `~/.cache/openviking/models`；已有缓存则复用。通过 `embedding.dense.cache_dir` 修改缓存目录，或用 `embedding.dense.model_path` 指定已有 GGUF 文件以跳过下载。显式指定的文件不存在时会报错，不会转为下载。该模型的维度固定为 512。

#### Sparse Embedding

> 以下示例使用 `doubao-embedding-vision-251215`。所选模型是否支持文本 sparse 输出，请核对方舟[向量化文档](https://docs.volcengine.com/docs/ark/vectorization?lang=zh&redirect=1)。

```json
{
  "embedding": {
    "sparse": {
      "provider": "volcengine",
      "api_key": "your-api-key",
      "model": "doubao-embedding-vision-251215"
    }
  }
}
```

Sparse 输出是 embedding provider 的能力，不会因为设置
`storage.vectordb.sparse_weight` 就自动出现。OpenViking 当前只为
`volcengine` 和 `vikingdb` 实现了 `sparse` / `hybrid` embedding provider；
OpenAI 兼容接口、Ollama 和内置 `local` provider 目前都只支持 dense。
因此，自托管的 `/v1/embeddings` 不会被自动当成 sparse 接口，OpenViking
也不会额外探测 `/v1/embeddings/sparse` 路由。

当 provider 只返回 dense vector 时，OpenViking 不会自动补充 BM25 或其他
sparse-vector 兜底。若要启用混合检索，需要配置受支持的 sparse/hybrid
provider，并设置 `storage.vectordb.sparse_weight > 0`。自托管模型的内存需求
取决于具体 provider 和模型，不由 OpenViking 控制；生产启用前请按模型文档
评估资源占用。

#### Hybrid Embedding

支持两种方式：

**方式一：使用单一混合模型**

```json
{
  "embedding": {
    "hybrid": {
      "provider": "volcengine",
      "api_key": "your-api-key",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024
    }
  }
}
```

**方式二：组合 dense + sparse**

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_key": "your-api-key",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024
    },
    "sparse": {
      "provider": "volcengine",
      "api_key": "your-api-key",
      "model": "doubao-embedding-vision-251215"
    }
  }
}
```

### vlm

用于语义提取（L0/L1 生成）的视觉语言模型。

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_key": "your-api-key",
    "model": "doubao-seed-2-0-lite-260428",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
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

**参数**

| 参数 | 类型 | 说明 |
|------|------|------|
| `api_key` | str | API Key。`openai-codex` 在 Codex OAuth 可用时可省略；使用标准 OpenAI API Key 时须同时设置 `api_base: "https://api.openai.com/v1"`。使用 provider 原生凭据的 `litellm` 路由也可省略 |
| `forward_api_key` | bool | 仅 LiteLLM 使用。覆盖是否把 `api_key` 透传给 LiteLLM。默认情况下，OpenViking 不会把占位 key 透传给 `bedrock/`、`sagemaker/`、`vertex_ai/` 等 AWS/GCP 原生鉴权路由；如果明确使用 LiteLLM 的 Bedrock bearer-token API-key 鉴权，可设为 `true` |
| `model` | str | 模型名称 |
| `api_base` | str | API 端点（可选）。`openai-codex` 默认使用 ChatGPT Codex 后端；使用标准 OpenAI API Key 时设为 `https://api.openai.com/v1` |
| `temperature` | float 或 null | 采样温度（默认：`null`）。省略或设为 `null` 时请求不携带该字段，使用服务端默认值 |
| `thinking` | bool | 启用思考模式（仅对部分火山模型生效，默认：`false`） |
| `max_concurrent` | int | 语义处理阶段 LLM 最大并发调用数（默认：`32`） |
| `max_retries` | int | VLM provider 瞬时错误的最大重试次数（默认：`3`；`0` 表示禁用重试） |
| `credentials` | array | 有序 VLM 凭据/模型列表，索引 0 优先级最高。每项可单独覆盖 `provider`、`model`、`api_key`、`api_base`、`api_version`、`extra_headers`、`extra_request_body`、`reasoning_effort` 和 `keepalive_expiry` |
| `failback_timeout_seconds` | float | 切换到低优先级 credential 后，尝试逐级切回的时间阈值（默认：`600`） |
| `failback_request_count` | int | 低优先级 credential 成功处理多少次请求后尝试逐级切回（默认：`50`） |
| `backup` | object | 可选的备用 VLM 配置（结构与 `vlm` 相同），当主 VLM 遇到限流、`5xx`、超时或连接失败等可重试错误时自动切换。仅支持 1 层备用 &mdash; 备用 VLM 本身不能再嵌套 `backup` |
| `timeout` | float | 单次 VLM API 请求的 HTTP 超时时间（秒），传递给底层 OpenAI/LiteLLM 客户端。慢端点（如 DashScope、本地推理）可调大。必须 `> 0`（默认：`600.0`） |
| `keepalive_expiry` | float | OpenAI 兼容 VLM 客户端的空闲连接保留秒数。设为 `0` 可禁用空闲连接复用；不设置时使用 OpenAI SDK 默认值。必须 `>= 0` |
| `extra_headers` | object | 兼容 HTTP provider 的自定义请求头。`kimi` 默认已注入所需订阅请求头，也支持在这里覆盖或扩展 |
| `extra_request_body` | object | 传给 OpenAI 兼容 completion 请求的额外 JSON body 字段，可用于 Ollama `{"think": false}` 等 provider 专有参数 |
| `reasoning_effort` | str | `openai`、`azure`、`kimi`、`glm` 和 `openai-codex` 的推理强度，显式配置时发送；可用值由模型决定。不设置时，GPT-5/o 系列名称保留 `low`，其他模型不发送。Chat Completions 请求中，`extra_request_body.reasoning_effort` 优先 |
| `media` | object | 音视频运行参数；音视频理解复用该 VLM 的 provider、模型、凭据、client、超时、重试、请求头、输出 token 限制、故障切换和 token 统计 |
| `media.enabled` | bool | 启用音视频理解（默认：`false`） |
| `media.max_concurrent` | int | 音视频调用最大并发数（默认：`2`） |
| `media.file_processing_timeout` | float | Provider 侧媒体预处理最长等待秒数（默认：`1800`） |
| `media.file_poll_interval` | float | Provider 侧媒体预处理轮询间隔秒数（默认：`3`） |
| `media.video_fps` | float | Provider 支持时使用的视频采样帧率，范围 `0.2` 到 `5.0`（默认：`1.0`） |

`vlm` 及单独配置的 `query_planner` 默认不指定温度；省略 `temperature` 或设置 `"temperature": null` 均使用服务端默认采样设置，适用于固定模型和自动路由模型。同一配置下的所有凭据共享此设置，VikingBot 的独立配置和调用接口也默认不指定温度。现有显式数字配置保留各后端原有处理逻辑；如需延续原 VLM 默认温度，可显式设置 `"temperature": 0.0`（需模型支持）。从原默认值改为服务端默认值后，输出随机性可能变化；具体接口需支持省略温度参数。思考模式及其支持的参数仍由具体模型决定。

`vlm.max_retries` 仅对瞬时错误生效，例如 `429`、`5xx`、超时和连接错误；认证、鉴权、欠费等永久错误不会自动重试。`429` 限流错误采用专用指数退避，从 `5s` 起步、封顶 `120s`，并带随机抖动；其他瞬时错误的退避从 `0.5s` 起步、封顶 `8s`，并带随机抖动。

**可用模型**

| 模型 | 说明 |
|------|------|
| `doubao-seed-2-0-lite-260428` | 推荐用于语义提取 |
| `doubao-pro-32k` | 用于更长上下文 |

添加资源时，VLM 生成：

1. **L0（摘要）**：文件或目录摘要，默认字符上限为 256
2. **L1（概览）**：目录概览，包含导航信息，默认字符上限为 4000

VLM 配置返回 `is_available() == false` 时，通用文件摘要会返回空内容，目录概览会退回“尚未就绪”的占位内容；可由本地解析器提取的代码骨架等仍按各自路径处理。这种状态不能视为已完成语义索引，应检查模型配置和对应处理任务。

**支持的 provider：**
- `volcengine`：火山引擎 VLM API
- `openai`：OpenAI 兼容 VLM API
- `openai-codex`：通过 ChatGPT/Codex OAuth，或显式 API Key 和端点使用 Responses API
- `kimi`：Kimi Coding 订阅端点，内置 provider 默认配置
- `glm`：Z.AI GLM Coding Plan 端点，使用 OpenAI 兼容请求格式
- `litellm`：LiteLLM VLM API，支持 `bedrock/`、`sagemaker/`、`vertex_ai/`、`azure/` 等显式 LiteLLM 路由

对于使用 OAuth 的 `openai-codex`，请通过 `openviking-server init` 完成鉴权，再使用 `openviking-server doctor` 做校验。

**使用 API Key 调用 Responses API**

使用标准 OpenAI API Key 调用 Responses API 时，请在 `openai-codex` 配置中同时设置
`api_key` 和 `api_base`。显式配置 key 后会跳过 Codex OAuth。
将以下 `vlm` 段合并到 `ov.conf`，替换 key 和 model 占位值：

```json
{
  "vlm": {
    "provider": "openai-codex",
    "api_key": "YOUR_OPENAI_API_KEY",
    "api_base": "https://api.openai.com/v1",
    "model": "YOUR_RESPONSES_MODEL",
    "reasoning_effort": "medium"
  }
}
```

请选择支持所需工具和推理强度的 Responses 模型。该路径使用 `/v1/responses`；
`provider: "openai"` 使用 Chat Completions。仅设置 `api_key` 不会切换到 OpenAI API
端点：省略 `api_base` 时仍默认使用 Codex 后端。

对于 `litellm`，当底层路由使用环境变量或 provider 原生凭据时可以省略
`api_key`，例如 Bedrock/SageMaker 的 AWS IAM/IRSA，或 Vertex AI 的
ADC/service-account 凭据。Azure 路由仍会正常使用 `api_key`。如果明确要使用
LiteLLM 的 Bedrock bearer-token API-key 鉴权，请设置 `forward_api_key=true`。

**自定义 HTTP Headers**

对于 OpenAI 兼容的 provider（如 OpenRouter），可以通过 `extra_headers` 添加自定义 HTTP 请求头：

```json
{
  "vlm": {
    "provider": "openai",
    "api_key": "your-api-key",
    "model": "gpt-4o",
    "api_base": "https://openrouter.ai/api/v1",
    "extra_headers": {
      "HTTP-Referer": "https://your-site.com",
      "X-OpenRouter-Title": "Your App Name"
    }
  }
}
```

常见使用场景：
- **OpenRouter**：可选的 `HTTP-Referer` 和 `X-OpenRouter-Title` 用于[应用归属与展示](https://openrouter.ai/docs/app-attribution)，不作为 API 认证凭据；`X-Title` 仍可兼容
- **Kimi Coding**: 需要自定义 user agent 或追加订阅请求头时可以在这里覆盖
- **OpenCode Go**（`https://opencode.ai/zen/go/v1`）: 请求不带 `x-opencode-session` 会返回 HTTP 400 `MissingSessionID`。配置一个固定值即可，例如 `"extra_headers": {"x-opencode-session": "openviking-<your-host>"}`。OpenCode Go 只用这个 id 做路由和 prompt cache 优化，固定值不影响使用
- **自定义代理**: 添加认证头或追踪头
- **API 网关**: 添加版本或路由标识

**自定义请求 Body**

通过 `extra_request_body` 配置 provider 专有 JSON body 字段。OpenAI 兼容路由使用 SDK 的 `extra_body`；LiteLLM Anthropic 路由将 `thinking`、`output_config` 等原生选项直接传给 LiteLLM，使其进入请求 body 顶层。LiteLLM 仍会校验模型是否支持这些选项。在 Anthropic 路由中，LiteLLM 控制参数名（包括 `api_key`、`api_base`、`metadata`、`mock_response`）以及调用自身管理的字段（`model`、`messages`、`tools`、`tool_choice`、`stream`、`timeout` 和请求头）会报错，不会覆盖调用。凭据和路由请使用各自的专用配置。

例如，关闭 Ollama 的思考模式：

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

**音视频理解**

音频和视频理解是当前 VLM 的可选能力，复用相同的 provider、模型、凭据、client、请求超时、重试、请求头、最大输出 token、故障切换链路和 token 统计。通过嵌套的 `vlm.media` 参数启用，不再单独配置媒体模型。

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_key": "${VOLCENGINE_API_KEY}",
    "model": "${VOLCENGINE_MODEL}",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "timeout": 1200,
    "max_retries": 3,
    "max_tokens": 4096,
    "media": {
      "enabled": true,
      "file_processing_timeout": 1800,
      "file_poll_interval": 3,
      "max_concurrent": 2,
      "video_fps": 1.0
    }
  }
}
```

`vlm.extra_request_body` 也适用于音视频的方舟 Responses 请求，例如 `{"service_tier": "flex", "thinking": {"type": "disabled"}}`。请使用所选模型和 Responses API 支持的字段。显式配置的额外字段通过 SDK 覆盖自动生成的请求字段，包括 `store`；响应存储默认设为 `false`，仅在显式配置时覆盖。这些字段不会传给文件上传、状态查询或删除请求。

VLM 的 `model` 填写对应的方舟模型 endpoint ID。`video_fps` 仅用于视频，控制发送给方舟的视频采样帧率。

推荐使用 `doubao-seed-2-0-lite-260428` 或 `doubao-seed-2-0-mini-260428` 作为音视频理解模型。它们是可直接采用的推荐示例，并非完整的支持模型列表；方舟会持续更新模型及其输入能力。视频理解的可选模型请参考方舟官方[视频输入能力列表](https://console.volcengine.com/ark/region:cn-beijing/docs/82379/1330310?lang=zh#ff5ef604)，音频理解的可选模型请参考方舟官方[音频输入能力列表](https://console.volcengine.com/ark/region:cn-beijing/docs/82379/1330310?lang=zh#9619c0ba)。如果 `model` 填写的是 `ep-*` 推理接入点 ID，请确认该接入点背后的基础模型支持对应的媒体输入。OpenViking 不会在配置加载时校验模型的音频或视频能力。

**可接入格式与可理解格式**

| 类型 | 现有 Parser 可接入并保存 | 本版本可由方舟理解 |
|------|--------------------------|--------------------|
| 音频 | MP3、WAV、OGG、FLAC、AAC、M4A、OPUS、AC3 | MP3、WAV、AAC、M4A |
| 视频 | MP4、AVI、MOV、MKV、WEBM、FLV、WMV、TS | MP4、AVI、MOV |

不在“可理解”列中的格式继续沿用现有 Parser 和存储行为；OpenViking 不会对这些文件转码，也不会把它们发送给理解模型。当文件被识别为音频或视频叶子节点时，空媒体摘要会使用文件名入库。

对于支持的文件，OpenViking 将媒体上传到方舟 Files API，且不显式指定 `expire_at`，因此文件保留时间遵循方舟的默认策略。文件处理完成后，OpenViking 通过默认禁用响应存储的 Responses API 请求引用其 `file_id`，最后在较短的清理超时内尝试删除方舟文件。远端删除属于 best-effort；如果删除失败或超时，不会覆盖已经成功的理解结果，文件将继续遵循方舟的默认保留策略。本地临时文件独立清理，即使远端清理失败或请求被取消也会删除。

- 目录中只有一个音频或视频文件且理解成功时，该摘要直接成为目录 L1，并通过现有语义链路派生 L0，不再调用通用 VLM 做第二次总结。
- 媒体位于混合目录时，其摘要仍参与现有通用 VLM 聚合。
- 音视频理解未启用、理解格式不支持或模型最终失败时，媒体摘要为空；目录 L0/L1 生成保持原有通用行为，被识别为音频或视频的叶子节点则使用文件名作为 DETAIL 向量和 BM25 内容。Provider 错误和媒体理解状态文字不会写入媒体摘要或叶子索引。

媒体处理会把文件内容发送给所配置的外部 provider。禁用响应存储和 best-effort 删除可以降低非预期留存风险，但不能替代 provider 自身的隐私与留存控制；上传文件未显式指定过期时间，其保留周期由方舟的默认策略决定。方舟 Files 的存储/处理以及 Responses 的模型 token 可能产生费用；启用前请确认 provider 的隐私、留存和计费条款。详见火山方舟官方[音频理解文档](https://docs.volcengine.com/docs/82379/2377589?lang=zh)和[视频理解文档](https://docs.volcengine.com/docs/82379/1895586?lang=zh)。

### bot.compile

配置单个 Resource Compile 任务各阶段的并发工作数，适用于直接模型调用和 agent 执行：

```json
{
  "bot": {
    "compile": {
      "worker_concurrency": 3,
      "map_concurrency": 8,
      "shuffle_concurrency": 4,
      "shuffle_batch_size": 4,
      "reduce_concurrency": 6
    }
  }
}
```

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `worker_concurrency` | `3` | 单个 Compile 任务的并发工作数，与 `vlm.max_concurrent` 独立 |
| `map_concurrency` | 继承 `worker_concurrency` | Map 提取工作并发数 |
| `shuffle_concurrency` | 继承 `worker_concurrency` | Shuffle 路由工作及 embedding 批次并发数 |
| `shuffle_batch_size` | `4` | 每次 Shuffle 路由请求的主记录数上限；与并发数、字符软预算独立 |
| `reduce_concurrency` | 继承 `worker_concurrency` | Reduce 工作并发数；同路径候选的最终 merge 复用此值 |

并发配置项必须为正整数；阶段配置省略或设为 `null` 时继承 `worker_concurrency`。`shuffle_batch_size` 必须为正整数，省略时为 `4`，不接受 `null`。路由逐条保存合法结果，仅失败记录重新组批重试，最后一次降为单条；每条记录最多尝试三轮。修改后需重启 VikingBot 服务。一个 VikingBot 服务内的所有 Compile 任务仍共享 `vlm.max_concurrent` 限制的模型请求容量，单任务并发与多任务叠加都不会突破这一总上限。Embedding 请求另受 embedding 服务的并发限制。恢复任务默认使用相同的 reduce 配置，显式 `--concurrency` 可覆盖恢复并发数。

Compile 继承模型的 thinking 和 reasoning 配置。模型请求使用有效模型超时配置（`bot.agents.timeout` 或继承的 `vlm.timeout`）。

### query_planner

可选的轻量模型配置，用于检索前的意图分析和 query 规划/改写。配置结构与 `vlm` 相同，用于 `search()` 的意图分析、query expansion，以及可选的服务端 recall 摘要重写。未配置或配置为空时，OpenViking 会回退到 `vlm`，保持向后兼容。

> 在 `openviking-server init` 里可勾选启用本地轻量 query planner，向导会自动拉取 Ollama 模型并写入 `query_planner` 配置。对于已知的 query planner 模型，`search()` 会在运行时自动选择匹配的内置 prompt；不在映射表中的模型继续使用 `retrieval.intent_analysis`。

推荐优先使用本地 Ollama 模型 [`guoxuter/ov_intent_analysis_sft:v7_q8`](https://ollama.com/guoxuter/ov_intent_analysis_sft:v7_q8)。该模型基于 Qwen3.5-0.8B 进行微调，可本地部署，适合用小模型承担检索规划：在闲聊、问候或上下文已足够的场景下拒绝检索，从而减少不必要的记忆注入和 token 消耗；需要检索时，再生成面向 `skill`、`resource`、`memory` 的结构化查询。此前的 [`v4_q8`](https://ollama.com/guoxuter/ov_intent_analysis_sft:v4_q8) 版本仍作为可选项继续支持。

使用前请先拉取模型，并确保 Ollama 服务可访问：

```bash
ollama pull guoxuter/ov_intent_analysis_sft:v7_q8
```

然后在 OpenViking 配置中添加：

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

对于 `ollama/guoxuter/ov_intent_analysis_sft:v7_q8`（以及 `v4_q8`），OpenViking 会在 search 阶段自动使用对应的内置 prompt（分别为 `retrieval.ov_intent_analysis_sft_v7` 和 `retrieval.ov_intent_analysis_sft_v4`），不需要替换 prompt 文件，也不需要设置 `prompts.templates_dir`。如果使用未映射的模型，OpenViking 会继续使用默认的 `retrieval.intent_analysis` prompt。

这样可以用小模型承担检索规划，同时保留更强的 `vlm` 处理语义提取、记忆提取和多模态内容。延迟需按模型、硬件和请求负载测量。


### feishu

飞书/Lark 云端文档解析配置。支持的 URL 格式详见[资源管理](../api/02-resources.md)。

```json
{
  "feishu": {
    "app_id": "",
    "app_secret": "",
    "domain": "https://open.feishu.cn",
    "max_rows_per_sheet": 1000,
    "max_records_per_table": 1000
  }
}
```

| 参数 | 类型 | 说明 |
|------|------|------|
| `app_id` | str | 飞书应用 ID（也可通过 `FEISHU_APP_ID` 环境变量设置） |
| `app_secret` | str | 飞书应用密钥（也可通过 `FEISHU_APP_SECRET` 环境变量设置） |
| `domain` | str | 飞书 API 域名。Lark 国际版请设为 `https://open.larksuite.com` |
| `max_rows_per_sheet` | int | 电子表格每个 sheet 最大导入行数（默认 `1000`） |
| `max_records_per_table` | int | 多维表格每个表最大导入记录数（默认 `1000`） |

**依赖**：已默认包含在 `openviking[bot]` 安装中

**Lark 国际版**：对于 Lark URL（`*.larksuite.com`），请将 `domain` 设为 `https://open.larksuite.com`。

### code

代码骨架提取内置在代码摘要流程中，不再提供解析器级配置。OpenViking 会在语言存在维护中的 `tags.scm` 时优先使用 tags query；不存在对应的 `tags.scm` 时，使用 `tree-sitter-language-pack.process()`；当前提取路线无可用结果时，才将 `semantic.code_summary` 作为兜底处理。

当前保留的 `code` 配置字段用于远程代码资源的网络防护和代码托管白名单。提取路线详见 [代码骨架提取](../concepts/06-extraction.md#代码骨架提取)。

#### 远程资源网络防护

通过 URL 拉取资源时，默认网络检查会拒绝解析到非公网地址的目标。普通公网 URL 无需加入代码托管白名单；列入白名单的可信代码主机可以访问私有网络，但仍须通过 DNS 地址检查。回环、link-local、未指定、组播、保留地址和已知云元数据地址始终被拒绝，白名单和 `allow_private_networks` 均不能放行这些目标。接入自建 GitHub Enterprise / GitLab / Azure DevOps 时，可将主机加入 `code` 下对应的平台列表：

| 字段 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `github_domains` | list[str] | 允许的 GitHub 主机（在此添加你的 GitHub Enterprise 主机） | `["github.com", "www.github.com"]` |
| `gitlab_domains` | list[str] | 允许的 GitLab 主机（在此添加你的自建 GitLab 主机） | `["gitlab.com", "www.gitlab.com"]` |
| `azure_devops_domains` | list[str] | 允许的 Azure DevOps 主机 | `["dev.azure.com", "ssh.dev.azure.com", "vs-ssh.visualstudio.com"]` |
| `code_hosting_domains` | list[str] | 允许的通用代码托管主机 | `["github.com", "gitlab.com", "gitcode.com", "gitee.com", "bitbucket.org", "codeberg.org", "gitea.com", "atomgit.com", "git.sr.ht"]` |

如果需要允许其他私有网络目标（例如内部镜像），可将顶层 `allow_private_networks` 设为 `true`。该开关默认关闭，启用后仍受上述地址限制；`localhost` 及其子域也会被拒绝。下面同时演示启用私有网络访问和添加代码主机：

```json
{
  "allow_private_networks": true,
  "code": {
    "github_domains": ["github.com", "github.example.com"]
  }
}
```

需要 GitHub、GitLab 或 Azure DevOps 专属 URL 语义时，应配置到对应的平台字段；
其他 Git 主机统一添加到 `code_hosting_domains`。HTTP 服务的 Git 预检、clone 和 fetch 不跟随 HTTP 重定向，请提供最终仓库 URL；GitHub/GitLab ZIP 下载保留重定向支持，并在请求每个跳转目标前进行同样的地址校验。

#### 语法包下载与镜像（网络受限 / 离线）

`tree-sitter-language-pack.process()` 首次解析某种语言时，会按需从 GitHub Releases 下载语法整包（单个平台包内含全部语言，约 20MB），下载后缓存在本地，之后的解析直接读缓存、不再联网。

- **Docker 部署**：镜像在构建阶段已执行 `download_all()` 预热全部语法，并校验所有语言就绪（缺失则镜像构建失败）；生产环境直接命中镜像内缓存，无需也不会访问 GitHub。
- **个人本地使用（非 Docker）**：默认仍按需从 GitHub 下载，不会强制预取。如果你的网络无法访问 GitHub，可把环境变量指向 OpenViking 随包内置的代理清单（下载地址已改写为公共代理 `gh-proxy.com`）：

```bash
# 1. 找到随包安装的代理清单路径
python -c "import openviking.parse.parsers.code.ast as m, os; print(os.path.join(os.path.dirname(m.__file__), 'assets', 'parsers.ghproxy.json'))"

# 2. 指向它（建议写入 ~/.zshrc / ~/.bashrc）
export TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL="file://<上一步输出的绝对路径>"
```

说明：

- 该环境变量只替换**清单文件**地址；清单内各平台整包 URL 已改写为代理地址，整包也会走代理，`sha256` 保持不变。
- 想彻底离线，可在能联网时手动预热一次，之后全程使用本地缓存：

```bash
python -c "from tree_sitter_language_pack import download_all; download_all()"
```

- 如需使用自建镜像，把环境变量指向你自己的 `parsers.json`（同步改写其中的整包 URL）即可，支持 `http(s)://` 与 `file://`。

### pdf

PDF 解析配置。`local` 只在本地解析，`mineru` 要求远程解析成功，`auto` 会先把 PDF 发给已配置的 MinerU，远程失败时回退到本地解析。未配置端点时，`auto` 直接在本地解析。

```json
{
  "pdf": {
    "strategy": "auto",
    "mineru_endpoint": "http://127.0.0.1:8000",
    "mineru_timeout": 300.0,
    "mineru_bodys": {
      "backend": "hybrid-auto-engine",
      "lang_list": ["ch"],
      "parse_method": "auto"
    }
  }
}
```

| 参数 | 类型 | 说明 |
|------|------|------|
| `strategy` | str | 解析策略：`local` / `mineru` / `auto`（默认 `auto`） |
| `mineru_endpoint` | str | MinerU API **base URL**（如 `http://127.0.0.1:8000`） |
| `mineru_timeout` | float | 请求和托管版结果轮询的超时秒数（默认 `300.0`） |
| `mineru_bodys` | dict | 额外的 MinerU 请求参数（自托管版表单或托管版 JSON） |
| `mineru_token` | str | MinerU 官方托管版 v4 API 的 Bearer token |

使用自托管 MinerU 时，填写服务地址，OpenViking 通过 `/file_parse` 上传 PDF。使用官方托管版时，将 `mineru_endpoint` 设为 `https://mineru.net/api/v4` 并填写 `mineru_token`，OpenViking 会通过 v4 接口上传文件和获取结果。

### 外部解析 API（`parser_api`） {#parser-api}

顶层 `parser_api` 配置将指定格式交给外部 Understanding files/responses API。它只替换 Parser 阶段；TreeBuilder、持久化和语义处理仍由 OpenViking 完成。路由与异步行为见[资源处理流程](../api/02-resources.md#资源处理流程)。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enable` | `false` | 启用外部解析。 |
| `extensions` | `[]` | 交给外部解析的扩展名；转为小写并去掉开头的点。 |
| `host` | `""` | 带协议的 API 地址，如 `https://parser.example.com`；启用时必填。 |
| `api_key` | `""` | 兼容旧独享部署的凭证，仅在 Account 未配置 `parser_api` 段时使用；启动外部解析操作时必须有可用 Key。 |
| `enable_feishu_url` | `false` | 有可用凭证时允许直接解析飞书 URL。已由 Accessor 归一化为 Markdown 的飞书文档跳过外部解析；文件附件仍按扩展名路由。 |
| `enable_resumable_upload` | `false` | 启用断点续传。 |
| `upload_simple_max_bytes` | `536870912`（512 MiB） | 简单上传的大小阈值。 |
| `upload_part_size_bytes` | `8388608`（8 MiB） | 分片上传的分片大小。 |
| `http_timeout_seconds` | `10.0` | 单次 HTTP 请求超时秒数。 |
| `response_timeout_seconds` | `1800` | 等待解析结果的超时秒数。 |
| `poll_interval_ms` | `3000` | 结果轮询间隔，单位毫秒。 |

大小、超时和轮询参数都必须大于零。

共享部署应通过 `POST /api/v1/admin/accounts` 为每个 Account 配置
`settings.parser_api.api_key`，或通过
`PATCH /api/v1/admin/accounts/{account_id}/configuration` 更新。该段仅 ROOT
可读写；ADMIN 响应不返回该段，ADMIN 修改请求（包括 `null`）均被拒绝。
Account 只拥有凭证，host、路由、上传和超时参数仍由 Cluster 维护。
Account 已配置时，远端认证失败不会回退到 Cluster Key。普通 add-resource
`args.api_key` 和 `args.parser_api` 均被拒绝。

上传、提交、轮询、目录导入（包括嵌套 ZIP）和任务恢复都使用任务所属 Account。队列消息仅保存 owner
和远端 file/response ID，不保存解析 Key。执行中的一次解析调用使用已取得的 Key，
下一次调用或恢复读取最新 Key。轮换必须保持同一远端身份，并确保新 Key 能访问已有
远端 ID；权限错误直接失败，不重新提交或尝试其他凭证。

上传、提交和轮询使用 `Authorization: Bearer <解析服务 key>` 鉴权。部署设置了
`OV_RESOURCE_ID` 时，这些请求还会通过 `X-OpenViking-Resource-Id` 发送知识库 ID；
环境变量为空时省略该头。
重定向后的请求也会携带资源 ID。结果 ZIP 下载不携带这两个头。

内置文件配置源通过 AGFS 持久化 Account 配置，开启 `encryption.enabled=true`
时沿用现有文件加密；该开关默认关闭。本次改动不会加密宿主机上的 `ov.conf`，
也不改变自定义配置源的加密行为。

### rerank

用于搜索结果精排的 Rerank 模型。支持 VikingDB（火山引擎）、Cohere、OpenAI
兼容接口、LiteLLM 和 Jev。

**火山引擎 (VikingDB):**

```json
{
  "rerank": {
    "provider": "vikingdb",
    "ak": "your-access-key",
    "sk": "your-secret-key",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028"
  }
}
```

**OpenAI 兼容提供方 (如 DashScope):**

```json
{
  "rerank": {
    "provider": "openai",
    "api_key": "your-api-key",
    "api_base": "https://dashscope.aliyuncs.com/compatible-api/v1/reranks",
    "model": "qwen3-rerank",
    "timeout": 120,
    "max_input_tokens": 2048,
    "threshold": 0.1
  }
}
```

**参数**

| 参数 | 类型 | 说明 |
|------|------|------|
| `provider` | str | `"vikingdb"`、`"cohere"`、`"openai"`、`"litellm"` 或 `"jev"`。省略时基于字段自动识别。 |
| `ak` | str | VikingDB Access Key（仅 `vikingdb` 提供方使用） |
| `sk` | str | VikingDB Secret Key（仅 `vikingdb` 提供方使用） |
| `model_name` | str | 模型名称（仅 `vikingdb` 提供方使用，默认：`doubao-seed-rerank`） |
| `api_key` | str | API Key（用于 `openai`、`cohere` 或 `jev` 提供方） |
| `api_base` | str | 接口基础地址（用于 `openai` 或 `jev`；Jev 默认为 `https://api.typesafe.ai`，缺少 `/v1/systemone` 时自动追加；Vercel 使用 `https://ai-gateway.vercel.sh/typesafe/v1/systemone`） |
| `api_url` | str 或 `null` | 仅用于 Jev：完整请求地址，原样使用并优先于 `api_base`；未配置或 `null` 时保留 `api_base` 行为 |
| `model` | str | 模型名称（用于 OpenAI 兼容、LiteLLM 或 `jev` 提供方） |
| `mode` | `"noul"`、`"choice"` 或 `null` | Jev Rerank 模式；省略或 `null` 时使用 `"noul"` |
| `candidates_visible` | bool | 仅用于 Jev Noul；默认 `false`，每个候选隔离到自己的问题中。显式 `true` 可共享候选上下文；Choice 忽略此选项。 |
| `timeout` | float | HTTP Rerank provider（包括 Jev）的请求超时时间，单位为秒。默认：`30.0` |
| `max_input_tokens` | int | 每个 query-document 对发送给 reranker 的最大估算原始文本 token 数；超长输入会保留开头和结尾。`0` 表示不截断。默认：`0` |
| `log_payloads` | bool | 仅用于 Jev：在 `log.level=DEBUG` 时记录安全的请求和响应摘要；不记录 query、文档和响应正文。默认：`false` |
| `threshold` | float | Rerank 分数阈值，范围为 `0.0` 到 `1.0`。Rerank 后低于此值的结果会被过滤；它不过滤向量分数（未使用 Rerank 或 Rerank 失败时），请求中的 `score_threshold` 优先。默认：`0.1` |
| `extra_headers` | object | 自定义 HTTP 请求头（OpenAI 兼容 provider 可用，可选） |

**支持的提供方:**
- `vikingdb`: 火山引擎 VikingDB Rerank API (使用 AK/SK)
- `cohere`: Cohere Rerank API
- `openai`: OpenAI 兼容的 Rerank 接口
- `litellm`: LiteLLM Rerank 接口
- `jev`: Jev (TypeSafe System One) 结构化判定接口（端点与模式说明见[服务端配置](../configuration/01-server.md#rerank)）

如果未配置 Rerank，搜索仅使用向量相似度。

### retrieval

会话意图分析和上下文组装的超时配置。

```json
{
  "retrieval": {
    "enable_intent": true,
    "apply_rerank_to_context": false,
    "recall_intent_timeout_s": 5.0,
    "recall_rewrite_timeout_s": 30.0
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `enable_intent` | bool | `search()` 收到 `session_id` 时是否执行意图分析和查询规划。 | `true` |
| `apply_rerank_to_context` | bool | 是否用已配置的 [`rerank`](#rerank) 模型重排 `mode="context"` 的候选：每个请求用原始查询及其扩展查询统一重排一次，在配额和 token 预算之前执行。需要可用的 `rerank` 配置；图像查询保持向量分数。 | `false` |

普通 `search()` 的会话意图分析和 `mode="context"` 的查询扩展共用 `recall_intent_timeout_s`；上下文 digest 重写使用独立的超时配置：

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `recall_intent_timeout_s` | float | 会话意图分析和上下文查询扩展的超时；超时或失败后回退为用户原查询 | `5.0` |
| `recall_rewrite_timeout_s` | float | digest 重写的超时；超时后 `digest` 为空并照常返回 `rendered` | `30.0` |

查询扩展需要传入有内容的 `session_id` 并启用意图分析，重写需要传入 `rewrite`。这些模型调用受各自超时限制；失败后回退到未扩展的查询或未重写的结果。

### grep

Grep 引擎配置，用于内容模式搜索。这些设置为服务端配置，不支持请求级别覆盖。

```json
{
  "grep": {
    "engine": "auto",
    "switch_to_remote_threshold": 10000
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `engine` | str | `"fs"` 使用文件系统搜索；`"auto"` 在范围内记录数达到阈值且全文检索可用时使用全文候选；`"fulltext"` 跳过数量判断，优先尝试可用的全文检索。`"auto"` 和 `"fulltext"` 在全文能力不可用或召回失败时回退文件系统搜索。 | `"auto"` |
| `switch_to_remote_threshold` | int | `"auto"` 模式的记录数阈值，统计当前账户、搜索 URI 及其子树范围内的记录，不限定 L2。计数大于等于阈值时选择可用的全文检索。设为 `0` 跳过计数，必须 ≥ 0；在 `"fs"` 和 `"fulltext"` 模式下不生效。 | `10000` |

希望小范围搜索也尝试全文检索时，可以配置：

```json
{"grep": {"engine": "fulltext"}}
```

Session 搜索、需要内容投影或受委托数据访问范围约束的请求仍走文件系统。全文检索只提供候选文件，grep 最终仍对文件原文执行正则匹配。

自定义 `CollectionAdapter` 可以通过 `supports_fulltext_grep = True` 启用此路径。需要在写入时存储 `content` 的 Adapter 可以设置 `USE_CONTENT_FIELD = True`；内容存储与全文读取能力相互独立。可选的 `fulltext_available()` 钩子返回 `True` 或 `False` 表示实际服务是否就绪；默认返回 `None`，沿用现有集合元数据检查和缓存。`fulltext_candidate_limit` 限制当前账户 Adapter 的候选召回数量，默认值为 `100000`；候选数达到实际预算时，grep 结果会包含 `candidate_limit_reached`。已有的 `prepare_content_for_write()` 钩子在写入向量库边界准备内容，grep 仍对文件原文匹配。

对于 VikingDB / Volcengine FullText grep，OpenViking 会写入 `content` text 字段用于 BM25 召回。源上下文中保留完整内容，仅在最终写入向量库 adapter payload 时将该字段截断到 **1 MB**，以满足后端 payload 限制。SQL 后端（`opengauss`、`pgvector`）也存储 `content`，其中 pgvector 的 grep 使用文件系统回退；`local`、`cuvs`、`http` 不写入该字段。

### glob

Glob 引擎配置，用于路径模式匹配。这些设置为服务端配置，不支持请求级别覆盖。

```json
{
  "glob": {
    "engine": "fs",
    "switch_to_remote_threshold": 100
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `engine` | str | 路径匹配引擎模式：`"auto"` 按当前账户向量库的 `storage.vectordb.enable_path_glob` 配置及后端默认能力选择远程路径；当 `uri` 字段存在且搜索范围记录数达到阈值时，使用远程 `path_glob` 后处理。不可用或失败时回退到本地文件系统搜索。`"fs"` 强制仅使用本地文件系统搜索。 | `"fs"` |
| `switch_to_remote_threshold` | int | `auto` 模式切换到远程 `path_glob` 的记录数阈值。当搜索范围内记录数达到此阈值时使用远程路径匹配。设为 `0` 表示始终使用远程路径匹配。必须 ≥ 0。 | `100` |

`storage.vectordb.enable_path_glob` 可设为 `true`（启用远程支持）或 `false`（禁用）。
未配置或设为 `null` 时沿用后端默认能力：VikingDB、Volcengine 默认支持，其余内置后端默认不支持。
自定义 adapter 也可声明默认能力。此配置不改变 `glob.engine="fs"` 的行为，也不跳过阈值或失败回退。

### storage

用于存储上下文数据 ，包括文件存储（RAGFS）和向量库存储（VectorDB）。

#### 根级配置

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `workspace` | str | 本地数据存储路径（主要配置） | "./data" |
| `skip_process_lock` | bool | 是否跳过本地向量后端（`local`、`cuvs`）对 `storage.workspace` 的 `.openviking.lock` 独占文件锁。其他后端不会获取此锁。跳过检查不代表本地向量存储支持多进程共享。 | `false` |
| `agfs` | object | RAGFS（Rust 实现的 AGFS）配置 | {} |
| `vectordb` | object | 向量库存储配置 | {} |
| `task_store` | object | 持久化 Task/Work 后端配置 | `{"provider":"file"}` |
| `watch_store` | object | Watch 存储：`file`（单进程）、`sqlite`（同机）或 `mysql` / `postgres`（多节点共享） | `{"provider":"file"}` |
| `compile_store` | object | Compile 配置和运行历史的存储后端 | `{"provider":"file"}` |


```json
{
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "local",
      "timeout": 10
    },
    "vectordb": {
      "backend": "local"
    }
  }
}
```

#### task_store

Task 记录默认使用本地 FileStore。需要多个 OpenViking 进程共享
Task/Work 状态时，先在 MySQL 中执行
`openviking/service/sql/task_store_init.sql`，再按顺序执行
`openviking/service/sql/changes/` 下适用于 MySQL 的变更脚本，配置稳定的顶层
`service_name` 后选择关系型后端：

```json
{
  "service_name": "production",
  "storage": {
    "task_store": {
      "provider": "mysql",
      "params": {
        "user": "openviking",
        "password": "change-me",
        "database": "openviking",
        "host": "127.0.0.1",
        "port": 3306,
        "table": "ov_tasks"
      }
    }
  }
}
```

`params.table` 是表前缀，必须以 ASCII 字母开头，只能包含 ASCII 字母、数字和
下划线，最多 38 个字符，确保派生的表名、索引名和约束名不超过 MySQL 的 64 字符上限。
使用自定义前缀时，需要在建表 SQL 中统一替换 `ov_tasks`。

MySQL 后端需要安装 `openviking[mysql]` extra。Task mutation、Task
最终化和 execution event 更新在同一个数据库事务中提交。`task_id`
在同一个 `service_name` 分区内唯一；顶层 `service_name` 会写入每条
Task/Work/Event 记录，用于隔离共用同一套表的多个 OpenViking 部署。
`account_id` 和 `user_id` 用于鉴权和查询范围。新库需要先执行 init SQL，
再按顺序执行变更脚本；升级使用旧 TaskStore 表的库前，先执行
`openviking/service/sql/changes/0001_task_store_service_name.sql`。同一部署
不要同时让 FileStore 和 MySQL 表作为写入端。

也可以使用 PostgreSQL：设置 `"provider": "postgres"`，安装
`openviking[postgres]`，并在启动服务前通过 `psql` 执行
`openviking/service/sql/task_store_postgres_init.sql`。该脚本已包含
`service_name`，不要对 PostgreSQL 执行 MySQL 的变更脚本。
此后端不依赖 Redis，也不需要 pgvector 扩展：

```json
{
  "service_name": "production",
  "storage": {
    "task_store": {
      "provider": "postgres",
      "params": {
        "user": "openviking",
        "password": "change-me",
        "database": "openviking",
        "host": "127.0.0.1",
        "port": 5432,
        "table": "ov_tasks",
        "sslmode": "prefer"
      }
    }
  }
}
```

PostgreSQL 必填 `user` 和 `database`；数据库认证方式允许时可省略 `password`。
默认值为 `host=127.0.0.1`、`port=5432`、`maxsize=10`、
`connect_timeout=10`、`sslmode=prefer`。`sslmode` 支持 libpq 的
`disable`、`allow`、`prefer`、`require`、`verify-ca`、`verify-full`；
按需配置 `sslrootcert`、`sslcert` 和 `sslkey`。
需要验证 TLS 时，使用 `verify-full` 并配置服务器主机名和可信 CA。
运行时数据库角色需要三张表的 SELECT/INSERT/UPDATE/DELETE 权限。

PostgreSQL 表前缀沿用相同字符规则，但最多 37 个字符，以符合其
63 字节标识符限制。自定义前缀含大写字母时，建表 SQL 中的标识符需要加双引号。
Task/Work/Event 更新使用 READ COMMITTED 事务，先锁 Task 行，再修改 Work 状态。
持久化恢复、事件历史、活跃任务去重、服务与用户隔离语义与 MySQL 一致。
共享任务的进程应使用稳定且相同的 `service_name`。切换 provider 不会自动迁移
已有任务；生产部署切换前需安排数据迁移。

Task 表结构变更通过 `openviking/service/sql/changes/` 下的独立文件维护，
已发布的 init 文件保持不变。运维根据后端和当前表结构选择增量脚本，在升级前执行。
自定义表名前缀需替换脚本中的 `ov_tasks`。SQLite 在启动时自动建表。

#### Compile store

在 `ov.conf` 中设置 `storage.compile_store`。这项配置只影响已保存的 Compile
配置和运行历史；Task/Work 存储独立配置。

File 后端沿用原有配置和 Run 路径。命名执行的快照和结果保存在选定的
Compile 存储中，一次性执行在 Task 中保留私有恢复检查点。
切换 provider 不会自动迁移已有配置或运行记录。
删除用户或账号时，所有 provider 都会清理对应身份的 Compile 配置和运行历史。

| `provider` | 部署方式 |
|------------|----------|
| `file`（默认） | 无需额外配置。 |
| `mysql` | 安装 `openviking[mysql]`，启动前执行 `openviking/service/sql/compile_store_init.sql`。MySQL 5.7.44 使用 InnoDB，需配置 16 KiB 页、`DYNAMIC` 行格式并启用大索引前缀。 |
| `postgres` | 安装 `openviking[postgres]`，启动前执行 `openviking/service/sql/compile_store_postgres_init.sql`。 |
| `sqlite` | 安装 `openviking[sqlite]`，服务启动时自动建表。可通过 `params.path` 指定本地数据库路径，默认是 `<workspace>/compile_store/compile.db`。 |

MySQL 和 PostgreSQL 按需配置 `params.host`、`params.port`、`params.user`、
`params.password` 和 `params.database`，默认端口分别为 `3306` 和 `5432`。
`params.table` 设置表前缀（默认 `ov_compile`），建表时使用相同前缀。前缀须以
ASCII 字母开头，只含 ASCII 字母、数字或下划线；MySQL 最多 51 个字符，
PostgreSQL 最多 47 个字符。共享 Compile 数据的实例须使用相同的数据库、表前缀和 `service_name`。

切换后端不会自动迁移已有配置或历史。已有部署切换前应先停止 Compile 写入并迁移数据。
初始化脚本和 SQLite 自动建表均不会升级已有 SQL 表。

旧版本创建的 MySQL 或 PostgreSQL 库，在启动新版本的 OpenViking 之前，需按编号顺序
执行 `openviking/service/sql/changes/` 下该库尚未执行过的 Compile 脚本。文件名以
`_postgres.sql` 结尾的脚本用于 PostgreSQL，其余 Compile 脚本用于 MySQL。

#### watch_store

需要本地持久化 Watch 元数据时，安装 `openviking[sqlite]` 并选择 `sqlite`。
数据库和表会自动创建，默认路径为
`{storage.workspace}/_system/watch/watch.db`。可通过 `params.path` 指定本地磁盘上的
绝对路径；`params.table` 默认为 `ov_watch_tasks`，
`params.busy_timeout_ms` 默认为 `5000`，必须为正整数。
SQLite 在读取事务状态前获取写锁。事务（包括读取）串行执行，
适用于 Watch 流量较低的本地部署。同一主机的多个进程可以共享数据库及
`service_name`，不同 service name 的数据互相隔离。数据库不能放在 NFS/EFS 上，
也不能跨主机共享。选择 SQLite 不会更改 Task store 或 PathLock 后端；
多进程运行调度器时仍需单独配置共享协调和目标锁。SQLite 不会自动启用 Redis 协调。

```json
{
  "storage": {
    "watch_store": {
      "provider": "sqlite",
      "params": {
        "credential_encryption_key": "base64-encoded-32-byte-key"
      }
    }
  }
}
```

与 MySQL 一样，SQLite 必须配置 `params.credential_encryption_key`（base64 编码的
32 字节密钥），以 AES-GCM 加密私有 `auth_state` 和 `connector_states`。
重启时须保留密钥，共享数据的进程须使用相同密钥。运行占用、Task 关联、
已删除但仍运行的 Watch 和 checkpoint 版本均在重启后保留，沿用缺失 Task 的宽限期。
已有 file provider 的 Watch 不会自动导入。

默认的 `file` provider 与旧版本一样，把 Watch 任务保存在内部控制文件
`viking://resources/.watch_tasks.json` 中，只供单个 OpenViking 进程使用。任务启动时
一次性加载到内存；开始运行和关联 Task 只更新内存，创建、配置、checkpoint、
结果、删除及目标变化时写完整任务快照，内容相同的 patch 不落盘。即使其它 Watch
发生变化，也不会保存运行占用；重启后与旧版本一样，按保存的计划重新调度过期 Watch。
快照及其 tmp/backup 文件均为内部控制状态。当 Watch
元数据本身需要共享存储时使用 `mysql`：安装 `openviking[mysql]`，并执行
`openviking/service/sql/001_watch_tasks.sql`。MySQL 的 `params` 与 `task_store`
使用相同的连接字段；`params.table` 默认为 `ov_watch_tasks`。必须配置
`params.credential_encryption_key`：一个 base64 编码的 32 字节密钥，用于以 AES-GCM
加密存储每个 Watch 的私有 `auth_state`（数据源 token）和 `connector_states`，密文与
task ID 绑定。所有节点必须使用同一密钥，更换密钥会导致已有 Watch 凭证无法解密。
`file` 模式下这些状态仍由 VikingFS 文件加密保护。

候选查询按剩余并发容量分批读取 Watch ID、归属和目标 URI。Manager 的 `due()` 在
目标 PathLock 内调用 `begin_run()`，在同一事务中读取一次当前 Watch 并占用，
提交时直接使用快照，不再读取 Watch。占用后的参数修改从下一轮生效。
`running()` 只读取归属和运行 ID、开始时间、Connector 标记、
instruction 及数据库时间，不搬运或解密鉴权、Connector 状态和 checkpoint。

MySQL 和 PostgreSQL 持久化占用、真实 Task 关联和终态结算，本轮 checkpoint 版本与之前一样
保存在 payload 中，结算不会用旧 checkpoint 覆盖新配置。缺失 Task
沿用现有宽限期及重试语义，创建 Task 后、关联 Watch 前崩溃的窗口仍可能造成重复导入。

MySQL Watch 列表分页使用建表脚本中的 `list` 和 `list_all` 索引。若此前已创建 MySQL Watch 表，
需执行一次索引更新；自定义表名时同步替换表名及索引名：

```sql
ALTER TABLE ov_watch_tasks
  DROP INDEX ix_ov_watch_tasks_list,
  ADD INDEX ix_ov_watch_tasks_list
    (service_name(128), account_id(128), user_id(128), deleted, created_at, task_id),
  ADD INDEX ix_ov_watch_tasks_list_all
    (service_name, deleted, created_at, task_id);
```

```json
{
  "storage": {
    "watch_store": {
      "provider": "mysql",
      "params": {
        "user": "openviking",
        "password": "change-me",
        "database": "openviking",
        "host": "127.0.0.1",
        "port": 3306,
        "table": "ov_watch_tasks",
        "credential_encryption_key": "base64-encoded-32-byte-key"
      }
    }
  }
}
```

使用 PostgreSQL 时，安装 `openviking[postgres]` 并执行
`openviking/service/sql/001_watch_tasks_postgres.sql`（PostgreSQL 14+）。
初始化会检查必需列的类型、可空性、排序规则和复合主键，在缺表、缺列或表结构不匹配时
给出建表/迁移提示，并在索引缺失、无效或定义不匹配时发出警告，
不会自动创建或迁移表及索引；自定义 `params.table` 时同步替换脚本中的表名和索引名。

已有 PostgreSQL Watch 表若缺少账号/用户分页索引，需要由管理员执行以下迁移（不能放在事务中）：

```sql
CREATE INDEX CONCURRENTLY ix_ov_watch_tasks_list
    ON ov_watch_tasks (service_name, md5(account_id), md5(user_id), deleted, created_at, task_id);
```

请使用配置中的表名和对应索引名。哈希用于限制 B-tree 索引键宽度；查询仍保留完整账号/用户等值校验，
并按 `(created_at, task_id)` 扫描游标范围。分页继续返回精确的 `total`。

```json
{
  "storage": {
    "watch_store": {
      "provider": "postgres",
      "params": {
        "user": "openviking",
        "password": "change-me",
        "database": "openviking",
        "host": "127.0.0.1",
        "port": 5432,
        "maxsize": 10,
        "connect_timeout": 10,
        "sslmode": "verify-full",
        "sslrootcert": "/etc/openviking/postgres-ca.pem",
        "table": "ov_watch_tasks",
        "credential_encryption_key": "base64-encoded-32-byte-key"
      }
    }
  }
}
```

PostgreSQL 必须配置 `user`、`database`，以及所有节点一致的 32 字节
`credential_encryption_key`。数据库鉴权允许时可以省略 `password`。
连接默认值为 host `127.0.0.1`、端口 `5432`、连接池大小 `10`、连接超时 `10` 秒、
`sslmode=prefer`。TLS 参数为 `sslmode`、`sslrootcert`、`sslcert`、`sslkey`；
需要验证 TLS 时使用 `verify-full` 并指定 CA。应用角色需要已有表的
SELECT/INSERT/UPDATE/DELETE 权限，以及 schema 的 USAGE 权限。
可以执行一次
`python -c "import base64,secrets; print(base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())"`
生成密钥，再通过部署的密钥配置注入。

事务采用 READ COMMITTED；调度使用 PostgreSQL 的语句级稳定时钟 `statement_timestamp()`，
同一语句内各行及表达式共享时间值，且该时钟可作为索引范围条件。URI 精确匹配和路径范围使用
`"C"` 排序规则；前缀索引只覆盖前 128 个字符，实际匹配始终检查完整 URI 和 `/` 边界。
更长前缀仍正确过滤，但不使用该前缀范围优化。非 root 分页使用 `list` 索引，
通过账号/用户哈希等值条件及 `(created_at, task_id)` 游标范围扫描，并保留完整账号/用户校验。
root 的全局分页使用 `list_all` 索引。公开列表在 SQL 层排除鉴权、Connector 状态和大型 checkpoint。
File、MySQL 和 PostgreSQL 使用相同的鉴权、运行结算与 checkpoint 版本规则。

此配置只切换 Watch 元数据，不切换 Task/Work、Account、PathLock、调度选主、文件或向量存储。
PostgreSQL Watch 存储不依赖 Redis 或 pgvector；多节点部署仍需配置可共享的 Task/Work 状态、
文件/索引后端和适合该部署的协调机制。切换 provider 不会迁移已有 Watch；
同一部署不要同时使用不同 provider 作为写入端。

所有节点都提供 Watch API。`enable_watch_scheduler=true` 的节点可以运行后台 Watch
调度器，通过 [AGFS coordination](#coordination-配置) 选主。
leader 每 15 秒拉取到期 Watch 并结算已结束的运行。File、MySQL 和 PostgreSQL 共用 Runtime
的轮询与有限并发派发流程。后台派发在 leader 内存中维护
未结束的 Watch 运行和提交中的协程占用（默认上限 4）。接管时通过已有运行扫描
恢复占用（File 为本进程状态，MySQL/PostgreSQL 为持久化行），后续派发不额外查询占用。
手动触发和首次导入独立受理，扫描发现后计入
后台占用。File 目标移动没有 1000 条 Watch 上限，MySQL 和 PostgreSQL 仍保留该事务限制。
一次运行就是
对应的 ingestion Task：运行占用目标期间，Watch 行记录该 Task ID，且只有在持有
目标 Tree PathLock 时才能开始运行。提交在创建 Task 前停止（服务停机、身份删除、
失败）时立即结算；Task 超过 1 小时仍不存在时，阻止后续提交并按 error 结算。
运行超过 3 小时会请求取消；若 Task 仍非终态，则通过 TaskTracker 记录超时错误。
Connector 导入没有本地 Work，其 Task 会成为 failed，再结算 Watch 并释放占用。
仍有未结束本地 Work 的 Task 保持占用，直到 Work 结算。已有终态保持不变。
该超时表示结束本轮本地跟踪，不保证远端执行已经停止。

对与被占用 Watch 目标重叠的路径执行 `mv`、`cp`、`rm`、`mkdir` 时，最多等待
10 秒，之后返回可重试的 busy 错误。

#### agfs (RAGFS)

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `backend` | str | `"local"`、`"local_to_nas"`、`"s3"` 或 `"memory"`。`"local_to_nas"` 挂载与 `"local"` 相同的本地目录，并为 grep 额外启用并行目录遍历——适用于单文件 I/O 延迟占主导的本地挂载 NAS 卷 | `"local"` |
| `timeout` | float | 请求超时时间（秒） | `10.0` |
| `backups` | object | 多写存储配置。配置后顶层 `backend` 作为 primary，`backups.items[]` 作为 backup | `null` |
| `coordination` | object | Watch 选主和语义任务 revision | `{"provider":"memory"}` |
| `queuefs` | object | QueueFS 配置。控制 `/queue` 的命名空间模式、后端和运行时参数 | `{ "mode": "shared", "backend": "sqlite", "recover_stale_sec": 0, "busy_timeout_ms": 5000 }` |
| `queue_db_path` | str（可选）| 旧版兼容字段，用于覆盖 QueueFS 的 sqlite 数据库文件路径。已被 `storage.agfs.queuefs.db_path` 取代。未设置时默认为 `{storage.workspace}/_system/queue/queue.db`。适用于 workspace 卷不支持 sqlite 的场景（例如某些网络文件系统） | `null` |
| `s3` | object | S3 后端配置（`backend=s3` 时使用） | - |


**配置示例**

RAGFS 默认使用 Rust binding 模式，通过 Rust 实现直接访问文件系统。

> [!WARNING]
> `storage.agfs` 已不再支持 AGFS HTTP client 模式，也无需再配置旧的 HTTP client 入口。当前 AGFS / RAGFS 文件系统访问仅通过 Rust binding（`RAGFSBindingClient`）在进程内完成。这不影响 OpenViking server 的 HTTP API、`ov` CLI，或 `AsyncHTTPClient` / `SyncHTTPClient` 访问 OpenViking 服务端的能力。

##### Coordination 配置

`storage.agfs.coordination` 管理 Watch 选主及用于跳过过时语义任务的 revision。
参与协调的节点须共享同一后端和顶层 `service_name`。

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `provider` | str | `memory`：进程内；`sqlite`：同机；`cache`：复用顶层共享 CacheRuntime | `"memory"` |
| `sqlite_path` | str / null | 使用 `sqlite` 时必填：本地磁盘上共享数据库的绝对路径，不能位于 EFS/NFS | `null` |
| `operation_timeout_ms` | int | 单次 cache 协调操作的截止时间（毫秒），仅用于 cache，必须为正数 | `5000` |

`watch_leader_provider: auto` 已移除。使用 MySQL、PostgreSQL 或 HTTP 存储且开启 Watch
调度时，请显式设置 `storage.agfs.coordination.provider`：多节点用 `cache`，单进程用
`memory`。旧字段的显式值 `local` 和 `cache` 暂时兼容，分别映射为 `memory` 和 `cache`。

##### 主备存储配置

`storage.agfs.backups` 启用异步 V2 多写。顶层 backend 始终是唯一直接读取来源。

```json
{
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "local",
      "backups": {
        "initial_partitions": 16,
        "checkpoint_interval_secs": 86400,
        "reconcile_existing_data": false,
        "provider": "filesystem",
        "items": [
          {
            "name": "local-backup",
            "backend": "local",
            "params": {
              "workspace": "./data/backup"
            }
          }
        ]
      }
    }
  }
}
```

`backups` 常用字段：

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `initial_partitions` | int | account 首次初始化的 metadata partition 数；修改不影响已有 account | `16` |
| `checkpoint_interval_secs` | int | Checkpoint 扫描间隔，最小值为 `60` | `86400` |
| `reconcile_existing_data` | bool | 首次启用多写时，扫描 primary 已存在文件并写入 V2 metadata。仅在 backup 已对齐或明确跳过历史回填时保持 `false`。 | `false` |
| `provider` | str | Metadata provider：`filesystem` 或复用顶层 CacheRuntime 的 `cache` | `"filesystem"` |
| `items` | array | backup 列表，包含 `name`、`backend`、`params` 和可选 `encryption` | `[]` |

Python 配置层仍接受旧 sync、retry、operations、excludes 和 redirects
字段，输出 warning 后会在调用 Rust 前删除，字段不生效。

更多配置示例见 [主备存储指南](./13-multi-write-storage.md)。

##### 全局 Cache Provider、CacheFS 与 PathLock 配置

顶层 `service_name` 表示当前 OpenViking 部署名。CacheFS、`backend=cache`
的 QueueFS，以及使用 cache 的 PathLock、coordination 和多写 metadata 都会从它生成
Redis 命名空间。

全局 `cache` 与 `storage` 并列，保存命名的 Provider 条目：

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `instances` | object | 命名 Runtime Provider，必须包含 `default` | 必填 |
| `instances.<name>.provider` | str | 一个命名 Runtime 的 Provider；本期支持 `redis` 和 `dynamic` | 必填 |
| `instances.<name>.params` | object | Provider 自有参数；Provider 为 `redis` 时解析为 Redis 连接参数 | `{}` |

`storage.agfs.cachefs` 只控制 CacheFS 业务行为：

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `backend` | str | `local` 完全沿用原文件系统；`cache` 启用 CacheFS wrapper | `local` |
| `instance` | str | `backend=cache` 时选择的 Runtime | `"default"` |
| `shared_redis_ttl_seconds` | int | 统一覆盖查询 bucket 的 TTL；`0` 表示沿用 Provider 默认 TTL。仅当 CacheFS 与 QueueFS、cache PathLock 或 expiry 调度共用同一个 Redis 服务时生效 | `0` |

`storage.agfs.pathlock` 选择 PathLock 存储 Provider：

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `provider` | str | `filesystem`、`memory`、`sqlite`、`postgres` 或 `cache`；`postgres` 直连 PostgreSQL，`cache` 复用 Redis CacheRuntime | `filesystem` |
| `instance` | str | `provider=cache` 时选择的 Runtime，必须使用 Redis | `"default"` |
| `sqlite_path` | str / null | 可显式覆盖本地共享锁数据库的绝对路径。见 [SQLite 配置](../configuration/01-server.md#storage) | 使用 `sqlite` 时为 `{storage.workspace}/_system/pathlock/pathlock.db` |
| `postgres_dsn_env` | str / null | `postgres` 必填；保存 PostgreSQL DSN 的环境变量名。见 [PostgreSQL 配置](../configuration/01-server.md#postgresql-pathlock) | `null` |
| `lock_expire_secs` | float | 未刷新的锁进入 stale 状态前的秒数；不得小于 `1.0` | `30.0` |
| `lock_timeout_secs` | float | 已废弃且忽略；运行时等待超时固定为 `0.0` | `0.0` |

SQLite PathLock 仅适用于同一主机上的进程共享同一个本地磁盘数据库文件。
不能将数据库放在 EFS/NFS/SMB，也不能为每个副本配置独立的容器本地数据库。
workspace 位于 EFS 时，默认 `sqlite_path` 也会落在 EFS。
详见 [SQLite 部署限制](../configuration/01-server.md#storage)。

不使用 Redis 的多进程或多主机 PathLock 协调，可将下面片段合入 `ov.conf`，
并在每个服务和 worker 启动前设置对应环境变量：

```json
{
  "service_name": "production",
  "storage": {
    "agfs": {
      "pathlock": {
        "provider": "postgres",
        "postgres_dsn_env": "OV_POSTGRES_DSN",
        "lock_expire_secs": 30.0
      }
    }
  }
}
```

```sh
export OV_POSTGRES_DSN='host=pg.example.com port=5432 dbname=openviking user=openviking password=YOUR_PASSWORD sslmode=require'
```

所有参与者必须连接同一可写 PostgreSQL 主库，使用相同的顶层 `service_name`
和过期时长。PostgreSQL PathLock 独立于 `cache.instances`，
不会启用 CacheFS，也不会改变 QueueFS、业务文件存储或向量后端的并发限制。
特别是默认 SQLite 队列不适合在 EFS 上跨主机共享。
配置和验证步骤见 [PostgreSQL PathLock 配置](../configuration/01-server.md#postgresql-pathlock)。

多个容器或主机共享 EFS 时，也可使用下面的共享 Redis PathLock 配置。
所有副本必须连接同一个 Redis 部署，并使用相同的顶层 `service_name` 和锁过期配置。
示例同时使用 Redis QueueFS 和 coordination，避免 SQLite 状态落在 EFS。

```json
{
  "service_name": "production",
  "cache": {
    "instances": {
      "default": {
        "provider": "redis",
        "params": {
          "mode": "sentinel",
          "endpoints": [
            "redis://sentinel-1:26379",
            "redis://sentinel-2:26379"
          ],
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
      "cachefs": {
        "backend": "cache",
        "instance": "default"
      },
      "queuefs": {
        "backend": "cache",
        "instance": "default"
      },
      "coordination": {
        "provider": "cache",
        "instance": "default"
      },
      "pathlock": {
        "provider": "cache",
        "instance": "default",
        "lock_expire_secs": 30.0
      }
    }
  }
}
```

标准配置没有全局 `cache.enabled`，也没有各模块自己的 Redis namespace 字段。CacheFS 或 QueueFS 选择 `backend=cache`、PathLock 或 coordination 选择 `provider=cache`、多写选择 `backups.provider=cache`，或 Redis MySQL Account Store 选择 `server.account_store.params.cache.instance` 时，会从 `cache.instances` 初始化 CacheRuntime。Cache PathLock 和 Redis MySQL Account Store 选择的实例必须使用 `redis`，不支持 DynamicProvider。只要这些模块都没有选择 cache Provider，就不连接 CacheRuntime；PathLock 使用 PostgreSQL 时同样如此。
Python 的 `cache_runtime()` 仅能取得由这些消费者创建的 Runtime；
只配置 `cache.instances` 不会建立独立的 Provider 连接。

请把 Provider 参数迁移到 `cache.instances.<name>`，用顶层 `service_name` 生成共享 Redis 名称，业务模块改为 `cachefs.backend="cache"`、`queuefs.backend="cache"` 或 `backups.provider="cache"`；Redis 的 `singleton` 改为 `standalone`，`tls_enabled` 改为使用 `rediss://` endpoint。

##### QueueFS 配置

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `mode` | str | QueueFS 命名空间模式：`"shared"` 使用 `/queue`；`"worker"` 为每个 worker 隔离到 `/queue/worker-<index\|pid>` | `"shared"` |
| `backend` | str | QueueFS 后端：`"memory"`、`"sqlite"`、`"sqlite3"`、`"cache"` 或 `"postgres"` | `"sqlite"` |
| `instance` | str | `backend="cache"` 时选择的 Runtime | `"default"` |
| `db_path` | str（可选） | 当 backend 为 `"sqlite"` 或 `"sqlite3"` 时使用的 QueueFS sqlite 数据库路径 | `null` |
| `recover_stale_sec` | int | 启动时恢复超过该秒数的 `processing` 队列消息；`0` 表示恢复全部 stale processing 消息 | `0` |
| `busy_timeout_ms` | int | QueueFS sqlite 的 busy timeout，单位毫秒 | `5000` |
| `postgres_dsn_env` | str / null | `postgres` 必填：保存 PostgreSQL DSN 的环境变量名 | `null` |
| `postgres_lease_seconds` | int | PostgreSQL 消费者租约时长，范围 `10..=86400` 秒 | `60` |

说明：

- 即使主 AGFS 存储后端是 `local`、`local_to_nas`、`s3` 或 `memory`，QueueFS 默认仍使用 `sqlite`。
- `mode=shared` 会继续使用历史上的全局队列命名空间 `/queue`；`mode=worker` 会为每个 worker 隔离到 `/queue/worker-<index|pid>`。
- `db_path` 仅在 QueueFS backend 为 `sqlite` 或 `sqlite3` 时生效。
- `recover_stale_sec` 和 `busy_timeout_ms` 仅在 QueueFS backend 为 `sqlite` 或 `sqlite3` 时生效。
- `queuefs.backend=cache` 从 `cache.instances` 选择 `queuefs.instance`，并使用顶层 `service_name` 作为 key 前缀。
- `queuefs.backend=postgres` 直连 PostgreSQL，使用顶层 `service_name` 作为命名空间，不需要 Redis。启动前必须初始化表，见 [PostgreSQL QueueFS](15-postgres-queuefs.md)。
- Redis Cluster 模式的 endpoints 是初始节点，且必须配置 `db=0`；slot 路由、`MOVED`/`ASK`、拓扑更新和重连由 Fred RedisProvider 处理。
- Redis Sentinel 模式的 endpoints 是 Sentinel 节点，并且必须配置非空 `master_name`；master 发现和故障切换后的重连由 Fred RedisProvider 处理。
- `username` 和 `password` 用于 Redis 数据节点；`sentinel_username` 和 `sentinel_password` 仅用于 Sentinel 节点。
- Cache backend 使用 `{service_name}:ov:*` key；连接同一 Redis 集群的不同部署必须配置不同的 `service_name`。
- Cache backend 的实例心跳 TTL 为 30 秒，每 10 秒续约一次。同一 QueueFS cache namespace 中只有一个存活实例持有经 token 校验的 30 秒 leader lease，并每 10 秒扫描过期的 `processing` 消息；该实例停止后，其他实例会在 lease 到期后接管。正常关闭会删除 heartbeat，因此恢复可以立即开始。
- 所有 Redis 读命令都发送到主节点，不提供副本读配置。
- `tls_insecure_skip_verify=true` 时 endpoint 必须使用 `rediss://`。
- 如果同时设置了 `storage.agfs.queuefs.db_path` 和旧字段 `storage.agfs.queue_db_path`，以前者为准。
- 如果 QueueFS backend 为 `memory`，则 `db_path` 和旧字段 `queue_db_path` 都会被忽略。

示例：

```json
{
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "local",
      "queuefs": {
        "mode": "shared",
        "backend": "sqlite",
        "db_path": "./data/_system/queue/custom-queue.db"
      }
    }
  }
}
```

```json
{
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "local",
      "queuefs": {
        "mode": "worker",
        "backend": "memory"
      }
    }
  }
}
```

旧字段兼容示例：

```json
{
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "local",
      "queue_db_path": "./data/_system/queue/queue.db"
    }
  }
}
```

##### S3 后端配置

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `bucket` | str | S3 存储桶名称 | null |
| `region` | str | 存储桶所在的 AWS 区域（例如 us-east-1, cn-beijing） | null |
| `access_key` | str | S3 访问密钥 ID | null |
| `secret_key` | str | 与访问密钥 ID 对应的 S3 秘密访问密钥 | null |
| `endpoint` | str | 自定义 S3 端点，对于 MinIO 或 LocalStack 等 S3 兼容服务是必需的。可以填完整 URL（`https://...` 或 `http://...`），也可以只填主机名；只填主机名时会根据 `use_ssl` 自动补 `https://` 或 `http://` | null |
| `prefix` | str | 用于命名空间隔离的可选键前缀 | "" |
| `use_ssl` | bool | 为 S3 连接启用/禁用 SSL（HTTPS）。也用于决定 `endpoint` 仅填主机名时自动补的协议前缀 | true |
| `use_path_style` | bool | true 表示对 MinIO 和某些 S3 兼容服务使用 PathStyle；false 表示对 TOS 和某些 S3 兼容服务使用 VirtualHostStyle | true |
| `auto_detect_content_type` | bool | 上传时根据 object key / 文件名后缀自动推断 MIME 类型，并写入 S3 对象的 `Content-Type` | false |
| `cache_enabled` | bool | 启用原生 S3 目录和 stat 缓存；多个进程共享可写对象且要求即时可见时设为 false | true |
| `directory_marker_mode` | str | 目录 marker 的持久化方式，可选 `none`、`empty`、`nonempty` | `"empty"` |
| `normalize_encoding_chars` | str | 需要在 S3 object key 中转义为 `!HH` 十六进制字节的字符集合；空字符串表示关闭编码 | `"?#%+@"` |

`directory_marker_mode` 用来控制 RAGFS 在 S3 中如何落目录对象：

- `empty` 是默认值。RAGFS 会写入 0 字节目录 marker，并保留空目录语义。
- `nonempty` 会写入非空目录 marker。对于 TOS 这类拒绝 0 字节目录 marker 的 S3 兼容后端，应使用这个模式。
- `none` 会让 RAGFS 采用更接近原生 S3 prefix 的目录语义，不再创建目录 marker 对象。此时空目录不会被持久化，只有目录下至少存在一个子对象后，相关目录才可能被发现。

典型选择：

- 对 MinIO、SeaweedFS 以及大多数 PathStyle 后端，保持默认 `empty` 即可。
- 对 TOS 或其他拒绝 0 字节目录 marker 的 VirtualHostStyle 后端，使用 `nonempty`。
- 如果你想完全使用 prefix 风格行为，并且不需要持久化空目录，可以使用 `none`。

`normalize_encoding_chars` 用来控制 RAGFS 在发起 S3 请求前需要重写哪些字符：

- 默认值是 `"?#%+@"`，所以只会转义 `?`、`#`、`%`、`+`、`@`。
- 被转义的字节会编码成 `!HH`，其中 `HH` 是该字节的大写十六进制值。
- 没有列在 `normalize_encoding_chars` 里的字符，包括中文和其他 Unicode 字符，都会保持原样。
- 设为 `""` 时，会在 object key 中保留原始路径段。

`auto_detect_content_type` 默认关闭，以兼容历史行为。开启后，RAGFS 会根据 object key / 文件名后缀推断 MIME 类型，并写入 S3 对象的 `Content-Type`：

- 探测依据是 object key / 文件名后缀，不做文件内容 sniff。
- key 以 `/` 结尾的目录 marker 不会写 `Content-Type`。
- 无法识别的后缀会回退到 `application/octet-stream`。

示例：

```json
{
  "storage": {
    "agfs": {
      "backend": "s3",
      "s3": {
        "bucket": "my-bucket",
        "endpoint": "s3.amazonaws.com",
        "region": "us-east-1",
        "access_key": "your-ak",
        "secret_key": "your-sk",
        "auto_detect_content_type": true
      }
    }
  }
}
```

<details>
<summary><b>PathStyle S3</b></summary>
支持 PathStyle 模式的 S3 存储， 如 MinIO、SeaweedFS.

```json
{
  "storage": {
    "agfs": {
      "backend": "s3",
      "s3": {
        "bucket": "my-bucket",
        "endpoint": "s3.amazonaws.com",
        "region": "us-east-1",
        "access_key": "your-ak",
        "secret_key": "your-sk",
        "normalize_encoding_chars": "?#%+@"
      }
    }
  }
}
```
</details>


<details>
<summary><b>VirtualHostStyle S3</b></summary>
支持 VirtualHostStyle 模式的 S3 存储， 如 TOS.

```json
{
  "storage": {
    "agfs": {
      "backend": "s3",
      "s3": {
        "bucket": "my-bucket",
        "endpoint": "s3.amazonaws.com",
        "region": "us-east-1",
        "access_key": "your-ak",
        "secret_key": "your-sk",
        "use_path_style": false,
        "directory_marker_mode": "nonempty",
        "normalize_encoding_chars": "?#%+@"
      }
    }
  }
}
```

</details>

#### vectordb

向量库存储的配置

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `backend` | str | VectorDB 后端：`local`（基于文件）、`http`（远程服务）、`volcengine`（云上 VikingDB）、`vikingdb`（私有部署）、`qdrant`（REST）、`cuvs`（本地存储 + GPU dense search）、`opengauss`、`pgvector`（PostgreSQL） | "local" |
| `name` | str | VectorDB 的集合名称 | "context" |
| `url` | str | 'http' 类型的远程服务 URL（例如 `http://localhost:5000`） | null |
| `project_name` | str | 项目名称（别名 project） | "default" |
| `distance_metric` | str | 向量相似度搜索的距离度量（例如 'cosine', 'l2', 'ip'） | "cosine" |
| `dimension` | int | 向量嵌入的维度 | 0 |
| `sparse_weight` | float | 混合向量搜索的稀疏权重，仅在使用混合索引时生效 | 0.0 |
| `volcengine` | object | 'volcengine' 类型的 VikingDB 配置 | - |
| `vikingdb` | object | 'vikingdb' 类型的私有部署配置 | - |
| `qdrant` | object | Qdrant REST 地址、API key、超时、named vector 名称以及可选的 physical data/metadata collection 名称 | - |
| `cuvs` | object | NVIDIA cuVS 配置，也用于在 'local' 下显式开启显存感知自动模式，参见 [cuVS 使用指南](./16-cuvs.md) | - |
| `pgvector` | object | PostgreSQL 连接池和 flat/HNSW 参数，参见 [pgvector 使用指南](./25-pgvector.md) | - |

默认使用本地模式
```
{
  "storage": {
    "vectordb": {
      "backend": "local"
    }
  }
}
```

<details>
<summary><b>volcengine vikingDB</b></summary>
`volcengine` 后端可连接两种托管 VikingDB 服务，两者使用相同的后端类型和配置字段。

- **火山引擎 VikingDB**（中国大陆服务）
- **BytePlus VikingDB**（全球服务）。请将 `console_host` 和 `data_host` 设置为 BytePlus 主机名，配置示例见 [BytePlus VikingDB 配置指南](28-byteplus-vikingdb.md)。

**火山引擎 VikingDB（中国大陆服务）**

```json
{
  "storage": {
    "vectordb": {
      "name": "context",
      "backend": "volcengine",
      "project": "default",
      "volcengine": {
        "region": "cn-beijing",
        "ak": "your-access-key",
        "sk": "your-secret-key"
      }
    }
  }
}
```
</details>

##### ACL schema

ACL 只维护在 context collection。除 `acl_mode: string`（`none`、`inherit` 或 `restricted`）外，需要以下 `list<string>` 标量索引字段：

```text
acl_direct_grants
acl_inherited_grants
```

每项授权使用 `{mask}:{principal}` 格式，其中 `1` 表示 `read`、`3` 表示 `write`、`7` 表示 `manage`。空 grants 存储为 `["none"]`，这也是两个字段的默认值；该标记不改变 `acl_mode`。

本地、cuVS 和 Qdrant backend 会在启动时为存量 collection 增加字段并重建或更新标量索引。旧记录不做全量回填；缺失 ACL 字段按 `acl_mode=none` 和空权限读取。

其他远端 backend（包括火山向量库）的存量 collection 需要由部署方预先添加这些字段和 scalar index，OpenViking 只校验 schema。`volcengine` API key 数据面模式还要求 context collection 和配置的 index 已存在。权限模型详见 [资源访问控制（ACL）](../concepts/15-acl.md)。

<details>
<summary><b>openGauss</b></summary>

需要 openGauss 服务端支持原生 `vector` 类型，并使用允许远程连接的数据库用户。
可通过 `pip install "openviking[opengauss]"` 安装可选驱动。
官方容器中的初始 `omm` 用户可能限制远程登录，必要时请为 OpenViking 创建普通数据库用户。

```json
{
  "storage": {
    "vectordb": {
      "name": "context",
      "backend": "opengauss",
      "project": "default",
      "distance_metric": "cosine",
      "dimension": 1024,
      "opengauss": {
        "host": "127.0.0.1",
        "port": 5432,
        "user": "openviking",
        "password": "your-password",
        "db_name": "postgres",
        "schema": "public",
        "mode": "standalone"
      }
    }
  }
}
```

分布式 openGauss 部署可将 `mode` 设为 `"distributed"`；OpenViking 会尝试把元数据表标记为 reference table，并按 `id` 分布集合表。
</details>

<details>
<summary><b>Qdrant REST</b></summary>

支持的版本范围是所有 Qdrant server 节点 >=1.16。Runtime 在取得新 sparse owner 前
检查 endpoint 版本，maintenance tools 在 preflight 前检查。Dense-only 和既有
term 的读取不会检查版本，读取成功不代表支持旧版本。
OpenViking 使用 Python 标准库 REST transport，不需要新增 `qdrant-client`
依赖。`sparse_weight=0` 表示 dense-only；设置为 `(0, 1]` 内的值会启用
named sparse vector 和客户端 weighted RRF hybrid search：

```json
{
  "storage": {
    "vectordb": {
      "backend": "qdrant",
      "url": "http://127.0.0.1:6333",
      "project": "default",
      "name": "context",
      "dimension": 1536,
      "sparse_weight": 0.5,
      "qdrant": {
        "api_key": "optional-key",
        "timeout_seconds": 10,
        "dense_vector_name": "vector",
        "sparse_vector_name": "sparse_vector",
        "data_collection_name": "default__context__generation",
        "metadata_collection_name": "default__context__generation__openviking_meta"
      }
    }
  }
}
```

OpenViking 会在确定性的 sidecar collection 中保存 metadata marker 和 sparse
term dictionary。没有 marker 的既有 Qdrant collection 会 fail closed，不会被
隐式接管。URI scope metadata、account 隔离和多 tag 过滤会保留；`Contains`
及服务端 content grep 不支持，因此 grep 继续使用 filesystem fallback
（`USE_CONTENT_FIELD=False`）。

显式指定 physical collection names 时，marker 必须包含匹配的
`logical_collection`。旧版普通 current-format marker 没有该字段时，
仍可使用默认派生的 physical names 读取。

新 sparse term 使用原生 `update_filter` 实现 insert-only，取得每个 index 唯一的 owner，并在写入
vector 前读回验证。旧的 term-keyed dictionary 只读保留，不覆写。升级时必须
停止所有旧版 application writers；不支持旧／新版混合写入。可选的
[dictionary owner seeding](https://github.com/n0rmanc/OpenViking/blob/main/scripts/maintenance/README.md#upgrade-an-existing-current-format-sparse-dictionary)
会保留旧 rows，不删除或重新 embedding 数据。

PR `#3872` 之前建立的 collection 不能由当前 adapter 直接接管。切换配置到
当前 target collection 前，请先执行
[pre-`#3872` migration runbook](https://github.com/n0rmanc/OpenViking/blob/main/scripts/maintenance/README.md#migrate-a-pre-3872-collection)，或
重新导入数据。请在回滚窗口内保留 source collection 和旧 metadata sidecar。

在线迁移时，`data_collection_name` 和 `metadata_collection_name` 是不可变的
physical target 名称，不是 alias。Runtime rollout 必须匹配 marker 的 logical
collection、target pair 和 vector/sparse policy。Controller 单独验证
`migration_id` 及代码定义的 `migrator_version`，两者都不是 runtime 配置项。
`timeout_seconds` 固定在 controller plan 中，不存入 marker。操作阶段为：

```text
preflight -> prepare -> backfill -> reconcile -> verify
```

online copy 不会冻结整个长 copy 窗口。请先取得 external per-source lock，让
legacy 持续服务 source；只有 final reconcile/cutover 前才取得 write barrier，
并先 drain in-flight writes。只有在 operator 持有 barrier 时才运行
`cutover --confirm --lock-held --barrier-held --deployment-hooks`；current
readiness 和 read-only smoke 通过后，仍由 operator 明确 release barrier。
兼容性的 `apply` offline 路径仍保留全窗口 freeze 语义。

临时 SQLite reconciliation manifest 只保存 target IDs 和 fingerprints，需要
约一份 source scan 的磁盘空间，并不代表 online page reads 形成单一 snapshot。
只有审阅 incomplete record 数量后才可传入 `--allow-acl-fail-open`；该选项只
记录并警告风险，绝不会伪造 ACL protection。rollback 只允许在 barrier 仍持有且
target 尚未接受 current-format write 时自动执行；release barrier 后必须另行设计
reverse migration。`retire --confirm` 只能在 retention window 结束且确认 target
未被 serving 后执行。

Hybrid search 会分别向 Qdrant 发出 dense 和 sparse 请求，再由客户端以
weighted reciprocal-rank score 合并结果。这不是 Qdrant 的 server-side RRF：
分数是客户端 rank 合并分数，hybrid query 会额外进行两次向量 round trip。

**ACL 迁移不会回填既有记录。** migration 会原样复制 ACL payload；缺少或格式
错误 ACL 字段的记录会继续 fail-open，并遵循原有的 URI namespace 可见性规则，
直到被重写或重新导入。请先审阅 incomplete record 数量，仅在明确接受这段暂时
暴露风险时传入 `--allow-acl-fail-open`；当所有 source 记录的 ACL 字段完整后
应移除该选项。

**迁移也会规范化 ownership。** 对 `/user/alice/memories/a.md` 这类个人 URI，
若缺少 `owner_user_id`，会从 URI 推导为 `alice`，所以 target payload 可能会
有意不同于 source payload。ownerless root `/user` 和 `/resources` 在 source
值为 null 或缺失时保持无 owner。owner 格式错误或与 URI 不一致会让
preflight/apply fail closed。切换前请在 target 分别验证一笔推导出的 user owner
和一笔 ownerless root。

要运行 live coverage，请设置 `QDRANT_URL`（可选 `QDRANT_API_KEY`）：

```bash
QDRANT_URL=http://127.0.0.1:6333 \
  pytest --confcutdir=tests/storage -q \
  tests/storage/test_qdrant_integration.py \
  tests/storage/test_qdrant_migration_integration.py
```
</details>
## 配置文件

OpenViking 使用两个配置文件：

| 配置文件 | 用途 | 默认路径 |
|---------|------|---------|
| `ov.conf` | OpenViking Server 配置 | `~/.openviking/ov.conf` |
| `ovcli.conf` | HTTP 客户端和 CLI 连接远程服务端 | `~/.openviking/ovcli.conf` |

配置文件放在默认路径时，OpenViking 自动加载，无需额外设置。

> **Root key 双文件规则：** `ov.conf` 中的 `server.root_api_key` 是服务端
> 接受的凭据；`ovcli.conf` 中的 `root_api_key` 是 `ov --sudo` 使用的客户端
> 副本。如果该 CLI 用于管理这个服务端，两处值必须一致，并在轮换时同时更新。
> 普通租户数据使用的 `api_key` 仍是另一把 user/admin 凭据。

### 读副本的任务历史清理 {#task-history-cleanup}

启动参数 `server.enable_task_history_cleanup` 默认为 `true`。开启时，本节点每 5 分钟清理过期的 Task 和 Compile 历史。
在读副本的 `ov.conf` 中设为 `false` 并重启服务，运行中的任务仍能收到取消信号。

每组共享的 Task 存储和 Compile 历史存储，都应至少有一个能写入相应存储的节点开启清理。

### 配置重载边界

服务端只在进程启动时读取 `ov.conf`，不会监听文件变化。修改 `embedding`、
`vlm`、`rerank`、`retrieval`、`storage` 或 `server` 配置后，需要重启
OpenViking 服务。已经运行中的队列任务不会自动迁移到新配置；请使用部署环境
原有的服务管理方式重启，并在服务恢复后运行 `openviking-server doctor` 验证。

`ovcli.conf` 属于客户端配置。新的 `ov` 命令或新建的 HTTP client 会读取当前
文件；已经运行中的 client 或插件可能继续使用构造时加载的连接与凭据，修改后
应重启对应客户端或插件。

如果配置文件在其他位置，有两种指定方式：

```bash
# 方式一：环境变量
export OPENVIKING_CONFIG_FILE=/path/to/ov.conf
export OPENVIKING_CLI_CONFIG_FILE=/path/to/ovcli.conf

# 方式二：命令行参数（仅 serve 命令）
openviking-server --config /path/to/ov.conf
```

### ov.conf

本文档上方各配置段（embedding、vlm、rerank、storage）均属于服务端的 `ov.conf`。

如需配置 memory 相关行为，可在 `ov.conf` 中添加 `memory` 段：

```json
{
  "memory": {
    "custom_templates_dir": "/path/to/custom-memory"
  }
}
```

| 字段 | 说明 | 默认值 |
|------|------|--------|
| `version` | 已废弃且会被忽略。OpenViking 始终使用 v3 记忆抽取链路；已有配置中保留该字段仍可正常加载，不会报错。 | `"v3"` |
| `custom_templates_dir` | 自定义 memory schema 目录。后加载的同名 `memory_type` 会覆盖内置定义，新类型会追加；详见 [Prompt 指南](10-prompt-guide.md)。 | `""` |
| `extraction_enabled` | session commit 时是否执行长期记忆抽取。 | `true` |
| `session_skill_extraction_enabled` | session commit 时是否同时抽取可复用 skill 到当前用户的 skill 目录。 | `false` |
| `link_enabled` | 记忆抽取是否写入和解析 memory links。 | `false` |
| `session_auto_commit` | 服务端 session 自动 commit 的全局控制项。该配置属于 `memory` 段，不属于 `server` 段；详见 [Session Auto Commit 配置](#session-auto-commit-配置)。 | 见下文 |

#### 记忆链接（`memory.link_enabled`）

`memory.link_enabled` 默认为 `false`。启用后，抽取流程将临时 page ID 解析为 URI，并把链接存入记忆元数据。每条链接包含 `from_uri`、`to_uri`、`link_type`（默认 `related_to`）、`weight`（默认 `0.5`，抽取时限制在 0–1）、`match_text`（对话中的一个词或 `null`）、`description` 和 `created_at`。

`link_type` 是关系标签，不是封闭枚举。抽取时将其归一化为小写 snake_case，允许一到三个字母单词；无效标签回退为 `related_to`。这些链接描述记忆间的关系；当前检索流程不遍历链接，也不使用链接权重排序。

#### Session Auto Commit 配置

`memory.session_auto_commit` 用于控制服务端 session 自动 commit 的全局行为。

```json
{
  "memory": {
    "session_auto_commit": {
      "enabled": false,
      "idle_backend": "local",
      "check_interval_seconds": 600.0,
      "scan_rate_limit_files_per_second": 2.0
    }
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `enabled` | bool | 自动 commit 总开关。开启后：未显式传入 `auto_commit_policy` 的新 session 会套用默认 policy，同时启动后台 idle 扫描器；关闭后两者都不发生 | `false` |
| `idle_backend` | string | idle 超时发现后端：`local` 扫描 session 元数据；`redis` 使用分布式 expiry 调度 | `local` |
| `check_interval_seconds` | float | 两轮 idle 扫描之间的最小间隔，单位秒，必须大于 `0` | `600.0` |
| `scan_rate_limit_files_per_second` | float | idle 扫描时每秒最多读取的 session `.meta.json` 文件数，必须大于 `0`，用于限制大量 session 扫描时的存储 IO 压力 | `2.0` |

说明：

- `memory.session_auto_commit` 是服务端全局配置，不是单个 session 的业务 policy。
- session 级别的自动触发参数通过 session 级 `auto_commit_policy` 设置（见下表）。可以在创建 session 时通过 `POST /api/v1/sessions` 设置，也可以通过 `PATCH /api/v1/sessions/{session_id}/config` 部分更新。PATCH 时省略 `auto_commit_policy` 会保留现有策略，传 `null` 会禁用自动 commit；通过 `GET /api/v1/sessions/{session_id}` 查看生效策略。
- `enabled=false` 时：既无显式 policy、也无 `server.user_config_defaults.auto_commit_policy` 的新 Session 保持 auto commit 关闭，并返回 `auto_commit_policy: null`；同时不启动 `SessionAutoCommitScheduler`。
- `enabled=true` 时：
  - 既无显式 policy、也无部署级默认 policy 的新 Session 会带上下方内置 policy。
  - `idle_backend="local"` 时，`scheduler` 节点启动 `SessionAutoCommitScheduler` 并立即扫描；扫描过程以 `scan_rate_limit_files_per_second` 为上限串行读取 session `.meta.json`，每轮结束后至少等待 `check_interval_seconds`。
  - `idle_backend="redis"` 时，顶层 `expiry` 配置控制共享调度：`scheduler` 节点发布到期事件，`queue_worker` 节点执行 callback。
- token 和 message-count 自动触发在每次消息写入后、以及通过 `PATCH` 保存策略后检查，不依赖 scheduler，但同样以 session 是否带有 `auto_commit_policy` 为前提。

#### 分布式 Expiry 配置

共享 expiry 状态的各节点必须使用相同且稳定的 `service_name`，它表示部署的文档服务名，不是单个 Pod 名。角色划分见[服务角色与启停](../configuration/03-server-roles.md)。

```json
{
  "cache": {
    "instances": {
      "default": {
        "provider": "redis",
        "params": {
          "endpoints": ["redis://redis-cache.example.com:6379"]
        }
      },
      "expiry": {
        "provider": "redis",
        "params": {
          "mode": "cluster",
          "endpoints": ["redis://redis-proxy.example.com:6379"],
          "username": "openviking",
          "password_env": "OPENVIKING_EXPIRY_REDIS_PASSWORD",
          "default_ttl_seconds": 0
        }
      }
    }
  },
  "expiry": {
    "service_name": "openviking-documents",
    "publisher_separate_process": true,
    "shard_count": 128,
    "session_consumer_concurrency": 8,
    "cache": {"instance": "expiry"},
    "request_budget_seconds": 5,
    "max_inflight_requests": 128
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `service_name` | string | 使用同一份 expiry 数据的所有实例共享的稳定文档服务名 | `""` |
| `publisher_separate_process` | bool | `scheduler` 节点由父进程托管 publisher 子进程；为 `false` 时在各 `scheduler` 进程内运行 | `true` |
| `shard_count` | int | expiry 逻辑分片数；所有共享同一 namespace 的实例必须一致，取值范围为 `1..512` | `128` |
| `session_consumer_concurrency` | int | 每个 `queue_worker` 进程中 Session expiry callback 的并发数，必须大于 `0` | `8` |
| `cache.instance` | string | expiry 状态使用的命名 Redis CacheRuntime | 启用 expiry 时必填 |
| `request_budget_seconds` | number | 单次 expiry Store 操作的总预算；必须短于 owner 续约周期 | `5` |
| `max_inflight_requests` | int | 同时执行的 expiry Store 操作上限 | `128` |

所选 `cache.instances.<instance>` 必须使用 `provider="redis"`，并设置
`params.default_ttl_seconds=0`。expiry 状态是持久调度状态，只有其 Lua 脚本会为
metadata 和 owner lease 设置 TTL。

启用 Redis idle auto commit 时必须配置 `service_name` 和 `cache.instance`。Redis
地址、认证、连接池和超时配置位于
`cache.instances.<instance>.params`；endpoint URI 不能包含认证信息。默认
`publisher_separate_process=true` 时，`openviking-server` 会在开始服务前拉起一个
内部 publisher 子进程，在服务关闭时停止它，并在子进程异常退出时一并退出。
publisher 不再暴露为公共 CLI 命令。

不支持 `expiry.redis`。将连接字段迁移到
`cache.instances.<instance>.params`，将 `request_budget_seconds` 和
`max_inflight_requests` 迁移到 `expiry`，再通过 `expiry.cache.instance` 选择实例。

| 旧字段 | 新字段 | 转换规则 |
| --- | --- | --- |
| `expiry.redis.mode` | `cache.instances.<instance>.params.mode` | 直接复制。 |
| `expiry.redis.endpoints` | `cache.instances.<instance>.params.endpoints` | 补充 `redis://` 或 `rediss://`；裸 `host:port` 会被拒绝。 |
| `expiry.redis.tls` | endpoint scheme | 保留显式 `redis://` 或 `rediss://` scheme；仅将 `tls=true` 的裸 endpoint 转为 `rediss://`。 |
| `expiry.redis.username` | `cache.instances.<instance>.params.username` | 直接复制。 |
| `expiry.redis.password_env` | `cache.instances.<instance>.params.password_env` | 直接复制。 |
| `expiry.redis.password` | `cache.instances.<instance>.params.password` | 直接复制；新部署建议使用 `password_env`。 |
| `expiry.redis.connect_timeout_seconds` | `connect_timeout_ms` | 乘以 1000。 |
| `expiry.redis.socket_timeout_seconds` | `command_timeout_ms` | 乘以 1000。 |
| `expiry.redis.max_connections` | `pool_size` | 直接复制。 |
| `expiry.redis.request_budget_seconds` | `expiry.request_budget_seconds` | 直接复制。 |
| `expiry.redis.max_inflight_requests` | `expiry.max_inflight_requests` | 直接复制。 |

##### 单 session 自动 commit 策略

当 session 带有 `auto_commit_policy` 时，未传的字段会回退到下方内置默认值。没有存储 policy 的 session 保持 auto commit 关闭。除 idle 超时的写入下限外，取值会被 clamp 到 `[0, 上限]`；未知字段会以 `InvalidArgumentError` 拒绝。设置和查看方式见 [Sessions API](../api/05-sessions.md#create-session)。

| 字段 | 类型 | 默认值 | 最小值 | 上限 | 说明 |
|------|------|--------|--------|------|------|
| `pending_token_threshold` | int | 150000 | 0 | 1000000 | 当未提交的 pending token 超过该值（严格大于）时，会在消息写入后触发一次自动 commit。 |
| `message_count_threshold` | int | 100 | 0 | 1000 | 当未提交的 live message 数量超过该值（严格大于）时，会在消息写入后触发一次自动 commit。 |
| `idle_timeout_seconds` | int | 86400 | 0（关闭）或 300 | 604800 | 新传入的正数最短为 5 分钟；存量的小于 300 的正值继续按原值读取。idle 触发的 commit 会归档全部积压消息，并忽略 `keep_recent_count`。 |
| `keep_recent_count` | int | 0 | 0 | 500 | 阈值触发的自动 commit 后保留（不归档）的最近 live message 数量。idle 超时触发的 commit 会忽略该值并归档所有消息。 |
| `min_commit_interval_seconds` | int | 0 | 0 | 604800 | 两次自动 commit 之间的最小间隔秒数（节流）。 |

代码入口：`openviking/session/auto_commit_policy.py:AutoCommitPolicy`。

### ovcli.conf

你可以手动编辑此文件，也可以用 `ov config` 交互式生成。如果你维护着多个服务端的配置，可以用 `ov config switch` 在它们之间切换。

如需按步骤配置 CLI，请阅读 [OpenViking CLI 配置指南](../getting-started/05-cli-setup.md)。

HTTP 客户端（`SyncHTTPClient` / `AsyncHTTPClient`）和 CLI 工具连接远程服务端的配置文件：

```json
{
  "url": "http://localhost:1933",
  "api_key": "your-secret-key",
  "profile": false,
  "upload": {
    "mode": "local",
    "ignore_dirs": "node_modules,.cache,.nx",
    "include": "*.md,*.pdf",
    "exclude": "*.tmp,*.log"
  }
}
```

| 字段 | 说明 | 默认值 |
|------|------|--------|
| `url` | 服务端地址 | （必填） |
| `api_key` | 通常填写用于数据访问的 user/admin key。API Key 模式下，这里填 root key 只能调用管理 API | `null`（无认证） |
| `root_api_key` | `ov` CLI 带 `--sudo` 时使用的 root key；CLI 在 `api_key` 未设置时也会回退到它。Python HTTP SDK 不使用该回退 | `null` |
| `account` | 可选的 trusted 模式 account 身份 header | `null` |
| `user` | 可选的 trusted 模式 user 身份 header | `null` |
| `profile` | 是否默认给 HTTP 请求追加 `profile=1`。对 Python HTTP client 和 `ov` CLI 都生效；也可通过 CLI 的 `--profile` 单次开启。是否真正生效还取决于服务端是否开启 `server.profile_enabled`。 | `false` |
| `upload.ignore_dirs` | `add-resource` 默认忽略目录列表（CSV） | `null` |
| `upload.include` | `add-resource` 默认包含模式（CSV） | `null` |
| `upload.exclude` | `add-resource` 默认排除模式（CSV） | `null` |
| `upload.mode` | Python HTTP client 的临时上传后端：`"local"`（仅当前实例本地磁盘）或 `"shared"`（分布式共享存储）。Rust `ov` CLI 不读取这个字段；如需 shared 上传，请设置 `OPENVIKING_UPLOAD_MODE=shared`。 | `null`（使用服务端 `temp_upload.default_mode`，默认仍为 `"local"`） |

本地目录上传会默认遵循 `.gitignore`（根目录和子目录，含 `!` 反向规则）。`ignore_dirs/include/exclude` 会在此基础上进一步过滤。

trusted 网关部署下，也可以在单次命令里用 CLI 参数覆盖这些身份字段：

```bash
ov --account acme --user alice ls viking://
```

对于 `add-resource`，上传过滤参数会与 `ovcli.conf` 默认值做合并（追加），不会覆盖：

```bash
# ovcli.conf: upload.exclude="*.log"
ov add-resource ./docs --exclude "*.tmp"
# 实际发送给服务端的 exclude: "*.log,*.tmp"
```

详见 [服务部署](./03-deployment.md)。

## server 段

将 OpenViking 作为 HTTP 服务运行时，在 `ov.conf` 中添加 `server` 段：

```json
{
  "server": {
    "host": "127.0.0.1",
    "port": 1933,
    "auth_mode": "api_key",
    "root_api_key": "your-secret-root-key",
    "account_store": {
      "provider": "file",
      "params": {}
    },
    "profile_enabled": false,
    "cors_origins": ["*"],
    "public_base_url": "https://ov.example.com",
    "upload_signed_ttl_seconds": 600,
    "temp_upload": {
      "default_mode": "local",
      "shared_max_size_bytes": 536870912,
      "ttl_seconds": 43200
    },
    "user_config_defaults": {
      "add_targets": {
        "resource_uri": "viking://~/resources",
        "skill_uri": "viking://~/skills"
      },
      "memory_policy": {
        "memory_types": ["profile", "preferences", "events", "entities", "experiences"]
      }
    },
    "agent_evolution": {
      "enabled": false
    }
  }
}
```

| 字段 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `host` | str | 绑定地址 | `127.0.0.1` |
| `port` | int | 绑定端口 | `1933` |
| `auth_mode` | str / null | 内置模式：`"dev"`、`"api_key"`、`"trusted"`、`"oidc"`、`"ldap"`。省略或设为 null 时，有非空 `root_api_key` 则推导为 `api_key`，否则为 `dev`。 | `null` |
| `root_api_key` | str | `api_key` 模式必填的 Root API Key；`trusted` 模式在所有部署中均必填，包括 localhost，不负责解析普通用户身份 | `null` |
| `account_store.provider` | str | 完整 Account Store Provider。内置 `"file"`、`"mysql"`、`"postgres"`、`"sqlite"` 和 `"redis_mysql"`；统一持久化 Account、User、Group 和 API Key。`"file"` 兼容现有 AGFS JSON 注册表，并由 Provider 自身维护进程内查询索引。`"postgres"` 直接使用 PostgreSQL。`"sqlite"` 使用本地持久化数据库。`"redis_mysql"` 保持 MySQL 为权威存储，并增加共享 Redis 认证和请求身份读取缓存。 | `"file"` |
| `account_store.params` | object | Provider 启动参数。不能通过这里覆盖框架注入的 VikingFS 和 File Provider API Key Hash 配置。 | `{}` |
| `account_store.params.read_only` | bool | 仅 File Provider。只读取 writer 已创建的注册表，启动时不写锁、不初始化、不迁移凭据，并拒绝身份变更。副本数据盘仍保持只读挂载，设置 `reconcile_system_assets_on_startup=false`；开启 `api_key_watch_enabled` 感知 writer 的变更。注册表缺失时拒绝启动。[任务历史清理](#task-history-cleanup)需另行配置。 | `false` |
| `enable_task_history_cleanup` | bool | 是否在本节点定期清理过期的 Task 和 Compile 历史。 | `true` |
| `profile_enabled` | bool | 是否允许 HTTP 请求通过 `profile=1` 开启请求级 cProfile。关闭时服务端会忽略该请求参数；开启后，CLI 可以显示返回的 `profile`，而 Python HTTP client 默认只触发服务端 profile，不会把顶层 `profile` 字段自动附着到大多数 SDK 返回值上。 | `false` |
| `cors_origins` | list | CORS 允许的来源 | `["*"]` |
| `public_base_url` | str | MCP `add_resource` 和 `add_skill` 工具向客户端返回的上传指令里使用的对外可见 base URL。解析顺序：环境变量 `OPENVIKING_PUBLIC_BASE_URL` → 本字段 → 请求头 `X-Forwarded-Host` / `X-Forwarded-Proto` → 请求头 `Host` → 监听地址兜底。当 server 部署在反向代理后且代理不转发 `X-Forwarded-*` 时，请显式设置本字段（或环境变量）。 | `null` |
| `upload_signed_ttl_seconds` | int | MCP `add_resource` 和 `add_skill` 为本地文件上传 mint 的一次性 token 的过期时间（秒），走 `POST /api/v1/resources/temp_upload?token=...`；MCP `download` 为 `GET /api/v1/content/download?token=...` mint 的一次性 token 也用这个时长。 | `600`（10 分钟） |
| `temp_upload.default_mode` | str | `POST /api/v1/resources/temp_upload` 的服务端默认模式（客户端未显式传 `upload_mode` 时使用）：`"local"`（仅当前实例本地磁盘，单机默认行为）或 `"shared"`（分布式共享存储，多副本部署可跨实例消费）。新的 shared 上传会固定写入内部 `viking://upload/<created_at_ms>-<uuid>/content` 和 `meta` 对象，在 `ttl_seconds` 指定的时间内可重复消费。 | `"local"` |
| `temp_upload.shared_max_size_bytes` | int | `shared` 模式下接受的最大文件大小（字节）。超过此阈值的请求会在写入对象存储之前被拒绝。 | `536870912`（512 MiB） |
| `temp_upload.ttl_seconds` | int | local 和 shared 临时上传文件共用的保留时间（秒）。每次对应模式的上传会清理超过此时间的文件；shared 只需一次上传根目录列举，从每个一级目录名解析创建时间，并递归删除过期目录，不依赖文件系统修改时间；设为 `0` 时禁用自动清理。 | `43200`（12 小时） |
| `user_config_defaults.add_targets.resource_uri` | str | `add_resource` 未传 `to` 和 `parent` 时使用的部署级默认资源添加目录。`viking://~/...` 会按请求用户解析。 | `null` |
| `user_config_defaults.add_targets.skill_uri` | str | `add_skill` 未传 `target_uri` 时使用的部署级默认技能添加根目录。仅允许 `viking://~/skills` 和 `viking://agent/skills`。 | `null` |
| `user_config_defaults.memory_policy` | object | Session 和 User 都未显式配置策略时使用的部署级默认记忆抽取策略。 | `null` |
| `user_config_defaults.auto_commit_policy` | object | 新建 Session 未显式指定策略时使用的部署级自动 Commit 默认策略。 | `null` |
| `user_config_defaults.privacy` | object | 用户未显式配置时使用的部署级默认隐私处理策略。 | `mode=off`、`restore=true` |
| `agent_evolution.enabled` | bool | Agent 进化的集群启动默认值，运行时可由 Account 或 Cluster Admin settings 覆盖。开启时，session commit 可按 session `memory_policy` 生成或更新 cases、trajectories 和 experiences；关闭后已有记忆仍可读取和检索。 | `false` |

MySQL 和 PostgreSQL Provider 默认使用无需密钥的 `credential_storage="hash"`。
未配置凭证密钥时，新凭证继续保存 `sha256:v1` material 和 SHA256 查询索引，
启动初始化、创建账号、注册用户和轮换 API Key 均可沿用现有配置。
显式配置 `credential_lookup_key`（base64 编码的 32 字节密钥）或
`credential_encryption_key` 后，才通过 HKDF 派生 HMAC-SHA256 查询密钥；
此时哈希模式的 material 保存带版本的 HMAC，旧 SHA256 凭证通过双候选查询
和条件轮换继续兼容。配置密钥后所有节点须共用这些密钥，无需修改数据库 schema。
将 `credential_storage` 设为 `"encrypted"` 可改用 AES-GCM
可逆加密；此时必须提供 `credential_encryption_key`，其值为 base64 编码的
32 字节密钥。MySQL 不会持久化 API Key 原文。哈希模式的用户列表只展示 key
prefix；加密模式可为同一列表工作流解密展示 key。`credential_storage` 仅决定
新写入凭证的格式，读取时根据每条记录的 `material` 前缀选择解码方式。从加密模式
迁移到哈希模式时，应保留 `credential_encryption_key`，直到所有旧加密凭证完成
轮换。`aesgcm:v1` 记录不包含 key id，因此不支持直接替换该加密密钥。
查询密钥也应保持稳定，直到全部凭证完成迁移或轮换。转换旧哈希 material 会改变
指纹，使由该指纹授权的 OAuth token 失效。

HTTP 模式下，Task、Watch、Compile 和 Account 统一配置：

```json
{
  "storage": {
    "meta_store": {
      "provider": "http",
      "params": {
        "base_url": "https://kernel.example.internal",
        "token": "<部署服务令牌>",
        "encryption_key": "<原账号凭据密钥>",
        "http_timeout_seconds": 30
      }
    },
    "agfs": {"coordination": {"provider": "cache", "instance": "default"}}
  }
}
```

示例中的调度协调依赖名为 `default` 的共享缓存实例。HTTP 超时可选，默认 30 秒。
`encryption_key` 为 Base64 编码的 32 字节密钥；从 SQL Account Store 切换时，
沿用原账号凭据密钥、数据库和 `service_name`。启用 `meta_store` 后不要再分别选择
后端；账号策略仍配置在 `server.account_store.bootstrap_default_account` 和
`server.account_store.params.read_only`。

Account 用配置的密钥读写 AES-GCM 凭据；Task/Watch 从同一个值派生独立的字段密钥。
新写入的指定敏感字段加密；旧字段无密文标记时按旧格式读取，有标记却无法解密时
直接报错。回切到旧版 MySQL 客户端时，后者可能无法读取新写入的密文字段。

Account 查询索引使用由账号密钥派生的 HMAC。
客户端沿用 AccountService 的单摘要协议：HMAC 查询未命中时再查询旧 SHA256 索引，
条件轮换使用实际读到的摘要执行一次原子 CAS 写入。存量加密凭证和旧 SHA256 哈希
记录仍可读取，HTTP 协议和数据库表结构保持不变。
HTTP 存储不在共享客户端配置 account、user、peer 或请求 ID。每次调用通过
`X-Request-ID` 透传当前日志上下文的请求 ID，没有上下文时生成新 ID，并保留服务鉴权。

SQLite 模式也可统一配置四类元数据存储，安装 `pip install 'openviking[sqlite]'`：

```json
{
  "storage": {
    "meta_store": {
      "provider": "sqlite",
      "params": {
        "encryption_key": "<Base64 编码的 32 字节密钥>",
        "busy_timeout_ms": 5000
      }
    }
  }
}
```

`encryption_key` 必填，为 Base64 编码的 32 字节密钥，用于 Watch 私密状态；
Account 保持默认哈希存储。`busy_timeout_ms` 可选，须为正整数，默认 5000。
四个数据库均位于 `storage.workspace` 下，相对路径为 `_system/accounts.db`、
`task_store/tasks.db`、`_system/watch/watch.db`、`compile_store/compile.db`。
需要自定义数据库路径或账号凭据加密时，使用各 Store 的独立配置。切换统一入口时
沿用原路径、Watch 密钥和 `service_name`。不要同时配置各 Store 后端；账号策略保留
`server.account_store.bootstrap_default_account`，不支持 `read_only: true`。
此模式用于单机单服务实例，数据库应放在本地磁盘。

安装 MySQL extra 后，通过顶层 `service_name` 配置部署名称。该值会写入每张
Account Store 表的 `service_name` 列，并在多个 OpenViking 集群共用一个数据库时
充当隔离边界。修改 `service_name` 会选择另一组逻辑 Account Store 分区。

Provider 不会创建或迁移数据库表。启动服务前，应通过现有 DBA 或部署流程手工创建
`openviking/server/account_stores/sql/init.sql` 中定义的规范化表，再按顺序执行
`openviking/server/account_stores/sql/changes/` 中的迁移。已有数据库只执行部署流程中
尚未记录为已完成的迁移。
五张 `ov_accounts*` 表的名称固定；多个 OpenViking 集群共用数据库时，通过不同的
顶层 `service_name` 隔离部署，不使用不同表前缀。

```json
{
  "service_name": "production",
  "server": {
    "account_store": {
      "provider": "mysql",
      "params": {
        "host": "db.example.com",
        "user": "openviking",
        "password": "secret",
        "database": "openviking",
        "credential_storage": "encrypted",
        "credential_encryption_key": "base64-encoded-32-byte-key"
      }
    }
  }
}
```

PostgreSQL Account Store 使用 `postgres` provider，安装 `pip install 'openviking[postgres]'`。
它直接通过 psycopg 3 和 SQLAlchemy 连接 PostgreSQL，无需 Redis 或 pgvector。
先由迁移账号执行
`openviking/server/account_stores/sql/postgres/init.sql`，再执行
`openviking/server/account_stores/sql/changes/0002_user_frozen_files.sql`。
已有数据库只需执行一次该迁移，启动不会创建或迁移表。
运行账号需要目标 schema 的 `USAGE`、五张 `ov_accounts*` 表的
`SELECT, INSERT, UPDATE, DELETE` 和三个主键序列的 `USAGE, SELECT`，
无需表所有权或 schema `CREATE` 权限。新部署首次启动会创建 `default` 账号。

```json
{
  "service_name": "production",
  "server": {
    "account_store": {
      "provider": "postgres",
      "params": {
        "host": "db.example.com",
        "port": 5432,
        "user": "openviking",
        "password": "secret",
        "database": "openviking",
        "maxsize": 10,
        "connect_timeout": 10,
        "sslmode": "verify-full",
        "sslrootcert": "/etc/ssl/certs/postgres-ca.pem",
        "credential_storage": "hash"
      }
    }
  }
}
```

`service_name` 是必填的部署隔离边界，同库部署应使用不同值。
PG 凭证存储支持与 MySQL 相同的 `hash` 和 `encrypted` 模式及
`credential_encryption_key`，不保存明文。`maxsize` 是每个 Store 实例的连接池上限
（默认 10）；`connect_timeout` 是建连超时秒数（默认 10）。`password` 可省略，
使用 libpq 支持的认证方式；`host` 也可填写 Unix socket 目录。
`sslmode` 默认 `prefer`，还支持 `disable`、`allow`、`require`、`verify-ca`、
`verify-full`，客户端证书可通过 `sslcert` / `sslkey` 配置。
跨实例认证直接读取 PG 最新已提交状态；用户分页及统计使用同一 MVCC 快照。
已有 File/MySQL 账号数据不会自动迁移。此设置仅替换 Account Store；
Task、Work 和 Watch 的存储配置分别独立。

SQLite Account Store 适用于单机单个 OpenViking 服务实例：

```json
{
  "service_name": "production",
  "server": {
    "account_store": {
      "provider": "sqlite"
    }
  }
}
```

顶层 `service_name` 必填。可通过 `server.account_store.params` 设置以下参数：

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `path` | 本地持久化数据库路径；相对路径按服务启动工作目录解析 | `<storage.workspace>/_system/accounts.db` |
| `busy_timeout_ms` | 等待数据库锁的超时时间，单位毫秒，必须为正整数 | `5000` |
| `maxsize` | 数据库连接池上限，必须为正整数 | `10` |
| `credential_storage` | 凭据存储模式：`hash` 或 `encrypted` | `hash` |
| `credential_encryption_key` | `encrypted` 模式必填，Base64 编码的 32 字节密钥 | 无 |

数据库文件应放在本地磁盘上。多实例部署使用 MySQL 或 PostgreSQL。
已有账号数据不会自动迁移；此配置仅影响账号存储。

`redis_mysql` 需要安装 `mysql` extra。`mysql` 部分使用与 MySQL provider
相同的参数；`cache` 只能包含 `instance`，用于选择顶层
`cache.instances` 中的 Redis 配置。即使没有其他缓存消费者，被选择的实例也会启用
CacheRuntime。

MySQL 是数据来源，Redis 缓存鉴权结果、用户信息、组和删除状态。缓存未命中或
Redis 读取失败时会查询 MySQL。通过
`cache.instances.<instance>.params.default_ttl_seconds` 配置 payload 缓存有效期。
Runtime 默认值为 300 秒；Redis MySQL Account Store 要求该值为正整数。命中不会延长有效期。

凭据、权限和删除状态变更会失效相关缓存。如果失效操作失败，缓存可能保持旧值
直到 TTL 到期。共享同一缓存的实例应一起升级，旧、新缓存格式无法互相失效。
缓存版本元数据不会自动过期，需要计入 Redis 容量规划。账号缓存 key 前缀固定为
`ov:account-cache`。Redis 连接、连接池和超时参数配置在选中的
`cache.instances` 条目中。

```json
{
  "cache": {
    "instances": {
      "default": {
        "provider": "redis",
        "params": {
          "endpoints": ["redis://redis.example.com:6379"]
        }
      },
      "accountstore": {
        "provider": "redis",
        "params": {
          "endpoints": ["rediss://account-cache.example.com:6379"],
          "username": "openviking",
          "password_env": "OPENVIKING_ACCOUNT_REDIS_PASSWORD",
          "pool_size": 100,
          "default_ttl_seconds": 60
        }
      }
    }
  },
  "server": {
    "account_store": {
      "provider": "redis_mysql",
      "params": {
        "mysql": {
          "host": "db.example.com",
          "user": "openviking",
          "password": "secret",
          "database": "openviking"
        },
        "cache": {
          "instance": "accountstore"
        }
      }
    }
  }
}
```

省略 `auth_mode`（或设为 `null`）时，配置了非空 `root_api_key` 则选择 `api_key`，否则选择 `dev`。`dev` 仅允许监听 localhost，不进行身份认证。`root_api_key` 不能配置为空字符串。

显式设置 `auth_mode: "api_key"` 时，包括 localhost 在内都必须提供非空 `root_api_key`；缺少该 key 会导致启动失败，不会回退到开发模式。使用 root key 调用 Admin API 创建 account 和 user/admin key，数据访问使用这些绑定租户身份的 key。`trusted` 模式接受可信网关注入的 account/user 身份头，无需预先创建 user key；其 root key 在启动和每个认证请求中均必填，包括 localhost。角色解析、OIDC/LDAP 配置与网关要求参见 [身份认证](04-authentication.md)。

`user_config_defaults` 提供添加目标和记忆抽取的部署级默认配置。添加操作中，显式请求目标仍然优先：`add_resource.to` / `add_resource.parent` 优先于用户默认值，`add_skill.target_uri` 优先于用户默认值。记忆策略优先级为 Session 策略 > User `settings/user_config.json` 策略 > `server.user_config_defaults.memory_policy` > 内核默认策略。`server.agent_evolution.enabled` 提供启动默认值，运行时优先级为 Account 覆盖 > Cluster 运行时覆盖 > 启动值。无需重启的修改应使用 Admin settings 接口；直接编辑 `ov.conf` 需要重启后生效。

支持的 add target URI：

- `resource_uri` 作为 `add_resource` 的默认父目录使用，等价于 `parent=<uri>, create_parent=true`。它必须是当前请求用户可写的 resource 目录 URI，支持 `viking://resources` 或 `viking://resources/...`、`viking://~/resources` 或 `viking://~/resources/...`、`viking://~/peers/{peer_id}/resources` 或 `viking://~/peers/{peer_id}/resources/...`。`viking://~/...` 家目录别名会按请求用户解析。
- `skill_uri` 作为 `add_skill` 的默认目标根目录使用。支持 `viking://~/skills` 和 `viking://agent/skills`。

### 运行时配置来源 {#runtime-configuration-source}

顶层 `runtime_config` 在启动时选择运行时配置来源，不放在 `server` 内。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `source` | `"file"` | `file` 通过 AGFS 存储配置；`memory` 只保存在当前进程中；也可填写已注册的自定义来源名称。 |
| `module` | `null` | 用于注册自定义来源的 Python 模块。来源也可通过 `openviking.config_source` entry-point group 注册。 |
| `params` | `{}` | 通过 `ConfigSourceContext.params` 传给自定义来源工厂的参数。 |

自定义来源实现 `ConfigSource.load(scope)`、`update(scope, mutate)` 和 `delete(scope)`。来源必须防止并发读改写丢失更新，包括跨线程和事件循环的调用。更新回调可能被重试，因此不能有副作用。

文件来源在 AGFS 中把 Account 配置写入 `/local/{account_id}/_system/setting.json`，把 Cluster 配置写入 `/local/_system/runtime_config/cluster.json`。前一版本的字节保存在同目录的 `setting.backup.json` 和 `cluster.backup.json`；主文件丢失或无效时可读取备份。原有 Account 配置继续使用原路径。

管理器每 30 秒刷新 Cluster 和已缓存的 Account。24 小时未使用的 Account 从缓存移除并停止轮询，已存储的配置仍保留。刷新失败时继续使用上一次有效配置。Admin settings GET 返回已存储的覆盖值，不是合并后的生效配置，也不能证明所有派生客户端都已切换。修改配置使用 [Admin API](../api/08-admin.md)，各消费者的行为见[配置重载边界](#配置重载边界)。

### 工具输出外置 {#tool-output-externalization}

`server.tool_output_externalization` 将会话中过大的工具输出存入该会话的 `tool-results/`，消息保留预览 stub 和 `tool_output_ref`。完整输出可通过[会话管理](../api/05-sessions.md)中的 tool-result read、search、list API 回读。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 启用工具输出外置。 |
| `threshold_chars` | `20000` | 单条输出超过此字符数时外置。 |
| `preview_chars` | `2000` | 单条输出的预览字符目标。 |
| `assistant_turn_inline_budget_chars` | `100000` | 同一 assistant turn 中工具输出的内联预算。 |
| `assistant_turn_preview_budget_chars` | `10000` | 在该轮各输出之间分配的预览预算。 |
| `min_preview_chars` | `1000` | 分配单条预览时的下限。 |
| `aggregate_selection_strategy` | `"largest_first"` | 目前唯一支持的策略：需要缩减该轮内联大小时优先外置较大输出。 |
| `failure_mode` | `"preserve_raw"` | 存储失败时：`preserve_raw` 保留原文；`reject` 抛出错误；`preview_only` 只保留预览，不提供可恢复原文的引用。 |

这些预算用于选择外置输出和分配预览。预览元数据和最小预览大小可能使结果超出预算；`preserve_raw` 在写入失败时也可能使该轮超出预算。

### Usage Reporter

可选的 Usage Reporter 从已 commit session 的 tool parts 中抽取记忆使用事件。内置文件日志 Sink 将每个事件写成一行扁平 JSON，并按小时滚动专用日志文件：

```json
{
  "server": {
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

内置 `file_log` Sink 替代了此前的 `http` Sink。原来使用
`"type": "http"` 的部署需要迁移为 `file_log` 并采集专用日志文件，或配置实现
原投递协议的 `custom` Sink。

启动服务前需要设置 `resource_id_env` 指定的环境变量。该变量的值用于标识当前部署的 OpenViking 资源，隔离 account、user 和 URI 相同但 resource 不同的数据。Sink 会自动创建父目录、立即追加事件、按 UTC 每小时滚动文件，并保留 `backup_count` 个历史文件；它不会写入 OpenViking 默认 stdout 日志。

每行格式如下：

```json
{"event_time":"2026-08-05 11:30:00","tenant_id":"resource_id:ov-example;account_id:default;user_id:default;resource_uri:viking://user/default/memories/experiences/example.md","event_name":"experience.recall.count","object_id":"ue_<sha256>","count":1,"tags":{"resource_type":"experience"}}
```

`event_time` 使用 UTC 时间。`tenant_id` 由部署 resource ID、事件所属的 account、user 和 Experience URI 拼接。`memory.recalled` 映射为 `experience.recall.count`，`memory.injected` 映射为 `experience.inject.count`。`object_id` 是稳定的 Usage Event ID。下游必须使用 `(tenant_id, object_id)` 复合键去重，不能跨 tenant 仅按 `object_id` 全局去重。查询时按 `tenant_id`、`event_name` 和 `event_time` 范围过滤，再通过 `sum(count)` 汇总。文件采集和下游投递仍为 best-effort。

#### 自定义 Sink

在 `server.usage_reporter.sinks` 中添加：

```json
{"type": "custom", "class_path": "my_app.usage.MySink", "config": {}}
```

该类必须能被服务端导入。`config` 作为关键字参数传给构造函数。类需实现 `async def write(self, *, events: list[UsageEvent]) -> None`；`UsageEvent` 定义于 `openviking.usage_reporter.models`，提供 `event_id` 和 `to_dict()`。输入是事件对象列表，不是 `file_log` 输出的扁平 JSON 行。

投递采用 best-effort：Sink 错误和超时会记录到日志，phase-2 重放可能再次发送同一事件。自定义 Sink 需定义重试和去重策略。若输出文件日志格式，应设置 `object_id = event.event_id`，并按上述部署/account/user/resource 范围内的 `(tenant_id, object_id)` 去重。这不是 exactly-once 投递协议。

启动方式和部署详情见 [服务部署](./03-deployment.md)，认证详情见 [认证](./04-authentication.md)。

<a id="encryption"></a>

## encryption 段

启用静态数据加密后，存储层按账户加密新写入的文件，客户端沿用现有 API。已有明文文件不会自动加密，需单独迁移或重写。

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local|vault|volcengine_kms"
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `enabled` | bool | 是否启用加密 | `false` |
| `provider` | str | 密钥提供程序：`"local"`、`"vault"` 或 `"volcengine_kms"` | - |
| `api_key_hashing.enabled` | bool | 仅 File Provider：是否对 API key 字段启用 Argon2id 单向哈希（与文件级 `enabled` 独立控制），详见 [加密指南](./08-encryption.md) | `false` |

### Local

适合开发环境和单节点部署：

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "key_file": "~/.openviking/master.key"
    }
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `local.key_file` | str | 根密钥文件路径 | `~/.openviking/master.key` |
| `local.root_key` | str | 直接配置的 32 字节根密钥，必须编码为恰好 64 个十六进制字符 | - |

不要同时配置 `local.key_file` 和 `local.root_key`。如果两者都省略，`local.key_file` 默认使用
`~/.openviking/master.key`。内联密钥的管理和安全要求详见[加密指南](./08-encryption.md)。

### Vault（HashiCorp Vault）

适合生产环境和多云部署：

```json
{
  "encryption": {
    "enabled": true,
    "provider": "vault",
    "vault": {
      "address": "https://vault.example.com:8200",
      "token": "vault-token-xxx",
      "mount_point": "transit",
      "key_name": "openviking-root"
    }
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `vault.address` | str | Vault 服务地址 | - |
| `vault.token` | str | Vault 访问令牌 | - |
| `vault.mount_point` | str | Transit 引擎挂载点 | `"transit"` |
| `vault.key_name` | str | 根密钥名称 | `"openviking-root"` |

### Volcengine KMS（火山引擎）

适合火山引擎云部署：

```json
{
  "encryption": {
    "enabled": true,
    "provider": "volcengine_kms",
    "volcengine_kms": {
      "key_id": "kms-key-id-xxx",
      "region": "cn-beijing",
      "access_key": "AKLTxxxxxxxx",
      "secret_key": "Tmpxxxxxxxx"
    }
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `volcengine_kms.key_id` | str | KMS 密钥 ID | - |
| `volcengine_kms.region` | str | 区域 | `"cn-beijing"` |
| `volcengine_kms.access_key` | str | 火山引擎 Access Key | - |
| `volcengine_kms.secret_key` | str | 火山引擎 Secret Key | - |

加密功能的详细说明见 [数据加密](../concepts/10-encryption.md)，完整使用流程见 [加密指南](./08-encryption.md)。

## storage.transaction 段

`storage.transaction` 已废弃，仅保留为兼容旧配置。新配置请使用 `storage.agfs.pathlock` 配置 PathLock Provider 和过期时间；Redis key 名称来自顶层 `service_name`。若旧字段仍然出现，OpenViking 会在运行时给出 warning；其中 `lock_timeout` 已废弃且会被忽略，`lock_expire` 会在未显式配置新字段时自动映射到新的 `pathlock` 配置，`redo_recovery_enabled` 则会被忽略。

推荐写法：

```json
{
  "storage": {
    "agfs": {
      "pathlock": {
        "provider": "filesystem",
        "lock_expire_secs": 30.0
      }
    }
  }
}
```

兼容旧写法（不推荐新项目继续使用）：

```json
{
  "storage": {
    "transaction": {
      "lock_expire": 30.0
    }
  }
}
```

| 参数 | 类型 | 说明 | 默认值 |
|------|------|------|--------|
| `lock_timeout` | float | 已废弃且忽略。运行时等待超时固定为 `0.0`。 | `0.0` |
| `lock_expire` | float | 已废弃。改用 `storage.agfs.pathlock.lock_expire_secs`。未显式配置新字段时会自动映射。 | `30.0` |
| `redo_recovery_enabled` | bool | 已废弃且忽略。当前版本的 `session.commit` phase-2 恢复由持久化 `session_commit` 队列负责。 | `true` |

路径锁机制的详细说明见 [路径锁与崩溃恢复](../concepts/09-transaction.md)。

## Task Tracker 持久化

任务跟踪器记录异步任务状态，适用于返回 `task_id` 的接口（任务类型包括 `session_commit`、`add_resource`、`add_skill`、`admin_reindex`）。Task 记录写入 AGFS，共享同一持久化存储的实例可以查询同一个 `task_id`，任务历史可在重启后访问，但仍受保留清理策略影响。使用 `memory` 文件存储后端时，记录不能跨进程重启保留。

Task 存储后端通过 `storage.task_store` 或共享的 `storage.meta_store` 选择。

Task 记录文件位于所属账号的系统目录：

```text
/local/{account_id}/_system/tasks/{user_id}/{task_id}.json
```

## 配置结构示意

下面展示主要配置段的结构，不是可直接运行的完整配置或 JSON Schema。`string` 和用 `|` 连接的选项需要替换为实际值；没有列出的字段见前文各模块。

```json
{
  "embedding": {
    "max_concurrent": 10,
    "max_retries": 3,
    "text_source": "content_only",
    "max_input_tokens": 4096,
    "dense": {
      "provider": "volcengine",
      "api_key": "string",
      "model": "string",
      "dimension": 1024,
      "input": "multimodal",
      "encoding_format": "float|base64"
    }
  },
  "vlm": {
    "provider": "string",
    "api_key": "string",
    "model": "string",
    "api_base": "string",
    "thinking": false,
    "max_concurrent": 32,
    "max_retries": 3,
    "extra_headers": {},
    "extra_request_body": {}
  },
  "rerank": {
    "provider": "vikingdb|cohere|openai|litellm|jev",
    "api_key": "string",
    "model": "string",
    "api_base": "string",
    "max_input_tokens": 0,
    "threshold": 0.1,
    "extra_headers": {}
  },
  "retrieval": {
    "enable_intent": true
  },
  "encryption": {
    "enabled": false,
    "provider": "local|vault|volcengine_kms",
    "local": {
      "key_file": "~/.openviking/master.key"
    },
    "vault": {
      "address": "https://vault.example.com:8200",
      "token": "string",
      "mount_point": "transit",
      "key_name": "openviking-root"
    },
    "volcengine_kms": {
      "key_id": "string",
      "region": "cn-beijing",
      "access_key": "string",
      "secret_key": "string"
    }
  },
  "storage": {
    "workspace": "string",
    "agfs": {
      "backend": "local|local_to_nas|s3|memory",
      "timeout": 10,
      "pathlock": {
        "provider": "filesystem",
        "lock_expire_secs": 30.0
      }
    },
    "vectordb": {
      "backend": "local|cuvs|http|volcengine|vikingdb|qdrant|opengauss|pgvector",
      "url": "string",
      "project": "string"
    }
  },
  "server": {
    "host": "string",
    "port": 1933,
    "root_api_key": "string",
    "account_store": {
      "provider": "file",
      "params": {}
    },
    "cors_origins": ["string"]
  }
}
```

说明：
- `storage.vectordb.sparse_weight` 用于混合（dense + sparse）索引/检索的权重，仅在使用 hybrid 索引时生效；设置为 > 0 才会启用 sparse 信号。

## 故障排除

### API Key 错误

```
Error: Invalid API key
```

检查 API Key 是否正确且有相应权限。

### 维度不匹配

```
Error: Vector dimension mismatch
```

确保配置中的 `dimension` 与模型输出维度匹配。

### VLM 超时

```
Error: VLM request timeout
```

- 检查网络连接
- 增加配置中的超时时间
- 对偶发超时，适当增大 `vlm.max_retries`
- 尝试更小的模型
- 如为批量导入场景，结合降低 `vlm.max_concurrent`

### 速率限制

```
Error: Rate limit exceeded
```

先从 provider 返回的错误中确认限制的是请求数、token 用量还是账户配额，再调整请求节奏或申请相应额度。
- 优先降低 `embedding.max_concurrent` / `vlm.max_concurrent`
- 对偶发 `429` 可保留少量 `max_retries`；若希望快速失败，可将其设为 `0`

## 相关文档

- [火山引擎购买指南](./02-volcengine-purchase-guide.md) - API Key 获取
- [API 概览](../api/01-overview.md) - 客户端初始化
- [服务部署](./03-deployment.md) - Server 配置
- [上下文层级](../concepts/03-context-layers.md) - L0/L1/L2
