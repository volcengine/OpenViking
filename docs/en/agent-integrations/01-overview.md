# Choose an agent integration

OpenViking can act as the context backend (memories, resources and skills) for many agent runtimes. There are two ways in: install the OpenViking plugin in your agent, or point your client at the [OpenViking gateway](../guides/15-gateway.md) with nothing to install in the client. Pick the one that fits your runtime.

## Which integration should I use?

### Coding agents: shared-flow hosts

These hosts run the same OpenViking plugin flow. Once installed, each one recalls, captures, and commits automatically, and gives the agent the OpenViking tools and skills.

| If you use… | Use this |
|-------------|----------|
| **Claude Code** | [Claude Code Plugin](./02-claude-code.md) — installed from the plugin marketplace, plus a status line and the `/openviking-memory:ov` command |
| **Codex / TraeCode CLI 2.0** | [Codex Plugin](./04-codex.md) — installed from the Codex plugin marketplace; TraeCode CLI uses the same plugin |
| **Cursor** | [Cursor Integration](./12-cursor.md) — one command installs hooks, MCP tools, a rule, and skills |
| **TRAE / TRAE CN** | [TRAE Integration](./13-trae.md) — one installer covers both the international and the China edition |
| **CodeBuddy Code** | [CodeBuddy Code Integration](./20-codebuddy.md) — installed as a native plugin |
| **Qoder CLI** | [Qoder CLI Integration](./21-qoder.md) — installed as a native plugin, including the CN build `qoderclicn` |
| **GitHub Copilot** | [GitHub Copilot Integration](./22-copilot.md) — writes Copilot's user hooks, MCP config, and skills |
| **ZCode** | [ZCode Integration](./23-zcode.md) — merged into ZCode's config file |
| **Kimi Code** | [Kimi Code Integration](./24-kimicode.md) — a native managed Kimi Code plugin |
| **Antigravity** | [Antigravity Integration](./25-antigravity.md) — one plugin for the desktop app and the `agy` CLI |
| **OpenCode** | [OpenCode Plugin](./10-opencode.md) — an npm plugin that runs inside OpenCode |
| **DeepSeek Harness (`dsh`) / DeepSeek Harness Desktop** | [DeepSeek Harness Bundle](./17-dsh.md) — an in-process Cordis plugin |
| **pi** | [pi Coding Agent Extension](./11-pi.md) — a native extension with a `/viking` command and optional takeover |

### Other agents and frameworks

| If you use… | Use this |
|-------------|----------|
| **OpenClaw** | [OpenClaw Plugin](./03-openclaw.md) — a context-engine plugin that owns compaction |
| **Hermes Agent** | [Hermes Agent](./05-hermes.md) — a memory provider plugin; older releases include a built-in provider |
| **LangChain / LangGraph** | [LangChain and LangGraph](./07-langchain-langgraph.md) — retriever, tools, context backend, store, and middleware |
| **VikingBot** | [VikingBot Installation and Configuration](../guides/17-vikingbot.md) — OpenViking's own agent, with the `openviking_rule_search` tool (Beta) |
| **AstrBot / Open WebUI / …** | [Community Plugins](./08-community-plugins.md) — community-maintained integrations and more examples |

### No plugin

| If you use… | Use this |
|-------------|----------|
| **Chat clients / SDK and API apps / any client that takes a base URL** | [OpenViking Gateway](../guides/15-gateway.md) — nothing to install in the client; the gateway recalls context, saves conversations, and compacts long ones |
| **Manus / Claude Desktop / ChatGPT / other MCP clients** | [MCP Clients](./06-mcp-clients.md) — connect straight to the built-in `/mcp` endpoint; the model calls the tools itself |
| **Any Agent Plugins 1.0 client** | [Agent Plugins 1.0 Package](./15-agent-plugins.md) — one portable package: the OpenViking MCP tools and skills |
| **Multiple local coding agents / a desktop UI** | [OpenViking Helper](./14-openviking-helper.md) — visual agent setup, session inspection, and memory management |

Agents that can install a plugin can also use the gateway. To decide between them, see [Gateway or plugin?](../guides/15-gateway.md#gateway-or-plugin).

## How the integrations work

The first group of hosts above shares one plugin flow: recall, session-start context, capture, commits, offline retries, and the `viking://` guard are all written once in that flow, and each host only connects its own events to it. That is why they behave almost the same, and why a new host gets all of this as soon as it is connected. They differ only where the host itself cannot do something, such as a host with no session-end event; those differences are listed in one place, [Host differences](./16-capability-reference.md#host-differences).

## Install the plugins {#install-the-plugins}

One installer sets up Claude Code, Codex, Cursor, TRAE, CodeBuddy Code, Qoder CLI, GitHub Copilot, DeepSeek Harness, OpenCode, pi, ZCode, Kimi Code and Antigravity. It finds the agents on your machine, asks for your OpenViking connection, and lists every change before it makes one:

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
```

```powershell [Windows PowerShell (Beta)]
irm https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1 | iex
```

:::

On Windows it works in the PowerShell that ships with the system, without WSL or Git for Windows, and offers to install Node.js if it is missing. Options and details are in [Unified installer](./16-capability-reference.md#_3-1-2-unified-installer).

## Compare integrations side by side

For the shared-flow baseline, how each host differs from it, and how the other integrations compare on tools, recall, commits, compaction, and outages, see the [Capability Reference](./16-capability-reference.md).

## Developing and maintaining plugins

To add a host or maintain an integration, follow the [Hook + MCP Agent Plugin Development and Maintenance Standard](./18-plugin-development.md), which explains how the shared flow and the host modules divide the work. When using VibeCoding, require your coding agent to read and follow it before making changes, using Claude Code, Codex, and other existing plugins as implementation references.

## Prerequisite for all integrations

Every integration on this page connects to a running OpenViking server. If you don't have one yet, follow the [Quickstart Guide](../getting-started/02-quickstart.md). The default endpoint is `http://localhost:1933`; remote use requires an API key (see [Authentication](../guides/04-authentication.md)).

## Low-latency recall

After verifying the integration, use [Tune recall latency](19-recall-tuning.md) to configure query expansion, result compression and timeouts.
