---
description: 将支持 Streamable HTTP 或 OAuth 2.1 的 MCP 客户端接入 OpenViking /mcp 端点，并了解全部内置工具与上传下载协议。
---

# MCP 客户端接入与工具协议

OpenViking Server 内置 [Model Context Protocol（MCP）](https://modelcontextprotocol.io/) Streamable HTTP 端点 `http://<server>:1933/mcp`，与 REST API 共享同一进程和端口。仅支持 stdio 的客户端可使用 [Agent Plugins 1.0 插件包](./plugin-development.md#agent-plugins)中的代理。

该端点通过 Python SDK v2 支持 MCP `2026-07-28`，并兼容 `2024-11-05`、`2025-03-26`、`2025-06-18` 和 `2025-11-25`。旧客户端继续使用初始化握手；`2026-07-28` 请求无状态，不需要初始化握手。

> **需要把外部 MCP Server 接入 OpenViking？** 请参阅[实时上下文（Live Context）](../features/live-context.md)了解 `ov mcps`、工具目录与 Context as Code。

## 前置条件与认证

先准备好运行中的 OpenViking 服务（见[快速开始](../../getting-started/quickstart.md)）。在 API Key 认证模式下，使用 **User** 或 **Admin** Key（Root Key 仅用于管理操作），支持以下任一请求头：

- `Authorization: Bearer <your-key>`
- `X-Api-Key: <your-key>`

只有 `dev` 模式会关闭认证，仅绑定 `localhost` 不会跳过鉴权。Claude.ai、Claude Desktop 与 ChatGPT 等远程连接器可使用 OpenViking 原生 OAuth 2.1 授权流程。详见[身份认证](../../operate/security/authentication.md)。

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

> 如需免手动调工具的自动召回与自动捕获，请优先使用 [Claude Code 插件](./coding-agents.md#claude-code)。Codex 用户请使用 [Codex 插件](./coding-agents.md#codex)以保证 stdio 代理与 Hook 共用凭据。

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

HTTPS 反向代理模板与完整流程见 [OAuth 2.1](../../operate/security/oauth.md) 及[加密与公网访问](../../operate/security/encryption-and-proxy.md)。

## 给模型的使用说明（未装插件的直连 MCP）

直连 MCP 不会自动召回或保存。仅在**未安装任何 OpenViking 插件**的客户端中，将下方说明加入系统提示词、自定义指令或规则文件（`AGENTS.md`、`CLAUDE.md`、Cursor rules），避免与插件重复保存。要求服务端 >= 0.4.16（支持 `search(mode="context")` 与 `viking://~`）。加载 [Agent Plugins 1.0 插件包](./plugin-development.md#agent-plugins)的客户端已通过内置 `openviking-memory` skill 具备同等规则。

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

实际可用工具以连接服务的 `tools/list` 为准。商业版 VikingDB 上可在列表模式的 `find` / `search` 中传 `search_as_item=true` 返回 Item 根（见[检索 API](../../reference/api/retrieval.md)），`add_resource` 支持 `as_item` 和 `item_attrs`。

<div v-pre>

| 工具 | 说明 | 主要参数 |
|---|---|---|
| `find_mcp_tools` | 按意图语义检索已注册的上游 MCP 工具，返回 `uri`、`score` 及完整 `tool` 定义（含 `inputSchema` 与 annotations），可直接传给 `invoke_mcp_tool` | `query`, `limit`（默认 10） |
| `invoke_mcp_tool` | 执行 `find_mcp_tools` 选出的上游工具，透传 `content`、`structuredContent` 与 `isError`，不自动重试 | `tool_uri`, `arguments`, `timeout_seconds`（默认 60） |
| `find` | 无会话上下文的快速语义检索；仅传 `context_type="skill"` 时按包去重并返回 `SKILL.md` URI，覆盖个人与账号共享（`viking://agent/skills`）技能 | `query`, `target_uri`, `limit`, `min_score`, `level`, `context_type`, `tags`（`k=v`）, `read_content`, `events_time_decay_protection` |
| `search` | 深度语义检索；`mode="context"` 组装可直接注入的上下文（替代原 `recall`）；`list` 模式在 `limit` 后按 skill 包合并 | `query`, `mode`（`list`/`context`）, `target_uri`（list）, `session_id`, `limit`, `min_score`, `level`（list）, `context_type`, `tags`, `events_time_decay_protection`；context 模式另含 `quotas`, `purpose`, `max_tokens`, `detail`/`detail_by_category`, `dedup_turns`, `exclude_uris`, `peer_scope`, `other_peer_penalty`/`other_peer_penalties`, `rewrite`（`off`/`auto`） |
| `rule_search` | 检索适用于当前任务上下文的已启用 Rule（调用方仍需核对 `applies_when` 与 `exception`） | `task_context`, `rule_probability_threshold`（默认 `0.65`） |
| `read` | 读取一个或多个 `viking://` URI；PNG/JPEG/GIF/WebP 返回原生图片块，WAV/MP3/FLAC/OGG/M4A 返回原生音频块；视频及其他常见二进制文件（如 PDF、Office 文档、压缩包）会被拦截并提示改用 `download` 或 `ov get` | `uri` 或 `uris`, `offset`, `limit`（行数）, `raw` |
| `download` | 返回单文件的短时单次 `curl` 下载链接（支持任意文件类型，不支持目录） | `uri` |
| `list` | 列出目录条目并附带已有摘要（每条最多 256 字符） | `uri`, `recursive`, `offset`, `limit`, `sort_by`, `sort_order`, `tags`, `include_tags` |
| `tree` | 缩进展示递归目录树（单层列表用 `list`，按名匹配用 `glob`） | `uri`, `level_limit`（3）, `node_limit`（1000）, `offset`, `limit`, `include_abstract`, `tags`, `include_tags` |
| `remember` | 向一次性会话提交消息触发后台长期记忆提取，立即返回 `task_id` | `messages`（`[{role, content}]`） |
| `write` | 在 `viking://resources`、`viking://user` 或 `viking://agent` 下创建/覆盖/追加文本（维护 skill 请用 `add_skill`，用户 `skills/` 子树拒绝写入） | `uri`, `content`, `mode`（`replace`/`append`/`create`）, `wait`, `acl` |
| `edit` | 对已有 `viking://` 文件执行精确字符串替换（未找到或歧义时保持原文件不变） | `uri`, `old_string`, `new_string`, `replace_all`, `wait` |
| `add_resource` | 直接导入远程 URL，或为本地文件返回单次签名上传 URL | `path`, `temp_file_id`, `description`, `watch_interval`（分钟）, `processing_mode`（`semantic_and_vectors` 或 `vectors_only`）, `to`, `parent`, `tags`/`tag_mode`, `args`（如 `parse_mode`、飞书 token）, `acl` |
| `add_skill` | 从 `SKILL.md` 文本、Git/GitHub tree URL 或本地文件/目录/zip 新建、安装或替换 skill | `data` 或 `path`, `skills`, `target_uri`（`viking://agent/skills` 为账号共享）, `list_only` |
| `list_watches` | 列出当前 Agent 可见的自动刷新 watch 任务 | 无 |
| `cancel_watch` | 按目标 URI 删除 watch 任务（暂停/恢复/更新请使用 REST `/api/v1/watches/*` 或 `ov task watch`） | `to_uri` |
| `grep` | 在 `viking://` 文件中执行正则搜索 | `uri`, `pattern`（字符串或数组）, `case_insensitive`, `node_limit`, `tags`, `include_tags` |
| `glob` | 按 glob 模式查找文件 | `pattern`, `uri`, `node_limit` |
| `session_history` | 只读查询已保存会话的归档、活跃尾部与完整工具输出 | `action`（`search`/`read`/`overview`）, `session`, `query`, `role`, `from_id`/`to_id`, `id`, `before`/`after`, `offset`, `limit` |
| `forget` | 删除任意 `viking://` URI（默认非递归，目录需 `recursive=true`；删除 skill 请改用 `ov skills remove` 或 `DELETE /api/v1/skills/{name}` 以清理关联隐私配置） | `uri`, `recursive` |
| `health` | 检查 OpenViking 服务健康状态 | 无 |
| `privacy_tree` | 盘点已保存凭据的字段元数据与引用，不含明文 | `category` |
| `privacy_resolve` | 将完整的 <code v-pre>{{ov_privacy:...}}</code> 占位符（或字段级 Privacy URI）解析为当前生效的明文值 | `reference` |
| `privacy_upsert` | 原子创建或合并用户提供的凭据字段，仅返回元数据与引用 | `category`, `target_key`, `values` |
| `list_users` | 查询当前账号下的用户 ID（默认不返回凭据；`include_credentials=true` 按角色控制可见性） | `query`, `limit`（100）, `page`（1）, `include_credentials`（`false`） |
| `list_groups` | 查询当前账号下的组 ID，不返回成员名单 | 无 |
| `get_acl` | 查看直接、继承与有效 ACL（要求节点 `manage` 权限或账号 `ADMIN`） | `uri` |
| `set_acl` | 设置共享资源 ACL（`inherit` 或 `restricted`） | `uri`, `acl` |

</div>

**URI 与导入要点：**
- 访问个人空间请使用个人目录简写 `viking://~`（自动展开为 `viking://user/<当前用户>`）；无 uid 写法 `viking://user/memories/...` 已被拒绝，详见 [Viking URI](../../concepts/viking-uri.md)。
- `processing_mode="vectors_only"` 跳过 VLM 语义理解（不生成/刷新 `.abstract.md` 与 `.overview.md`），仅向量化当前文件。
- 飞书/Lark 未传 `args.feishu_access_token` 时保持应用/tenant token 行为并支持 watch；一次性用户 token 导入只传 `args.feishu_access_token`；用户 token watch 还须传入 `args.feishu_refresh_token`，并使用服务端应用凭据（配置的应用必须与用户 token 的签发应用一致）。

## 关键工具工作流

### 使用已保存凭据（`privacy_*`）

当 skill 或文档中出现 <code v-pre>{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}</code> 占位符时，向 `privacy_resolve` 传入完整占位符（不含外侧 `Bearer` 等前缀）：

```json
{
  "name": "privacy_resolve",
  "arguments": {
    "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}"
  }
}
```

解析仅读取当前激活版本，并拒绝跨用户引用（禁止读取他人凭据，管理员同样受限）。保存用户新提供的 token 请调用 `privacy_upsert(category="credential", target_key="github", values={"pat": "..."})`。文档与记忆中应保留占位引用，切勿在对话中回显解析出的明文。

### 权限与共享（`list_users`、`get_acl`、`set_acl`）

`list_users` 与 `list_groups` 仅作用于当前账号。传入 `include_credentials=true` 时：`ROOT` 可见可用明文 Key，`ADMIN` 可见自身明文 Key 与其余用户的脱敏 `key_prefix`，使用个人 API Key 的 `USER` 仅见自身 Key/前缀，OAuth 与 trusted 认证模式禁止返回凭据。

`get_acl` 与 `set_acl` 要求节点 `manage` 权限或账号 `ADMIN`；`write` 与 `add_resource` 也支持可选 `acl` 参数：

```json
{
  "uri": "viking://resources/project-a",
  "acl": {
    "acl_mode": "restricted",
    "entries": [
      {
        "principal": "user:bob",
        "level": "read"
      }
    ]
  }
}
```

传入 `{"acl_mode": "inherit", "entries": []}` 可恢复继承。工具调用失败时返回 MCP `isError=true` 并保留 `PERMISSION_DENIED` 等业务错误码。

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
| 401 / 403 认证错误 | 使用目标账号的有效 User 或 Admin Key（`root` Key 不可访问 `/mcp` 数据接口），见[身份认证](../../operate/security/authentication.md)。 |
| 上传或下载链接指向 `0.0.0.0` 或内网地址 | 配置 `OPENVIKING_PUBLIC_BASE_URL`（或[服务端配置](../../reference/config/server.md)中的 `server.public_base_url`），并在代理层放行 `/api/v1/*`。 |
