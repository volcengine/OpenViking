---
description: Run OpenViking's built-in multi-channel AI agent VikingBot alongside OpenViking Server, in local chat mode, or as a standalone Gateway with chat channels and Web Studio management.
---

# VikingBot

**VikingBot** is OpenViking's built-in multi-channel AI agent. OpenViking manages long-term context (Resources, Memories, Skills, Sessions, and retrieval); VikingBot receives tasks from CLI, chat platforms, or HTTP clients, runs the reasoning and tool-calling loop, and feeds new memories and experience back into OpenViking.

| Component | Primary responsibility | Typical capabilities |
| --- | --- | --- |
| **OpenViking** | Context storage, organization, and retrieval | Resources, Memories, Skills, Sessions, semantic search, memory/experience extraction |
| **VikingBot** | Agent runtime and interaction | Multi-channel messaging, model reasoning, tool calls, Skill execution, sandboxing, Cron/Heartbeat |

## System Overview

<VikingBotOverviewDiagram />

All entry points share one **AgentLoop**: channel events normalize into common messages, load workspace rules, progressive Skills, session history, and OpenViking context, execute tool calls through `ToolRegistry` / `SandboxManager`, and deliver results back to the originating channel.

Core capabilities:
- **Channels and entry points**: `ov chat` / `vikingbot chat`, chat platforms (Feishu, Slack, Telegram, Discord, WhatsApp, DingTalk, QQ, Email, MoChat — isolated by `type + channel_id + chat_id`), and `/bot/v1` HTTP & SSE APIs.
- **Tools, Skills, MCP, and Subagents**: Built-in file, Shell, Web, image, scheduling, and OpenViking tools (including Beta `openviking_rule_search`), external MCP tools, progressive Skills, and background Subagents.
- **Sandboxes**: Supports `direct`, `srt`, `opensandbox`, and `aio`. `direct` runs with the Bot process's own permissions and is **not** strongly isolated — use an isolated sandbox with explicit policies for untrusted users.
- **Proactive tasks**: **Cron** (one-shot, interval, or cron expression) and **Heartbeat** (periodic reads of `HEARTBEAT.md`).
- **OpenViking context loop**: Recalls Resources, Peer Profile (`actor_peer_id`), `events`/`entities`/`preferences`, and reusable Experience, then synchronizes local session history into OpenViking Sessions for extraction. Note: `actor_peer_id` scopes a user's peer collection, while true multi-user isolation requires distinct OpenViking user identities.

> **Gateway distinction**: **VikingBot Gateway** hosts Bot chat endpoints and chat channels; [OpenViking Context API](gateway/overview.md) provides a context-aware model proxy for OpenAI/Anthropic-compatible clients.

## Installation and Shared Config

Python 3.11+ is required (3.13 recommended with `uv`):

::: code-group

```bash [uv (recommended)]
uv tool install "openviking[bot]" --upgrade
```

```bash [pip]
pip install "openviking[bot]" --upgrade
```

```bash [pipx]
pipx install "openviking[bot]"
```

:::

For source installs, run `uv pip install -e ".[bot]"` inside a virtual environment (see [development dependencies](https://github.com/volcengine/OpenViking/blob/main/CONTRIBUTING.md)). Verify with `vikingbot --version`.

VikingBot shares `~/.openviking/ov.conf` with OpenViking (override via `export OPENVIKING_CONFIG_FILE=/path/to/ov.conf`). Restart the process after editing configuration.

## Choose a Runtime Mode

| Mode | Best for | Start command | OpenViking connection |
| --- | --- | --- | --- |
| **A. Integrated Server + Bot** | Full local experience (also powers Compile Runtime) | `openviking-server --with-bot` | Uses the started OpenViking Server |
| **B. Local debugging** | Quick trials, developing Tools and Skills | `vikingbot chat` | Optional (falls back to standalone when omitted) |
| **C. Standalone Gateway** | Long-running service, remote access, chat platforms | `vikingbot gateway` | Connects to an existing Server or runs standalone |

### Mode A: Start OpenViking and VikingBot Together

Recommended for local usage and walkthroughs (`ov chat → OpenViking Server → VikingBot Gateway → Agent`):

```bash
openviking-server init
openviking-server doctor
openviking-server --with-bot
```

If your server runs in `api_key` mode, register a User or Admin API key and set `bot.ov_server.api_key` before starting — a Root key cannot serve as the Bot user key (see [Authentication](../operate/security/authentication.md)). In `--with-bot` mode, VikingBot always talks to the co-started Server and ignores `bot.ov_server.server_url`.

In a second terminal, install/configure `ov` CLI and verify both health checks:

```bash
npm install -g @openviking/cli
ov config                       # select http://127.0.0.1:1933
ov health
curl -f http://127.0.0.1:1933/bot/v1/health
```

Verify multi-turn context in a named session:

```bash
ov chat --session bot-review-v1 -m "Fictional task list: source import is complete; citation verification and demo rehearsal are pending. Organize a brief completed and pending list."
ov chat --session bot-review-v1 -m "Using that list, suggest what to complete first and explain why in one sentence."
```

The second turn should reuse the pending items without repeating the list. To reuse preferences across *different* sessions, see [Memory and Sessions](../features/memory-and-sessions.md) (memory extraction runs asynchronously after commit).

### Mode B: Debug Locally with `vikingbot chat`

`vikingbot chat` runs AgentLoop in-process without starting Gateway:

```bash
vikingbot chat -m "Summarize the structure of the current project"
vikingbot chat --session my-session
```

Model precedence in `ov.conf`:
- If both `bot.agents.model` and `bot.agents.credentials` are omitted, VikingBot inherits the complete root `vlm` configuration (including failover/failback).
- If either is set, VikingBot uses its own configuration exclusively (never mixing root and Bot credential chains). When configuring `credentials` without an outer `model`, every credential entry must declare its own `model`. Credential-level `max_tokens` overrides `bot.agents.max_tokens`.

```json
{
  "bot": {
    "agents": {
      "max_tokens": 8192,
      "credentials": [
        {
          "id": "bot-primary",
          "provider": "volcengine",
          "model": "bot-primary-model",
          "api_key": "${BOT_PRIMARY_API_KEY}",
          "max_tokens": 4096
        },
        {
          "id": "bot-backup",
          "provider": "openai",
          "model": "bot-backup-model",
          "api_key": "${BOT_BACKUP_API_KEY}"
        }
      ],
      "failback_timeout_seconds": 600,
      "failback_request_count": 50
    }
  }
}
```

Without an explicit `bot.ov_server.server_url`, an unreachable inherited server falls back to standalone mode (local files, Shell, Web, and Skills remain active; OpenViking retrieval/memory are disabled). An unreachable explicit `server_url`, auth-mode mismatch, or auth failure aborts startup.

### Mode C: Run Standalone Gateway (`vikingbot gateway`)

Run `vikingbot gateway` for long-running chat platforms (Feishu, Slack, Telegram, etc.) and unified Bot + OpenViking API proxying:

```json
{
  "bot": {
    "agents": {
      "provider": "openai",
      "model": "gpt-4o-mini",
      "api_key": "<your-model-api-key>"
    },
    "gateway": {
      "host": "127.0.0.1",
      "port": 18790
    },
    "ov_server": {
      "server_url": "https://openviking.example.com",
      "api_key_type": "user",
      "api_key": "<bot-openviking-user-api-key>"
    }
  }
}
```

Start the gateway (`vikingbot gateway`) and point `~/.openviking/ovcli.conf` at it so both `ov chat` and `ov find`/`ov ls` share one address:

```json
{
  "url": "http://127.0.0.1:18790",
  "api_key": "<caller-openviking-user-or-admin-api-key>",
  "actor_peer_id": "cli"
}
```

Security boundaries:
- Binding `bot.gateway.host` to `0.0.0.0` or any non-localhost address requires `bot.gateway.token` (and matching client `gateway_token`). A Gateway Token protects only Gateway ingress and does **not** replace OpenViking user authentication.
- Configure channel `allow_from` policies and an isolated Sandbox before exposing Gateway to external users. See [Chat Channel Configuration](https://github.com/volcengine/OpenViking/blob/main/bot/docs/en/concepts/05-channel.md).

## Manage Feishu and DingTalk Connections in Web Studio

Open Studio's `/vikingbot` page to chat on the web or manage Feishu and DingTalk connections for a Server-managed Bot. Connection management and platform history require **ROOT** access (account-isolated; an account ADMIN key is insufficient).

Feishu QR onboarding in three steps:
1. Pick a regular user in the selected account as the connection's runtime identity (the server binds a credential without sending the user's API key to the browser).
2. Scan the Feishu QR code to create, configure permissions/events, and publish the app (existing apps can use manual credentials).
3. Add the bot to a group and verify both receipt and a visible reply in the group.

DingTalk uses manual setup:
1. In the DingTalk developer console, create an internal app, add the Bot capability, set message receiving to Stream mode, and publish a version. The app needs only the permission to send messages as an internal app robot.
2. In Studio, enter the AppKey and AppSecret, pick a regular user as the runtime identity, and list the allowed senders by DingTalk staff ID. Use `*` to allow everyone in the organization. Each allowed sender can query the resources and memories of the selected user.
3. Add the bot to a group and @mention it, or send it a direct message. Group replies are posted in the group. Each sender has a separate session, also inside the same group.

Operational notes:
- Connections and captured messages live in `studio.sqlite3` (`0600`) inside the Bot data directory and hold bound credentials — back up with the same care as `ov.conf`.
- Studio-managed sessions expose **only** OpenViking query/memory tools permitted for the bound identity (Shell, local files, Cron, and unapproved MCP tools are disabled).
- Pausing retains history and context; deleting removes local records (not the platform app or messages); recreating starts a new context. Existing `ov.conf` channels are not auto-migrated.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Port already in use | Stop any existing `openviking-server` before restarting with `--with-bot` |
| `/bot/v1/health` returns `503` | Confirm `--with-bot` was passed and inspect Bot startup errors in server logs |
| Health passes, model calls fail | Verify model name, endpoint, API key, and provider tool-calling support |
| Follow-up ignores previous turn | Confirm both calls use the same `--session` and CLI identity, and turn 1 finished |

## Related Documentation

- [Agents and Bot API](../reference/api/agents-and-bot.md) — `/bot/v1` HTTP & SSE reference
- [Resources](../features/resources.md), [Memory and Sessions](../features/memory-and-sessions.md), [Skills](../features/skills.md), and [Context Compilation](../features/context-compilation.md) — using VikingBot with OpenViking context
- [Server Configuration](../reference/config/server.md) — `bot` and `vlm` config fields
- [Full VikingBot Documentation](https://github.com/volcengine/OpenViking/blob/main/bot/README.md) — detailed architecture, channels, and tools
