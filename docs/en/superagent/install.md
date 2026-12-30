---
description: "Install OpenViking SuperAgent, inspect local directory layout and runtime prerequisites, complete the four-step ovsa setup wizard, and verify messaging and chat commands."
---

# Install and set up

After completing this guide, a local SuperAgent instance (named `primary` by default) runs on your machine. Message it in Feishu, Slack, or WeChat, and it executes tasks in your chosen workspace and replies in the same chat.

## Prerequisites {#prerequisites}

| Item | Requirement |
| --- | --- |
| **OS and base tools** | macOS / Linux / WSL2 (x64 or arm64) with `sh`, `curl`, `tar`, and `sha256sum` (or `shasum`); musl / Alpine is not supported. Windows 10/11 x64 (preview) needs PowerShell 5.1 or 7 under an ordinary user account (no administrator rights). Node, npm, PM2, and `lark-cli` are bundled automatically. |
| **OpenViking service** | A local or remote OpenViking instance reachable from this machine, with URL and credentials ready (or imported from existing local config). See [Quickstart](../getting-started/quickstart.md) if you need to deploy one. |
| **Coding agent (Runtime)** | At least one working coding agent from the table below. |
| **Chat account** | Feishu requires a phone-registered or enterprise account; Feishu accounts signed in through Doubao cannot obtain app credentials (`tenant_access_token`). Prepare bot credentials for other channels as guided by setup. |

Preparation required per runtime:

| Runtime | Setup Requirement |
| --- | --- |
| **Claude Code** | Install version 2.1.259 or later and sign in |
| **Codex** | Install Codex CLI and sign in. On Windows you can also use the CLI bundled with the Microsoft Store Codex app. To follow app updates, set `env.CODEX_BIN` to `codex:windows-app` in `config.json` instead of a versioned WindowsApps path. |
| **TRAE CLI (TraeX)** | Install a version supporting `app-server` and sign in |
| **Pi** | Bundled; reuses `~/.pi/agent` model config. Without one, run `ovsa pi` after install and execute `/login` |
| **OpenCode** | Install 1.x (1.15.7 or later) and sign in; 2.x is not supported yet |
| **Antigravity** | Install the `agy` CLI and sign in. On Windows, refresh instance settings after installing or removing a CLI to check for the command again. Detection does not verify sign-in. |
| **GitHub Copilot** | Install the `copilot` CLI and run `copilot login` with a signed-in GitHub account |
| **Factory Droid** | Install `droid` and sign in, or set `FACTORY_API_KEY` |
| **Qoder** | Install `qoderclicn` (`qodercli` for Qoder Global) and sign in |
| **DeepSeek Harness** | Install `dsh` 0.2.x (requires Node 24.9+); manage model routes with `ovsa dsh model` |

Never place API keys directly in `config.json` or commit them to a repository.

![Multi-runtime driver and foreground/background split: owner DM commands (/runtime, /model, /effort) drive Core's unified layer, separating the fast foreground Router from the parallel Worker pool while disabling each CLI's own OpenViking plugin across 10 supported local coding agents](/superagent/13-runtime-adapter-topology.en.svg)

## Install {#install}

::: code-group

```bash [macOS / Linux / WSL2]
curl -fsSL https://openviking.ai/superagent/install | sh
```

```powershell [Windows PowerShell (preview)]
irm https://openviking.ai/superagent/install.ps1 | iex
```

:::

Releases publish simultaneously to Beijing TOS and [GitHub Releases](https://github.com/volcengine/OpenViking/releases). The installer queries both, downloads from whichever responds first, verifies SHA-256, and installs into `~/.ov-superagent/releases/`. To install directly from TOS or pin a version:

```bash
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/install.sh | sh
# pin a specific version
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/releases/<version>/install.sh | sh -s -- --version <version>
```

A first interactive install launches `ovsa setup` automatically. If `ovsa` is not in your current shell `PATH`, open a new terminal or invoke `~/.ov-superagent/bin/ovsa` (`ov-superagent` is an alias for `ovsa`).

![Installation pipeline, ~/.ov-superagent directory layout, and four-step ovsa setup wizard: dual-source download with SHA-256 verification and isolated workspace on top; four-step wizard from OpenViking connection to delivery verification and local console below](/superagent/12-install-and-setup-flow.en.svg)

## Set up the first instance {#setup}

```bash
ovsa setup
```

The wizard walks through four steps. Press Left or `Esc` at any step to revisit an earlier step without losing entered values:

1. **Connect OpenViking**: Choose a detected local configuration or enter a local/remote URL and credentials; validation must pass before continuing. Each instance receives its own user identity in OpenViking.
2. **Configure the agent**: Set the agent name, workspace directory, and default runtime. Give it a dedicated workspace rather than `~/.ov-superagent/`.
3. **Connect chat**: Select and authorize one or more channels. With multiple channels, choose one primary channel for proactive alerts and email approvals. Email cannot run standalone and must pair with a chat channel.
4. **Verify delivery**: Saving starts the daemon. On Feishu, the bot greets you; reply once to confirm inbound delivery works as well.

Feishu requires two QR scans: the first creates or selects an app, granting permissions and long-connection event subscriptions; the second authorizes your user identity. You can also enter an App ID and App Secret manually. An existing app must use long-connection delivery and cannot be watched by another bot service simultaneously, or platform messages split randomly between them.

Setup also confirms two access boundaries:

- **Search and read Feishu messages as you**: When allowed, it can search groups you belong to that the bot has not joined. When off, it sees only groups and direct chats the bot itself belongs to.
- **Privacy consent**: Lists the data types it may read or write on your behalf (docs, calendar, chat history, etc.). Tick what you allow and type `agree`; adjust anytime later under **Other settings** in setup.

Setup details for Slack, WeChat, QQ, OneBot, Telegram, DingTalk, and email are in [Chat channels](./channels.md).

## Verify that it works {#verify}

Send a real task in a direct chat that requires inspecting the workspace, for example:

> Inspect the project in your workspace, explain how to start it, and check whether its tests pass.

End-to-end connectivity is verified once you receive the answer and confirm the check actually ran in the workspace. An online process alone does not prove bidirectional messaging works.

Check status and logs from your terminal:

```bash
ovsa status          # status of every instance
ovsa logs primary    # follow logs for the primary instance
```

Open `http://127.0.0.1:3737` in a browser to inspect message handling, background tasks, memory sync, and timers in the local console (see [Operations](./operations.md#console)).

## Chat commands {#chat-commands}

Send these directly in your owner DM with the agent:

| Command | Purpose |
| --- | --- |
| `/help` | List available commands |
| `/status` | Show current runtime, model, session, group gating, and background task status |
| `/runtime` | Inspect or switch runtimes (foreground replies and background work can use different engines) |
| `/model`, `/effort` | Switch model and reasoning effort for the active runtime starting next turn without resetting the session |
| `/new` | Start a fresh session while preserving long-term memory in OpenViking |
| `/tasks` | List background tasks; `/tasks t12` inspects one, `/tasks stop t12` stops it |
| `/primary` | Set the current channel as the primary channel |

On Feishu, command responses render as interactive cards; other channels receive plain text. In a Feishu group, `@mention` it to run read-only `/help`, `/status`, `/tasks`, and `/task`; state-changing commands work only in owner DM. Slack intercepts leading slashes, so prefix with a space (for example ` /new`).

## Troubleshooting {#troubleshooting}

| Symptom | What to Check |
| --- | --- |
| OpenViking validation fails | Verify URL, network reachability from this machine, and credentials |
| No runtime appears in setup | Confirm the CLI is signed in on this machine, or run `ovsa pi` to configure a model for the bundled Pi |
| Feishu receives no messages | Confirm long-connection mode, message event subscriptions, published/approved app version, and that no second bot watches the same app |
| Messages arrive but Feishu tools return permission errors | Run `ovsa login lark` to check and repair missing app or user scopes |
| Startup or attachment errors | Inspect `ovsa logs primary` |

## Moving from a pre-release {#migrate-from-pre-release}

Earlier previews installed under `~/.vika`, `~/.ovsa`, or `~/.superagent` do not migrate in place. The installer stops old processes and autostart entries before installing cleanly into `~/.ov-superagent`; old directories remain untouched so you can inspect or remove them manually.
