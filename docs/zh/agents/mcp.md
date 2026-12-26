---
description: 将支持 Streamable HTTP 或 OAuth 2.1 的 MCP 客户端接入 OpenViking /mcp 端点，并了解全部内置工具与上传下载协议。
---

# MCP 客户端接入与工具协议

OpenViking Server 内置 [Model Context Protocol（MCP）](https://modelcontextprotocol.io/) Streamable HTTP 端点 `http://<server>:1933/mcp`，与 REST API 共享同一进程和端口。仅支持 stdio 的客户端可使用 [Agent Plugins 1.0 插件包](plugin-development.md#agent-plugins)中的代理。

该端点通过 Python SDK v2 支持 MCP `2026-07-28`，并兼容 `2024-11-05`、`2025-03-26`、`2025-06-18` 和 `2025-11-25`。旧客户端继续使用初始化握手；`2026-07-28` 请求无状态，不需要初始化握手。

> **需要把外部 MCP Server 接入 OpenViking？** 请参阅[实时上下文（Live Context）](../features/live-context.md)了解 `ov mcps`、工具目录与 Context as Code。

## 前置条件与认证

先准备好运行中的 OpenViking 服务（见[快速开始](../getting-started/quickstart.md)）。在 API Key 认证模式下，使用 **User** 或 **Admin** Key（Root Key 仅用于管理操作），支持以下任一请求头：

- `Authorization: Bearer <your-key>`
- `X-Api-Key: <your-key>`

只有 `dev` 模式会关闭认证，仅绑定 `localhost` 不会跳过鉴权。Claude.ai、Claude Desktop 与 ChatGPT 等远程连接器可使用 OpenViking 原生 OAuth 2.1 授权流程。详见[身份认证](../operate/security/authentication.md)。

### 向上游 MCP 传递 Peer

客户端可通过请求头 `X-OpenViking-Actor-Peer: alice` 指定当前交互对象。执行已注册的 MCP 工具时，OpenViking 会将请求上下文中的 Peer 作为同名 HTTP Header 发送给上游 MCP 服务端；读取实时上下文触发的工具调用也遵循此规则。注册配置中的同名 Header（不区分大小写）会被覆盖；请求未指定 Peer 时不发送该 Header。

Peer 不改变 OpenViking 的认证用户，也不会自动从会话消息推导。若上游 MCP 服务端使用该 Header 判断权限，应由可信 Bot 后端根据实际调用者设置 Peer，并由上游验证 OpenViking 的服务身份。

## 客户端配置

### 通用 Streamable HTTP 客户端（Cursor、TRAE、Manus 等）

```json
{
  "mcpServers": {
    "openviking": {
      "url": "https://your-server.com/mcp",
      "headers": {
        "Authorization": "Bearer your-api-key-here"
      }
    }
  }
}
```

### Claude Code

Claude Code 需要显式声明 `"type": "http"`。通过命令行添加（加 `--scope user` 全局生效）：

```bash
claude mcp add --transport http openviking \
  https://your-server.com/mcp \
  --header "Authorization: Bearer your-api-key-here"
```

或在 `.mcp.json` 中配置：

```json
{
  "mcpServers": {
    "openviking": {
      "type": "http",
      "url": "https://your-server.com/mcp",
      "headers": {
        "Authorization": "Bearer your-api-key-here"
      }
    }
  }
}
```

> 如需免手动调工具的自动召回与自动捕获，请优先使用 [Claude Code 插件](claude-code.md)。Codex 用户请使用 [Codex 插件](codex.md)以保证 stdio 代理与 Hook 共用凭据。

### OpenCode

写入 `~/.config/opencode/opencode.json`：

```json
{
  "mcp": {
    "openviking": {
      "type": "remote",
      "url": "https://your-server.com/mcp",
      "enabled": true,
      "oauth": false,
      "headers": {
        "Authorization": "Bearer your-api-key-here"
      }
    }
  }
}
```

### Claude.ai、Claude Desktop 与 ChatGPT（OAuth 2.1）

OpenViking 内置原生 OAuth 2.1（DCR + PKCE + SQLite 存储的 `ovat_` / `ovrt_` / `ovac_` 不透明令牌，带 Studio 授权页与可选 6 位跨设备授权码）。在服务端开启 `oauth.enabled` 并配置 HTTPS 后，让客户端连接 `https://your-server.com/mcp`，在浏览器用已有的 User/Admin Key 完成授权；ChatGPT 在开发者模式下创建自定义 App 并走同一 OAuth 流程。

HTTPS 反向代理模板与完整流程见 [OAuth 2.1](../operate/security/oauth.md) 及[加密与公网访问](../operate/security/encryption-and-proxy.md)。

## 给模型的使用说明（未装插件的直连 MCP）

直连 MCP 不会自动召回或保存。仅在**未安装任何 OpenViking 插件**的客户端中，将下方说明加入系统提示词、自定义指令或规则文件（`AGENTS.md`、`CLAUDE.md`、Cursor rules），避免与插件重复保存。要求服务端 >= 0.4.16（支持 `search(mode="context")` 与 `viking://~`）。加载 [Agent Plugins 1.0 插件包](plugin-development.md#agent-plugins)的客户端已通过内置 `openviking-memory` skill 具备同等规则。

> 以下提示词有意保留英文原文，以确保在不同模型与多语言对话中保持稳定的指令遵循效果，可直接复制使用。

```markdown
## OpenViking

OpenViking (OV) is this user's context database: memories (profile, preferences, people, past decisions and lessons), resources (documents and team knowledge) and skills, addressed by `viking://` URIs. You reach it only through the OpenViking tools. No plugin runs here: nothing is recalled or saved for you automatically, so ignore any OV skill text saying context is injected or the conversation is captured for you.

Recall
- For a request that may depend on what the user or their team has said, decided or done before (messages, scheduling, reports, people, incidents, team process, project conventions, past decisions), first call OpenViking's `search` with `mode="context"` and the user's message verbatim as `query`. Don't shorten it into keywords: that drops the user's preferences from the results. On the first such request in a conversation, also read `viking://~/memories/profile.md` in the same turn; it says who the user is and who they work with. Use what comes back and follow stored preferences exactly.
- If you need an exact detail (ID, command, error code, number) that the result only summarizes, use OpenViking's `read` on the cited URI or its `grep` for the literal string.
- You can skip OV for a request that clearly stands on its own (arithmetic, general knowledge, small talk).
- If OV has nothing relevant, carry on with the conversation and your other tools; don't present a guess as something remembered. `viking://` URIs are not local paths: open them only with the OpenViking tools.

Save — you are the only thing that saves
- Save first, then answer. Before you write your reply, check: did the user state something that will still matter in a future conversation? If so, call OpenViking's `remember` once with that information in the user's words (who/what/when), even if they didn't ask you to remember: a changed schedule or routine, a preference or rule, a decision, a lesson or pitfall (what went wrong and the fix), a person's role or ID. Then give your complete answer in your final message; never end with only a note that you saved.
- Don't save secrets or credentials, chit-chat, one-off questions or calculations, or drafts you wrote.
- When the user gives you a document, file or link to keep, ingest it with OpenViking's `add_resource` (for a local file, follow the upload instruction it returns).
- If the `ov` CLI is installed, it does what the tools can't, such as export and backup (`ov export`). Check `ov <command> --help` before using a command.
```

## 可用 MCP 工具 {#available-mcp-tools}

开源 OpenViking 服务端提供 **18 个内置 MCP 工具**，实际可用工具以连接服务的 `tools/list` 为准。商业版 VikingDB 上可在列表模式的 `find` / `search` 中传 `search_as_item=true` 返回 Item 根（见[检索 API](../reference/api/retrieval.md)），`add_resource` 支持 `as_item` 和 `item_attrs`。

<div v-pre>

| 工具 | 说明 | 主要参数 |
|---|---|---|
| `find_mcp_tools` | 按意图语义检索已注册的上游 MCP 工具，返回 `uri`、`score` 及完整 `tool` 定义（含 `inputSchema` 与 annotations），可直接传给 `invoke_mcp_tool` | `query`, `limit`（默认 10） |
| `invoke_mcp_tool` | 执行 `find_mcp_tools` 选出的上游工具，透传 `content`、`structuredContent` 与 `isError`，不自动重试 | `tool_uri`, `arguments`, `timeout_seconds`（默认 60） |
| `find` | 无会话上下文的快速语义检索；仅传 `context_type="skill"` 时按包去重并返回 `SKILL.md` URI，覆盖个人与账号共享（`viking://agent/skills`）技能 | `query`, `target_uri`, `limit`, `min_score`, `level`, `context_type`, `tags`（`k=v`）, `read_content`, `events_time_decay_protection` |
| `search` | 深度语义检索；`mode="context"` 组装可直接注入的上下文（替代原 `recall`）；`list` 模式在 `limit` 后按 skill 包合并 | `query`, `mode`（`list`/`context`）, `target_uri`（list）, `session_id`, `limit`, `min_score`, `level`（list）, `context_type`, `tags`, `events_time_decay_protection`；context 模式另含 `quotas`, `purpose`, `max_tokens`, `detail`/`detail_by_category`, `dedup_turns`, `exclude_uris`, `peer_scope`, `other_peer_penalty`/`other_peer_penalties`, `rewrite`（`off`/`auto`） |
| `read` | 读取一个或多个 `viking://` URI；PNG/JPEG/GIF/WebP 返回原生图片块，WAV/MP3/FLAC/OGG/M4A 返回原生音频块；视频及其他常见二进制文件（如 PDF、Office 文档、压缩包）会被拦截并提示改用 `download` 或 `ov get` | `uri` 或 `uris`, `offset`, `limit`（行数）, `raw`、`max_tokens`、`cursor`（显式启用有界文本分页） |
| `download` | 返回单文件的短时单次 `curl` 下载链接（支持任意文件类型，不支持目录） | `uri` |
| `list` | 列出目录条目并附带已有摘要（每条最多 256 字符） | `uri`, `recursive`, `offset`, `limit`, `sort_by`, `sort_order`, `tags`, `include_tags` |
| `tree` | 缩进展示递归目录树（单层列表用 `list`，按名匹配用 `glob`） | `uri`, `level_limit`（3）, `node_limit`（1000）, `offset`, `limit`, `include_abstract`, `tags`, `include_tags` |
| `remember` | 向一次性会话提交消息触发后台长期记忆提取，立即返回 `task_id` | `messages`（`[{role, content}]`） |
| `write` | 在 `viking://resources`、`viking://user` 或 `viking://agent` 下创建/覆盖/追加文本（维护 skill 请用 `add_skill`，用户 `skills/` 子树拒绝写入） | `uri`, `content`, `mode`（`replace`/`append`/`create`）, `wait`, `acl` |
| `edit` | 对已有 `viking://` 文件执行精确字符串替换（未找到或歧义时保持原文件不变） | `uri`, `old_string`, `new_string`, `replace_all`, `wait` |
| `add_resource` | 直接导入远程 URL，或为本地文件返回单次签名上传 URL | `path`, `temp_file_id`, `description`, `watch_interval`（分钟）, `processing_mode`（`semantic_and_vectors` 或 `vectors_only`）, `to`, `parent`, `tags`/`tag_mode`, `args`（如 `parse_mode`、飞书 token）, `acl` |
| `add_skill` | 从 `SKILL.md` 文本、Git/GitHub tree URL 或本地文件/目录/zip 新建、安装或替换 skill | `data` 或 `path`, `skills`, `target_uri`（`viking://agent/skills` 为账号共享）, `list_only` |
| `grep` | 在 `viking://` 文件中执行正则搜索 | `uri`, `pattern`（字符串或数组）, `case_insensitive`, `node_limit`, `tags`, `include_tags` |
| `glob` | 按 glob 模式查找文件 | `pattern`, `uri`, `node_limit` |
| `session_history` | 只读查询已保存会话的归档、活跃尾部与完整工具输出 | `action`（`search`/`read`/`overview`）, `session`, `query`, `role`, `from_id`/`to_id`, `id`, `before`/`after`, `offset`, `limit` |
| `rm` | 立即删除，沿用与旧 `forget` 相同的范围与权限校验；卸载 skill 并清理隐私配置请改用 `ov skills remove` 或 `DELETE /api/v1/skills/{name}` | `uri`, `recursive`（默认 `false`） |
| `mv` | 移动或重命名普通资源或记忆；目标须传含最终名称的完整 URI，与 `ov mv` 同样合并目录并覆盖同名文件 | `from_uri`, `to_uri` |

</div>

**URI 与导入要点：**
- 访问个人空间请使用个人目录别名（`~`）（`viking://~` 自动展开为 `viking://user/<当前用户>`）；无 uid 写法 `viking://user/memories/...` 已被拒绝，详见 [Viking URI](../concepts/viking-uri.md)。
- `processing_mode="vectors_only"` 跳过 VLM 语义理解（不生成/刷新 `.abstract.md` 与 `.overview.md`），仅向量化当前文件。
- `add_resource` 传入 `watch_interval > 0` 仍可创建 Watch；管理已有 Watch 请使用 `ov task watch` 或[资源与 Watch API](../reference/api/resources.md)。
- 飞书/Lark 未传 `args.feishu_access_token` 时保持应用/tenant token 行为并支持 watch；一次性用户 token 导入只传 `args.feishu_access_token`；用户 token watch 还须传入 `args.feishu_refresh_token`，并使用服务端应用凭据（或请求级 `feishu_app_id`/`feishu_app_secret`，须与用户 token 签发应用一致）。

## 关键工具工作流

### 有界的已存储文本读取

`read(uri="viking://resources/large.md", max_tokens=2000)` 启用无损单文件文本分页。
普通读取保持原返回格式。服务器需显式配置独立的随机密钥：

```json
{"server": {"read_cursor_signing_key": "${OV_READ_CURSOR_KEY}"}}
```

通过部署环境的密钥管理提供至少 32 个 UTF-8 字节的随机密钥，不要复用 API key。
所有 worker 和副本必须使用相同密钥；服务器不会自动生成进程级备用密钥。
同密钥重启后游标仍可使用，轮换密钥使旧游标失效。游标本身可在密钥、调用者作用域和
可见数据相同的 worker 之间使用，但不会改变存储后端的多进程或共享限制；完整的多实例
共享存储集成尚未验证。游标没有基于时间的过期机制，
也不授予访问权限，每页都会重新执行原有授权和可见内容读取。

轮换密钥时，应协调整个 MCP 端点的切换。可以先排空在途请求或暂停流量，更换密钥，
确认所有提供服务的 worker 和副本都使用新密钥后再恢复流量；也可以将流量原子切换到
已使用新密钥的一组副本。不要在同一个端点后同时使用新旧密钥的副本，否则一个副本
签发的游标可能被另一个副本拒绝。每个服务器只使用一个有效密钥，没有旧密钥宽限期。

用旧密钥签发的游标会收到 `INVALID_ARGUMENT`。客户端在轮换后遇到游标被拒绝时，
应丢弃该次读取已收集的页面，用原来的 URI 和预算重新发起不带 `cursor` 的读取。
不要重试旧游标，也不要将新一轮读取的页面拼接到旧页面上。

返回单个 JSON 文本块，包含 `uri`、`content`、`version`、`has_more`、`next_cursor`，
不重复返回 structuredContent。续读时传相同的 `uri`、`max_tokens` 和返回的 `cursor`。
直接拼接 JSON 解码后的 `content` 可还原完整可见文本，包括 CRLF 和超长行的片段。
结束时 `has_more=false`、`next_cursor=null`。

预算使用 OpenViking 的 token 估算器计算完整序列化 JSON，包含转义和元数据，
不包含 JSON-RPC 外层，也不等同于任意模型的 tokenizer。每页另外受 1 MiB UTF-8
JSON 上限约束；预算过小时明确报错，不返回无法前进的空页。版本是生成该页的同一份
可见字符串的内容指纹；文本变化返回 `FAILED_PRECONDITION`，需不带游标重新开始。
它检测内容变化，不提供历史存储版本。每页仍在原读取限制内读取并计算完整可见文件的
指纹，不承诺减少存储 I/O 或提供文件系统原子快照。文件删除、权限撤销沿用原错误。

分页模式不接受批量 `uris`、非默认 `offset`/`limit`、`raw=true`、媒体、Live Context、委托读取或
ACL bypass。游标绑定规范 URI、调用者范围和预算，更换这些参数需重新开始。

### 删除与移动注意事项（`rm`、`mv`）

- `rm` 会立即执行删除。调用前应向用户展示精确 URI 与作用范围并等待确认；仅在获得明确同意删除整棵目录树时才传 `recursive=true`。结果不明时用 `list` 核实，不要盲目重试。
- `mv` 仅接受资源与记忆根目录下的路径；将资源移入记忆不会迁移其 Watch 订阅。

### 升级后迁移 MCP 调用

升级开源服务端后请刷新客户端工具列表（OpenViking 上下文 API 会缓存服务端工具目录 5 分钟且单会话保持初始工具列表，缓存刷新后请开启新会话）：

- **`forget` → `rm` / `mv`**：开源 `/mcp` 用 `rm` 替换 `forget`（保留 `uri`/`recursive` 参数）并新增 `mv`（旧版或商业部署可能仍只提供 `forget`）。网关上下文配置中若旧版 `disabled_tools` 包含 `forget`，升级后会自动同时禁用 `rm` 和 `mv`；禁用 `rm` 在旧版服务端上也会屏蔽 `forget`。
- **开源 `/mcp` 已精简移除以下 11 个工具**：
  - `list_watches` / `cancel_watch` → 改用 `ov task watch ls` / `ov task watch rm <task-or-uri>`
  - `health` → 改用 `ov health` 或 `GET /health`
  - `list_users` / `list_groups` → 改用[管理 API](../reference/api/admin.md)（列用户传 `include_credentials=false` 排除凭据；列用户组需 `ROOT`/`ADMIN`）
  - `rule_search` → 改用 Python SDK `client.rule_search(task_context=...)` 或 [`POST /api/v1/rules/search`](../reference/api/rules.md)（`find` 与 `search` 均不执行规则校验）
  - `get_acl` / `set_acl` → 改用 `ov acl get <uri>` / `ov acl set` 或[访问控制 API](../reference/api/acl.md)
  - `privacy_tree` / `privacy_resolve` / `privacy_upsert` → 改用 `ov privacy tree --references`、`ov privacy resolve`（本地命令需要凭据时优先用 `ov privacy run --env` 避免明文进入对话）、`ov privacy upsert --field` 或[隐私凭据 API](../reference/api/privacy.md)（`GET /api/v1/privacy-configs/tree?category=auto` 与 `PATCH /api/v1/privacy-configs/credential/<target>`）

### 写入时的资源权限

`write` 与 `add_resource` 仍支持可选 `acl` 对象（修改已有节点需 `manage` 权限，新建节点需从父目录继承 `manage`；省略 `acl` 时保留原权限或按父目录继承）。工具调用失败时返回 MCP `isError=true` 并保留 `PERMISSION_DENIED` 等业务错误码。

### 本地文件上传、下载与 `OPENVIKING_PUBLIC_BASE_URL`

- **单步上传（`add_resource` / `add_skill`）**：远程 URL（`http(s)://`、`git@`、`ssh://`、`git://`）直接拉取导入；本地路径返回一段上传指引，其中 `temp_upload` URL 内嵌单次有效令牌（默认 TTL 10 分钟，无需 API Key）。客户端以 `multipart/form-data`（字段名 `file`）POST 文件后即自动入库，无需再次调用 `add_resource`。令牌存放在进程内存中，多 worker 部署须确保上传请求路由到同一 worker。
- **原始文件下载（`download`）**：`read` 返回文本以及小体积图片/音频的原生内容块，其余常见二进制文件（如 PDF、Office 文档、压缩包、视频）会被拦截并提示改用下载接口。获取任意文件的原始字节请调用 `download`，工具返回指向 `GET /api/v1/content/download` 的 `curl -fL -o <本地路径> <url>` 命令，内嵌绑定调用者身份与单文件的单次令牌，拉取时会再次校验权限与角色。反向代理须同时转发 `/api/v1/*`，不能只转发 `/mcp`。
- **公网地址解析顺序**：服务端按 (1) 环境变量 `OPENVIKING_PUBLIC_BASE_URL`、(2) `ov.conf` 中的 `server.public_base_url`、(3) `X-Forwarded-Host` / `X-Forwarded-Proto`、(4) `Host` 请求头、(5) 监听地址 `http://{host}:{port}` 解析上传与下载 URL。位于反向代理、负载均衡后或监听 `0.0.0.0` 时务必显式配置 `OPENVIKING_PUBLIC_BASE_URL`：

```yaml
services:
  openviking:
    # 优先使用 ghcr.io；国内镜像：openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest
    image: ghcr.io/volcengine/openviking:latest
    environment:
      OPENVIKING_PUBLIC_BASE_URL: "https://ov.your-domain.com"
```

## 故障排查

| 现象 | 原因与解决方法 |
|---|---|
| 连接被拒绝 | 确认 `openviking-server` 正常运行：`curl http://localhost:1933/health`（应返回 `{"status": "ok"}`）。 |
| 401 / 403 认证错误 | 使用目标账号的有效 User 或 Admin Key（`root` Key 不可访问 `/mcp` 数据接口），见[身份认证](../operate/security/authentication.md)。 |
| 上传或下载链接指向 `0.0.0.0` 或内网地址 | 配置 `OPENVIKING_PUBLIC_BASE_URL`（或[服务端配置](../reference/config/server.md)中的 `server.public_base_url`），并在代理层放行 `/api/v1/*`。 |
