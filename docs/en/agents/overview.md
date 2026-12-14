---
description: Compare OpenViking agent integration options across coding agents, frameworks, MCP clients, OpenViking Gateway, and OpenViking Helper.
---

# Choose an Agent Integration

OpenViking acts as the shared context backend (memories, resources, and skills) for coding agents, agent frameworks, and chat clients. You can integrate in two ways:

1. **Install an agent plugin or extension** so the host automatically recalls context before each prompt, captures turns, and exposes OpenViking tools.
2. **Use a zero-plugin path** such as [OpenViking Gateway](gateway/overview.md), direct [MCP](mcp.md), or [local log ingestion](log-ingestion.md) when you cannot or do not want to install anything inside the client.

Every integration connects to a running OpenViking server. If you do not have one yet, start with the [Quickstart](../getting-started/quickstart.md). The default local endpoint is `http://localhost:1933`; remote deployments require an API key (see [Authentication](../operate/security/authentication.md)).

## Which Integration Should I Use?

### Coding Agents (Shared Flow)

These coding agents share one OpenViking plugin flow and [unified installer](#install-the-plugins). Once installed, each recalls, captures, and commits automatically, and exposes the server's MCP tools and bundled skills.

| If you use… | Integration | Highlights |
|---|---|---|
| **Claude Code** | [Claude Code](coding-agents.md#claude-code) | Marketplace plugin, status line, `/openviking-memory:ov`, source cards, secret sealing |
| **Codex / TraeCode CLI 2.0** | [Codex](coding-agents.md#codex) | Marketplace plugin with hook trust; TraeCode CLI 2.0 shares the same plugin |
| **Cursor** | [Cursor](coding-agents.md#cursor) | Hooks, MCP tools, always-on Rule, and skills |
| **TRAE / TRAE CN** | [TRAE](coding-agents.md#trae) | One installer covers both international and China editions |
| **OpenCode** | [OpenCode](coding-agents.md#opencode) | In-process npm plugin for OpenCode 2 |
| **DeepSeek Harness (`dsh` / Desktop)** | [DeepSeek Harness](coding-agents.md#dsh) | In-process Cordis plugin for CLI and Desktop |
| **CodeBuddy Code** | [CodeBuddy Code](coding-agents.md#codebuddy) | Native local marketplace plugin |
| **Qoder CLI (`qodercli` / `qoderclicn`)** | [Qoder CLI](coding-agents.md#qoder) | Native local marketplace plugin, including CN edition |
| **GitHub Copilot** | [GitHub Copilot](coding-agents.md#copilot) | User hooks, MCP config, and skills under `$COPILOT_HOME` |
| **ZCode** | [ZCode](coding-agents.md#zcode) | Merged into `~/.zcode/cli/config.json` |
| **Kimi Code** | [Kimi Code](coding-agents.md#kimicode) | Native managed plugin under `$KIMI_CODE_HOME` |
| **Antigravity (`agy` / Desktop)** | [Antigravity](coding-agents.md#antigravity) | One plugin covers both Desktop app and `agy` CLI |

### Agent Frameworks & Standalone Agents

| If you use… | Integration | Highlights |
|---|---|---|
| **OpenClaw** | [OpenClaw](frameworks.md#openclaw) | Shared-flow context with native OpenClaw history and compaction |
| **Hermes Agent** | [Hermes](frameworks.md#hermes) | Shared-flow provider with HTTP MCP tools and Quick Local (older releases include a built-in provider) |
| **pi** | [pi](frameworks.md#pi) | Native extension with `/viking`, optional compaction takeover, and secret sealing |
| **LangChain / LangGraph** | [LangChain / LangGraph](frameworks.md#langchain-langgraph) | `langchain-openviking` retriever, tools, store, middleware, and session recorder |
| **VikingBot** | [VikingBot](vikingbot.md) | OpenViking's built-in agent runtime, including `openviking_rule_search` |
| **AstrBot / Open WebUI / others** | [Community Plugins](frameworks.md#community-plugins) | Community-maintained integrations and standalone examples |

### Zero-Plugin & Tooling Paths

| If you use… | Integration | Highlights |
|---|---|---|
| **An agent that works directly in Feishu/Lark, Slack, and group chats** | [OpenViking SuperAgent](superagent/overview.md) | OpenViking's own team agent: connects your local Claude Code/Codex into chat and keeps memory in OpenViking with no plugin wiring |
| **Any client that accepts a model Base URL** | [OpenViking Gateway](gateway/overview.md) | Nothing to install in the client; gateway recalls context, saves turns, and compacts long chats |
| **Claude Desktop / ChatGPT / Manus / MCP clients** | [MCP Integration](mcp.md) | Direct Streamable HTTP connection to `/mcp` (API key or OAuth 2.1); model calls tools itself |
| **Any Agent Plugins 1.0 client** | [Agent Plugins 1.0](plugin-development.md#agent-plugins) | Portable `plugin.json` + stdio MCP proxy + skills (no lifecycle hooks) |
| **Offline or read-only local agent logs** | [Log Ingestion](log-ingestion.md) | `openviking-server ingest` imports historical or live local logs without touching the agent |
| **Multiple local coding agents with a desktop UI** | [OpenViking Helper](#openviking-helper) | Desktop console for visual setup, session trace inspection, and memory/skill sync |

Agents that support plugins can also connect through OpenViking Gateway instead; see [OpenViking Gateway](gateway/overview.md) to choose between the two.

## How the Integrations Work

The coding agents above, plus [OpenClaw](frameworks.md#openclaw), [Hermes](frameworks.md#hermes), [pi](frameworks.md#pi), and [magpie](plugin-development.md#magpie), share one OpenViking plugin flow for recall, session-start context, capture, commits, and offline retries. Each host connects its own events and uses the shared `viking://` URI guard when its tool hooks support it. Installation, identity, tools, and available lifecycle events still differ by host—see [Plugin Architecture & Development](plugin-development.md#capability-baseline) and [Host Differences](plugin-development.md#host-differences).

After verifying your integration, tune query expansion, result compression, and timeouts in [Retrieval & Recall Tuning](../guides/retrieval.md).

## Install the Plugins {#install-the-plugins}

One installer sets up Claude Code, Codex, Cursor, TRAE, CodeBuddy Code, Qoder CLI, GitHub Copilot, DeepSeek Harness, OpenCode, pi, ZCode, Kimi Code, and Antigravity. It detects installed agents on your machine, prompts for your OpenViking connection, and lists every change before making one:

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
```

:::

On Windows (Beta), it runs in the PowerShell that ships with Windows—without WSL or Git for Windows—and offers to install Node.js 22+ if missing. See [Coding Agents](coding-agents.md#install) for installer flags, uninstall commands, and Windows notes.

## OpenViking Helper {#openviking-helper}

OpenViking Helper (Beta) is a desktop console for managing local coding agents on macOS and Windows x64. It does not replace the Claude Code, Codex, Cursor, TRAE, or OpenCode integrations—it uses the same `~/.openviking/ovcli.conf` configuration to install them, verify status, inspect session timelines, and sync local memories and skills. To set up the same integrations from a terminal on macOS, Linux, or Windows instead, use the [unified installer](#install-the-plugins).

Switch the UI between English and Chinese anytime under **Settings → General → Display Language**.

### Download

| Platform | Architecture | Download |
|---|---|---|
| macOS | Apple Silicon (`arm64`) | [Download DMG](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7654844610543360265/420238785/0.0.19/darwin-arm64/openviking-helper-0.0.19-arm64.dmg) |
| macOS | Intel (`x64`) | [Download DMG](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7654844610543360265/420238785/0.0.19/darwin-x64/openviking-helper-0.0.19-x64.dmg) |
| Windows | `x64` | [Download installer](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7654844610543360265/420238785/0.0.19/win32-x64/openviking-helper-0.0.19-x64.exe) |

### Quick Setup

1. Launch Helper and open **Settings → Configuration**. Select Volcengine Cloud or a self-hosted OpenViking service, enter your credentials, and test the connection.
2. Open **Settings → Agent Integration**. Helper detects the OpenViking CLI, Claude Code, Codex, Cursor, TRAE, and OpenCode on your machine.
3. Install or repair the plugin, MCP server, hook, or CLI integration for each agent, then restart the agent when prompted.

![Agent setup in OpenViking Helper](/openviking-helper/agent-access.webp)

### Inspect Sessions and Sync Local Memories

- **Sessions**: Helper parses local Claude Code, Codex, and TRAE timelines grouped by agent and project, showing whether recall injected context before a prompt, which MCP tools ran, whether turns were captured, and when commits or lifecycle hooks fired.

![Session timeline in OpenViking Helper](/openviking-helper/session-timeline.webp)

- **Memory & Skills**: Helper lists local memory files, rule files, and `SKILL.md` directories by agent and project so you can review and sync selected items to your active OpenViking service, then browse server-side memory categories.

![Local memory management in OpenViking Helper](/openviking-helper/memory-overview.webp)

> **Privacy note:** Helper reads local agent configuration and session data on your machine to display status and timelines. Content is sent to the active OpenViking service only when you explicitly sync it or invoke a service-backed feature. Confirm the target server URL and review files for sensitive data before syncing.
