---
description: Install OpenViking SuperAgent, connect OpenViking, choose a runtime and connect chat channels with ovsa setup, and verify that it receives and answers messages.
---

# Install and set up

When you are done, a SuperAgent instance runs on your machine (the first one is called `primary`). Message it in Feishu or another chat, and it works in the workspace you chose and replies.

## Prerequisites {#prerequisites}

| Item | Requirement |
| --- | --- |
| System | macOS / Linux / WSL2 (x64 or arm64) with `sh`, `curl`, `tar` and `sha256sum` (or `shasum`); musl / Alpine is not supported. Windows 10/11 x64 (preview) needs PowerShell 5.1 or 7 and an ordinary user account, no administrator rights. Node, npm, PM2 and lark-cli are bundled. |
| OpenViking | A reachable OpenViking service, local or remote. Have its address and credentials ready, or import an existing configuration in setup. If you have none, see the [Quickstart](../getting-started/02-quickstart.md). |
| Runtime | At least one working coding agent; see the table below. |
| Chat account | Feishu needs a phone-registered or enterprise account; Feishu signed in through a Doubao account cannot obtain app credentials (`tenant_access_token`). For other channels, prepare the bot credentials setup asks for. |

What each runtime needs first:

| Runtime | Preparation |
| --- | --- |
| Claude Code | Install 2.1.259 or later and sign in |
| Codex | Install the Codex CLI and sign in |
| TRAE CLI (TraeX) | Install a version that supports `app-server` and sign in |
| Pi | Bundled; reuses the model configuration in `~/.pi/agent`. Without one, run `ovsa pi` after installation and use `/login` |
| OpenCode | Install 1.x (1.15.7 or later) and sign in; 2.x is not supported yet |
| Antigravity | Install the `agy` CLI and sign in |
| GitHub Copilot | Install the `copilot` CLI and run `copilot login`; a signed-in GitHub account is required |
| Factory Droid | Install `droid` and sign in, or set `FACTORY_API_KEY` |
| Qoder | Install `qoderclicn` (`qodercli` for Qoder Global) and sign in |
| DeepSeek Harness | Install `dsh` 0.2.x yourself (Node 24.9+); manage model routes with `ovsa dsh model` |

Do not put API keys in `config.json` or commit them to a repository.

## Install {#install}

::: code-group

```bash [macOS / Linux / WSL2]
curl -fsSL https://openviking.ai/superagent/install | sh
```

```powershell [Windows PowerShell (preview)]
irm https://openviking.ai/superagent/install.ps1 | iex
```

:::

Releases are published to a TOS bucket in Beijing and to [GitHub Releases](https://github.com/volcengine/OpenViking/releases). The installer asks both, uses whichever answers first, verifies the SHA-256 and installs under `~/.ov-superagent/releases/`. You can also use the installer on TOS directly:

```bash
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/install.sh | sh
# pin a version
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/releases/<version>/install.sh | sh -s -- --version <version>
```

A first interactive installation opens `ovsa setup` right away. If your shell cannot find `ovsa`, open a new terminal or use `~/.ov-superagent/bin/ovsa`. `ov-superagent` is an alias of `ovsa`.

## Set up the first instance {#setup}

```bash
ovsa setup
```

The wizard has four steps. Press Left or Esc at any step to go back; earlier answers are kept.

1. **Connect OpenViking**: pick a detected configuration or enter a local or remote address and credentials. You continue once validation passes. Each instance gets its own user identity in OpenViking.
2. **Configure the agent**: set its name and workspace and choose an available runtime. The workspace is the directory it works in; give it a separate one, not SuperAgent's own installation directory.
3. **Connect chat**: choose and authorize one or more channels. With several, choose a primary channel for proactive notifications and email approvals. Email cannot stand alone and needs a chat channel beside it.
4. **Verify delivery**: saving starts the service. The Feishu bot greets you; reply to confirm that incoming messages work too.

Feishu takes two scans: the first creates or selects an app, requesting its permissions and long-connection event subscriptions; the second is your own authorization. You can also enter an App ID and App Secret by hand. An existing app must receive events over a long connection and must not also be watched by another bot service, or messages are split between them at random.

Setup also asks two questions:

- **Whether it may search and read Feishu messages as you.** With this, it can find groups you are in that the bot has not joined. Without it, it sees only the bot's own groups and direct chats. Think about the scope before you authorize.
- **Privacy consent.** It lists what it may read or write as you (documents, calendar, chat history and so on); tick what you allow, then type `agree`. Change it later under **Other settings** in setup.

For other channels, see [Chat channels](./03-channels.md).

## Verify that it works {#verify}

Send it a concrete task in a direct chat, for example:

> Inspect the project in your workspace, explain how to start it, and check whether its tests pass.

It is connected once you get the reply and the result is actually in the workspace. A running process alone does not prove that messaging works.

Check status and logs in the terminal:

```bash
ovsa status          # status of every instance
ovsa logs primary    # follow the logs of the primary instance
```

Open `http://127.0.0.1:3737` in a browser for the local console: how each message was handled, background tasks, memory and timers. See [Operations](./07-operations.md#console).

## Chat commands {#chat-commands}

In your direct chat with it:

| Command | What it does |
| --- | --- |
| `/help` | List available commands |
| `/status` | Current runtime, model, session and background tasks |
| `/runtime` | Show or switch the runtime (answering and background work can be set separately) |
| `/model`, `/effort` | Show or switch the current runtime's model and reasoning effort; applies from the next turn |
| `/new` | Start a new session; memory stays in OpenViking |
| `/tasks` | Background tasks; `/tasks t12` shows one, `/tasks stop t12` stops it |
| `/primary` | Make this channel the primary channel |

On Feishu, command replies are cards; other channels get text. In a Feishu group, @mention it to use the read-only `/help`, `/status`, `/tasks` and `/task`; other commands work only in the owner's direct chat. Slack intercepts slash commands, so put a space in front, for example ` /new`.

## Troubleshooting {#troubleshooting}

| Symptom | Check |
| --- | --- |
| OpenViking validation fails | Address, network and credentials; a private service must be reachable from the machine running SuperAgent |
| No runtime to choose | Whether that CLI is signed in; or run `ovsa pi` to configure a model for the bundled Pi |
| Feishu receives no messages | Long connection, message event subscription, app version published or approved, and no other bot service watching the same app |
| Messages arrive but tools fail with permission errors | App permissions and your own authorization; `ovsa login lark` checks and repairs them |
| Startup or attachment handling fails | `ovsa logs primary` |

## Moving from a pre-release {#migrate-from-pre-release}

Early previews lived in `~/.vika`, `~/.ovsa` or `~/.superagent` and are not migrated. The installer stops their processes and autostart entries and installs fresh into `~/.ov-superagent`; the old directory stays for you to inspect or delete.
