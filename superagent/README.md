# OpenViking SuperAgent

**Bring Your Own Machine. Run your own agent.**

Set up your machine (local or a cloud VM) with the software, projects, and tools you need. OpenViking SuperAgent connects your coding agent to [OpenViking](../README.md) and instant messaging: send a task in chat, let your agent work on your machine, and receive the results in the same conversation. OpenViking provides long-term memory, knowledge, and session continuity across restarts and runtime switches.

Supports runtimes including **Claude Code**, **Codex**, **DeepSeek Harness**, and **Pi**, and connects to **Feishu / Lark**, **WeChat**, **Telegram**, **Slack**, **QQ** (official bot or personal account via OneBot), **DingTalk groups**, and **email**. The CLI command is `ovsa` (`ov-superagent` still works as an alias).

[Architecture](#architecture) · [See It in Action](#see-it-in-action) · [Quick Start](#quick-start) · [Everyday Use](#everyday-use) · [Documentation](#documentation) · [Configuration Example](config.example.json) · [Contributing](../CONTRIBUTING.md)

---

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../docs/images/superagent-overview-dark.png">
    <img src="../docs/images/superagent-overview.png" alt="Chat and email connect to SuperAgent on your machine or cloud VM. Its main session and worker sessions both run on your own agent (Claude Code, Codex and others) and use your workspace tools, while OpenViking provides local or remote knowledge and memory." width="100%" />
  </picture>
</p>

SuperAgent runs on your machine or cloud VM and sits between your chats and your agent. OpenViking holds what the agent knows; SuperAgent decides what to say right now:

- **Chats & email**: Feishu / Lark, Slack, Telegram, WeChat, QQ, DingTalk, and email, including groups, DMs, doc comments, and meeting notes.
- **Main session**: Keeps every chat in one memory, decides whether to reply and to whom, and runs a freshness check so a newer message blocks a stale reply. It answers quick asks and hands longer work to workers.
- **Worker sessions**: Take one task each, run several at once in the background, and report back through the main session. Only the main session talks to people.
- **Your agent**: Both sessions run on the harness you pick (Claude Code, Codex, DeerFlow, Pi, TraeX, OpenCode, Antigravity, GitHub Copilot, Factory Droid, Qoder, or DeepSeek Harness) with your repos, files, and CLIs.
- **OpenViking**: Local or remote memory, knowledge, and session context. Raw channel content is stored exactly and recalled on demand, across sessions, harnesses, models, and restarts.

---

## See It in Action

### 1. Chat to Local Machine

Send a task from Feishu, Slack, or Telegram. SuperAgent recalls project conventions from OpenViking, runs your local coding agent in your workspace, verifies tests, and replies once with the result.

<p align="center">
  <img src="docs/images/demo-chat-to-machine.png" alt="Chat to Local Machine demo" width="100%" />
</p>

### 2. Cross-Channel Memory & Autonomous Triage

Incoming emails and Feishu meeting notes are indexed in OpenViking. When something needs your attention, SuperAgent connects the dots across channels and sends a concise summary or interactive approval card to your direct chat—never sending external mail without confirmation.

<p align="center">
  <img src="docs/images/demo-memory-and-triage.png" alt="Cross-Channel Memory and Autonomous Triage demo" width="100%" />
</p>

---

## Why OpenViking SuperAgent

| Capability | What It Gives You |
|---|---|
| **Bring Your Own Machine** | Your agent runs directly against your local software, repos, and credentials, bridged to OpenViking and IM. |
| **Use Your Preferred Runtime** | Connect an authenticated local coding agent (Claude Code, Codex, DeepSeek Harness, Qoder) or use the bundled Pi runtime. See [runtime setup](docs/installation-reference.md#prerequisites). |
| **Persistent Context Across Sessions** | OpenViking archives session history for fresh sessions and runtime switches, and provides long-term memory and resource search. See [session context](docs/ov-session-context.md). |
| **Multi-Channel & Multi-Instance** | One instance can serve multiple chat channels; separate instances keep isolated workspaces, data directories, and OpenViking configurations. See [multiple instances](docs/installation-reference.md#multiple-agents). |

How OpenViking (the context store) and SuperAgent (the agent IM) split the work: [Storing Context and Talking Are Different Jobs](https://blog.openviking.ai/post/openviking-superagent-positioning/).

---

## Quick Start

You need a configured model runtime and **an OpenViking service (required; local or remote)**. Choose the command for your system; both installers open the same interactive `ovsa setup` on first installation.

**macOS / Linux / WSL2 (x64 or arm64):**

```bash
curl -fsSL https://openviking.ai/superagent/install | sh
# or, the installer straight from the TOS bucket:
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/install.sh | sh
```

To pin a specific release:

```bash
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/releases/<version>/install.sh | sh -s -- --version <version>
```

**Windows 10/11 (x64, preview), in PowerShell 5.1 or 7:**

```powershell
irm https://openviking.ai/superagent/install.ps1 | iex
# or, the installer straight from the TOS bucket:
irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1 | iex
```

Releases are published to the TOS bucket in Beijing and to [GitHub Releases](https://github.com/volcengine/OpenViking/releases); the installers measure how fast each serves the package, download from the faster one, and fall back to the other. The package bundles Node, PM2, chat CLIs, and Pi. On first installation, `ovsa setup` connects OpenViking, selects a runtime and workspace, and authorizes your chat channels. You do not need to install `lark-cli` globally.

- For **Codex** or **Claude Code**, install and sign in to that CLI first.
- For **DeepSeek Harness**, install `dsh` yourself (`npm i -g @deepseek-ai/dsh`, 0.2.2-rc.5 or newer, Node 24.22.3), then select it in `ovsa setup` and manage its model routes with `ovsa dsh model`.
- For **Qoder**, install and sign in to the `qoderclicn` CLI (`qodercli` for Qoder Global); nothing else is needed.

Once configured, send the bot a task in a direct chat:

> Inspect the project in your workspace, explain how to start it, and check whether its tests pass.

See the [installation guide](install.md) for details. For native Termux arm64, see [Termux installation](docs/termux.md); it uses the same POSIX installer with native Node and `lark-cli`.

---

## Everyday Use

### In Chat

Send these slash commands in a direct chat with your agent:

- `/help` — list available commands
- `/status` — inspect runtime, model, and session status
- `/worker` — see preferences for new worker tasks, fallback runtime, and slot usage in the owner's direct chat
- `/model` and `/effort` — inspect or switch model settings
- `/new` — start a new session

Lark presents command replies as cards. Connectors without card support receive text.

### In Your Terminal

```bash
ovsa setup           # Add or edit an instance
ovsa status          # Check running instances
ovsa logs primary    # Tail logs for the primary instance
```

For upgrades and rollbacks, see the [platform-specific instructions](docs/installation-reference.md#upgrade-and-rollback).

### Local Console

Open `http://127.0.0.1:3737` for the console: status, Router conversation, tasks, the activity trace of every turn (messages, tool calls, delivery), channels, OpenViking, timers and settings of every instance. Use [decision review](docs/router-evaluation-evidence.md) to inspect individual messages or [connect a remote Console](docs/usage-reference.md#remote-console-sources) through SSH.

> [!IMPORTANT]
> **Connect trusted chats only.** The agent can operate on its configured workspace, and chats served by one instance share runtime context. Feishu setup asks whether to authorize searching and reading messages as your user; review the scope before granting access. See [message access](docs/usage-reference.md#message-access).

---

## Documentation

The release-process guide is currently in Chinese.

| Topic | Guide |
|---|---|
| Installation, model sign-in, first connection | [Installation](install.md) |
| Chat channels, email, attachments, and cards | [Feature reference](docs/usage-reference.md#chat-channels-and-email) |
| Which group messages wake the agent (`listen.json`, the `smart` judge) | [What wakes the agent in groups](docs/usage-reference.md#what-wakes-the-agent-in-groups) |
| QQ groups through a personal account (OneBot) | [OneBot Connector](docs/onebot-connector.md) |
| DingTalk internal group mentions, replies and reminders | [DingTalk setup](docs/installation-reference.md#dingtalk-group-setup) |
| An IM you connect yourself | [External Connector](docs/external-connector.md) |
| Permissions, sign-in, upgrades, rollback, and development | [Configuration and operations](docs/installation-reference.md) |
| Context archival and recovery | [OV session context](docs/ov-session-context.md) |
| Adding message sources | [Connector protocol](docs/connector-protocol.md) |
| Accepting an agent runtime | [Runtime integration suite](tests/integration/README.md) |
| DSH model routes, credentials, and limits | [DSH runtime](docs/dsh-runtime.md) |
| Qoder CLI daemon, models, and isolation | [Qoder runtime](docs/qoder-runtime.md) |
| Reliability and acceptance checks | [Reliability limits](docs/usage-reference.md#reliability-limits) · [Feishu acceptance](docs/usage-reference.md#feishu-acceptance-checks) · [A2A test](tests/a2a/README.md) |

---

Features in the source tree may not yet be published. Check your installed release.

Pre-release installations (`~/.vika`, `~/.ovsa`, `~/.superagent`) are not migrated. The installer stops their processes and autostart entries and then performs a fresh install into `~/.ov-superagent`; the old directory is left in place for you to inspect or delete.
