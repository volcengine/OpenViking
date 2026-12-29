# Install OpenViking SuperAgent

Install OpenViking SuperAgent and verify that it can receive and answer messages. See the [README](README.md) for an overview and the [configuration reference](docs/installation-reference.md) for advanced setup. The CLI command is `ovsa` (`ov-superagent` still works as an alias).

## Prerequisites

- **System:** macOS / Linux / WSL2 (x64 or arm64), or Windows 10/11 (x64, preview). macOS / Linux needs sh, curl, tar, and sha256sum (or shasum); musl / Alpine is unsupported. Native Windows needs PowerShell 5.1 or 7 and a normal user account, without administrator rights. Node, npm, PM2, and lark-cli are bundled.
- **Windows runtimes:** Pi requires Git Bash. Slack needs a separately installed CLI configured with `SLACK_CLI_BIN`.
- **OpenViking:** an API key for OpenViking on Volcengine, or the address of an OpenViking of your own that this machine can reach. A connection this machine already has is used as it is. It cannot be skipped: it holds the assistant's memory.
- **Runtime:** one of the coding agents below, installed and signed in. Setup picks the first that works, and brings Codex and Claude Code up to date.
- **Chat account:** Feishu requires a phone-registered or enterprise account; signing in to Feishu through a Doubao account is not supported for this integration. For other channels, prepare the bot or app credentials requested by setup.

| Runtime | Preparation |
|---|---|
| Codex | Install Codex CLI and sign in; setup and `ovsa upgrade` keep it current |
| Claude Code | Install it and sign in (2.1.259 or later); setup and `ovsa upgrade` keep it current |
| TraeX | Install and sign in to a version supporting `app-server` |
| Pi | Bundled; reuses model configuration from `~/.pi/agent`. Without existing configuration, run `ovsa pi` after installation and use `/login` |
| OpenCode | Install and sign in to **1.x**, version 1.15.7 or later; this release does not support 2.x |
| Antigravity | Install the `agy` CLI and sign in; 1.5.26 or later (older versions drop tools past their prompt budget and are refused; run `agy update`), no upper bound |
| GitHub Copilot | Install the `copilot` CLI and run `copilot login`; it runs as a headless server (protocol 3 or later, tested with 1.0.117) and needs a signed-in GitHub account, bring-your-own-key is not read |
| Factory Droid | Install `droid` and sign in, or set `FACTORY_API_KEY`; tested with 1.23.0 |
| Qoder | Install and sign in to the `qoderclicn` CLI (`qodercli` for Qoder Global); tested with 1.1.104 |
| DeepSeek Harness | Install `dsh` **0.2.x**, 0.2.2-rc.1 or later, on Node 24.9+; model routes and credentials are managed with `ovsa dsh model` |

See [runtime configuration](docs/installation-reference.md#prerequisites) for models, version detection, and environment variables. Do not put API keys in `config.json` or commit them to a repository.

DeepSeek Harness has no separate sign-in. Install `dsh` yourself (`npm i -g @deepseek-ai/dsh`; 0.2.2-rc.5 or newer); setup finds it on PATH or through `DSH_BIN` and does not download it. Model routes and keys live in the instance's own DSH home and are managed with `ovsa dsh model`. See [DSH runtime](docs/dsh-runtime.md).

Qoder runs on the Qoder CLI's own daemon protocol rather than a terminal harness: OpenViking SuperAgent starts `qoderclicn --sdk` and drives it over NDJSON, so no SDK package is installed with the release. The CLI is not bundled either — install it and sign in once, or set `QODERCN_PERSONAL_ACCESS_TOKEN` (Global: `QODER_PERSONAL_ACCESS_TOKEN`) for an unattended host. `QODER_BIN` names the executable, `QODERCN_CONFIG_DIR` (Global: `QODER_CONFIG_DIR`) pins the CLI's config home, `OV_SUPERAGENT_QODER_SITE=global` selects Qoder Global, and `"model": "qoder:<id>"` in the instance or `/model` selects from the live catalogue. See [Qoder runtime](docs/qoder-runtime.md).

## Install

**macOS / Linux / WSL2:**

```bash
curl -fsSL https://openviking.ai/superagent/install | sh
# or, the installer straight from the TOS bucket:
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/install.sh | sh
```

This installs the version in `superagent/latest`. To pin a version, use `curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/releases/<version>/install.sh | sh -s -- --version <version>`.

**Windows (PowerShell):**

```powershell
irm https://openviking.ai/superagent/install.ps1 | iex
# or, the installer straight from the TOS bucket:
irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1 | iex
```

This downloads the latest Windows x64 preview. No separate ZIP or setup wrapper is needed. See [installer options](docs/installation-reference.md#one-command-installation) to pin a Windows version.

Releases are published to the TOS bucket in Beijing and to [GitHub Releases](https://github.com/volcengine/OpenViking/releases); the installers measure how fast each serves the package, download from the faster one, and fall back to the other. Both installers verify the downloaded archive, install it under `~/.ov-superagent/releases/`, and open `ovsa setup` on a first interactive installation. Follow the same setup steps below on either platform. If your shell cannot find `ovsa`, reopen the terminal. On macOS / Linux you can also use `~/.ov-superagent/bin/ovsa`; on Windows the launcher is `bin\ovsa.cmd` under the OpenViking SuperAgent home (`$env:HOME` when set, otherwise `$env:USERPROFILE`).

```bash
ovsa setup
```

It asks at most three things and does the rest:

1. **Which OpenViking keeps the memory.** Press Enter for a connection this machine has already, paste an API key for the hosted service, or enter the address of your own.
2. **Where to chat with it.** Feishu by default; WeChat, Slack, Telegram and QQ work too.
3. **How much of your Feishu to allow.** It can read and write Feishu as you: all of it, everything but chats and mail, or nothing beyond the bot's own identity. Setup says what each covers, links to [the details](https://docs.openviking.ai/en/superagent/channels#lark-access) and chooses nothing for you. Two pages then open in your browser: one creates the bot, and its name can be changed right there; the other authorizes it.

Then it starts the instance under a name of its own, sets it to start with your computer, and waits for the bot's hello: answer it to confirm that incoming messages work. Its name, workspace, runtime, role and further channels have defaults, and `ovsa setup` changes them later.

In Feishu, the bot leads you through the first uses, one card at a time: it gets to know you, takes a first job, joins a group, sets a reminder. `/onboard` opens the list again. See [getting to know you](docs/usage-reference.md#getting-to-know-you).

To use a Feishu app you have already, press `m` while the first page waits and enter its App ID and App Secret, or change the instance's bot in `ovsa setup` later. It must use a long connection and must not also be monitored by another bot service.

Other channel setup: [WeChat](docs/installation-reference.md#wechat-setup) · [QQ](docs/installation-reference.md#qq-setup) · [Telegram](docs/installation-reference.md#telegram-setup) · [Slack](docs/installation-reference.md#slack-setup) · [QQ over OneBot](docs/installation-reference.md#onebot-setup) · [DingTalk](docs/installation-reference.md#dingtalk-group-setup).

## Verify and manage

```bash
ovsa status
ovsa logs [instance]
ovsa restart [instance]
```

Open `http://127.0.0.1:3737` for the console and its activity trace. Send a specific task in a direct chat and verify both the reply and the workspace result. An online process alone does not prove that messaging works.

- Add or edit instances and channels, or remove an instance: `ovsa setup`.
- Renew expired authentication: `ovsa login <channel> [instance]`.
- Restart: `ovsa restart <instance>` hands the restart to the console and returns; add `--wait` to follow it. The instance's owner gets a message in their IM once it is back, also when the instance restarted itself.
- Upgrade: `ovsa upgrade <instance>` (`--wait` to follow it, or `ovsa job <id>` later) also updates the Codex or Claude Code the instance uses; its owner gets a message in their IM when it has finished. It works on macOS / Linux and on Windows, where it installs the newest Windows preview through the PowerShell installer the release ships. See [upgrade and rollback](docs/installation-reference.md#upgrade-and-rollback).
  For native Termux arm64, see [Termux updates](docs/termux.md#updates).
- Startup at login is on from the first instance; `ovsa autostart disable` turns it off. On Linux, use `loginctl enable-linger` if the service must continue after logout; on Windows it adds a per-user Startup-folder entry, with no service or administrator.
- Change the interface language: `ovsa --lang zh` or `ovsa --lang en`.

Configuration defaults to `~/.ov-superagent/config.json`. For a custom location, set the same absolute `OV_SUPERAGENT_CONFIG` path for related commands. Editing a source checkout does not update an installed service.

## Troubleshooting

| Symptom | Check |
|---|---|
| OV validation fails | Address, connectivity, and credentials; private services must be reachable from the machine running OpenViking SuperAgent |
| No runtime is available | CLI authentication, or configure the bundled model with `ovsa pi` |
| A model needs a newer Codex | `ovsa upgrade`, which updates it and restarts the instances that use it |
| Antigravity is not offered | `agy models` works for this user, and `AGY_BIN` points at the Antigravity CLI |
| Copilot is not offered | `copilot login` was run for this user, and `COPILOT_BIN` points at the GitHub Copilot CLI |
| Droid is not offered | `droid` is signed in for this user or `FACTORY_API_KEY` is set, and `DROID_BIN` points at Factory Droid |
| Qoder is not offered | `qoderclicn --version` works for this user and its login is there, or a personal access token is set; `QODER_BIN` may name the executable |
| DeepSeek Harness is not offered, or a route is missing from `/model` | `dsh --version` is 0.2.x on Node 24.9+ and `DSH_BIN` points at it; `ovsa dsh model list` names unready routes and why |
| Feishu receives no messages | Long connection, message events, app publication / approval, and competing bot services |
| Messages work but tools fail with permission errors | App permissions and user authorization; see [manual Feishu setup](docs/installation-reference.md#manual-feishu-setup) |
| Startup or attachment operations fail | `ovsa logs`; see [attachment temporary directories](docs/installation-reference.md#attachment-temporary-directories) |

The release-process guide below is currently in Chinese.

[Source development](docs/installation-reference.md#running-from-source) · [Upgrade and rollback](docs/installation-reference.md#upgrade-and-rollback) · [Multiple instances and memory](docs/installation-reference.md#multiple-agents) · [Release process](../docs/repository/RELEASE_CN.md)

Pre-release installations (`~/.vika`, `~/.ovsa`, `~/.superagent`) are not migrated. The installer stops their processes and autostart entries and then performs a fresh install into `~/.ov-superagent`; the old directory is left in place for you to inspect or delete.
