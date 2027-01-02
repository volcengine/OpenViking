---
description: 将 Claude Code、Codex、聊天应用与 SDK 接入 OpenViking 上下文 API，配置内置 OpenViking 工具与长对话压缩。
---

# 接入客户端与内置工具

接入任意客户端只需三项：**网关地址**（`<server>/context`）、**网关密钥**（`ovgw_…`，开启 `openviking_keys: true` 时也可用 OpenViking API Key）以及绑定匹配协议的**已启用上游**。

通用前提：不接受直连订阅令牌（Codex 可经 CLIProxyAPI 代理）；OpenAI **Responses** 每轮须发完整历史并设 `store: false`。

## 客户端设置一览 {#client-settings}

可在 Studio **接入**页直接复制对应配置。Anthropic 客户端不加 `/v1`，OpenAI 兼容加 `/v1`，方舟加 `/api/v3` 或 `/api/compatible`。

| 客户端 | 协议 | Base URL | 对话识别 |
| --- | --- | --- | --- |
| [Claude Code](#claude-code) | Anthropic Messages | `https://ov.example.com/context` | Claude Code 会话头 |
| [Codex CLI](#codex-cli) | Responses | `https://ov.example.com/context/v1` | Codex 会话头 |
| [聊天客户端 / SDK](#chat-clients-and-sdks) | 对应协议 | `…/context/v1`（Anthropic 不加 `/v1`） | 建议传 `X-OpenViking-Session` |
| [Open WebUI](#open-webui) | Chat Completions | `https://ov.example.com/context/v1` | `X-OpenViking-Session` |
| [OpenCode / pi / DSH](#opencode-pi-dsh) | 三种均可 | `…/context/v1`（Anthropic 用 `…/context`） | 会话头或历史匹配 |
| [OpenClaw / Hermes](#openclaw-and-hermes) | Chat / Anthropic | `…/context/v1`（Anthropic 用 `…/context`） | 历史匹配 / `session_affinity_header` |
| [方舟 / ModelArk SDK](#ark-sdks) | 三种均可 | `…/context/api/v3` 或 `…/context/api/compatible` | 客户端请求头 |

## 常用请求头 {#common-headers}

所有 `X-OpenViking-*` 请求头在转发给服务商前自动剥离。

### 客户端自带服务商 API Key {#bring-your-own-provider-key}

上游设为**每个客户端自带 API Key**（`auth_mode: passthrough`）时，API Key 仍填网关密钥，并按请求传 `X-OpenViking-Upstream-Key: <provider-key>`（缺失返回 `401 upstream_key_missing`）。

### 覆盖上下文配置 {#override-profile-settings}

新对话首请求可通过 `X-OpenViking-Context: {"recall":false,"disabled_tools":["rm","mv"]}` 覆盖允许修改的配置项（工具权限与上限只可收窄，不可改封存开关，见[客户端覆盖设置](studio-management.md#client-overrides)）。

### 按 Peer 区分记忆 {#peer}

单密钥服务多个对话对象时传 `X-OpenViking-Actor-Peer: <peer-id>`（单段合法标识，非法返回 `400 peer_invalid`；缺省用密钥 `default_peer_id`）。召回叠加该 Peer 记忆、用户消息打 `peer_id`；设 `recall_peer_scope: "actor"` 后，召回不含其他 Peer，`find`、`search`、`remember` 工具默认使用当前请求的 Peer；模型仍可用 `search`（`mode="context"`、`peer_scope="all"`）检索所有 Peer。

若不希望与 Peer 的对话写入用户级记忆，设 `recall_peer_scope: "actor"`，并将该 OpenViking 用户的 `memory_policy.self.enabled` 设为 `false`（见[用户配置](../../reference/api/admin.md#更新用户配置)）；`"all"` 下 `remember` 不带 Peer，此时不会保存任何内容。

**注意**：Peer 不是访问隔离；严格隔离须[每人签发一把密钥](studio-management.md#issue-a-key)。

### 各客户端添加自定义请求头 {#add-a-header}

| 客户端 | 写法 |
| --- | --- |
| Claude Code | `export ANTHROPIC_CUSTOM_HEADERS=$'X-OpenViking-Upstream-Key: <key>\nX-OpenViking-Context: {"recall":false}'` |
| Codex CLI | `[model_providers.openviking]` 下配 `http_headers` 或 `env_http_headers` |
| OpenAI / Anthropic SDK | `default_headers` 或单次 `extra_headers` |
| Open WebUI | 连接设置里的自定义请求头 JSON |

### 在回复中返回诊断信息 {#response-diagnostics}

回复可以附带一份诊断信息，说明网关为该请求做了什么：上下文、耗时、服务商调用与内置工具调用。部署侧设 [`response_diagnostics: true`](../../reference/config/gateway.md#gateway-fields)（默认关闭），请求带 `X-OpenViking-Diagnostics: 1` 即可；其他取值会被忽略。

```bash
curl https://ov.example.com/context/v1/chat/completions \
  -H "Authorization: Bearer $OPENVIKING_GATEWAY_KEY" -H "Content-Type: application/json" \
  -H "X-OpenViking-Diagnostics: 1" \
  -d '{"model": "example-model", "messages": [{"role": "user", "content": "哪天发布？"}]}'
```

回复会多出一个键 `openviking_diagnostics`，值形如：

```json
{
  "request_id": "7c1e4a90b2d8435f9a06e3d15b7f2c84",
  "context": {"applied": true, "recall_count": 4, "recall_reason": "recalled"},
  "timings_ms": {"auth": 3.1, "read": 0.4, "route": 1.2, "prepare": {"total": 212.5, "recall": 180.3}, "upstream_ttfb": 1826.4},
  "upstream_calls": [
    {"kind": "model", "upstream_id": "example-upstream", "model": "example-model", "status": 200, "duration_ms": 1830.2, "usage": {"prompt_tokens": 5200, "completion_tokens": 48, "total_tokens": 5248}, "stop_reason": "tool_calls", "response_id": "chatcmpl-example-1"},
    {"kind": "tool_continuation", "upstream_id": "example-upstream", "model": "example-model", "status": 200, "duration_ms": 950.6, "usage": {"prompt_tokens": 6300, "completion_tokens": 120, "total_tokens": 6420}, "stop_reason": "stop", "response_id": "chatcmpl-example-2"}
  ],
  "tools": [{"round": 1, "name": "openviking_search", "outcome": "done", "duration_ms": 142.7, "result_bytes": 5120, "arguments": {"query": "发布日期"}, "result": "计划于 5 月 20 日发布。……", "result_truncated": true}],
  "degradations": []
}
```

| 回复 | 键的位置 |
| --- | --- |
| JSON 回复或[网关错误](../../reference/api/gateway.md#model-route-errors) | 顶层。JSON 回复会重新序列化，数字写法可能不同 |
| Chat Completions 流 | 最后一个 chunk，它会与 `[DONE]` 一起到达 |
| Messages 流 | `message_stop` 的 data |
| Responses 流 | `response.completed`、`response.incomplete` 或 `response.failed` 的 `response` 对象 |
| 网关在 Chat Completions 或 Messages 流中追加的错误事件 | 与 `error` 同级 |

没有值的字段会省略；`upstream_calls`、`tools`、`degradations` 可能为空列表：

| 字段 | 内容 |
| --- | --- |
| `request_id` | 与响应头 `X-OpenViking-Request-Id` 相同 |
| `context.applied`、`.reason` | 对话上下文是否生效（未召回到内容时也为 `true`），以及未生效的原因（见下表）。请求在此之前失败则没有 `context` |
| `context.recall_count`、`.recall_reason` | 本次请求新召回的上下文条数（记忆、资源、技能）与结果：`recalled`、`empty`、`disabled`、`budget`、`recall_timeout` 或 `openviking_*` 错误 |
| `context.compaction_tokens`、`.compaction_failed` | 本次请求所写摘要的估算 Token 数，以及压缩失败的原因 |
| `timings_ms` | 单位毫秒。`auth`：校验密钥；`read`：接收请求体；`route`：选择上游；`prepare.total`：准备上下文，其中包含 `prepare.recall` 与 `prepare.compaction`；`seal`：全部[密钥封存](overview.md#seal-secrets)耗时，部分已计入 `prepare.total`；`upstream_ttfb`：实际作答的上游首次响应的耗时 |
| `upstream_calls[]` | 按顺序列出服务商调用。`kind` 为 `model`、`tool_continuation` 或 `summary`；`usage` 为服务商上报的 Token 数；`error` 为网关原因码。Responses 调用以 `provider_status` / `incomplete_reason` 代替 `stop_reason` |
| `tools[]` | 按顺序列出[内置工具](#openviking-tools)调用。`outcome` 为 `done`、`failed`、`skipped`（未执行）或 `unknown`（未得到结果，写操作可能已生效）。`result_bytes` 为调用返回文本的大小 |
| `tools[].arguments`、`.result` | 模型传入的参数（通常是对象，不是 JSON 对象时为字符串），以及调用返回的文本，最多 4096 字节，截断时带 `result_truncated: true`。开启[密钥封存](overview.md#seal-secrets)时不返回 `result`，`arguments` 保留引用 |
| `tools[].reason` | 未执行：`tools_closed`、`round_limit`、`token_budget`、`history_budget`。结果未知：`timeout`、`receipt_missing`。失败：错误码，如 `invalid_arguments`、`tool_error`、`openviking_http_503`。`reused_receipt` 表示沿用此前一次尝试的结果 |
| `failover[]` | 切换前放弃的上游：`upstream_id`、`status`、`reason`，摘要调用另有 `kind: "summary"`。仅在发生故障转移时出现 |
| `degradations[]` | [降级标记](operations.md#cache-compaction-and-degraded)，同 `X-OpenViking-Degraded` |

| `context.reason` | 含义 |
| --- | --- |
| `responses_store_enabled` / `responses_server_state` | Responses 未设 `store: false`，或使用了 `previous_response_id`、`conversation`、`background` |
| `plugin_present` | 该对话已启用原生 OpenViking 插件，且无可回放内容 |
| `auxiliary_request` | 客户端的辅助请求，且无可回放内容 |
| `subagent_request` | 子 Agent 请求，且无可回放内容 |
| `compressed_body` | 请求带 `Content-Encoding` |
| `unsafe_json` | 请求体为空或无法安全解析 |
| `probe` | 前置服务的连通性探测 |
| `prepare_timeout` / `memory_store_failure` | 准备上下文超时或失败，模型调用不带上下文 |

- **绝不包含**：召回上下文的原文与 URI、服务商错误消息、上游地址，以及网关与服务商的密钥。
- **不带该键**：原样透传的服务商错误体与 `error` 事件；压缩或非 JSON 的服务商回复；中途断开且网关未追加错误事件的流；没有 `finish_reason` 的 Chat Completions 流，以及缺少结束事件的 Messages、Responses 流；`count_tokens` 等其他路由。
- **在客户端读取**：非流式回复中它是一个额外字段，如 Python SDK 的 `reply.openviking_diagnostics`。流式回复请直接读结束事件：部分辅助方法重组的最终消息（如 Anthropic 的 `get_final_message()` / `finalMessage()`）不含它。许多客户端会完整打印网关错误体，其中也包括该对象。

## 客户端配置指南 {#client-setup}

### Claude Code {#claude-code}

```bash
export ANTHROPIC_BASE_URL=https://ov.example.com/context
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
name = "OpenViking Context API"
base_url = "https://ov.example.com/context/v1"
wire_api = "responses"
env_key = "OPENVIKING_GATEWAY_KEY"
```

Codex 探测 WebSocket 遇 HTTP 426 后自动回退 HTTP。用 ChatGPT 订阅可将 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 配为*自定义* **Responses** 上游。

### 聊天客户端与 SDK {#chat-clients-and-sdks}

```python
from openai import OpenAI

client = OpenAI(base_url="https://ov.example.com/context/v1", api_key="<gateway-key>")
reply = client.chat.completions.create(
    model="<model>",
    messages=[{"role": "user", "content": "发布日期最后定在哪天？"}],
    extra_headers={"X-OpenViking-Session": "chat-42"},
)
```

- Chat Completions 流式建议带 `"stream_options": {"include_usage": true}`；Responses 须带完整历史且 `store: false`；Anthropic 指向 `…/context`。
- 嵌入应用可发 `X-OpenViking-Session-Prefix: <prefix>`（1–32 位字母/数字/`_`/`-`）定制保存会话名前缀。
- 流式中途上游超时/断连时，网关追加原生错误事件（`error` / `response.failed`）并关闭流。

### Open WebUI {#open-webui}

在 **Admin Panel → Settings → Connections** 填 `https://ov.example.com/context/v1` + 网关密钥，加自定义请求头 `{"X-OpenViking-Session":"{{CHAT_ID}}","X-OpenViking-Task":"{{TASK}}"}`，并设环境变量 `RAG_SYSTEM_CONTEXT=true`（共用连接的用户共享记忆）。

### OpenCode、pi 与 DSH {#opencode-pi-dsh}

关闭原生插件后在各自配置中添加 `openviking` 服务商并导出 `OPENVIKING_GATEWAY_KEY`（完整片段可在 Studio **接入**页复制）：
- **OpenCode**（`~/.config/opencode/opencode.json`）：`baseURL: "https://ov.example.com/context/v1"`，`apiKey: "{env:OPENVIKING_GATEWAY_KEY}"`，`npm` 按协议选 `@ai-sdk/openai-compatible` / `@ai-sdk/openai` / `@ai-sdk/anthropic`。
- **pi**（`~/.pi/agent/models.json`）：`apiKey: "$OPENVIKING_GATEWAY_KEY"`，`api` 选 `openai-completions` / `openai-responses`（`…/context/v1`）或 `anthropic-messages`（`…/context`）。
- **DSH**（`cordis.patch.yml`）：在 `llm-pi-ai → providers.openviking` 使用与 pi 相同的 `api`/`baseURL` 及 `apiKeyEnv: OPENVIKING_GATEWAY_KEY`。

### OpenClaw 与 Hermes {#openclaw-and-hermes}

关闭原生插件后配置模型服务商（网关自动跳过心跳、定时任务与子 Agent 唤醒）：
- **OpenClaw**：`models.providers.openviking` 配 `baseUrl`、`api`、`apiKey` 并将 `agents.defaults.model.primary` 设为 `openviking/<model>`。
- **Hermes**（`config.yaml`）：配 `api: "https://ov.example.com/context/v1"`、`api_key` 与 `session_affinity_header: X-OpenViking-Session`（切勿在 `extra_headers` 写死会话 ID）。

### 火山方舟与 BytePlus 方舟 SDK {#ark-sdks}

直接替换地址与密钥，原生兼容 `/api/v3/*` 与 `/api/compatible/v1/messages`：

```python
from volcenginesdkarkruntime import Ark

client = Ark(base_url="https://ov.example.com/context/api/v3", api_key="<gateway-key>")
```

## 验证接入与对话识别机制 {#conversation-recognition}

连发两条消息，在 Studio **请求日志**核对两条均为 `200`、同一**对话**且**保存**为**正常**。对话识别按优先级取首个存在的请求头：
`X-OpenViking-Session` → `thread-id` → `x-claude-code-session-id` → `x-opencode-session-id` → `x-deepseek-harness-session-id` → `Ark-Agent-Session-Id` → `x-session-id` → `session-id` → `session_id`（nginx 需 `underscores_in_headers on`），均无则按最近助手回复反查。

## 内置 OpenViking 工具 {#openviking-tools}

![网关在单条回复内循环执行 OpenViking 工具并在下一轮原样回填](/gateway/tool-loop.zh.svg)

配置与上游均开启 **OpenViking 工具**（默认开）时，网关在回复内直接代执行 `openviking_*` 工具并在下一轮原样回填结果；客户端自有工具原样交回客户端。

### 可用工具、提示行与风控 {#choose-tools}

工具自动同步自 OpenViking MCP（加 `openviking_` 前缀）：`find`、`search`、`grep`、`glob`、`session_history`、`list`、`tree`、`read`、`remember`、`write`、`edit`、`add_resource`、`add_skill`、`rm`、`mv`、`download`。

> **风控警告**：勾选的工具**不经客户端确认**直接执行（全选约占 3,500 Token）。聊天应用建议取消 `rm`/`mv`（旧配置禁 `forget` 时自动同禁 `rm`/`mv`），或在配置上设 `tools_read_only: true`（仅 API）只提供标为只读的工具；需逐次审批请改用插件或 MCP。开启**显示工具调用**时会在回复中展示单行进度（如 `> OpenViking find: "..." — done`）。

### 客户端要求与不提供工具的原因 {#client-requirements}

客户端须每轮回传完整历史（Responses 须 `store: false`）。工具开关在首个可用请求锁定，跳过原因见日志 `tool_skip_reason`：

| `tool_skip_reason` | 原因 |
| --- | --- |
| `tools_require_full_history` | Responses 未设 `store: false` 或缺完整历史 |
| `upstream_tools_disabled` | 上游关闭了**允许 OpenViking 工具** |
| `tools_multiple_choices` / `tools_structured_output` | `n > 1` 或要求结构化输出 |
| `tools_non_function` / `tools_forced_choice` | 非 function 工具或 `tool_choice` 非 `auto`/`none` |
| `deepseek_reasoning_history_required` | DeepSeek 思考模式缺推理历史（在上游开启**补全推理内容回传**） |
| `tool_name_collision` | 客户端已有 OpenViking 工具 |
| `tools_unavailable` / `tools_not_selected_at_session_start` | 工具拉取失败或配置未选任何工具 |

### 导入文件与技能 {#import-files-and-skills}

开启 `add_resource` / `add_skill` 后支持三种导入：**URL 直接导入**；**客户端 shell 上传**（返回 `<public_url>/context/uploads` 一次性链接，或设 `mcp_file_links: direct`）；**消息附件内嵌 `base64`/`text`**（不抓附件外链，受 `max_body_bytes` 限制）。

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
