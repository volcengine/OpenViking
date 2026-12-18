---
description: 把 Claude Code、Codex、聊天应用、SDK 等客户端接入 OpenViking 网关，并检查接入是否生效。
---

# 把客户端接入 OpenViking 网关

本页按客户端给出具体配置，以及验证配置是否生效的方法。每个客户端都需要三样东西：网关地址、网关密钥（部署方开启 `openviking_keys` 时，也可以用用户的 OpenViking API 密钥，见[直接使用 OpenViking API 密钥](09-gateway-keys.md#openviking-keys)），以及这把密钥绑定的一个已启用上游——它要支持客户端使用的协议，并提供客户端请求的模型。还没有网关密钥？先看[快速上手](02-quickstart.md)。

以下两条限制对所有客户端都适用：

- 客户端不能用订阅账号登录网关。上游需要配置服务商的 API Key，或者接一个订阅反代：Codex 可以通过 CLIProxyAPI 上游使用 ChatGPT 订阅（见[使用 ChatGPT 订阅](#codex-chatgpt-subscription)）。其他订阅服务请自行确认其使用条款（另见[使用须知](01-how-it-works.md#what-to-expect)）。
- 使用 Responses 的客户端，每个请求都必须带上完整的对话历史（见[客户端要求](04-openviking-tools.md#client-requirements)）。

## 客户端设置一览 {#connect-clients}

网关地址是服务地址加上 `/gateway`。在 Studio 中，OpenViking 网关页面顶部和**接入**标签页都会显示它。下面的示例用 `https://ov.example.com/gateway`，请换成你自己的地址。Anthropic 客户端直接使用网关地址，OpenAI 兼容客户端在后面加 `/v1`，方舟 SDK 加 `/api/v3`。

| 客户端 | 上游协议 | Base URL | 对话识别方式 |
| --- | --- | --- | --- |
| [Claude Code](#claude-code) | Anthropic Messages | `https://ov.example.com/gateway` | Claude Code 的会话请求头 |
| [Codex CLI](#codex-cli) | Responses | `https://ov.example.com/gateway/v1` | Codex 的会话请求头 |
| [聊天客户端和 SDK](#chat-clients-and-sdks) | Chat Completions（或 SDK 使用的 API） | `https://ov.example.com/gateway/v1` | `X-OpenViking-Session`，需要自己发送 |
| [Open WebUI](#open-webui) | Chat Completions | `https://ov.example.com/gateway/v1` | 在连接上配置 `X-OpenViking-Session` 请求头 |
| [OpenCode](#opencode) | Chat Completions、Anthropic Messages 或 Responses | `https://ov.example.com/gateway/v1` | OpenCode 的会话请求头 |
| [pi](#pi) | Chat Completions、Anthropic Messages 或 Responses | `https://ov.example.com/gateway/v1`（Anthropic Messages 用 `https://ov.example.com/gateway`） | 使用 Responses 时用 pi 的会话请求头，否则根据对话历史匹配 |
| [DSH](#dsh) | Chat Completions、Anthropic Messages 或 Responses | `https://ov.example.com/gateway/v1`（Anthropic Messages 用 `https://ov.example.com/gateway`） | 使用 Responses 时用 DSH 的会话请求头，否则根据对话历史匹配 |
| [OpenClaw 和 Hermes](#openclaw-and-hermes) | Chat Completions 或 Anthropic Messages | `https://ov.example.com/gateway/v1`（Anthropic Messages 用 `https://ov.example.com/gateway`） | 默认根据对话历史匹配；Hermes 设置 `session_affinity_header` 后会在 `X-OpenViking-Session` 里带上本段对话的 ID |
| [火山方舟与 BytePlus 方舟 SDK](#volcano-engine-ark-and-byteplus-modelark-sdks) | 三种均可 | `https://ov.example.com/gateway/api/v3` 或 `https://ov.example.com/gateway/api/compatible` | 取决于客户端发送的请求头 |

最后一列的含义见[网关如何识别对话](#how-conversations-are-recognized)。

## 客户端自带服务商 API Key 时 {#bring-your-own-provider-key}

默认情况下，服务商的 API Key 由网关保管，客户端只需发送网关密钥。[上游](07-upstreams.md#upstreams)也可以把 **API Key 由谁提供**设为**每个客户端自带 API Key**（见[凭证](07-upstreams.md#credentials)）。这时客户端仍把网关密钥填在原来填 API Key 的地方，同时在每个请求里用 `X-OpenViking-Upstream-Key` 请求头带上自己的服务商 API Key。在 Studio 中，**接入**标签页的**客户端自带服务商 API Key**卡片会列出哪些上游需要它。

缺了这个请求头，所有请求都会返回 401 `Upstream API key is missing`。各客户端的添加方式见[在客户端里添加请求头](#add-a-header)。

## 覆盖上下文配置 {#override-profile-settings}

客户端可以用 `X-OpenViking-Context` 请求头，为新对话修改密钥所用上下文配置的设置。它的值是一个 JSON 对象，列出要修改的字段，例如 `{"recall":false}` 表示不召回，`{"disabled_tools":["rm","mv"]}` 表示不提供这两个工具；请求头只能比配置多排除工具，不能提供配置不提供的工具。配置需要开启**允许客户端覆盖设置**（默认开启）；请求头能包含什么、可能返回哪些错误，见[允许客户端覆盖设置](08-context-profiles.md#client-overrides)。各客户端的添加方式见[在客户端里添加请求头](#add-a-header)。

对话会沿用开始时的设置，所以修改后的请求头从下一段新对话起生效，例如换一个新的 `X-OpenViking-Session` 值。与所有 `X-OpenViking-*` 请求头一样，它不会转发给服务商。

## 按 Peer 区分记忆 {#peer}

一把密钥服务多个交互对象时（例如一个机器人以同一个 OpenViking 用户的身份和很多人对话），客户端可以用 `X-OpenViking-Actor-Peer` 请求头写明每个请求的交互对象，例如 `X-OpenViking-Actor-Peer: review-agent`。它的值是 OpenViking 的 [Peer](../getting-started/20-peers.md) ID，请求头名称与 OpenViking 自身的 API 和 SDK 相同。带上 Peer 后，网关会：

- 按这个 Peer 召回：召回在用户自己的记忆之外加上这个 Peer 的记忆。默认情况下，其他 Peer 的记忆仍可能被召回，只是分数会略微扣减，OpenViking 工具也不按 Peer 收窄；[只召回当前 Peer](#peer-scope) 会同时改变这两点；
- 保存时给这个请求的用户消息标上这个 `peer_id`，OpenViking 提交会话时就能提取关于这个 Peer 的记忆。助手回复保存时不带 Peer。

Peer 属于每个请求，不属于对话；带不带 Peer，网关[识别对话](#how-conversations-are-recognized)的方式都一样。同一段对话（例如机器人所在的群聊）可以包含来自多个 Peer 的用户消息：每条消息沿用第一次把它发到网关的那个请求的 Peer，客户端之后修改或删掉更早的消息也不变；每个请求按自己的 Peer 召回。

请求不带这个请求头时，使用密钥的[默认 Peer](09-gateway-keys.md#default-peer)（如果签发时设置了）；两者都没有时，行为不变。请求头的值为空白时，同样回退到默认 Peer。值必须是单个路径段，只能包含字母、数字、`_`、`.`、`-`，最多一个 `@`。其他值在请求到达服务商之前返回 400 `peer_invalid`。与所有 `X-OpenViking-*` 请求头一样，它不会转发给服务商。

### 只召回当前 Peer {#peer-scope}

不希望为某个交互对象召回时带出其他交互对象的记忆，可以在上下文配置[召回记忆](08-context-profiles.md#recall-memory)部分的**高级设置**里，把 **Peer 范围**设为**仅当前 Peer**（`recall_peer_scope: "actor"`）。默认值是**所有 Peer，当前 Peer 优先**（`all`），即上文描述的行为。设为**仅当前 Peer**后：

- 召回只返回用户自己的记忆和这个请求的 Peer 的记忆；
- 网关替模型执行的 OpenViking 工具调用也带上这个请求的 Peer，因此同样查不到、读不到其他 Peer 的记忆；
- 请求既没带请求头、密钥也没有默认 Peer 时，没有可以对齐的 Peer，召回和工具调用都与默认值相同。

只想对某一段对话生效、不改配置时，发送 `X-OpenViking-Context: {"recall_peer_scope":"actor"}`（见[覆盖上下文配置](#override-profile-settings)）；关闭**允许客户端覆盖设置**后，客户端就改不了它。

和所有配置项一样，它在对话开始时就固定下来，而 Peer 仍取自每个请求。它限定的是每个请求召回什么，而不是对话里已有的内容：为某个 Peer 召回的记忆会留在对话历史里，其他 Peer 之后的请求也会带着这段历史；保存到用户 OpenViking 会话里的对话包含所有 Peer 的消息，`openviking_grep`、`openviking_read` 等 OpenViking 工具仍然读得到。

所以即使设为**仅当前 Peer**，Peer 也不是访问边界：持有密钥的人可以填任意 Peer，也可以不填。需要各自独立记忆的人，请各发一把密钥，见[每人一把密钥](09-gateway-keys.md#one-key-per-person)。

## 在客户端里添加请求头 {#add-a-header}

上面这些请求头都要随每个请求发送。各客户端的添加方式：

| 客户端 | 如何添加请求头 |
| --- | --- |
| Claude Code | `export ANTHROPIC_CUSTOM_HEADERS='<Name>: <value>'`。有多个请求头时每行一个，例如 `export ANTHROPIC_CUSTOM_HEADERS=$'X-OpenViking-Upstream-Key: <provider-key>\nX-OpenViking-Context: {"recall":false}'` |
| Codex CLI | 在服务商配置里，固定值用 `http_headers`，例如 `http_headers = { "X-OpenViking-Context" = '{"recall":false}' }`；从环境变量读取用 `env_http_headers`，例如 `env_http_headers = { "X-OpenViking-Upstream-Key" = "PROVIDER_API_KEY" }`，并把服务商 API Key 导出为 `PROVIDER_API_KEY` |
| OpenAI 和 Anthropic SDK | 在客户端上设置 `default_headers`，或在每个请求里传 `extra_headers` |
| Open WebUI | 加到连接的自定义请求头里，与会话请求头放在一起 |

## 让健康检查不写入记忆 {#health-probes}

负载均衡、编排器和 Agent 平台经常通过网关发一个很小的请求（例如 `Reply with one word: ok`）来确认模型能应答。每个这样的请求都是一次普通的模型请求，不带提示时网关会把它当成一段对话：为检查文本检索记忆、开一个会话，回复到达后再把这一问一答保存下来。频繁检查一天之后，OpenViking 里就会堆满只有一条消息的会话，而且每次检查都要花一遍检索 token。

检查方应当用 `X-OpenViking-Task` 请求头声明这次请求，例如：

```
X-OpenViking-Task: health
```

取值由客户端自定；只要包含 `health`、`liveness` 或 `readiness`，网关就按健康检查处理。已声明的检查属于[辅助请求](10-overview-and-requests.md#request-types)：回复照常转给客户端，但请求不开 OpenViking 会话、不检索记忆，也从不保存。和其它 `X-OpenViking-*` 请求头一样，它不会转发给服务商，所以同一客户端对接任何上游都能用。如果客户端只能在连接级别设置请求头，单独建一个检查用的连接即可。

暂时发不了请求头的客户端也不会再为 AgentTeams 使用的两种检查提示（`Reply with one word: ok` 和 `Reply with only one word: OK`）创建会话：网关自带的客户端规则会自行把它们识别为[辅助请求](13-configuration.md#client-rules)。运维可以用 `auxiliary_patterns` 补充其他检查提示；整条消息匹配最稳妥，这样只是在真实对话里引用了检查文本的请求仍会被保存。

## Claude Code {#claude-code}

Claude Code 使用 Anthropic Messages，Base URL 为 `https://ov.example.com/gateway`。启动前设置三个环境变量：

```bash
export ANTHROPIC_BASE_URL=https://ov.example.com/gateway
export ANTHROPIC_AUTH_TOKEN='<gateway-key>'
export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1
```

- 地址不要带 `/v1`，Claude Code 会自己补全路径。
- `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` 让 Claude Code 给子 Agent、上下文压缩和后台请求加上标记，网关就不会为它们召回记忆，也不会把它们当作对话轮次保存。
- Claude Code 发送自己的会话 ID，网关据此识别对话，`--resume` 之后也一样。
- 上游必须接受 Claude Code 请求的模型名：模型列表留空、列出这些名称，或者用模型别名映射到服务商的模型（见[模型](07-upstreams.md#models)）。
- Claude 订阅登录不能通过网关使用，带订阅令牌的请求会被拒绝。请为上游配置服务商的 API Key。
- 同时装了 OpenViking 插件时，网关会让出这些对话（见[两者同时使用时](../guides/15-gateway.md#when-both-are-in-use)）。只接了 OpenViking MCP 服务器时，网关照常补充记忆，OpenViking 工具交给 MCP 服务器。

配好后，[检查接入是否生效](#check-the-connection)。

## Codex CLI {#codex-cli}

Codex 使用 Responses API，Base URL 为 `https://ov.example.com/gateway/v1`。它每个请求都带完整历史，正好满足网关的要求。在 `~/.codex/config.toml` 中添加一个服务商，两个顶层设置必须写在所有 `[section]` 之前：

```toml
model_provider = "openviking"
model = "<model>"

[model_providers.openviking]
name = "OpenViking Gateway"
base_url = "https://ov.example.com/gateway/v1"
wire_api = "responses"
env_key = "OPENVIKING_GATEWAY_KEY"
```

然后在运行 Codex 的环境里设置网关密钥：

```bash
export OPENVIKING_GATEWAY_KEY='<gateway-key>'
```

- 密钥绑定的上游必须使用 Responses，并提供 `<model>`。
- Codex 会先尝试 WebSocket 连接，被网关拒绝后自动改用 HTTP。
- Codex 发送自己的会话 ID，网关据此识别对话，`codex resume` 之后也一样。
- 遇到不认识的模型名，Codex 可能提示缺少模型元数据，不影响请求。
- 想用 ChatGPT 订阅代替 API Key，见下一节。

### 使用 ChatGPT 订阅 {#codex-chatgpt-subscription}

Codex 可以经网关使用你的 ChatGPT 订阅。Codex 不会把 ChatGPT 登录信息发给网关，而是由 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)（CPA）作为上游接在网关后面：CPA 用你的 ChatGPT 账号登录，再以 Responses API 的形式提供服务。这种用法得到了 OpenAI 的认可：OpenAI Codex 负责人 Tibo 曾[公开介绍](https://x.com/thsottiaux/status/2076119366647894371)过用 CLIProxyAPI 接入 Codex 订阅的做法。

1. 按 CPA 的 README 运行 CPA，并用你的 ChatGPT 账号登录。
2. 在 Studio 中把 CPA 添加为上游：服务商选*通用*，协议选 Responses，**Base URL** 填 CPA 的地址，API Key 填 CPA 的某个 API 密钥。见[自定义上游](07-upstreams.md#custom-upstreams)。
3. 签发绑定该上游的网关密钥，再按上文配置 Codex。Codex 仍用网关密钥连接网关，订阅只保存在 CPA 里。

配好后，[检查接入是否生效](#check-the-connection)。

## 聊天客户端和 SDK {#chat-clients-and-sdks}

支持 OpenAI Chat Completions API 的客户端和 SDK 都能接入，Base URL 为 `https://ov.example.com/gateway/v1`。在客户端填写 OpenAI 兼容服务商的地方填入：

```text
Base URL: https://ov.example.com/gateway/v1
API key: <gateway-key>
Model: <model>
X-OpenViking-Session: <conversation-id>
```

`X-OpenViking-Session` 请求头可选，但建议发送，它告诉网关请求属于哪段对话。取值在同一段对话内保持不变、不同对话之间互不相同，例如应用里的聊天 ID。不发送时，网关根据历史匹配对话，见[网关如何识别对话](#how-conversations-are-recognized)。

嵌入网关的应用可以发送 `X-OpenViking-Session-Prefix: <prefix>`（例如 `vikingbot`），以便找到网关保存这段对话的 OpenViking 会话：这些会话会命名为 `<prefix>-<随机十六进制>`，而不是 `gateway-<随机十六进制>`。前缀为 1 到 32 个字母、数字、`_` 或 `-`，以字母或数字开头；其他值返回 400 `session_prefix_invalid`。它在网关第一次保存这段对话时确定：之后的请求换了前缀或不带前缀都不改变它，对话之后改存的新会话（例如[重置采集](../api/25-gateway.md#gateway-keys)后）也沿用它。与所有 `X-OpenViking-*` 请求头一样，它不会转发给服务商。

用 OpenAI Python SDK：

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

流式调用 Chat Completions 时，请同时请求返回用量（`"stream_options": {"include_usage": true}`）。否则服务商不报告流式回复的 token 数，Studio 显示不了用量，网关也只能估算上下文窗口用了多少。

另外两种 API 的 SDK 用法相同，前提是上游使用的 API 和 SDK 一致：

- Anthropic SDK 指向 `https://ov.example.com/gateway`。
- Responses API 使用 `https://ov.example.com/gateway/v1`，每个请求都要带完整历史并设置 `store: false`；其他 Responses 请求直接转发，不补充记忆。

如果服务商在流式回复中途停止发送（超过 `upstream_timeout_seconds` 没有数据，或连接断开），流仍然以 SDK 能识别的方式结束：网关追加一条当前 API 的错误事件，然后正常关闭流。OpenAI Chat Completions 和 Anthropic SDK 会抛出它们的 API 错误，消息开头是原因（例如 `upstream_timeout`）；Responses API 收到 `response.failed`。此时 HTTP 状态码已经是 200。只有服务商停在一个事件的中间，或者停在回复的最后一个事件之后，连接才会像以前一样直接断开。

配好后，[检查接入是否生效](#check-the-connection)。

## Open WebUI {#open-webui}

Open WebUI 通过 Chat Completions 接入，Base URL 为 `https://ov.example.com/gateway/v1`。分三步配置：

1. 在 Open WebUI 中打开 Admin Panel → Settings → Connections，添加一个 OpenAI 兼容连接，Base URL 填 `https://ov.example.com/gateway/v1`，密钥填网关密钥。
2. 给这个连接加上下面的自定义请求头，让每个聊天成为一段独立的对话，并让网关认出 Open WebUI 的后台任务：

   ```json
   {
     "X-OpenViking-Session": "{{CHAT_ID}}",
     "X-OpenViking-Task": "{{TASK}}"
   }
   ```

3. 在 Open WebUI 的环境变量中设置 `RAG_SYSTEM_CONTEXT=true`。这样 Open WebUI 会把附件检索结果放进 system 消息，而不是临时改写你这一轮的消息，请求之间的对话历史才能保持稳定。

另外需要注意两点：

- **一个连接密钥只对应一位记忆归属者。** 通过这个连接聊天的所有 Open WebUI 用户，读写的都是密钥背后那位 OpenViking 用户的记忆。要么只让一个人用这个连接，要么接受这些用户共享记忆（见[每人一把密钥](09-gateway-keys.md#one-key-per-person)）。
- Open WebUI 还会通过同一个连接发送后台请求（生成标题、标签和追问建议）。网关能识别标题和摘要请求；如果请求日志里有其他后台任务被标成**新消息**，就把 Open WebUI 的任务模型改成一个不经过网关的连接。

配好后，[检查接入是否生效](#check-the-connection)。

## OpenCode {#opencode}

OpenCode 可以使用 Chat Completions、Anthropic Messages 或 Responses，Base URL 都是 `https://ov.example.com/gateway/v1`。在 `~/.config/opencode/opencode.json` 中添加一个服务商，与已有设置合并：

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

示例用的是 Chat Completions。换用其他协议时改 `npm`，`baseURL` 不变。密钥绑定的上游必须使用你选的协议；Studio 的**接入**标签页会自动填好对应的包：

| 上游协议 | `npm` |
| --- | --- |
| Chat Completions | `@ai-sdk/openai-compatible` |
| Responses | `@ai-sdk/openai` |
| Anthropic Messages | `@ai-sdk/anthropic` |

把网关密钥导出为 `OPENVIKING_GATEWAY_KEY`，然后在 OpenCode 中选择 `openviking/<model>`。同时装了 OpenViking 的 OpenCode 插件时，网关会让出这些对话。

配好后，[检查接入是否生效](#check-the-connection)。

## pi {#pi}

pi 可以使用 Chat Completions、Anthropic Messages 或 Responses，Base URL 为 `https://ov.example.com/gateway/v1`（Anthropic Messages 用 `https://ov.example.com/gateway`）。在 pi 的模型配置 `~/.pi/agent/models.json` 中添加一个服务商：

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

示例用的是 Chat Completions。换用其他协议时，按下表设置 `api` 和 `baseUrl`，密钥绑定的上游也必须使用这种协议。Anthropic Messages 的地址不带 `/v1`，因为 Anthropic SDK 会自己补上：

| 上游协议 | `api` | `baseUrl` |
| --- | --- | --- |
| Chat Completions | `openai-completions` | `https://ov.example.com/gateway/v1` |
| Responses | `openai-responses` | `https://ov.example.com/gateway/v1` |
| Anthropic Messages | `anthropic-messages` | `https://ov.example.com/gateway` |

- `apiKey` 从环境变量 `OPENVIKING_GATEWAY_KEY` 读取网关密钥，启动 pi 前先导出它。开头的 `$` 不能省，否则 pi 会把这个字符串本身当作密钥发送。
- 使用 Responses 时，pi 发送 `session-id`，网关据此识别它的对话；使用 Chat Completions 和 Anthropic Messages 时不发送会话请求头，网关根据历史匹配它的对话（见[网关如何识别对话](#how-conversations-are-recognized)）。
- pi 自己的 OpenViking 扩展启用时，网关会让出这些对话，两者选一个即可。

配好后，[检查接入是否生效](#check-the-connection)。

## DSH {#dsh}

[DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh)（`dsh`）的模型层基于 pi，`api` 和 Base URL 的取值与 pi 相同：`https://ov.example.com/gateway/v1`，Anthropic Messages 用 `https://ov.example.com/gateway`。在 profile 配置中添加一个服务商；`dsh web` 使用的 profile 是 `web`，所以文件是 `~/.dsh/profiles/web/cordis.patch.yml`；DeepSeek Harness Desktop 桌面应用用的是 `~/.dsh/profiles/desktop/cordis.patch.yml`：

```yaml
- id: llm-pi-ai
  config:
    providers:
      openviking:
        api: openai-completions
        baseURL: "https://ov.example.com/gateway/v1"
        apiKeyEnv: OPENVIKING_GATEWAY_KEY
        models:
          - id: "<model>"
```

如果文件里已经有 `llm-pi-ai` 条目，就把 `openviking` 加到它的 `providers` 下，不要再写第二个条目。使用 Responses 或 Anthropic Messages 时，按 [pi 一节的表格](#pi)设置 `api` 和 `baseURL`。

把网关密钥导出为 `OPENVIKING_GATEWAY_KEY`（也就是 `apiKeyEnv` 填的变量名），然后启动 `dsh web`，在模型选择器中选择 `openviking` 服务商下的 `<model>`。

- 也可以在 Web UI 的 Settings → Models → Add model provider → Custom model API 中添加，写入的是同一个文件。
- Desktop 看不到在终端里 export 的变量。macOS 上把 `OPENVIKING_GATEWAY_KEY` 写进 shell 启动文件（`~/.zprofile` 或 `~/.zshrc`）；Windows 上用 `setx` 设置。然后用 ⌘Q 或托盘菜单退出 Desktop，再重新打开。Desktop 的恢复对话框会把 `cordis.patch.yml` 挪成 `.bak-<时间戳>` 文件，运行过恢复后需要重新添加服务商。
- DSH 的一个服务商只使用一种协议。要通过多种协议使用网关，就为每种协议各声明一个服务商。
- 使用 Responses 时，DSH 发送 `session_id`，网关据此识别它的对话；使用 Chat Completions 和 Anthropic Messages 时不发送会话请求头，网关根据历史匹配它的对话（见[网关如何识别对话](#how-conversations-are-recognized)）。
- 同一个 profile 里装了 [OpenViking 的 DSH 插件](../agent-integrations/17-dsh.md)时，网关会让出这些对话，两者选一个即可。

配好后，[检查接入是否生效](#check-the-connection)。

## OpenClaw 和 Hermes {#openclaw-and-hermes}

OpenClaw 和 Hermes 各自有 OpenViking 插件（见 [OpenClaw](../agent-integrations/03-openclaw.md) 和 [Hermes](../agent-integrations/05-hermes.md)）。要用网关接管记忆，先关掉插件，再在 Agent 自己的模型设置里把网关加为模型服务：Chat Completions 用 `https://ov.example.com/gateway/v1`，Anthropic Messages 用 `https://ov.example.com/gateway`，API Key 填网关密钥。[上游](07-upstreams.md#upstreams)要自带服务商 API Key，订阅登录不能用。

OpenClaw 在 `models.providers` 下加一项，并把它设为 Agent 使用的模型（完整字段见 [OpenClaw 自定义服务商](https://docs.openclaw.ai/concepts/model-providers/custom-providers)）：

```json5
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

Hermes 在 profile 的 `config.yaml` 里加一项，再选 `openviking` 作为模型服务（完整字段见 [Hermes 模型配置](https://hermes-agent.nousresearch.com/docs/user-guide/configuring-models)）：

```yaml
providers:
  openviking:
    api: "https://ov.example.com/gateway/v1"
    api_key: "<gateway-key>"
    session_affinity_header: X-OpenViking-Session
```

插件还装着的话，网关会为这些对话[让路](../guides/15-gateway.md#when-both-are-in-use)，两者选一个用。

网关没有针对这两个 Agent 的会话请求头，默认按请求历史识别对话，规则见[网关如何识别对话](#how-conversations-are-recognized)。Hermes 在服务商配置里加 `session_affinity_header: X-OpenViking-Session`，每个请求就会带上本段对话自己的会话 ID；`extra_headers` 会给所有请求发同一个固定值，不能用来传会话 ID，只适合静态头，例如一把密钥服务多个人时的 `X-OpenViking-Actor-Peer`（见[按 Peer 区分记忆](#peer)）。它们的心跳、记忆刷写、技能复盘、定时任务、子 Agent 唤醒等后台请求会被网关跳过，不会当成对话轮次保存。

然后[检查接入是否生效](#check-the-connection)。

## 火山方舟与 BytePlus 方舟 SDK {#volcano-engine-ark-and-byteplus-modelark-sdks}

已经接入火山方舟或其海外站 BytePlus 方舟的客户端和 SDK，三种 API 都可以用，只需替换地址，通常换成 `https://ov.example.com/gateway/api/v3`。在 `/gateway` 下，网关既接受方舟自己的路径（`/api/v3/chat/completions`、`/api/v3/responses`、`/api/v3/models` 和 `/api/compatible/v1/messages`），也接受标准的 `/v1` 路径：

| 原地址 | 网关地址 |
| --- | --- |
| `https://ark.cn-beijing.volces.com/api/v3` | `https://ov.example.com/gateway/api/v3` |
| `https://ark.ap-southeast.bytepluses.com/api/v3` | `https://ov.example.com/gateway/api/v3` |
| `https://ark.cn-beijing.volces.com/api/compatible`（Anthropic 兼容） | `https://ov.example.com/gateway/api/compatible` |

用网关密钥代替方舟的 API Key。以火山方舟 Python SDK 为例：

```python
from volcenginesdkarkruntime import Ark

client = Ark(base_url="https://ov.example.com/gateway/api/v3", api_key="<gateway-key>")
```

客户端用哪个路径，只决定它使用哪种 API。请求仍然发往密钥绑定的、使用这种 API 并提供该模型的上游，通常是服务商选为“火山方舟”或“BytePlus 方舟（海外站）”的上游（见[上游](07-upstreams.md#upstreams)）。和其他聊天客户端一样，请用 `X-OpenViking-Session` 为每段对话发送一个固定的值。

配好后，[检查接入是否生效](#check-the-connection)。

## 检查接入是否生效 {#check-the-connection}

每配好一个新客户端，都用一段简短的对话验证一次。Open WebUI、OpenCode、pi 和 DSH 尤其需要：它们的配置是依据各自文档中的服务商设置编写的，请当作起点。

1. 在客户端的同一段对话（同一个聊天或同一个 Agent 会话）里发两条消息。应该能正常收到回复。
2. 在 Studio 中打开**请求日志**标签页。两个请求都应显示为**新消息**，状态码为 200。
3. 展开这两个请求。它们的**对话**应该相同，**保存**一栏应显示**正常**，表示保存已开启且运行正常。每一轮在回复结束后就会保存；要看到它，请以密钥所属用户的身份登录 Studio，在**会话**页面找到 `gateway-…` 会话（见[确认记忆生效](02-quickstart.md#confirm-that-memory-works)）。

如果结果不对：

- **看不到任何请求。** 默认的 `store` 存储不保留在密钥确认之前就失败的请求（例如 401、402、403）；其余请求都会出现在列表中，包括网关自身返回的错误，并带有错误原因，见[客户端收到网关返回的错误](12-troubleshooting.md#clients-get-an-error-from-the-gateway)。
- **两个请求属于不同的对话。** 客户端没有发送会话请求头，且历史也没有匹配上，见[网关如何识别对话](#how-conversations-are-recognized)。
- **记忆一栏一直是空的。** 全新账号本来就是这样。要完整验证记忆是否生效，按[确认记忆生效](02-quickstart.md#confirm-that-memory-works)操作。

请求日志每一列和每个标签的含义见[请求日志](10-overview-and-requests.md#requests)。

## 网关如何识别对话 {#how-conversations-are-recognized}

对话是网关当作同一次聊天处理的一系列请求：一段对话固定使用同一份上下文配置和同一个上游，并保存到一个 OpenViking 会话，客户端改写历史后也不换会话，只有[重新同步对话](10-overview-and-requests.md#resync-a-conversation)会换。为了判断请求属于哪段对话，网关按以下顺序取第一个出现的请求头：

1. `X-OpenViking-Session`
2. `thread-id`
3. `x-claude-code-session-id`（Claude Code）
4. `x-opencode-session-id`（OpenCode）
5. `x-deepseek-harness-session-id`（使用内置 DeepSeek 服务商的 DSH）
6. `Ark-Agent-Session-Id`（在一次 agent 会话的每次模型调用中都发送它的托管 agent 运行时）
7. `x-session-id`
8. `session-id`（Codex CLI，以及使用 Responses 的 pi）
9. `session_id`（使用 Responses 的 DSH；网关前面的反向代理要放行带下划线的请求头，nginx 需设置 `underscores_in_headers on`）

这些请求头都没有时，网关查看历史中最近一条助手回复：如果恰好有一段之前的对话产生过这条回复，请求就并入那段对话，否则开始一段新对话。开场消息相同的两段对话不会因此被合并。普通的一问一答这样就能识别，但重试、重新生成和内容完全相同的对话存在歧义，可能被当成新对话。所以只要客户端允许设置请求头，就发送 `X-OpenViking-Session`。

对话归属于密钥背后的 OpenViking 用户，并按 API 区分。同一用户的两个网关密钥发送相同的会话值，会共享同一段对话；同一个会话值用在另一种 API 上，则是另一段对话。网关转发前会去掉所有 `X-OpenViking-*` 请求头，服务商看不到它们。

请求没有归入已有对话时，记忆照样工作：新消息照常召回，之前补充的记忆也照常原样放回，因为网关是根据消息本身找到这些记忆的。区别在于这个请求会开始一段新对话：它的轮次保存到新的 OpenViking 会话，记忆预算从头计算，并使用密钥当前的上下文配置。

## 下一步 {#next-steps}

- [使用须知](01-how-it-works.md#what-to-expect)：客户端改走网关后，哪些行为会变化。
- [上下文配置](08-context-profiles.md)：调整召回多少记忆、是否保存对话。
- [OpenViking 网关排障](12-troubleshooting.md)：处理报错、记忆缺失或对话没有保存等问题。
