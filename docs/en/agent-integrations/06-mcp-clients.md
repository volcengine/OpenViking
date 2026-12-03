# MCP Clients

Clients supporting [MCP](https://modelcontextprotocol.io/) Streamable HTTP can connect directly to OpenViking's `/mcp` endpoint. Clients that support only stdio can use the proxy in the [Agent Plugins package](./15-agent-plugins.md).

## Quick setup

Clients accepting `mcpServers` and custom headers can use this example. For other clients, follow the platform-specific instructions below:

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

No authentication is needed for a server running in `dev` mode. Keep it bound to loopback; an authenticated server still requires credentials when accessed locally.

## Platform-specific notes

### Claude Code

Claude Code requires `"type": "http"`. Add via CLI:

```bash
claude mcp add --transport http openviking \
  https://your-server.com/mcp \
  --header "Authorization: Bearer your-api-key-here"
```

Add `--scope user` to make the config global across all projects.

> For auto-recall and auto-capture without manual tool calls, use the [Claude Code Plugin](./02-claude-code.md) instead.

### Trae / Cursor

Add the service URL and API key shown above to the client's MCP configuration.

### ChatGPT

Create a custom App in developer mode and complete OAuth authorization. See the [OAuth guide](../guides/11-oauth.md#chatgpt-codex-plus-enterprise).

### Codex

For Codex, use the [Codex Plugin](./04-codex.md). It supplies a stdio MCP proxy through the plugin manifest and keeps MCP credentials aligned with the lifecycle hooks.

### OpenCode

Use OpenCode's native `mcp` config in `~/.config/opencode/opencode.json`:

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

For the hosted remote-connector flow, use OpenViking’s native OAuth implementation. At the authorization page, sign in with an existing OpenViking User/Admin key. Claude Desktop’s local stdio configuration is a separate connection path.

Enable `oauth.enabled` on the server and configure HTTPS, then connect the client to `https://your-server.com/mcp` and complete authorization in the browser.

See the [OAuth 2.1 Guide](../guides/11-oauth.md) and [Public Access Guide](../guides/12-public-access.md) for HTTPS setup, deployment templates, and the full authorization flow.

## Available tools

Once connected, OpenViking exposes retrieval, memory, resource, watch, filesystem, and code-navigation tools. See the [MCP Integration Guide](../guides/06-mcp-integration.md#available-mcp-tools) for the canonical tool list, parameters, progressive file upload, and advanced configuration.

## Instructions for the model

The MCP tools run only when the model calls them, and a direct MCP connection recalls and saves nothing on its own. Add the text below to the client's system prompt, custom instructions, or rules file (`AGENTS.md`, `CLAUDE.md`, Cursor rules) so the model recalls before it works and saves before it replies.

Use it only where no OpenViking plugin is installed. A [plugin](./01-overview.md) already recalls and saves, so this text would make the model save a second time. Clients that load the [Agent Plugins package](./15-agent-plugins.md) get these rules from its `openviking-memory` skill.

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

The text needs server 0.4.16 or later, for `search` with `mode="context"` and the `viking://~` alias. Each request that recalls takes one more tool round trip than with a plugin, which recalls before the model starts.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| Connection refused | Verify `openviking-server` is running: `curl http://localhost:1933/health` |
| Authentication errors | Check that the client uses a valid user/admin key. See [Authentication Guide](../guides/04-authentication.md) |

## See also

- [Capability Reference](./16-capability-reference.md)
- [MCP Integration Guide](../guides/06-mcp-integration.md) — tool parameters, progressive upload, `OPENVIKING_PUBLIC_BASE_URL`
- [OAuth 2.1 Guide](../guides/11-oauth.md) — for Claude Desktop, Claude.ai, Cursor
- [MCP Specification](https://modelcontextprotocol.io/)
