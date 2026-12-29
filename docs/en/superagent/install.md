---
description: "Install OpenViking SuperAgent, inspect local directory layout and runtime prerequisites, connect it in three steps with ovsa setup, get started in Feishu, and learn the chat commands."
---

# Install and set up

After completing this guide, a SuperAgent instance runs on your machine under a name of its own (Bob, for example). Message it in Feishu, WeChat, or Slack, and it works in its own workspace and replies in the same chat.

## Prerequisites {#prerequisites}

| Item | Requirement |
| --- | --- |
| **OS and base tools** | macOS / Linux / WSL2 (x64 or arm64) with `sh`, `curl`, `tar`, and `sha256sum` (or `shasum`); musl / Alpine is not supported. Windows 10/11 x64 (preview) needs PowerShell 5.1 or 7 under an ordinary user account (no administrator rights). Node, npm, PM2, and `lark-cli` are bundled automatically. |
| **OpenViking** | An API key for OpenViking on Volcengine, or the address of an OpenViking of your own. A connection this machine already has is used as it is. To deploy one yourself, see [Quickstart](../getting-started/quickstart.md). |
| **Coding agent (Runtime)** | At least one coding agent from the table below, installed and signed in. With several, setup picks one and `/runtime` changes it any time. |
| **Chat account** | Feishu requires a phone-registered or enterprise account; Feishu accounts signed in through Doubao cannot obtain app credentials (`tenant_access_token`). Prepare bot credentials for other channels as guided by setup. |

Preparation required per runtime:

| Runtime | Setup Requirement |
| --- | --- |
| **Claude Code** | Install it and sign in. The minimum is 2.1.259; setup updates one that is too old |
| **Codex** | Install Codex CLI and sign in. An old version is refused the newer models, so setup updates it |
| **TRAE CLI (TraeX)** | Install a version supporting `app-server` and sign in |
| **Pi** | Bundled; reuses `~/.pi/agent` model config. Without one, run `ovsa pi` after install and execute `/login` |
| **OpenCode** | Install 1.x (1.15.7 or later) and sign in; 2.x is not supported yet |
| **Antigravity** | Install the `agy` CLI and sign in. On Windows, refresh instance settings after installing or removing a CLI to check for the command again. Detection does not verify sign-in. |
| **GitHub Copilot** | Install the `copilot` CLI and run `copilot login` with a signed-in GitHub account |
| **Factory Droid** | Install `droid` and sign in, or set `FACTORY_API_KEY` |
| **Qoder** | Install `qoderclicn` (`qodercli` for Qoder Global) and sign in |
| **DeepSeek Harness** | Install `dsh` 0.2.x (requires Node 24.9+); manage model routes with `ovsa dsh model` |

Setup and `ovsa upgrade` bring Codex and Claude Code up to date along the way, each with its own updater. One whose updates you switched off (`DISABLE_AUTOUPDATER` or `DISABLE_UPDATES` for Claude Code, `check_for_update_on_startup = false` for Codex) is left alone.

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

![Installation pipeline, local directory layout, and first setup: dual-source download with SHA-256 verification and isolated workspace on top; the three steps of ovsa setup and the four small steps that follow in Feishu below](/superagent/12-install-and-setup-flow.en.svg)

## Set up the first instance {#setup}

```bash
ovsa setup
```

Setup asks at most three things. Everything else starts at a default you can change later. Press Left or `Esc` to go back a step.

1. **Which OpenViking keeps the assistant's memory**: when this machine already has a working connection, press Enter to go on with it. Otherwise choose "OpenViking on Volcengine", copy an API key under User management in the [console](https://console.volcengine.com/vikingdb/openviking/) and paste it; only its last characters are shown, for you to check. For an OpenViking of your own, enter its address; a key is asked for only when the server needs one.
2. **Where to chat with it**: Feishu by default, or WeChat, Slack, Telegram or QQ. One is enough to start; other channels and mailboxes are added later.
3. **How much to allow**, asked only for Feishu: it can read and write Feishu as you, all of it or without chats and mail, or use the bot's own identity only. Setup first lists what it sees, what it can change and where that goes. The choice is yours to make: Enter alone agrees to nothing. Adding and removing access later is under [Feishu access](./channels.md#lark-access).

Two Feishu pages then open in your browser: the first creates the bot, and its name and picture can be changed right there; the second lets it read and write Feishu as you, and does not come up for the bot's own identity. Where no browser opens, over ssh for example, the terminal prints the full link to click, and `c` copies it. In a window of about 150×80 characters, `q` also shows a QR code for your phone.

Setup does the rest by itself: it picks a coding agent that is signed in and brings it up to date, starts the instance, sets it to start with your computer (`ovsa autostart disable` turns that off), and waits for the bot to say hello in Feishu. Answer it, and setup knows that messages get through both ways.

What it does not ask, and the defaults:

| Setting | Default | Where to change it |
| --- | --- | --- |
| Name | A name such as Bob, Ken or Alice, or the one the role in your OpenViking gives it | On the page that creates the Feishu bot. Later, change the name and picture of the app in the [developer console](https://open.feishu.cn/app) and publish a new version, then give the instance the same name in `ovsa setup` |
| Role | The one your OpenViking has already, otherwise an AI colleague | Send `/onboard` in the Feishu chat to make it a Q&A assistant, or `ovsa setup` |
| Workspace | `~/superagent-workspace/<instance>` | `ovsa setup` |
| Runtime and model | The first that works: Codex, then Claude Code, then the others | Send `/runtime` in your direct chat; it stays with the new one, restarts included |
| Identity in OpenViking | Whoever the API key belongs to, so opening OpenViking with the same key shows its memory. With a Root key, a user is created for it; that user's key is the `api_key` in `~/.ov-superagent/ov/<instance>.json`, which setup says at the end | `ovsa setup`; an administrator's key can make it a user of its own |

Setup details for Slack, WeChat, QQ, OneBot, Telegram, DingTalk, and email are in [Chat channels](./channels.md).

## Get started in Feishu {#onboarding}

The bot starts with one card. The next one comes when a step is done, and each is about one thing:

| Step | What you do | What it does |
| --- | --- | --- |
| **Get to know you** | Press "Go ahead" | Spends a few minutes on your recent messages and documents, tells you what it found and suggests what to do first |
| **A first job** | Press a suggestion, or just send it something | Runs what takes time in the background, while you can keep talking to it |
| **Into a group** | Agree that it joins your busiest group | Takes a first look when someone @mentions you, and tells you privately what needs your decision |
| **A reminder** | Press a suggestion, for example "Tell me every workday at 9 which meetings I have" | Comes to you at that time |

- The order is not fixed: send it whatever you want done. It leaves one card at a time; one you ignore holds the next back for a day, and a quiet week ends it.
- Once you have talked to it without pressing "Go ahead", it starts reading by itself after half an hour. Tell it not to, and it does not, or stops.
- `/onboard` opens the list any time, with what is done ticked. The same list is in OpenViking at `viking://~/resources/superagent/<instance>/onboarding.md`.
- A Q&A assistant asks which product or project it answers questions about instead of reading your chats, asks you to add it to the group, and has no reminder step.

## Verify that it works {#verify}

Send a real task in a direct chat that requires inspecting the workspace, for example:

> Inspect the project in your workspace, explain how to start it, and check whether its tests pass.

End-to-end connectivity is verified once you receive the answer and confirm the check actually ran in the workspace. An online process alone does not prove bidirectional messaging works.

Check status and logs from your terminal:

```bash
ovsa status          # status of every instance
ovsa logs            # follow the logs; name the instance when there are several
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
| `/onboard` | Open the getting-started list: see what is done, or give it the other role |

On Feishu, command responses render as interactive cards; other channels receive plain text. In a Feishu group, `@mention` it to run read-only `/help`, `/status`, `/tasks`, and `/task`; state-changing commands work only in owner DM. Slack intercepts leading slashes, so prefix with a space (for example ` /new`).

## Troubleshooting {#troubleshooting}

| Symptom | What to Check |
| --- | --- |
| OpenViking validation fails | Verify URL, network reachability from this machine, and credentials |
| Setup says no agent on this machine can run | Confirm the CLI is signed in on this machine, or log in to the bundled Pi when setup offers it |
| A model asks for a newer version of Codex | Run `ovsa upgrade`: it also updates the Codex or Claude Code your instances use and restarts them |
| Codex says a hook was not reviewed, and you wonder whether the memory is kept | It is. SuperAgent writes conversations to OpenViking itself, not through a hook of Codex |
| Feishu receives no messages | Confirm long-connection mode, message event subscriptions, published/approved app version, and that no second bot watches the same app |
| Messages arrive but Feishu tools return permission errors | Run `ovsa login lark` to check and repair missing permissions. What Feishu does not offer cannot be added; it names those, see [Feishu access](./channels.md#lark-access) |
| Startup or attachment errors | Inspect `ovsa logs` |

## Moving from a pre-release {#migrate-from-pre-release}

Earlier previews installed under `~/.vika`, `~/.ovsa`, or `~/.superagent` do not migrate in place. The installer stops old processes and autostart entries before installing cleanly into `~/.ov-superagent`; old directories remain untouched so you can inspect or remove them manually.
