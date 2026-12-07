# Install OpenViking SuperAgent

Install OpenViking SuperAgent and verify that it can receive and answer messages. See the [README](README.md) for an overview and the [configuration reference](docs/installation-reference.md) for advanced setup. The CLI command is `ovsa` (`ov-superagent` still works as an alias).

## Prerequisites

- **System:** macOS / Linux / WSL2 (x64 or arm64), or Windows 10/11 (x64, preview). macOS / Linux needs sh, curl, tar, and sha256sum (or shasum); musl / Alpine is unsupported. Native Windows needs PowerShell 5.1 or 7 and a normal user account, without administrator rights. Node, npm, PM2, and lark-cli are bundled.
- **Windows runtimes:** Pi requires Git Bash. Slack needs a separately installed CLI configured with `SLACK_CLI_BIN`.
- **OpenViking:** a reachable OV service is required, either local or remote. Have its address and required credentials ready, or import an existing configuration during setup. There is no skip option.
- **Runtime:** choose one below and prepare its model authentication or API configuration.
- **Chat account:** Feishu requires a phone-registered or enterprise account; signing in to Feishu through a Doubao account is not supported for this integration. For other channels, prepare the bot or app credentials requested by setup.

| Runtime | Preparation |
|---|---|
| Codex | Install Codex CLI and sign in |
| Claude Code | Install version 2.1.259 or later and sign in |
| TraeX | Install and sign in to a version supporting `app-server` |
| Pi | Bundled; reuses model configuration from `~/.pi/agent`. Without existing configuration, run `ovsa pi` after installation and use `/login` |
| OpenCode | Install and sign in to **1.x**, version 1.15.7 or later; this release does not support 2.x |
| Antigravity | Install the `agy` CLI and sign in; tested with 1.5.21. Input sent mid-turn needs 1.5.20 or later; older versions take it when the turn ends |
| GitHub Copilot | Install the `copilot` CLI and run `copilot login`; it runs as a headless server (protocol 3 or later, tested with 1.0.117) and needs a signed-in GitHub account, bring-your-own-key is not read |
| Factory Droid | Install `droid` and sign in, or set `FACTORY_API_KEY`; tested with 1.23.0 |
| Qoder | Install and sign in to the `qoderclicn` CLI (`qodercli` for Qoder Global); tested with 1.1.104 |
| DeepSeek Harness | Install `dsh` **0.2.x**, 0.2.2-rc.1 or later, on Node 24.9+; model routes and credentials are managed with `ovsa dsh model` |

See [runtime configuration](docs/installation-reference.md#prerequisites) for models, version detection, and environment variables. Do not put API keys in `config.json` or commit them to a repository.

DeepSeek Harness has no separate sign-in. Its model routes and credentials belong to the instance's own DSH settings document, `<dataDir>/dsh/home/profiles/sdk/cordis.patch.yml`, with the key values in `<dataDir>/dsh/home/.credentials.yaml` beside it; `ovsa dsh model` adds, removes and imports routes, repairs an unreadable settings document, and stores or removes keys, all through DSH's own services, and the isolated DSH home never reads routes or credentials from your `~/.dsh`. Only the built-in `deepseek-official` route needs `DEEPSEEK_API_KEY`. `dsh` is found on PATH or named by `DSH_BIN`: like every other `*_BIN`, a bare command name also goes through PATH and a path is used as-is, and the value may come from the manifest `env` or from the shell (setup reads the manifest copy too). `OV_SUPERAGENT_DSH_EFFORT` sets the effort a new instance starts with and is read from the process environment only. See [DSH runtime](docs/dsh-runtime.md).

Qoder runs on the Qoder CLI's own daemon protocol rather than a terminal harness: OpenViking SuperAgent starts `qoderclicn --sdk` and drives it over NDJSON, so no SDK package is installed with the release. The CLI is not bundled either — install it and sign in once, or set `QODERCN_PERSONAL_ACCESS_TOKEN` (Global: `QODER_PERSONAL_ACCESS_TOKEN`) for an unattended host. `QODER_BIN` names the executable, `QODERCN_CONFIG_DIR` (Global: `QODER_CONFIG_DIR`) pins the CLI's config home, `OV_SUPERAGENT_QODER_SITE=global` selects Qoder Global, and `OV_SUPERAGENT_QODER_MODEL` or `/model` selects from the live catalogue. See [Qoder runtime](docs/qoder-runtime.md).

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

Releases are published to the TOS bucket in Beijing and to [GitHub Releases](https://github.com/volcengine/OpenViking/releases); the installers download from whichever answers first and fall back to the other. Both installers verify the downloaded archive, install it under `~/.ov-superagent/releases/`, and open `ovsa setup` on a first interactive installation. Follow the same setup steps below on either platform. If your shell cannot find `ovsa`, reopen the terminal. On macOS / Linux you can also use `~/.ov-superagent/bin/ovsa`; on Windows the launcher is `bin\ovsa.cmd` under the OpenViking SuperAgent home (`$env:HOME` when set, otherwise `$env:USERPROFILE`).

```bash
ovsa setup
```

Follow the wizard:

1. **Connect OV.** Select a detected configuration or enter the local / remote address and credentials. Continue after validation succeeds.
2. **Configure the agent.** Set its name and workspace, then choose an available runtime. The first instance ID is `primary`.
3. **Connect chat.** Select and authorize a channel. With multiple IM channels, choose the primary one for proactive notifications. Email requires an IM channel alongside it.
4. **Verify delivery.** Saving starts the service. The Feishu bot sends a greeting; reply to confirm that incoming messages work too.

For Feishu, scan a QR code to create or select an app, or enter its App ID and App Secret manually. An existing app must use a long connection and must not also be monitored by another bot service. Setup asks whether to allow reading messages as your user; review [message access](docs/usage-reference.md#message-access) before authorizing.

Other channel setup: [WeChat](docs/installation-reference.md#wechat-setup) · [QQ](docs/installation-reference.md#qq-setup) · [Telegram](docs/installation-reference.md#telegram-setup) · [Slack](docs/installation-reference.md#slack-setup) · [QQ over OneBot](docs/installation-reference.md#onebot-setup) · [DingTalk](docs/installation-reference.md#dingtalk-group-setup).

## Verify and manage

```bash
ovsa status
ovsa logs primary
ovsa restart primary
```

Open `http://127.0.0.1:3737` for the console and its activity trace. Send a specific task in a direct chat and verify both the reply and the workspace result. An online process alone does not prove that messaging works.

- Add or edit instances and channels, or remove an instance: `ovsa setup`.
- Renew expired authentication: `ovsa login <channel> [instance]`.
- Restart: `ovsa restart primary` hands the restart to the updater and returns; add `--wait` to follow it. The instance's owner gets a message in their IM once it is back, also when the instance restarted itself.
- Upgrade: `ovsa upgrade primary` (`--wait` to follow it, or `ovsa job <id>` later); the instance's owner gets a message in their IM when it has finished. It works on macOS / Linux and on Windows, where it installs the newest Windows preview through the PowerShell installer the release ships. See [upgrade and rollback](docs/installation-reference.md#upgrade-and-rollback).
- Enable startup at login: `ovsa autostart enable`. On Linux, use `loginctl enable-linger` if the service must continue after logout; on Windows it adds a per-user Startup-folder entry, with no service or administrator.
- Change the interface language: `ovsa --lang zh` or `ovsa --lang en`.

Configuration defaults to `~/.ov-superagent/config.json`. For a custom location, set the same absolute `OV_SUPERAGENT_CONFIG` path for related commands. Editing a source checkout does not update an installed service.

## Troubleshooting

| Symptom | Check |
|---|---|
| OV validation fails | Address, connectivity, and credentials; private services must be reachable from the machine running OpenViking SuperAgent |
| No runtime is available | CLI authentication, or configure the bundled model with `ovsa pi` |
| Antigravity is not offered | `agy models` works for this user, and `AGY_BIN` points at the Antigravity CLI |
| Copilot is not offered | `copilot login` was run for this user, and `COPILOT_BIN` points at the GitHub Copilot CLI |
| Droid is not offered | `droid` is signed in for this user or `FACTORY_API_KEY` is set, and `DROID_BIN` points at Factory Droid |
| Qoder is not offered | `qoderclicn --version` works for this user and its login is there, or a personal access token is set; `QODER_BIN` may name the executable |
| DeepSeek Harness is not offered, or a route is missing from `/model` | `dsh --version` is 0.2.x on Node 24.9+ and `DSH_BIN` points at it; `ovsa dsh model list` names unready routes and why |
| Feishu receives no messages | Long connection, message events, app publication / approval, and competing bot services |
| Messages work but tools fail with permission errors | App permissions and user authorization; see [manual Feishu setup](docs/installation-reference.md#manual-feishu-setup) |
| Startup or attachment operations fail | `ovsa logs primary`; see [attachment temporary directories](docs/installation-reference.md#attachment-temporary-directories) |

The release-process guide below is currently in Chinese.

[Source development](docs/installation-reference.md#running-from-source) · [Upgrade and rollback](docs/installation-reference.md#upgrade-and-rollback) · [Multiple instances and memory](docs/installation-reference.md#multiple-agents) · [Release process](../docs/repository/RELEASE_CN.md)

Pre-release installations (`~/.vika`, `~/.ovsa`, `~/.superagent`) are not migrated. The installer stops their processes and autostart entries and then performs a fresh install into `~/.ov-superagent`; the old directory is left in place for you to inspect or delete.
