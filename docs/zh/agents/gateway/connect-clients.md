---
description: 将 Claude Code、Codex、Gemini SDK、聊天应用与其他 SDK 接入 OpenViking 网关，配置内置 OpenViking 工具与长对话压缩。
---

# 接入客户端与内置工具

接入任意客户端只需三项：**网关地址**（`<server>/gateway`）、**网关密钥**（`ovgw_…`，开启 `openviking_keys: true` 时也可用 OpenViking API Key）以及绑定匹配协议的**已启用上游**。

通用前提：不接受直连订阅令牌（Codex 可经 CLIProxyAPI 代理）。OpenAI **Responses** 客户端可发完整历史，也可接续已存储的回复，见 [Responses API](#responses-history)。Google 的 API 见 [Gemini Interactions API](#gemini-interactions)。

## 客户端设置一览 {#client-settings}

可在 Studio **接入**页直接复制对应配置。Anthropic 客户端与 Google GenAI SDK 不加 `/v1`，OpenAI 兼容加 `/v1`，方舟加 `/api/v3` 或 `/api/compatible`。

| 客户端 | 协议 | Base URL | 对话识别 |
| --- | --- | --- | --- |
| [Claude Code](#claude-code) | Anthropic Messages | `https://ov.example.com/gateway` | Claude Code 会话头 |
| [Codex CLI](#codex-cli) | Responses | `https://ov.example.com/gateway/v1` | Codex 会话头 |
| [聊天客户端 / SDK](#chat-clients-and-sdks) | 对应协议 | `…/gateway/v1`（Anthropic 不加 `/v1`） | 建议传 `X-OpenViking-Session` |
| [Open WebUI](#open-webui) | Chat Completions | `https://ov.example.com/gateway/v1` | `X-OpenViking-Session` |
| [OpenCode / pi / DSH](#opencode-pi-dsh) | Chat / Responses / Anthropic | `…/gateway/v1`（Anthropic 用 `…/gateway`） | 会话头或历史匹配 |
| [OpenClaw / Hermes](#openclaw-and-hermes) | Chat / Anthropic | `…/gateway/v1`（Anthropic 用 `…/gateway`） | 历史匹配 / `session_affinity_header` |
| [方舟 / ModelArk SDK](#ark-sdks) | Chat / Responses / Anthropic | `…/gateway/api/v3` 或 `…/gateway/api/compatible` | 客户端请求头 |
| [Gemini SDK](#gemini-sdks) | Gemini Interactions | `https://ov.example.com/gateway`（Vercel AI SDK 用 `…/gateway/v1beta`） | 建议传 `X-OpenViking-Session` |

## 常用请求头 {#common-headers}

所有 `X-OpenViking-*` 请求头在转发给服务商前自动剥离。

### 客户端自带服务商 API Key {#bring-your-own-provider-key}

上游设为**每个客户端自带 API Key**（`auth_mode: passthrough`）时，API Key 仍填网关密钥，并按请求传 `X-OpenViking-Upstream-Key: <provider-key>`（缺失返回 `401 upstream_key_missing`）。

### 覆盖上下文配置 {#override-profile-settings}

新对话首请求可通过 `X-OpenViking-Context: {"recall":false,"disabled_tools":["rm","mv"]}` 覆盖允许修改的配置项（工具权限与上限只可收窄，不可改封存开关，见[客户端覆盖设置](studio-management.md#client-overrides)）。

### 按 Peer 区分记忆 {#peer}

单密钥服务多个对话对象时传 `X-OpenViking-Actor-Peer: <peer-id>`（单段合法标识，非法返回 `400 peer_invalid`；缺省用密钥 `default_peer_id`）。召回叠加该 Peer 记忆、用户消息打 `peer_id`；设 `recall_peer_scope: "actor"` 可排除其他 Peer。**注意**：Peer 仅收窄召回，不是访问隔离；严格隔离须[每人签发一把密钥](studio-management.md#issue-a-key)。

### 各客户端添加自定义请求头 {#add-a-header}

| 客户端 | 写法 |
| --- | --- |
| Claude Code | `export ANTHROPIC_CUSTOM_HEADERS=$'X-OpenViking-Upstream-Key: <key>\nX-OpenViking-Context: {"recall":false}'` |
| Codex CLI | `[model_providers.openviking]` 下配 `http_headers` 或 `env_http_headers` |
| OpenAI / Anthropic SDK | `default_headers` 或单次 `extra_headers` |
| Open WebUI | 连接设置里的自定义请求头 JSON |

## 客户端配置指南 {#client-setup}

### Claude Code {#claude-code}

```bash
export ANTHROPIC_BASE_URL=https://ov.example.com/gateway
export ANTHROPIC_AUTH_TOKEN='<gateway-key>'
export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1
```

不加 `/v1`；`CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` 用于跳过子 Agent 与压缩请求的召回/保存。若装有原生 Claude Code 插件，网关会[自动退让](overview.md#when-both-are-in-use)。

### Codex CLI {#codex-cli}

在 `~/.codex/config.toml`（顶层键置于所有 `[section]` 之前）绑定 **Responses** 上游并导出 `OPENVIKING_GATEWAY_KEY`：

```toml
model_provider = "openviking"
model = "<model>"

[model_providers.openviking]
name = "OpenViking Gateway"
base_url = "https://ov.example.com/gateway/v1"
wire_api = "responses"
env_key = "OPENVIKING_GATEWAY_KEY"
```

Codex 探测 WebSocket 遇 HTTP 426 后自动回退 HTTP。用 ChatGPT 订阅可将 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 配为*通用* **Responses** 上游。

### 聊天客户端与 SDK {#chat-clients-and-sdks}

```python
from openai import OpenAI

client = OpenAI(base_url="https://ov.example.com/gateway/v1", api_key="<gateway-key>")
reply = client.chat.completions.create(
    model="<model>",
    messages=[{"role": "user", "content": "发布日期最后定在哪天？"}],
    extra_headers={"X-OpenViking-Session": "chat-42"},
)
```

- Chat Completions 流式建议带 `"stream_options": {"include_usage": true}`；Responses 支持[完整历史或 `previous_response_id`](#responses-history)；Anthropic 指向 `…/gateway`。
- 嵌入应用可发 `X-OpenViking-Session-Prefix: <prefix>`（1–32 位字母/数字/`_`/`-`）定制保存会话名前缀。
- 流式中途上游超时/断连时，网关追加原生错误事件（`error` / `response.failed`）并关闭流。

### Open WebUI {#open-webui}

在 **Admin Panel → Settings → Connections** 填 `https://ov.example.com/gateway/v1` + 网关密钥，加自定义请求头 `{"X-OpenViking-Session":"{{CHAT_ID}}","X-OpenViking-Task":"{{TASK}}"}`，并设环境变量 `RAG_SYSTEM_CONTEXT=true`（共用连接的用户共享记忆）。

### OpenCode、pi 与 DSH {#opencode-pi-dsh}

关闭原生插件后在各自配置中添加 `openviking` 服务商并导出 `OPENVIKING_GATEWAY_KEY`（完整片段可在 Studio **接入**页复制）：
- **OpenCode**（`~/.config/opencode/opencode.json`）：`baseURL: "https://ov.example.com/gateway/v1"`，`apiKey: "{env:OPENVIKING_GATEWAY_KEY}"`，`npm` 按协议选 `@ai-sdk/openai-compatible` / `@ai-sdk/openai` / `@ai-sdk/anthropic`。
- **pi**（`~/.pi/agent/models.json`）：`apiKey: "$OPENVIKING_GATEWAY_KEY"`，`api` 选 `openai-completions` / `openai-responses`（`…/gateway/v1`）或 `anthropic-messages`（`…/gateway`）。
- **DSH**（`cordis.patch.yml`）：在 `llm-pi-ai → providers.openviking` 使用与 pi 相同的 `api`/`baseURL` 及 `apiKeyEnv: OPENVIKING_GATEWAY_KEY`。

### OpenClaw 与 Hermes {#openclaw-and-hermes}

关闭原生插件后配置模型服务商（网关自动跳过心跳、定时任务与子 Agent 唤醒）：
- **OpenClaw**：`models.providers.openviking` 配 `baseUrl`、`api`、`apiKey` 并将 `agents.defaults.model.primary` 设为 `openviking/<model>`。
- **Hermes**（`config.yaml`）：配 `api: "https://ov.example.com/gateway/v1"`、`api_key` 与 `session_affinity_header: X-OpenViking-Session`（切勿在 `extra_headers` 写死会话 ID）。

### 火山方舟与 BytePlus 方舟 SDK {#ark-sdks}

直接替换地址与密钥，原生兼容 `/api/v3/*` 与 `/api/compatible/v1/messages`：

```python
from volcenginesdkarkruntime import Ark

client = Ark(base_url="https://ov.example.com/gateway/api/v3", api_key="<gateway-key>")
```

### Gemini SDK {#gemini-sdks}

在 SDK 填 Gemini API Key 的位置填网关密钥，并调用 Interactions API。Google GenAI SDK 会自行在 Base URL 后加上 API 版本：

```python
from google import genai

client = genai.Client(
    api_key="<gateway-key>",
    http_options={"base_url": "https://ov.example.com/gateway"},
)
interaction = client.interactions.create(
    model="<model>",
    input="发布日期最后定在哪天？",
    extra_headers={"X-OpenViking-Session": "chat-42"},
)
```

Vercel AI SDK 的 Base URL 需要包含版本：`createGoogle({ baseURL: "https://ov.example.com/gateway/v1beta", apiKey: "<gateway-key>" })`，并用 `google.interactions("<model>")` 选择模型。

## Responses API：完整历史或 `previous_response_id` {#responses-history}

Responses 客户端可以每轮在 `input` 中回传整段对话，也可以让服务商存储回复，只发新增输入并带上 `previous_response_id`。网关补充哪些内容取决于请求形态：

| 请求 | OpenViking 上下文 |
| --- | --- |
| `input` 含整段对话，`store` 取任意值 | 召回、OpenViking 工具、保存与压缩 |
| `previous_response_id` 指向已知回复，且 `store` 不为 `false` | 召回、OpenViking 工具与保存；不压缩 |
| `store: false` 且 `input` 含 `item_reference` 条目 | 召回、保存与压缩；不提供 OpenViking 工具 |
| 带 `conversation`、`background: true`，存储回复且含 `item_reference` 条目，或其他 `previous_response_id` | 无，日志记为**直接转发** |

**已知回复**指用同一把网关密钥发出的前两类请求所得到、由服务商存储且记录尚未过期的回复。若服务商不存储回复（例如启用了零数据保留），请发送整段对话并设置 `store: false`。

请求接续已知回复时：

- **召回**：只对新用户消息检索。会话初始上下文与此前召回的记忆已在服务商侧，不再重发。
- **长对话**：历史由服务商持有，网关既不能压缩，也不能开启新的 [Agent 自管窗口](#agent-managed-context-windows)。需要这两项能力时，请在 `input` 中回传整段对话。
- **保存**：调用客户端工具的回复，在下一个请求接续它时保存。客户端不会重发较早的消息，因此保存失败不会补写，**重新同步对话**也只写入之后的消息。

对每条由服务商存储的回复，无论是否补充过 OpenViking 上下文：

- **路由**：用 `previous_response_id` 指向它的请求会发往生成它的上游，且不做故障转移。若该密钥或模型已无法使用这个上游，则按常规路由，由收到请求的服务商判断是否认识该 ID。
- **记录**：网关为每条回复保留一份记录，时长为 `response_ttl_seconds`（默认 30 天），不应短于服务商自身的保留期。经网关成功执行 `DELETE /v1/responses/{id}` 会同时删除该记录。
- **按 ID 查询**：`GET /v1/responses/{id}` 返回服务商存储的内容。若执行过 OpenViking 工具，返回的是这条回复的第一步，而非最终回答。

## Gemini Interactions API {#gemini-interactions}

> 按 Google 文档实现，尚未在 Google 的服务上验证。

网关提供 `POST /v1/interactions` 与 `POST /v1beta/interactions`，以及两个版本下针对 `/{id}` 的 `GET`、`DELETE` 和 `POST …/cancel`，并以客户端所用的版本请求 Google。不支持 `generateContent`、Files API、Live API 等其他 Gemini API 功能。

客户端通过 `x-goog-api-key` 或 `Authorization: Bearer` 携带网关密钥。也可以用 `?key=`，但网关前面的反向代理可能会把它写进访问日志。

网关补充哪些内容取决于请求形态：

| 请求 | OpenViking 上下文 |
| --- | --- |
| `input` 含整段对话，`store` 取任意值 | 召回、OpenViking 工具与保存 |
| `previous_interaction_id` 指向已知回复，且 `store` 不为 `false` | 对新用户消息召回、OpenViking 工具与保存 |
| 带 `agent`、`background: true`，要求文本以外的回复（图片、音频、视频或转写设置），或其他 `previous_interaction_id` | 无，日志记为**直接转发** |

[已知回复](#responses-history)的含义，以及已存储回复的路由、记录与按 ID 查询，均与 Responses 相同，只是路径由 `/responses/{id}` 换成 `/interactions/{id}`。请按 Google 保留交互的时长设置 [`response_ttl_seconds`](../../reference/config/gateway.md#gateway-fields)。

- **图片、语音与音乐模型**：网关只能从请求体判断是否要求非文本回复。只带 `model` 和 `input` 调用这类模型时，请求看起来与文本请求相同，OpenViking 上下文会被加进提示词。请为这类模型单独签发密钥，并使用关闭了召回、用户画像、`soul.md`、保存和 OpenViking 工具的上下文配置。
- **长对话**：不提供压缩和 [Agent 自管窗口](#agent-managed-context-windows)，即使 `input` 中包含整段对话。
- **续接被截断的回复**：带 `continuation_token` 的请求不做新的召回；若它接续的是已存储的回复，续写的文本不会保存。使用 `store: false` 时请传 `X-OpenViking-Session`，重发的提示词才会带上原有的 OpenViking 上下文。`store: false` 时，若截断前或续接时执行了 OpenViking 工具，回复无法续接，客户端会收到 `tool_upstream_incomplete` 错误。
- **后台回复**：流式回复在流结束时才写入记录。客户端若提前断开，就无法经网关按 ID 查询这条回复。

## 验证接入与对话识别机制 {#conversation-recognition}

连发两条消息，在 Studio **请求日志**核对两条均为 `200`、同一**对话**且**保存**为**正常**。对话识别按优先级取首个存在的请求头：
`X-OpenViking-Session` → `thread-id` → `x-claude-code-session-id` → `x-opencode-session-id` → `x-deepseek-harness-session-id` → `Ark-Agent-Session-Id` → `x-session-id` → `session-id` → `session_id`（nginx 需 `underscores_in_headers on`），均无则按最近助手回复反查。用 `previous_response_id` 或 `previous_interaction_id` 接续[已知回复](#responses-history)的请求始终归入该回复所在的对话，不受请求头影响。

## 内置 OpenViking 工具 {#openviking-tools}

![网关在单条回复内循环执行 OpenViking 工具并在下一轮原样回填](/gateway/tool-loop.zh.svg)

配置与上游均开启 **OpenViking 工具**（默认开）时，网关在回复内直接代执行 `openviking_*` 工具并在下一轮原样回填结果；客户端自有工具原样交回客户端。

### 可用工具、提示行与风控 {#choose-tools}

工具自动同步自 OpenViking MCP（加 `openviking_` 前缀）：`find`、`search`、`grep`、`glob`、`session_history`、`list`、`tree`、`read`、`remember`、`write`、`edit`、`add_resource`、`add_skill`、`rm`、`mv`、`download`。

> **风控警告**：勾选的工具**不经客户端确认**直接执行（全选约占 3,500 Token）。聊天应用建议取消 `rm`/`mv`（旧配置禁 `forget` 时自动同禁 `rm`/`mv`）；需逐次审批请改用插件或 MCP。开启**显示工具调用**时会在回复中展示单行进度（如 `> OpenViking find: "..." — done`）。

### 客户端要求与不提供工具的原因 {#client-requirements}

客户端须每轮回传完整历史；Responses 与 Gemini Interactions 也可[接续已知回复](#responses-history)。工具开关在首个可用请求锁定，跳过原因见日志 `tool_skip_reason`：

| `tool_skip_reason` | 原因 |
| --- | --- |
| `tools_require_full_history` | `store: false` 的 Responses 请求用 `item_reference` 引用较早条目；请改为发送条目原文 |
| `upstream_tools_disabled` | 上游关闭了**允许 OpenViking 工具** |
| `tools_multiple_choices` / `tools_structured_output` | `n > 1` 或要求结构化输出 |
| `tools_non_function` / `tools_forced_choice` | 非 function 工具或 `tool_choice` 非 `auto`/`none`（Gemini Interactions 还接受 `validated`） |
| `tools_builtin_only` | Gemini Interactions 请求只声明了 Google 的内置工具，例如 Google 搜索 |
| `deepseek_reasoning_history_required` | DeepSeek 思考模式缺推理历史（在上游开启**补全推理内容回传**） |
| `tool_name_collision` | 客户端已有 OpenViking 工具 |
| `tools_unavailable` / `tools_not_selected_at_session_start` | 工具拉取失败或配置未选任何工具 |

### 导入文件与技能 {#import-files-and-skills}

开启 `add_resource` / `add_skill` 后支持三种导入：**URL 直接导入**；**客户端 shell 上传**（返回 `<public_url>/gateway/uploads` 一次性链接，或设 `mcp_file_links: direct`）；**消息附件内嵌 `base64`/`text`**（不抓附件外链，受 `max_body_bytes` 限制，Gemini Interactions 不支持）。

### 工具上限与失败处理 {#tool-limits}

在 **上下文配置 → OpenViking 工具 → 高级设置** 配置：单次调用超时（默认 30 秒）、结果大小上限（默认 65,536 字节）、每请求工具轮数 / Token 预算 / 总时长（默认不限；非流式建议配总时长，超限返 `504 tool_loop_timeout`）。单次工具出错会回传模型继续作答，不自动重做中断写入。

## 长对话与压缩 {#long-conversations}

估算用量达到窗口 **0.9**（**压缩时机**）时，网关自动摘要较早历史（默认开启，**摘要长度上限** 8,000 Token，思考模型额外预留 16,000 Token）。

### 设置模型的上下文窗口 {#context-window}

解析顺序：（1）上游 **模型 → 上下文窗口**（立即生效）→（2）配置 **默认上下文窗口** →（3）回退 `1,000,000` Token。**窗口小于 1M 的模型务必手动配置**，避免压缩过晚被服务商拒收。

### 压缩如何工作与查找被压缩内容 {#how-compaction-works}

网关向同上游发一次非流式摘要请求（命中提示词缓存；超时 `summary_timeout_seconds` 默认 600 秒），截断点前原文不保留（保护 Claude 思考签名），保留 soul 与用户画像。开启保存时会立即写入截断前历史，并在摘要末尾附带 `openviking_session_history`（或 `grep` + `read`）原文回查指引。

### 压缩失败与副作用 {#compaction-failures}

- **失败退避**：摘要失败时改发完整历史、标 `compaction_failed` 并退避 **60 秒**（`still_over_threshold` 保留已写摘要同样退避；原因码见[排障](operations.md#cache-compaction-and-degraded)）。
- **副作用**：压缩后窗口召回预算清零；网关提交默认传 `enable_working_memory=false`；客户端持续发送完整历史超 `max_body_bytes` 返 413。

### 实验性：Agent 自管上下文窗口 {#agent-managed-context-windows}

开启后向模型提供 `openviking_new_context(reason, notes, next_steps)`（主动开新窗口，零额外摘要调用）与 `openviking_context_remaining()`，并在窗口达 `0.7`（软提醒）与 `0.85`（硬提醒）时追加 `[context-status]` 状态行。

## 下一步 {#next-steps}

- [在 Studio 中管理网关](studio-management.md) · [部署运维与排障](operations.md) · [网关配置参考](../../reference/config/gateway.md)
