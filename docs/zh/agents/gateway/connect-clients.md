---
description: 将 Claude Code、Codex、聊天应用与 SDK 接入 OpenViking 网关，配置内置 OpenViking 工具与长对话压缩。
---

# 接入客户端与内置工具

任何客户端接入 OpenViking 网关都需要三项配置：**网关地址**（`<server>/gateway`）、**网关密钥**（`ovgw_…`，开启 `openviking_keys: true` 时也可用用户的 OpenViking API Key），以及绑定到该密钥、匹配协议与模型的已启用**上游**。

所有客户端均须满足两条前提：
- 不能直接使用订阅账号登录，须配置服务商 API Key 上游或订阅反向代理（如 Codex 通过 [CLIProxyAPI](#codex-cli) 使用 ChatGPT 订阅）。
- OpenAI **Responses** 客户端每轮必须发送完整历史并设置 `store: false`。

## 客户端设置一览 {#client-settings}

将示例中的 `https://ov.example.com/gateway` 替换为你的网关地址（可在 Studio **接入**标签页复制）。Anthropic 客户端不加 `/v1`；OpenAI 兼容客户端加 `/v1`；方舟 SDK 加 `/api/v3` 或 `/api/compatible`。

| 客户端 | 上游协议 | Base URL | 对话识别方式 |
| --- | --- | --- | --- |
| [Claude Code](#claude-code) | Anthropic Messages | `https://ov.example.com/gateway` | Claude Code 会话请求头 |
| [Codex CLI](#codex-cli) | Responses | `https://ov.example.com/gateway/v1` | Codex 会话请求头 |
| [聊天客户端与 SDK](#chat-clients-and-sdks) | Chat Completions（或对应 API） | `https://ov.example.com/gateway/v1` | `X-OpenViking-Session`（建议发送） |
| [Open WebUI](#open-webui) | Chat Completions | `https://ov.example.com/gateway/v1` | `X-OpenViking-Session` 请求头 |
| [OpenCode](#opencode-pi-dsh) | 三种均可 | `https://ov.example.com/gateway/v1` | OpenCode 会话请求头 |
| [pi / DSH](#opencode-pi-dsh) | 三种均可 | `…/gateway/v1`（Anthropic 用 `…/gateway`） | Responses 用会话头，其余按历史匹配 |
| [OpenClaw 与 Hermes](#openclaw-and-hermes) | Chat Completions 或 Anthropic | `…/gateway/v1`（Anthropic 用 `…/gateway`） | 按历史匹配；Hermes 支持 `session_affinity_header` |
| [方舟 / ModelArk SDK](#ark-sdks) | 三种均可 | `…/gateway/api/v3` 或 `…/gateway/api/compatible` | 取决于客户端发送的请求头 |

## 常用请求头 {#common-headers}

所有 `X-OpenViking-*` 请求头在转发给服务商前均会被剥离。

### 客户端自带服务商 API Key {#bring-your-own-provider-key}

上游配置为**每个客户端自带 API Key**（`auth_mode: passthrough`）时，客户端 API Key 处仍填网关密钥，并在每个请求中通过 `X-OpenViking-Upstream-Key` 传入自己的服务商 API Key（缺失返回 `401 upstream_key_missing`）。

### 覆盖上下文配置 {#override-profile-settings}

配置开启**允许客户端覆盖设置**（默认开启）时，客户端可在新对话首个请求中通过 `X-OpenViking-Context` 发送 JSON 对象修改配置项，如 `{"recall":false}` 或 `{"disabled_tools":["rm","mv"]}`。工具权限只能收窄不能放宽，且无法修改 `name`、`client_overrides`、`seal_secrets`、`enroll_tool_secrets`。详见[客户端覆盖设置](studio-management.md#client-overrides)。

### 按 Peer 区分记忆 {#peer}

同一把网关密钥服务多个交互对象（如机器人面对多个用户）时，按请求传入 `X-OpenViking-Actor-Peer: <peer-id>`（单段路径，仅含字母、数字、`_`、`.`、`-` 及至多一个 `@`，非法返回 `400 peer_invalid`）；未传时回退至密钥的 `default_peer_id`。

- 召回时叠加该 Peer 记忆，保存时为用户消息打上 `peer_id`（助手回复不带 Peer）。
- 默认（`recall_peer_scope: "all"`）其他 Peer 记忆仍可能以略低权重被召回，工具也不收窄。将 **Peer 范围**设为**仅当前 Peer**（`recall_peer_scope: "actor"`，或通过 `X-OpenViking-Context` 覆盖）后，召回与 OpenViking 工具都会排除其他 Peer 记忆。
- Peer 仅收窄召回范围，**不构成访问边界**（持钥者可任填 Peer，且会话记录包含所有 Peer 消息）。需要真正隔离请[每人签发一把密钥](studio-management.md#issue-a-key)。

### 各客户端添加自定义请求头 {#add-a-header}

| 客户端 | 添加方式 |
| --- | --- |
| Claude Code | `export ANTHROPIC_CUSTOM_HEADERS=$'X-OpenViking-Upstream-Key: <key>\nX-OpenViking-Context: {"recall":false}'` |
| Codex CLI | 在 `[model_providers.openviking]` 下使用 `http_headers = { "X-OpenViking-Context" = '{"recall":false}' }` 或 `env_http_headers = { "X-OpenViking-Upstream-Key" = "PROVIDER_API_KEY" }` |
| OpenAI / Anthropic SDK | 客户端 `default_headers` 或单次请求 `extra_headers` |
| Open WebUI | 写入连接的自定义请求头 JSON |

## 客户端配置指南 {#client-setup}

### Claude Code {#claude-code}

```bash
export ANTHROPIC_BASE_URL=https://ov.example.com/gateway
export ANTHROPIC_AUTH_TOKEN='<gateway-key>'
export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1
```

- 不要在地址末尾加 `/v1`，Claude Code 会自行拼接。
- `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` 标记子 Agent、压缩和后台请求，避免网关对其召回或保存。
- 上游需接受 Claude Code 请求的模型名（模型列表留空、显式列出或配置别名）；Claude 订阅令牌会被拒绝。
- 若同时装了 OpenViking Claude Code 插件，网关会[自动退让](overview.md#when-both-are-in-use)；仅接入 OpenViking MCP 时，网关照常召回与保存并隐藏重复工具。

### Codex CLI {#codex-cli}

在 `~/.codex/config.toml` 中添加服务商（顶层键须位于所有 `[section]` 之前）：

```toml
model_provider = "openviking"
model = "<model>"

[model_providers.openviking]
name = "OpenViking Gateway"
base_url = "https://ov.example.com/gateway/v1"
wire_api = "responses"
env_key = "OPENVIKING_GATEWAY_KEY"
```

```bash
export OPENVIKING_GATEWAY_KEY='<gateway-key>'
```

绑定的上游须使用 **Responses** 协议。Codex 先尝试 WebSocket（网关返回 HTTP 426）后自动回退至 HTTP；`codex resume` 通过其会话头延续同一对话。

**Codex 使用 ChatGPT 订阅**：运行并登录 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)，在 Studio 中添加为*通用* **Responses** 上游并填入 CLIProxyAPI 密钥，签发绑定该上游的网关密钥即可。（其他订阅服务请自行确认服务条款。）

### 聊天客户端与 SDK {#chat-clients-and-sdks}

将任意 OpenAI 兼容客户端指向 `https://ov.example.com/gateway/v1`，填入 `<gateway-key>` 并建议传入 `X-OpenViking-Session`：

```python
from openai import OpenAI

client = OpenAI(base_url="https://ov.example.com/gateway/v1", api_key="<gateway-key>")
reply = client.chat.completions.create(
    model="<model>",
    messages=[{"role": "user", "content": "发布日期最后定在哪天？"}],
    extra_headers={"X-OpenViking-Session": "chat-42"},
)
print(reply.choices[0].message.content)
```

- 流式调用 Chat Completions 时请附带 `"stream_options": {"include_usage": true}`，以便 Studio 展示用量并让压缩准确评估窗口。
- 嵌入网关的应用可发送 `X-OpenViking-Session-Prefix: <prefix>`（1–32 位字母/数字/`_`/`-`，字母或数字开头；非法值返回 `400 session_prefix_invalid`），将网关保存的 OpenViking 会话命名为 `<prefix>-<随机十六进制>` 而非 `gateway-<随机十六进制>`。前缀在首次保存该对话时锁定（重置采集后仍沿用），不转发给服务商。
- Anthropic SDK 指向 `https://ov.example.com/gateway`；Responses SDK 指向 `https://ov.example.com/gateway/v1`，每轮发送完整历史并设置 `store: false`。
- 若服务商在流式中途中断或无响应（超过 `upstream_timeout_seconds` 或断连），网关会追加协议原生错误事件（`error` 或 `response.failed`）并正常关闭流（此时 HTTP 状态码已是 `200`）。

### Open WebUI {#open-webui}

1. 在 **Admin Panel → Settings → Connections** 添加 OpenAI 兼容连接，Base URL 填 `https://ov.example.com/gateway/v1`，填入网关密钥。
2. 添加自定义请求头，以按聊天划分对话并识别后台任务：
   ```json
   {
     "X-OpenViking-Session": "{{CHAT_ID}}",
     "X-OpenViking-Task": "{{TASK}}"
   }
   ```
3. 在 Open WebUI 环境变量设置 `RAG_SYSTEM_CONTEXT=true`，让附件检索结果放进 system 消息而不临时改写用户消息。

注意：共用同一连接的所有 Open WebUI 用户会共享该网关密钥对应用户的记忆；若有未识别的后台任务显示为**新消息**，请把任务模型指向不经过网关的连接。

### OpenCode、pi 与 DSH {#opencode-pi-dsh}

- **OpenCode**（`~/.config/opencode/opencode.json`，`baseURL` 固定为 `https://ov.example.com/gateway/v1`，导出 `OPENVIKING_GATEWAY_KEY`）：
  ```json
  {
    "provider": {
      "openviking": {
        "npm": "@ai-sdk/openai-compatible",
        "name": "OpenViking",
        "options": {
          "baseURL": "https://ov.example.com/gateway/v1",
          "apiKey": "{env:OPENVIKING_GATEWAY_KEY}"
        },
        "models": {
          "<model>": {}
        }
      }
    }
  }
  ```
  使用 Responses 时改 `npm` 为 `@ai-sdk/openai`，Anthropic Messages 改为 `@ai-sdk/anthropic`。
- **pi**（`~/.pi/agent/models.json`，导出 `OPENVIKING_GATEWAY_KEY` 并保留开头的 `$`）：
  ```json
  {
    "providers": {
      "openviking": {
        "baseUrl": "https://ov.example.com/gateway/v1",
        "apiKey": "$OPENVIKING_GATEWAY_KEY",
        "api": "openai-completions",
        "models": [
          {
            "id": "<model>"
          }
        ]
      }
    }
  }
  ```
  协议映射：Chat Completions → `openai-completions`（`…/gateway/v1`）、Responses → `openai-responses`（`…/gateway/v1`）、Anthropic Messages → `anthropic-messages`（`…/gateway`，不带 `/v1`）。
- **DSH（DeepSeek Harness）**（`dsh web` 编辑 `~/.dsh/profiles/web/cordis.patch.yml`，桌面端编辑 `…/desktop/cordis.patch.yml`）：在 `id: llm-pi-ai` → `config.providers.openviking` 中使用与 pi 相同的 `api`/`baseURL`，配置 `apiKeyEnv: OPENVIKING_GATEWAY_KEY`（多协议须分别声明；桌面端需在 `~/.zprofile`/`~/.zshrc` 或 Windows `setx` 写入环境变量并重启）。

若要由网关接管记忆，请先关闭 OpenCode、pi 或 DSH 原生的 OpenViking 插件/扩展。

### OpenClaw 与 Hermes {#openclaw-and-hermes}

先关闭原生 [OpenClaw 或 Hermes 插件](../overview.md)，再将网关配置为模型服务（Chat Completions 用 `…/gateway/v1`，Anthropic Messages 用 `…/gateway`）：

```json5
// OpenClaw
{
  models: {
    providers: {
      openviking: {
        baseUrl: "https://ov.example.com/gateway/v1",
        api: "openai-completions",
        apiKey: "<gateway-key>",
        models: [{ id: "<model>" }],
      },
    },
  },
  agents: { defaults: { model: { primary: "openviking/<model>" } } },
}
```

```yaml
# Hermes profile config.yaml
providers:
  openviking:
    api: "https://ov.example.com/gateway/v1"
    api_key: "<gateway-key>"
    session_affinity_header: X-OpenViking-Session
```

Hermes 请务必使用 `session_affinity_header: X-OpenViking-Session`（不要在 `extra_headers` 写死会话 ID，`extra_headers` 仅用于 `X-OpenViking-Actor-Peer` 等静态头）。网关会自动跳过它们的心跳、记忆刷盘、技能复盘、定时任务和子 Agent 唤醒请求。

### 火山方舟与 BytePlus 方舟 SDK {#ark-sdks}

只需替换地址与密钥，网关直接兼容方舟原生路径（`/api/v3/chat/completions`、`/api/v3/responses`、`/api/v3/models`、`/api/compatible/v1/messages`）：

| 原地址 | 网关地址 |
| --- | --- |
| `https://ark.cn-beijing.volces.com/api/v3` 或 `https://ark.ap-southeast.bytepluses.com/api/v3` | `https://ov.example.com/gateway/api/v3` |
| `https://ark.cn-beijing.volces.com/api/compatible`（Anthropic 兼容） | `https://ov.example.com/gateway/api/compatible` |

```python
from volcenginesdkarkruntime import Ark

client = Ark(base_url="https://ov.example.com/gateway/api/v3", api_key="<gateway-key>")
```

## 验证接入与对话识别机制 {#conversation-recognition}

在同一聊天里连续发两条消息，在 Studio **请求日志**页确认：两条均为**新消息**、状态 `200`、归属同一个**对话**且**保存**为**正常**。

网关按 OpenViking 用户与 API 协议隔离对话，并按如下顺序取首个存在的请求头识别对话：

1. `X-OpenViking-Session`
2. `thread-id`
3. `x-claude-code-session-id`（Claude Code）
4. `x-opencode-session-id`（OpenCode）
5. `x-deepseek-harness-session-id`（内置 DeepSeek 服务商的 DSH）
6. `Ark-Agent-Session-Id`（在每次模型调用携带会话标识的托管 Agent 运行时）
7. `x-session-id`
8. `session-id`（Codex CLI、使用 Responses 的 pi）
9. `session_id`（使用 Responses 的 DSH；nginx 等反向代理需配置 `underscores_in_headers on`）

若均不存在，网关根据历史中最近一条助手回复反查唯一匹配对话。重试、重新生成或内容相同会引发歧义，能设置请求头的客户端建议始终发送 `X-OpenViking-Session`。

## 内置 OpenViking 工具 {#openviking-tools}

上下文配置开启 **OpenViking 工具**且上游开启**允许 OpenViking 工具**（两者默认开启）后，模型可在回答过程中主动检索、读取、写入和导入 OpenViking 资料——即使客户端本身完全不支持工具或 MCP。

![网关在单条回复内循环执行 OpenViking 工具并在下一轮原样回填](/gateway/tool-loop.zh.svg)

网关拦截 `openviking_*` 调用，用用户本人的 OpenViking API Key 执行并将结果回传模型直至回复完成，随后在下一轮原样回填工具调用与结果以维持提示词缓存。客户端自有工具（如 Bash）原样交由客户端执行。

### 可用工具、提示行与风控 {#choose-tools}

工具清单直接来自 OpenViking 服务提供的 MCP 工具（统一加 `openviking_` 前缀）：

- **检索与历史**：`find`、`search`、`grep`、`glob`、`session_history`
- **浏览与读取**：`list`、`tree`、`read`
- **写入与导入**：`remember`、`write`、`edit`、`add_resource`、`add_skill`
- **文件操作**：`rm`、`mv`（另有 `download`，返回一次性 `curl` 命令，需客户端具备 shell 工具）

> **警告**：勾选的工具**不经过客户端权限确认**即直接执行，含写入与删除工具（`rm`、`mv`）。新建配置默认全选（约占 3,500 输入 Token），请在**上下文配置 → OpenViking 工具**中取消不需要或高风险的工具（聊天应用建议至少取消 `rm` 与 `mv`；旧版配置若 `disabled_tools` 含 `forget`，升级后会自动同时禁用 `rm` 与 `mv`，可在 Studio 中分别开启）。需要逐次审批时请改用 [Agent 插件](../overview.md)或 [MCP](../mcp.md)。

root 用户在 Studio 查看工具说明：OpenViking 不允许 root 密钥拉取工具列表，请先在该账号签发一把网关密钥（或以用户/账号管理员登录）以加载工具清单。

开启**显示工具调用**（默认开启）时，用户在回复中会看到单行提示（模型不可见、也不保存至 OpenViking），结尾标注 `done`、`failed` 或 `skipped`：

```text
> OpenViking find: "上次定的发布日期" — done
> OpenViking read: viking://user/alice/memories/release.md — done
```

### 客户端要求与不提供工具的原因 {#client-requirements}

客户端每轮必须回传完整历史：Chat Completions 与 Anthropic Messages 回传完整 `messages`（保留 thinking 与 signature 块）；Responses 须设置 `store: false` 并回传完整 `input` 与返回的 `output`（不能用 `item_reference`、`previous_response_id`、`conversation` 或 `background`）。若代码执行类客户端（如 Codex `exec`）尝试在代码内调用 `tools.openviking_*`，网关会提示模型一次改用直接工具调用。

是否提供工具在首个可用请求时确定（后续固定，仅当客户端后续暴露自有 OpenViking 工具时才会关闭）。**请求日志**详情会展示 `tool_skip_reason`：

| 跳过原因（`tool_skip_reason`） | 含义 |
| --- | --- |
| `tools_require_full_history` | Responses 请求未设 `store: false` 或缺少完整历史。 |
| `upstream_tools_disabled` | 上游关闭了**允许 OpenViking 工具**（立即生效）。 |
| `tools_multiple_choices` / `tools_structured_output` | 请求 `n > 1` 或要求结构化输出（`response_format` / `text.format` / `output_config.format`）。 |
| `tools_non_function` / `tools_forced_choice` | 传入非 function 工具，或 `tool_choice` 非 `auto`/`none`。 |
| `deepseek_reasoning_history_required` | DeepSeek 开启思考模式且历史缺失推理内容；在上游开启**补全推理内容回传**或关闭思考模式。 |
| `tool_name_collision` | 客户端已有 OpenViking 工具（MCP 服务名或工具名含 `openviking`、前缀工具定义含 `viking://`，或工具重名）。 |
| `tools_unavailable` / `tools_not_selected_at_session_start` | 工具清单加载失败（下个可用请求重试，最快每 30 秒一次）或配置未勾选任何工具。 |

### 导入文件与技能 {#import-files-and-skills}

勾选 `add_resource` / `add_skill` 后：
- **URL**：直接导入。
- **通过客户端 shell 工具**（`bash`、`shell`、`exec_command`、`terminal`、`run_command`）：返回位于 `<public_url>/gateway/uploads` 的一次性上传链接（`download` 使用 `/gateway/downloads`）。请配置客户端可达的 `public_url`，或将 `mcp_file_links` 设为 `direct` 并配置服务端 `OPENVIKING_PUBLIC_BASE_URL`。上传受 `max_body_bytes`（默认 256 MiB）限制。
- **通过消息附件**：无需 shell 工具，直接导入 Chat Completions `file.file_data`、Responses `input_file`、Anthropic `document.source` 中内嵌的 `base64`/`text` 数据（或 Open WebUI 提取的文本）。不抓取附件中的远程 URL 或服务商文件 ID。

### 工具上限与失败处理 {#tool-limits}

位于**上下文配置 → OpenViking 工具 → 高级设置**（留空表示不限）：

| 上限 | 默认值 | 触发行为 |
| --- | --- | --- |
| **每次请求的工具轮数** / **Token 预算** | 不限 | 拒绝后续 OpenViking 调用，模型基于已有结果与客户端工具完成回答（Token 预算仅计新增工具轮次与输出，并非计费上限）。 |
| **单次调用超时** | 30 秒 | 该次调用向模型返回错误。 |
| **结果大小上限** | 65,536 字节 | 截断工具输出。 |
| **总时长** | 不限 | 整次请求失败（`504 tool_loop_timeout` / 流错误事件）。非流式请求在客户端断开后仍会继续，建议为其配置**总时长**。 |

单次工具失败会作为错误结果交回模型继续作答。仅当后续模型调用被拒、模型持续调用不可用/已拒工具或超出**总时长**/`upstream_timeout_seconds` 时整次回复失败（`hidden_tool_loop_failed`），返回流错误事件（`error`/`response.failed`，类型 `upstream_*` 或 `gateway_tool_error`）、服务商原错误（非流式被拒）、`504` 或 `502` JSON。重试调用复用首次结果，中断的写入不自动重做。

## 长对话与压缩 {#long-conversations}

压缩（**上下文配置 → 长对话**，默认开启）会在新用户消息或工具步骤的估算用量（上轮服务商上报用量 + 新增消息）达到**压缩时机**（窗口的 `0.9`）时摘要较早历史。辅助请求、子 Agent、Token 计数和单次请求内的 OpenViking 工具调用与结果不触发压缩。

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| **压缩** | 开启 | 接近上下文窗口时用摘要替换早期历史。 |
| **压缩时机** | `0.9` | 触发压缩的窗口占比。 |
| **摘要长度上限** | `8,000` Token | 摘要上限（网关额外预留 16,000 Token——或客户端指定的思考预算——供思考模型输出）。 |
| **默认上下文窗口** | 未设置（默认按 `1,000,000`） | 上游未列出模型时的回退窗口。 |
| **Agent 自管上下文窗口** | 关闭 | 实验性功能：由模型自行开启新窗口。 |

### 设置模型的上下文窗口 {#context-window}

窗口解析顺序：（1）上游**模型 → 上下文窗口**（按别名映射后的上游模型名匹配，立即生效）；（2）配置**默认上下文窗口**（仅新对话生效）；（3）默认 `1,000,000` Token。**窗口小于 1M 的模型务必手动配置**，否则压缩偏晚会导致服务商拒绝。在**请求日志**展开**上下文窗口**行核对（`约 X / N Token`）。

### 压缩如何工作与查找被压缩内容 {#how-compaction-works}

网关向同一上游和模型额外发一次非流式摘要请求（保持系统提示词、工具和思考设置以命中提示词缓存；超时为 `summary_timeout_seconds`，默认 `600` 秒）。新用户消息截断点在该消息之前，工具步骤在最新工具结果之后。**截断点前原文不保留**（保护 Claude 思考签名），而会话初始上下文中的网关说明、soul 与用户画像随摘要保留。每次压缩多一次计费调用和一次缓存未命中。

开启**保存对话**时，轮中截断前的历史会立即写入 OpenViking，摘要末尾附带回查指引：
- **有 `openviking_session_history`**：按原文检索本段对话会话（不传 `session` 时自动覆盖当前会话及至多 5 个历史会话），若截断前有未保存消息则追加提醒。单窗口查询结果上限为 `max(窗口的 20%, 8,000 Token)`。升级带 `session_history` 的 OpenViking Server 前请先升级网关（或暂在配置中取消勾选 `session_history`）。
- **无 `session_history`**：附带针对 `viking://user/<user_id>/sessions/<session_id>/` 的 `openviking_grep` + `openviking_read` 检索方法。

### 压缩失败与副作用 {#compaction-failures}

摘要失败（超时、HTTP 错误、调用工具、空回复或长度截断）时，网关改发完整历史、标记 `compaction_failed`，并在 **60 秒**内跳过该对话的压缩重试（`backoff`）；唯一例外是 `still_over_threshold`，会保留已生成摘要并同样退避 60 秒。各失败原因见[排障](operations.md#cache-compaction-and-degraded)。

需留意的副作用：
- **Working Memory**：OpenViking 0.5.0+ 上，网关提交传入 `enable_working_memory=false`（开启 `openviking_auto_commit: true` 时遵循用户策略）。
- **召回预算清零**：每次压缩后**单个上下文窗口预算**重新计算。
- **请求大小上限**：客户端仍会发送完整历史，超过 `max_body_bytes`（默认 256 MiB）返回 HTTP 413。

### 实验性：Agent 自管上下文窗口 {#agent-managed-context-windows}

在**上下文配置 → 长对话**开启 **Agent 自管上下文窗口**（需启用 OpenViking 工具），让模型使用两个额外工具自行管理窗口：
- `openviking_new_context(reason, notes, next_steps)`：以含交接摘要的新窗口头部信息替换已有历史（须单独一轮调用；立即保存之前历史；造成一次缓存未命中，无额外摘要调用）。
- `openviking_context_remaining()`：返回窗口号、估算已用/剩余 Token、轮数、间隔时长及建议。

网关会在用户消息后追加 `[context-status]` 状态行，在**软提醒时机**（`0.7`）提醒一次，在**硬提醒时机**（`0.85`）每步持续提醒；若开启普通压缩则仍作为兜底。

## 下一步 {#next-steps}

- [在 Studio 中管理网关](studio-management.md)：配置上游、上下文配置、密钥并查看请求日志。
- [部署运维与排障](operations.md)：排查连接、工具或压缩相关异常。
- [网关配置参考](../../reference/config/gateway.md)：查阅全部配置项与取值范围。
