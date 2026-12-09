# MCP 客户端

支持 [MCP](https://modelcontextprotocol.io/) Streamable HTTP 的客户端可直接连接 OpenViking 的 `/mcp` 端点。仅支持 stdio 的客户端可使用 [Agent Plugins 包](./15-agent-plugins.md)中的代理。

## 快速配置

以下示例适用于接受 `mcpServers` 和自定义请求头的客户端。其他客户端按下方对应说明配置：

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

服务运行在 `dev` 模式时无需认证，应仅监听本机回环地址。认证模式下，即使从本机访问也需要凭据。

## 各平台注意事项

### Claude Code

Claude Code 需要额外指定 `"type": "http"`，通过命令行添加：

```bash
claude mcp add --transport http openviking \
  https://your-server.com/mcp \
  --header "Authorization: Bearer your-api-key-here"
```

加 `--scope user` 使配置全局生效。

> 如果你需要免工具调用的自动召回与自动捕获，请使用 [Claude Code 插件](./02-claude-code.md)。

### Trae / Cursor

在客户端的 MCP 配置中添加上述服务 URL 和 API Key。

### ChatGPT

通过开发者模式创建自定义 App，再完成 OAuth 授权，见 [OAuth 指南](../guides/11-oauth.md#chatgpt-codex-plus-enterprise)。

### Codex

Codex 请使用 [Codex 插件](./04-codex.md)。插件通过 manifest 提供 stdio MCP 代理，并让 MCP 与生命周期 hooks 共用同一套凭据配置。

### OpenCode

在 `~/.config/opencode/opencode.json` 中使用 OpenCode 原生 `mcp` 配置：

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

### Claude Desktop / Claude.ai (OAuth)

托管的远程连接器流程使用 OpenViking 原生 OAuth；在授权页填写已有的 OpenViking User/Admin Key。Claude Desktop 的本地 stdio 配置是另一种接入方式。

在服务端启用 `oauth.enabled` 并配置 HTTPS 后，让客户端连接 `https://your-server.com/mcp`，在浏览器中完成授权。

HTTPS 配置、部署模板和完整授权流程详见 [OAuth 2.1 指南](../guides/11-oauth.md) 和 [公网访问指南](../guides/12-public-access.md)。

## 可用工具

连接后，OpenViking 会提供检索、记忆、资源、watch 和文件系统工具。完整工具清单、参数、渐进式文件上传和高级配置见 [MCP 集成指南](../guides/06-mcp-integration.md#可用的-mcp-工具)。

## 给模型的使用说明

MCP 工具只有在模型调用时才会执行，直连 MCP 时不会自动召回，也不会自动保存。把下面这段文本加入客户端的系统提示词、自定义指令或规则文件（`AGENTS.md`、`CLAUDE.md`、Cursor rules），模型就会在动手前先召回、在回复前先保存。

只在没有安装 OpenViking 插件的客户端里使用。[插件](./01-overview.md)已经会自动召回和保存，再加这段文本会让模型重复保存。加载 [Agent Plugins 包](./15-agent-plugins.md)的客户端会从其中的 `openviking-memory` 技能得到这些规则。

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

这段文本要求服务端 0.4.16 及以上，才有 `search` 的 `mode="context"` 和 `viking://~` 别名。与插件相比，每次需要召回的请求会多一轮工具往返，因为插件在模型开始推理前就已完成召回。

## 故障排查

| 现象 | 修复 |
|------|------|
| 连接被拒绝 | 确认 `openviking-server` 正在运行：`curl http://localhost:1933/health` |
| 认证错误 | 检查客户端是否使用有效的 user/admin key。见 [鉴权指南](../guides/04-authentication.md) |

## 参见

- [集成能力参考](./16-capability-reference.md)
- [MCP 集成指南](../guides/06-mcp-integration.md) — 工具参数、渐进式上传、`OPENVIKING_PUBLIC_BASE_URL`
- [OAuth 2.1 指南](../guides/11-oauth.md) — 用于 Claude Desktop、Claude.ai、Cursor
- [MCP 规范](https://modelcontextprotocol.io/)
