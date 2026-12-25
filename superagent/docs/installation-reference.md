# OpenViking SuperAgent Configuration and Operations

[Overview](../README.md) · [Quick start](../install.md)

This reference covers running the daemon. For the product overview, read the [README](../README.md).

Native Termux arm64 uses the POSIX installer with existing native Node and lark-cli instead of the bundled Linux binaries. See [Termux installation and service setup](termux.md).

## One-command installation

Both platforms use the same [installation and setup guide](../install.md).

**macOS / Linux / WSL2:**

```bash
curl -fsSL https://openviking.ai/superagent/install | sh
# or, the installer straight from the TOS bucket:
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/install.sh | sh
```

The `openviking.ai` commands serve a short bootstrap ([`scripts/bootstrap.sh`](../scripts/bootstrap.sh), [`scripts/windows/bootstrap.ps1`](../scripts/windows/bootstrap.ps1)) that downloads the installer from the TOS bucket and from the `openviking-superagent-latest` GitHub release at once, checks that the first copy to arrive is the SuperAgent installer, and runs it with your arguments, telling it which source answered (`OV_SUPERAGENT_SOURCE=tos|github`).

Every release is published to both places: the TOS bucket (`<base>/latest`, `<base>/releases/<version>/`, `<base>/windows-preview/<version>/`) and GitHub Releases (`openviking-superagent-latest`, `openviking-superagent@<version>`, `openviking-superagent-windows@<version>`). Without a pinned version the installers ask both for the latest version at once, and the first to answer names it. A few bytes arrive first from whichever source is nearest, which says little about who delivers 100 MB fastest, so the installers then download the first 8 MB of that version's package from both at once, for at most 5 seconds, and take it from the one with the higher speed after its first byte (equal speeds keep the order; a source that served nothing is tried last). The checksum and the archive always come from that one source, and when either fails (missing, network error, SHA-256 mismatch) the same version is fetched from the other. On macOS and Linux the download also hands over to the other source when any 10 seconds of it bring less than half the speed the other source measured; the last source is never given up for speed. A source named by `OV_SUPERAGENT_SOURCE` is asked first, alone, for the latest version and wins a tie; a pinned version is measured the same way. `OV_SUPERAGENT_DOWNLOAD_BASE` replaces the TOS bucket and then is the only source, unless `OV_SUPERAGENT_GITHUB_BASE` (the `.../releases/download` URL of a GitHub repository; empty skips GitHub) is set as well.

This installs the version in `superagent/latest` (currently `0.5.8-final-preview.3`; until a stable release ships, `latest` follows previews). To pin a version, use `curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/releases/<version>/install.sh | sh -s -- --version <version>`.

The installer detects Linux or macOS and x64 or arm64 (including WSL2), downloads the matching archive, verifies SHA-256, extracts it to `~/.ov-superagent/releases/<version>`, adds `~/.ov-superagent/bin` to your shell PATH, and enters `ovsa setup`. Only sh, curl, tar, and sha256sum (or shasum) are required. The package supplies pinned Node, PM2, lark-cli, and Pi without modifying existing Node, npm, PM2, or git installations. Before switching, it runs the new bundled Node; incompatible system libraries or CPU architecture leave the previous installation intact. musl systems such as Alpine are unsupported.

**Windows 10/11 x64 (preview), PowerShell 5.1 or 7:**

```powershell
irm https://openviking.ai/superagent/install.ps1 | iex
# or, the installer straight from the TOS bucket:
irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1 | iex
```

The Windows installer downloads the latest Windows preview, verifies SHA-256, installs bundled Node, PM2 and chat/runtime dependencies, updates PATH, and opens the same `ovsa setup` on first interactive installation. No separate community wizard is needed. OpenViking SuperAgent uses `$env:HOME` when set, otherwise `$env:USERPROFILE`. Pi requires Git Bash. Slack requires a separately installed `SLACK_CLI_BIN`.

To pin a Windows preview version or skip setup:

```powershell
& ([scriptblock]::Create((irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1))) -Version '<version>' -NoSetup -Lang en
```

The one-line command also accepts `OV_SUPERAGENT_VERSION` and `OV_SUPERAGENT_DOWNLOAD_BASE`; the latter is the HTTPS OpenViking SuperAgent root, before `/windows-preview`. For offline artifacts and publishing details, see [Windows package maintenance](windows-preview.md).

Both the installer and CLI support English and Chinese. `ovsa --lang en` (or `zh`) persists the choice in `~/.ov-superagent/language`. To install in English, use `--lang en` on macOS / Linux or `-Lang en` on Windows. `OV_SUPERAGENT_LANG` overrides the language for one invocation only. The default is Chinese when no preference is set.

Interactive download progress uses a sailing-boat animation, followed by a checkmark per completed step. Redirected output and `NO_COLOR` use plain text. If `~/.ov-superagent/config.json` does not exist, rerunning the installer returns to setup; with existing instances, it installs the release and asks you to run `ovsa restart`.

## Prerequisites

- Install and authenticate Codex, Claude Code, or TraeX, or use bundled Pi. It uses `~/.pi/agent`; run `ovsa pi`, then `/login`, if needed.
- OpenCode is also supported: install **1.x, 1.15.7+**, and run `opencode auth login`. OpenViking SuperAgent uses ACP. OpenCode 2.x has an incompatible server contract and is unsupported by this release.
- Antigravity CLI is also supported: install `agy` and sign in. OpenViking SuperAgent uses ACP and needs 1.5.26 or later; there is no upper bound. Older versions put every tool schema of the session's MCP server into the prompt and, past their token budget, drop the largest tools (`send_message`, `reply_message`) for the whole session, so setup and the daemon refuse them with a message to run `agy update`.
- GitHub Copilot CLI is also supported: install `copilot` and run `copilot login`. OpenViking SuperAgent drives its headless server (`copilot --headless --stdio`), which needs headless protocol 3 or later and is tested with 1.0.117. A signed-in GitHub account is required: the headless server does not read `COPILOT_PROVIDER_*` (bring-your-own-key).
- Factory Droid is also supported: install `droid` and sign in, or set `FACTORY_API_KEY`. OpenViking SuperAgent uses `droid exec` over `stream-jsonrpc` and is tested with 1.23.0.
- DeepSeek Harness (DSH) is also supported: install `dsh` yourself with `npm i -g @deepseek-ai/dsh` (the current npm release), using Node **24.22.3** (0.2.2-rc.5 is the oldest release accepted; releases other than the tested 0.2.2-rc.5, 0.2.3-alpha.4 and 0.3.0-rc.4 start with an "untested" warning). It is not bundled and `ovsa setup` does not download it. `dsh` is found on PATH or named by `DSH_BIN`; model routes and credentials live in the instance's own DSH settings document, not in `config.json`, and are managed with `ovsa dsh model`. `OV_SUPERAGENT_DSH_EFFORT` sets the effort a new instance starts with and is read from the process environment only. See [DSH runtime](dsh-runtime.md).
- Qoder is also supported: install and sign in to the `qoderclicn` CLI (Global: `qodercli`), which is not bundled and needs no SDK package. `QODER_BIN` names the executable, `QODERCN_CONFIG_DIR` (Global: `QODER_CONFIG_DIR`) pins the CLI's config home, `QODERCN_PERSONAL_ACCESS_TOKEN` (Global: `QODER_PERSONAL_ACCESS_TOKEN`) authenticates without a local login, and `OV_SUPERAGENT_QODER_SITE=global` selects the Global service. `"model": "qoder:<id>"` in the instance or `/model` selects from the live catalogue. See [Qoder runtime](qoder-runtime.md).
- **OpenViking is required** for cross-session context. Setup lists detected connections, their sources, and check results, and always offers manual address/credential entry, a configuration-file path, redetection, and exit. Local or remote URLs, custom ports, hidden API key input, and optional Account / User / Agent fields are supported. Validation failures stay in the configuration screen; IM setup starts only after validation succeeds. First interactive installation enters this wizard directly.
- Feishu/Lark voice messages need `ffmpeg` with `libopus` on the daemon's `PATH` for audio that is not already Ogg Opus: `mp3`, `wav`, `m4a` and similar replies are converted first, and a converted file that cannot be read back is an error rather than a 00:01 bubble. `.opus`/`.ogg` holding Ogg Opus needs nothing. `agents[].larkVoiceFileFallback: true` sends such audio as a file attachment instead of failing the delivery (upload and send, two lark-cli calls, so the delivery timeout reserves both).
- Feishu requires a phone-registered or enterprise account. Phone registration creates a free enterprise with you as administrator. **Feishu accounts signed in through Doubao are unsupported:** they can create and publish apps, but the platform refuses `tenant_access_token` with `code=21001`. Setup explains the failure and returns to the previous step; use another account or connect another channel first.

Detection checks the edited instance's `ovConfig`, `OPENVIKING_CLI_CONFIG_FILE`, `~/.ov-superagent/ov-connection.json`, `~/.openviking/ovcli.conf`, and `http://127.0.0.1:1933`. It does not scan other ports. Imported files remain unchanged. When saving the instance, manually entered or imported connections are saved under OpenViking SuperAgent with mode 0600 for future instances; already discoverable configuration files are not copied.

The macOS / Linux installer itself never prompts. Except for first interactive installation followed immediately by setup, it validates OV before switching releases. Existing instances use their own `ovConfig`. First installation with `--no-setup` or without a terminal tries the environment-specified file, saved OpenViking SuperAgent connection, OV CLI configuration, then the local default address. With no configuration, only dev-mode OV at the default local port is accepted. Failed validation prevents the switch. At daemon startup, rejected configuration or credentials cause exit; temporary unavailability records an activity entry and starts without history, with synchronization retried after recovery.

Editing an instance's OV connection preserves memory identity and recall settings in a new configuration copy. Saving updates the manifest; discarding removes the copy.

Codex, TraeX, Claude, Pi, OpenCode, Antigravity, GitHub Copilot CLI, Factory Droid, and Qoder need their respective model sign-in. Codex and Claude Code can also run without it. Codex runs on a custom model provider that its `config.toml` selects with a top-level `model_provider` and defines under `[model_providers.<id>]` without `requires_openai_auth`. A provider set only in a profile does not count, because the daemon never passes `--profile`. Claude Code runs on `ANTHROPIC_BASE_URL` pointing away from api.anthropic.com, or on `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`. Setup judges both in the environment the daemon will get: the variables pm2 forwards plus `~/.ov-superagent/secrets.env`, which can hold `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. A variable that only your shell has, such as `CODEX_HOME` or a provider `env_key` the daemon does not forward, does not count. DSH needs no sign-in step in OpenViking SuperAgent: setup checks `dsh --version` plus a keyless protocol probe instead, and its model routes and credentials belong to the instance's own DSH settings document, which `ovsa dsh model` reads and writes. Only the built-in `deepseek-official` route needs `DEEPSEEK_API_KEY`. Qoder uses the login the Qoder CLI saved, or a personal access token in the daemon environment. See [config.example.json](../config.example.json) for all fields.

OpenCode setup checks `--version` and an ACP `initialize` handshake without creating a session or calling a model. It reuses OpenCode's model and authentication configuration. Override the model with `"model": "opencode:provider/model"` in the instance or `/model provider/model`, and the executable with `OPENCODE_BIN`. The daemon injects session policy and the `personal_agent` MCP server through a temporary, daemon-owned `OPENCODE_CONFIG`; it does not edit `~/.config/opencode/opencode.json`. Input arriving during a turn is written into that turn as another ACP prompt, which OpenCode folds into the running turn.

Antigravity setup checks `--version`, an ACP `initialize` handshake that must identify Antigravity and offer an appended system prompt, and `agy models` to confirm the sign-in, without creating a session or calling a model. Override the executable with `AGY_BIN` and the model with `"model": "agy:<id>"` in the instance or `/model <id>`, using the suffixed ids `agy models` lists, such as `gemini-3.8-flash-low`; the effort is part of the id. The daemon passes session policy and the `personal_agent` MCP server over ACP and runs `agy` with `--dangerously-skip-permissions`. With `agy` 1.5.20 or later, input arriving during a turn goes into that turn as another prompt (tested with 1.5.21); with an older `agy` it waits for the next turn.

GitHub Copilot CLI setup checks `--version` and launches the headless server exactly as the daemon does, inside a temporary isolated `COPILOT_HOME`: `ping` must report headless protocol 3 or later and `auth.getStatus` a signed-in account. It creates no session and calls no model. Override the executable with `COPILOT_BIN`, the model with `"model": "copilot:<id>"` in the instance or `/model <id>`, and the reasoning effort with `OV_SUPERAGENT_COPILOT_EFFORT` or `/effort <level>` for models that offer one. The daemon runs `copilot --headless --stdio` with built-in MCP servers, custom instructions, auto-update and client telemetry switched off, and an isolated `<dataDir>/copilot/home` as `COPILOT_HOME`; the session policy is appended to the system message and the `personal_agent` MCP server is declared when the session is created. Copilot is not driven over ACP, because its ACP server cancels the running tool call when a second prompt arrives.

Factory Droid setup checks `--version`, a `droid.initialize_session` probe over `stream-jsonrpc` inside a temporary isolated Factory home, and a local Factory login (`auth.v2.*` in `~/.factory`) or `FACTORY_API_KEY`. Override the executable with `DROID_BIN`, the model with `"model": "droid:<id>"` in the instance or `/model <id>`, and the reasoning effort with `OV_SUPERAGENT_DROID_EFFORT` or `/effort <level>`. The daemon runs `droid exec --input-format stream-jsonrpc --output-format stream-jsonrpc` with `FACTORY_HOME_OVERRIDE` pointing at `<dataDir>/droid/home` and `HOME` left as it is, so that the macOS Login Keychain still decrypts the login; it disables Droid's built-in skills and passes the session policy as `systemPromptOverride`.

Qoder setup checks `qoderclicn --version` (Global: `qodercli`) and that a login is there — `<config home>/.auth`, or a personal access token in the daemon environment — and starts one `qoderclicn --sdk` daemon per instance. The session's worker is started from the arguments a plain `qoderclicn --print` run would take: `--setting-sources ''`, `--disable-builtin-skills`, `--tools default`, `--strict-mcp-config` with an OpenViking SuperAgent-written `--mcp-config` holding `personal_agent` plus explicitly configured ordinary MCP servers with OpenViking entries filtered, and `--permission-mode bypassPermissions` with `AskUserQuestion` disallowed, so the CLI's own config home and login stay intact but its plugins, skills and instruction files do not load. The session policy is appended to Qoder's preset through the session `initialize`. Override the executable with `QODER_BIN` (or `QODERCLI_PATH`), the site with `OV_SUPERAGENT_QODER_SITE`, and the model with `"model": "qoder:<id>"` in the instance or `/model <id>`, which the daemon applies to the live session. Input arriving during a turn joins it: the worker reads it before its next model request. See [Qoder runtime](qoder-runtime.md).

TraeX executables may be named `traex`, `traecli`, or `trae-cli`. OpenViking SuperAgent requires `app-server`; older versions offering only `acp serve` are unsupported. Setup checks those names in order, resolves and deduplicates symlinks, and requires both stdio `initialize` and `login status` to succeed. Probing creates no sessions or model calls. An explicit `TRAECLI_BIN` (or the legacy, higher-priority `TRAEX_BIN`) limits detection to that executable; failure does not silently select another. Setup saves the verified real path without modifying shell aliases.

For startup errors, run `ovsa logs <instance>`. Failed app-server handshakes include bounded, redacted stderr. Even for an online PM2 process, `ovsa start <instance>` verifies release ownership and readiness; failure does not restart or overwrite the process. If `ovsa` is not found, use `~/.ov-superagent/bin/ovsa`. The installer updates `.bash_profile` for macOS bash, `.bashrc` for Linux bash, and `.zshrc` for zsh; reload that file or reopen your terminal.

Claude Code requires 2.1.259 or later and `--permission-prompts none`, checked during preflight. Daemon sessions are unattended: Pi extension dialogs and Codex/TraeX approval or input requests are explicitly cancelled or denied. Claude uses its official unattended settings and rejects unexpected control requests. To ask a person, the model should send a message or supported choice card, end its turn, and await a later answer. User extensions, providers, and other session configuration remain enabled.

Pi reads RPC responses only after extension startup finishes, in 1.9.0 as before: its RPC reader starts after the session (and with it `session_start`) is created. An extension asking for input during `session_start` therefore causes immediate startup refusal with instructions to disable that interaction. Runtime dialogs receive a normal cancellation.

Pi's exact version is pinned in `packages/daemon/package.json` and the lockfile and shipped in the release. `ovsa pi` opens that copy for `/login` and reuses existing Pi model credentials without upgrading global `pi`. An empty `PI_BIN` selects the bundled version; an explicit executable must match the version validated by this release or startup provides repair instructions.

The daemon registers `personal_agent` MCP only for its Pi session, with `direct` exposure so the model sees each tool and parameter. It does not edit `~/.pi/agent/mcp.json` or workspace `.pi/mcp.json`, or add the server to other sessions. A conflicting server name, disabled built-in MCP, or unloaded tools makes startup fail; there is no Bash/CLI fallback. Pi still loads other user MCP servers normally.

Pi's `bash` has no default timeout, so one command that never ends would hold the session. A Pi session that does the work itself (a worker, or the router of the legacy or inbox scheduler) gives a command without a `timeout` 300 seconds and lets none ask for more than 3600 (a `tool_call` handler in `pi-mcp-extension.mjs`); its policy tells the model to give longer builds, test runs and installs their own `timeout`. A workers router keeps its 30-second cap ([scheduler.md](scheduler.md)).

## Network and proxies

On a machine that reaches the internet only through a proxy (a corporate gateway, or v2rayN / Clash with the system proxy on), SuperAgent and the runtimes it starts use it too:

- Export `HTTPS_PROXY` and `HTTP_PROXY` in the shell that runs `ovsa setup` and `ovsa start`, or set them as user or system environment variables on the machine. An `ALL_PROXY` naming an `http(s)://` proxy stands for both; a `socks5://` one is ignored, since Node's fetch has no socks proxy. The launcher forwards them to every app; an instance already running keeps the environment it was started with until the next `ovsa restart` or `ovsa start`.
- On Windows no variable is needed when the proxy client switched on the system proxy: `ovsa` reads the same WinINET setting (the server, including a per-protocol one, and the `ProxyOverride` bypass list) and uses it as if those variables were exported. Variables that are set win over the registry.
- SuperAgent adds `NODE_USE_ENV_PROXY=1` to the apps' environment, because Node's own `fetch` reads the proxy variables only with it (Node 22.21.0 and later, 24.0.0 and later; the release runs on Node 24). An explicit `NODE_USE_ENV_PROXY=0` keeps every request direct.
- `NO_PROXY` gains `localhost`, `127.0.0.1` and `::1`: the daemon reaches OpenViking, the console and its own readiness endpoint on loopback, and that traffic must not go through the proxy.
- These settings belong to the host, not to `config.json`: the manifest is copied between machines and never carries them. A `socks=` entry of a Windows system proxy is ignored, since Node's fetch takes HTTP and HTTPS proxies.

## Manual Feishu setup

QR-based app creation or selection in `ovsa setup` performs the following automatically. Do these yourself when writing `config.json` or manually entering App ID / App Secret; setup lists missing items it can inspect.

1. Create a bot in the Feishu developer console. Under event configuration, enable a long connection and subscribe to `im.message.receive_v1`; document-comment mentions also require `drive.notice.comment_add_v1`. Separately enable a long connection under callback configuration and add `card.action.trigger`. Message subscriptions alone receive card bodies, not button clicks.
2. Import [permission.json](../permission.json), publish the app, and complete permission review.
3. Add the bot to trusted chats and restrict app visibility. Receiving unmentioned group messages requires `im:message.group_msg`; messages from other bots also require `im:message.group_msg.include_bot:read`.
4. Configure the bot profile with lark-cli. Add user OAuth only when reading personal resources as the user.

lark-cli refuses to configure a profile while it believes it runs inside another agent's workspace: when `HERMES_HOME` or `OPENCLAW_HOME` is set it exits 3 with `config init is refused inside <agent> context` or `<agent> context detected but lark-cli is not bound to it`. Setup, `login` and the daemon strip both variables from every lark-cli child, so installing from a shell that another agent started still works; a manual `lark-cli config init` needs `HERMES_HOME`/`OPENCLAW_HOME` unset in that shell. `CODEX_HOME` and `CLAUDE_CONFIG_DIR` do not trigger the refusal.

Uploads require `im:resource`, sends require `im:message:send_as_bot`, card reading requires `im:message:readonly`, and answered-card updates require `im:message:update`. These scopes are in the permission list. Use lark-cli with `card.action.trigger` support; this implementation was validated against 1.0.94 commands and event schemas. A working CLI does not prove callbacks are enabled in the developer console. No public callback URL is needed: the CLI ACKs promptly and the model processes the answer asynchronously.

`permission.json` lists the full feature set, not minimum privileges. Restrict scopes and visibility for production use.

## Running from source

For Windows source development, see [Windows source development and validation](windows.md).

Source development requires Node.js 22.19.0 or later.

```bash
git clone https://github.com/volcengine/OpenViking.git
cd OpenViking/superagent
npm run setup          # Install locked dependencies, pinned lark-cli, Slack CLI and ripgrep, and check managed Pi
npm test && npm run check
mkdir -p ~/.ov-superagent && cp config.example.json ~/.ov-superagent/config.json
# Edit config.json: profile (Feishu), dataDir, workspace, model, ovConfig; ovAutoRecall defaults to false
npm run start:daemon
```

To test a local package through the same installation path as users:

```bash
node scripts/build-release.mjs                    # Packages committed code only; output in dist/
sh scripts/install.sh --file dist/superagent-<version>-<platform>.tar.gz
ovsa restart
```

Configuration defaults to `~/.ov-superagent/config.json`. For a custom location, use the same absolute `OV_SUPERAGENT_CONFIG` for every startup, deployment, and upgrade command.

### Bundled runtime check

The installer and every release build start the bundled Pi once before the release is accepted, so a broken runtime fails at install time rather than on the first message. The check is bounded; on a slow or cold machine (a fresh temporary directory on a spinning disk, or a virus scanner reading every module a runtime loads) the first start can exceed a tight bound, and the check then reports a timeout even though the runtime is fine.

`OV_SUPERAGENT_PI_CHECK_MS` raises the Pi check's deadline, in milliseconds. The default is 30000 (30 seconds) and covers both probes the check runs (`--version` and `-ne --help`, the second of which loads every extension Pi discovers). `OV_SUPERAGENT_PI_CHECK_MS=120000` gives a cold machine two minutes. A value that is not a positive number is ignored.

Set it for the install command, for example `OV_SUPERAGENT_PI_CHECK_MS=120000 ./install.sh`, or export it before running `install-preview.ps1` on Windows. They only affect the checks, never the daemon: each runtime's own startup timeout is separate. Keep both below 60000 when installing through the console, which allows each check script 60 seconds in total.

### Attachment temporary directories

lark-cli path protection can affect attachment operations under `/root`. When setup detects a `dataDir` equal to or beneath `/root` without an explicit temporary-directory setting, it writes `"tempDir": "/tmp/superagent-<instance>"`, for example `/tmp/superagent-primary`. Each instance gets its own directory; databases, sessions, and workspaces stay in place. `TMPDIR` does not affect this default. Explicit `agents[].tempDir` settings are preserved.

Upgrades alone do not migrate existing instances. Edit and save the instance in setup to add the default, or add `tempDir` manually and run `ovsa restart primary`. Do not move the entire `dataDir` into `/tmp`.

Alternatively set `OV_SUPERAGENT_TEMP_DIR=/tmp/superagent-primary`, including through top-level `env`. This is a shared default; multiple instances should use their own higher-priority `agents[].tempDir`. Paths must be absolute. Without a setting, `<dataDir>/tmp` is used, regardless of `TMPDIR`. This directory also holds temporary outgoing file copies.

Upload and download directories are created and checked with mode 0700. Existing directories must belong to the daemon user, be inaccessible to other users, and not be symlinks. Use a dedicated directory, not `/tmp` itself. Uploads copy workspace files into private subdirectories under `<tempDir>/outbox` and pass relative paths to lark-cli. Image/file sends, replies, and owner notifications all use this path and remove copies after success or failure. Downloads remain under `<tempDir>/media` for MCP/tools and expire during maintenance according to `OV_SUPERAGENT_RETENTION_MS` (90 days by default).

After restart, reread a previously failed image message and send and reply with a workspace image. `lark-cli --dry-run` checks local arguments only, not real uploads/downloads. Neither the server nor OV needs restarting, and the database need not be cleared.

### WeChat setup

For a separate WeChat instance, set `"channel": "weixin"`, `"connectors": ["weixin"]`, and a supported model such as Codex, TraeX, Claude, Pi, or DSH, with separate `port`, `dataDir`, `workspace`, and `ovConfig`. To share a session and OV space with Feishu, use `"channel": "lark"` and `"connectors": ["lark", "weixin"]`. WeChat-only instances must omit `profile`; providing it is rejected. See the [WeChat example](usage-reference.md#wechat-direct-messages).

```bash
ovsa login weixin weixin
OV_SUPERAGENT_INSTANCE_ID=weixin npm run start:daemon
```

Login reads the instance manifest and displays a QR code. After phone confirmation, the token, bot account, scanning user, and polling cursor are saved in its private SQLite database. Core starts a WeChat Connector, calls `notifyStart`, polls `getupdates`, and wraps text, images, files, and existing voice transcriptions as `EVENT` inputs. Media is stored in `dataDir/weixin/media`. Unified Agent tools send queries and actions through `dataDir/actions.sock`; Core writes the outbox before the Connector calls `sendmessage` with `context_token` and an idempotency-derived `client_id`.

Only the scanning account can chat with the bot; other senders are ignored. One WeChat account can connect to only one bot at a time; scanning for another instance expires the old session. Send the bot a message after every login before it can send proactively; OpenViking SuperAgent otherwise returns an error. On expiry (`ret=-14`), only WeChat stops; Feishu continues. Core retries after 5 seconds, 15 seconds, 1 minute, then every 5 minutes. Rescan and the next retry uses the new credentials without restarting the instance. Supported: direct text, images, files, and existing WeChat voice transcription. Raw audio, video, and groups are unsupported.

### QQ setup

In a release with QQ support, select QQ in `ovsa setup`. Register a developer account at the [QQ platform](https://q.qq.com/#/), create a bot through the [QQ bot entry](https://q.qq.com/qqbot/openclaw/), obtain AppID / AppSecret, enable direct messages, and add it with your QQ account. Setup hides the secret and asks you to send a one-time `superagent-bind …` code in a direct chat within three minutes. It saves only after verification. The host needs access to `https://api.bot.qq.com`, Tencent's WebSocket gateway, and attachment CDN; no public listener is required.

Owner direct chats support text, images, files, quoted replies, and slash commands. QQ can be the primary channel for notifications and numbered email approvals, subject to platform permissions and quotas. QQ-only instances omit `profile`; Codex, TraeX, Claude, and Pi are supported. Use a separate bot per instance. Credentials live in `<dataDir>/qq/state.sqlite3`, not `config.json`.

To reauthorize, run `ovsa login qq [instance]`. It stops the instance, verifies credentials and your direct chat, then restarts; cancellation or failure preserves the previous account. See [QQ direct messages](usage-reference.md#qq-direct-messages) for file limits, passive replies, and downtime guarantees. This feature appears only in releases that include it; editing a workspace does not update published `latest`.

### Telegram setup

In a release with Telegram support, select Telegram in setup. Use `/newbot` with official [@BotFather](https://t.me/BotFather), paste the token into hidden input, and open the generated link or scan its QR code. Click Start in the bot's direct chat within three minutes. Credentials are saved and the instance started only after binding succeeds. No public webhook or phone login is required; the host must reach `https://api.telegram.org`.

Only the bound owner's direct messages are processed. Text, images, files, quoted replies, primary-channel notifications, and numbered email approvals are supported. Telegram-only instances omit `profile`; mixed instances need it only for Feishu. Credentials and cursor live in `<dataDir>/telegram/state.sqlite3`, not `config.json`. See [Telegram direct messages](usage-reference.md#telegram-direct-messages) for limits.

```bash
ovsa login telegram [instance]
```

Reauthorization stops the instance, validates the new token and Start binding, and restarts it. Failure or cancellation preserves old credentials and attempts to restore the instance. Use a separate bot per instance with no competing poller. Existing webhooks cause refusal; use another bot or remove the webhook in the original service yourself. Codex, TraeX, Claude, and Pi are supported.

### Slack setup

Select Slack in setup. Unlike Feishu, Slack cannot create an app by QR code. Open the prefilled link, create and install an internal app in your workspace, or configure an existing app from the generated manifest as described under [Slack](usage-reference.md#slack). Paste its Bot User OAuth Token (`xoxb-`) and App-Level Token (`xapp-`, with `connections:write`) into hidden input, then send the one-time terminal passphrase to the bot in a Slack direct chat to bind the owner. Only successful verification saves credentials and starts the instance. Socket Mode needs access to `slack.com`, not a public endpoint. Each instance needs a separate app; credentials live in `<dataDir>/slack/state.sqlite3`.

Member queries use `conversations.members` and `users.info`. New-app templates include `channels:read`, `groups:read`, `mpim:read`, `im:read`, and `users:read`. Upgrading OpenViking SuperAgent does not grant scopes to existing apps: add the applicable conversation scopes under **OAuth & Permissions → Bot Token Scopes**, then **Reinstall to Workspace**. A `missing_scope` error explains these steps without interrupting messaging.

Conversation lists use `users.conversations`; history and threads use `conversations.history` / `conversations.replies`, through official Slack CLI 4.10.0. History needs the applicable `channels:history`, `groups:history`, `im:history`, or `mpim:history`, included in new-app templates. Only bot-authorized conversations are readable; personal Slack sign-in does not expand access. Releases bundle the CLI; source developers can run `node scripts/install-slack-cli.mjs`. Linux/macOS x64/arm64 binaries have pinned SHA-256 checks and retain the license. `SLACK_CLI_BIN` can override the absolute path with a compatible official CLI for development.

```bash
ovsa login slack [instance]
```

Use this after token changes, to rebind, or to switch apps/bots. Enter both tokens for the same target app and send the terminal passphrase in its direct chat. The selected instance pauses during verification and restarts afterward. The instance name is its configuration ID, not the bot display name. New scopes without a changed token do not require rebinding.

### OneBot setup

OneBot connects a personal QQ account through NapCat, LLOneBot or Lagrange.OneBot, unlike the official-bot QQ channel above. A platform may restrict an account driven by a third-party client; use one you can afford to lose. First add a WebSocket server with a token to the OneBot implementation (NapCat: `websocketServers`, `messagePostFormat: array`; optional `reportSelfMessage`), on loopback or a private network. Then select OneBot in setup, enter the `ws://` / `wss://` address and the token (hidden input), and send the one-time `superagent-xxxxxxxx` code to the account in a private message from your own QQ, which must be its friend, within five minutes. Setup lists the account's groups with their numbers. Only a successful binding saves the account; credentials live in `<dataDir>/onebot/state.sqlite3`, not `config.json`.

Every group the account is in is followed by default, and the agent may speak in any of them. `<dataDir>/onebot/config.json`, which the Connector rereads when it changes, sets a group to `"on"` or `"off"`; `{"groups": {"*": "off"}}` connects only the groups it names `"on"`, and is the setting for an account that is in groups the agent should stay out of. Which lines in a connected group wake the agent is the group's [level in `listen.json`](usage-reference.md#what-wakes-the-agent-in-groups). Of the private chats only yours is connected. OneBot-only instances use `"channel": "onebot"`, `"connectors": ["onebot"]`, and omit `profile`; Codex, TraeX, Claude, Pi, DSH, OpenCode, and Antigravity are supported. Use one account per instance. See [OneBot Connector](onebot-connector.md) for the implementation settings, the policy file, when group messages reach the agent, and sharing the account with another bot program.

```bash
ovsa login onebot [instance]
```

Use this to change the address or token, or to rebind the owner. A failed or cancelled login keeps the previous account.

### DWS business operations from an Agent shell

**Upgrade note:** Existing DingTalk instances that relied on the OS account's
DWS login must set `dwsAuthMode: "shared"` or authorize their instance-local
credential store before upgrading. With the default isolated mode, a missing
login can prevent a DWS-only Connector from passing preflight; if it is the
only Connector, the daemon cannot start. No credentials are migrated implicitly.

Packaged SuperAgent releases bundle DWS 1.0.70 on Linux and macOS. Source
checkouts do not install DWS via `npm run setup`; run
`node scripts/install-dws-cli.mjs` explicitly (including on Windows preview). The installer
verifies the official archive digest and installs the binary, license and
notice. Bundling adds approximately 20 MB per platform (review estimate) and
requires downloading the pinned upstream GitHub Release asset during builds.
DWS is installed under `bin/dws-cli/`, separate from the shared `bin/` PATH;
only instances configured with DingTalk advertise it in their CLI catalog.
`DWS_CLI_BIN` overrides the Agent's binary. A Connector can use a
separate binary through the existing `dws.cliBin` policy field. Its precedence
is policy override, `DWS_CLI_BIN`, bundled DWS, then system PATH.

To reuse a verified existing DWS login for the daemon's OS account, set
`agents[].dwsAuthMode: "shared"` in the deployment manifest, or set
`OV_SUPERAGENT_DWS_AUTH_MODE=shared` for a standalone daemon. The shell uses
the account's default DWS profile and credential store. Check
`dws auth status --format json` as that OS account before enabling shared mode.
Agent audit goes to the instance's directory in both modes. The Connector
uses its explicit policy profile in the selected credential store; an explicit
`dws.configDir` overrides the instance's default.

The default `isolated` mode gives each instance a separate login. To create
one, sign in using the same DWS binary and these variables. Set the directory to that instance's configured
`dataDir/dws-cli`, and append `keychain` for the credential store.

```sh
export DWS_CONFIG_DIR="/path/to/instance-data/dws-cli"
export DWS_KEYCHAIN_DIR="$DWS_CONFIG_DIR/keychain"
dws auth login --device
dws profile list
dws auth status --format json
```

On PowerShell set `$env:DWS_CONFIG_DIR` and `$env:DWS_KEYCHAIN_DIR` to the
corresponding absolute paths. If several profiles are authorized in that
directory, select the intended default with `dws profile use <corpId:userId>`
as the administrator. In isolated mode a Connector without an explicit
`dws.configDir` also uses that instance's `dataDir/dws-cli` and `keychain`
subdirectory, but selects its explicit policy profile. To use a separate
Connector authorization, set `dws.configDir` to its absolute directory and
log in with `DWS_CONFIG_DIR` and `DWS_KEYCHAIN_DIR` (the `keychain` subdirectory)
set accordingly. Existing deployments relying on the OS account's default
store must explicitly select `shared` or authorize the instance-local store
before restarting; no credentials are migrated automatically.

The Agent shell uses the instance's config, credential and audit directories.
On Windows the credential root also namespaces the user's registry-backed
DPAPI storage. On Linux it selects a different encrypted file store. On macOS
it selects a different ciphertext directory, with key material provided by
the system keychain. These settings prevent accidental account mixing in
normal launches. Shell access still has the authority of its operating
system account. Limit deployment access and grant the DWS account the
business scopes appropriate to the instance.

Use `dws schema --compact` for discovery, then
`dws schema --cli-path "<command>" --compact` for the command's actual
parameters, expected output, effect, risk, confirmation and idempotency.
The native CLI carries out authorized business reads and writes. Follow its
confirmation flow and verify the result before reporting a write as complete.
Use Core message tools for sending and replying to chat, and use DWS for
authorized history queries and business operations. Directory separation
and Agent instructions do not enforce command permissions against arbitrary
shell commands.

### DingTalk group setup

In mixed Stream/DWS mode, three consecutive DWS transport failures produce a
single degradation warning in the Connector log; a subsequent
healthy transport check logs recovery. Stream continues receiving while
DWS retries. Shutdown first attempts a targeted `dws event stop` for the known
subscription, then uses bounded local process cleanup if needed. DingTalk
attachment lookups and downloads have a minimum two-minute Connector-side
budget, with a separate response margin at the Core boundary.

Enable a Stream-mode bot on an internal DingTalk app, grant it permission to send group messages, and publish it in the organization. Add it to a trusted internal group where members are allowed to send tasks to the agent.

Select **DingTalk (group bot)** and an owner-capable IM in `ovsa setup`. Keep the owner-capable IM as the primary `channel`. For example, a Feishu/Lark instance uses `"channel": "lark", "connectors": ["lark", "dingtalk"]`. DingTalk handles mentions and replies in the originating group. The primary IM handles owner direct messages, proactive owner notices, email approvals and `/primary`.

Setup prompts for the app's AppKey, AppSecret (hidden input) and optional RobotCode (defaults to AppKey). It validates the credentials and writes `<dataDir>/dingtalk.json` for the daemon's account. For manual provisioning, create that private file with `clientId`, `clientSecret` and an optional `robotCode`, then include `dingtalk` in `connectors`. To rotate credentials, run `ovsa login dingtalk [instance]` for the existing instance.

For a DWS pilot, use the bundled DingTalk Workspace CLI or configure a
verified CLI binary. Authorize the dedicated Connector profile with
`dws auth login --device` using the instance's selected config and keychain
directories described above. Put the group policy in
`<dataDir>/dingtalk-policy.json`. This file contains routes and identity
identifiers. DWS retains the user credential in its own profile store.

```json
{
  "dws": {
    "cliBin": "dws",
    "profile": "corpId:userId",
    "tenantId": "corpId",
    "robotOpenId": "robot-sender-open-id-as-seen-by-dws"
  },
  "groups": {
    "authorizedOpenConversationId": { "channel": "dws" },
    "disabledOpenConversationId": { "channel": "off" }
  }
}
```

Use a group joined by both the DWS user and the robot. `tenantId` should match
`chatbotCorpId` from the original Stream events to keep the Core conversation
key when changing routes. `robotOpenId` is the robot's sender identifier in
the DWS payload, used to suppress its outgoing echoes. Use an executable path
for `cliBin` when the instance cannot resolve the binary on PATH.
Copy the exact `corpId:userId` selector from DWS. Display names and
organization-only selectors may resolve to a different account over time;
pending messages are scoped to the configured selector.

By default, unlisted groups keep Stream mention-only reception. Set
`"defaultChannel": "off"` to use only explicit group routes when `allGroups`
is disabled.
An explicit DWS route
opens one targeted group subscription. Change that group's route to
`{"channel":"stream"}` and restart the instance to roll
it back. `{"channel":"off"}` blocks both inbound processing and robot sends for
that group. The route is checked again before forwarding persisted messages.
Before switching an existing group from Stream to DWS, let the Stream
backlog drain under its old route. A pending Stream row whose group no longer
routes to Stream is discarded rather than replayed under the new receiver.

DWS hands every ordinary group text to the Core, and the group's
[level in `listen.json`](usage-reference.md#what-wakes-the-agent-in-groups)
decides which lines wake the agent. A same-group quote of the configured
sender identity (the robot by default, or the authorized user with
`sendAs: "user"`) is marked as addressed to the agent and wakes it at any
level. Stream receives only actual robot mentions. DWS 1.0.69 exposes structured
quote data and omits structured mentions from its flattened events. DWS
handles text and file descriptors. Files download on request through
`get_message_media`, using the configured DWS user. There is no independent per-group
model-call limit or outbound rate limit in this Connector.

For opt-in personal sending, add `"sendAs": "user"` and `"userOpenId"` to
the `dws` object. Set `userOpenId` to the authenticated account's open
DingTalk ID as represented in DWS events. Personal sends and quoted replies
reuse the Core idempotency key and wait for a DWS receipt. Confirmed Agent
sends are matched to incoming echoes by message ID. Other messages from the
same account reach the Core as context only and never wake the agent. A failed DWS user send stays on the user
route. Personal proactive messages and timers use Markdown, and quoted
replies use plain text. Inline local image links in that Markdown are replaced
with their alt text so missing files do not block the send. HTTP(S) images and
DingTalk media references are preserved. Robot sends and replies are new group
messages.
Personal automation is subject to DingTalk account and messaging controls.
Stream groups retain robot sending.

Set `"allGroups": true` under `dws` to subscribe to all group messages visible
to this profile with one consumer. This setting authorizes the instance to
receive unlisted groups; what wakes the agent there is their level in
`listen.json`, the default `"*"` unless a chat is listed. Explicit `off` and `stream`
routes still apply. Use a dedicated account that joins only internal groups
authorized for processing and storage. The DWS events contain no reliable
external-group marker, so operators enforce this boundary through account
membership. Admitted messages may be stored in local SQLite and synced to
the instance's configured OpenViking memory. Leave `allGroups` disabled to
limit DWS to explicitly configured DWS groups. A personal-only configuration
with zero Stream routes uses the DWS profile and requires no robot credentials
at runtime. The installation UI still provisions DingTalk as a secondary
connector. The Core's reply, task and authorization policies continue to apply
in both modes. DWS reconnect does not establish missed-event replay.

#### Bound DingTalk private chat

**Experimental.** This binding covers private chat only when DWS both
receives and sends as the user (`sendAs: "user"`). Private chat with the
Stream robot, or with DWS receiving and the robot sending, is not supported.
A later release may change this binding incompatibly, for example to support
owner binding for those setups. The `directPeerOpenId`,
`directConversationId` and `directPeerIsOwner` fields, the binding-specific
owner ID and the seven-day receipt requirement may not remain. You may then
need to bind again, and private tasks, pending approvals and personal
preferences tied to the current owner ID may not carry over.

With the DWS user transport enabled, opt in to one private chat alongside
the existing group routes. Add these fields to the existing `dws` object in
`<dataDir>/dingtalk-policy.json` (values below are placeholders; keep the
existing `profile`, `tenantId`, and group routing settings):

```json
{
  "sendAs": "user",
  "userOpenId": "<authenticated DWS account's open DingTalk ID>",
  "directPeerOpenId": "<private peer's sender_open_dingtalk_id>",
  "directConversationId": "<same private chat's conversation_id>",
  "directPeerIsOwner": false
}
```

Use the exact values from the configured DWS profile and the
[DWS 1.0.70 flattened private event](https://pkg.go.dev/github.com/DingTalk-Real-AI/dingtalk-workspace-cli@v1.0.70/internal/event/personal#MessageEventOutput), not a display name or group ID.
The peer must differ from `userOpenId`, and the private conversation must not
be in `groups`. Omit the binding fields to leave private mode disabled.
A bound peer is not an owner unless you explicitly set
`"directPeerIsOwner": true`. This only grants owner identity in the bound
private conversation. A peer listed by raw open ID in
`OV_SUPERAGENT_IGNORED_SENDER_IDS` cannot be processed, receive replies, or
receive proactive messages. Set this comma-separated list in the deployment
`env` block (`~/.ov-superagent/config.json` for setups using the default
location), not the DingTalk policy file. An existing process environment
value takes precedence over the deployment setting. The connector inherits
the daemon environment at launch. Restart affected instances after editing
the list.
Restart the instance after changing or removing the binding or owner
setting (`ovsa restart <instance-id>`).

The setup wizard still provisions DingTalk as a secondary connector. To
make it the primary IM at runtime, first enable the owner opt-in, restart, then
send `/primary` from the configured peer in the bound private chat. Proactive
owner notices and regular Markdown sends to the bound private chat both
require owner opt-in and a verified message in that binding within the last
seven days. Opting in also makes this one private address a possible
destination for Core-authorized sends originating in a group, such as asking
the agent to forward a message to the owner. It neither grants owner
permissions in that group nor lets members read the owner's private
conversation or send to other private accounts. A successful `/primary status`
may show `dingtalk` as the raw
channel name. Prefer a fresh private message after a binding change.

If the private subscription is not ready or the binding has no verified
incoming message in the last seven days, the connector rejects a proactive
private send before contacting DingTalk. It does not queue the message for
redelivery when the subscription or binding becomes ready. In particular,
if DingTalk is primary, an `ovsa restart` completion notice can be missed
even when the restart succeeded. Use `ovsa job <id>` or `ovsa status` to check
the restart instead of relying on that notice.

Private delivery is Markdown-only. The connector advertises file actions
for DWS user groups; those capabilities do not extend to private chats.

Changing owner opt-in or changing the binding can change the private sender
identity. Finish in-progress private tasks and settle old email approvals
before the change. A task awaiting the old requester or a pending DingTalk
approval tied to the old owner cannot automatically transfer; re-create the
request or draft from the appropriate authorized channel if still needed.
Personal preferences tied to the prior sender remain separate; owner-wide
preferences keep their existing scope. There is no automatic migration or
impersonation. Group identities and other connectors are unchanged.

Install DWS CLI 1.0.70 for DingTalk group discovery, recent text history,
keyword search, and member lookup. These Core tools read with the configured
DWS profile and follow the same group routes as the subscription. History always uses the configured DWS user; pass a group `chat_id` for history, search, and
members. Search defaults to the CLI's seven-day look-back unless a time
range is supplied. Use `has_more` to identify partial results.

Mention the bot in a group text message to test delivery. Group replies are Markdown, and native timers can send Markdown to the original group. See [DingTalk](connector-protocol.md#dingtalk) for message ids and persistence.

## Managing instances with setup

The runtime list always includes Codex, Claude Code, Pi, TraeX, OpenCode, Antigravity, DSH, GitHub Copilot CLI, Factory Droid and Qoder, including runtimes that are not currently usable. Selecting one reports whether it is not installed, not logged in, protocol-incompatible or missing a usable model, then exits without saving. For DSH, setup also chooses isolated/shared configuration and checks the skill roots to enable. Ctrl+C cancels setup directly; the Windows launcher exits with the CLI's status rather than asking to terminate a batch job.

Once the relevant code is published, `ovsa setup` replaces manual configuration and developer-console steps. With existing instances, choose creation or editing. Editing lists current values for name, workspace, runtime, IM channels, primary channel, and email. Use arrow keys and Enter to edit a field; changed fields are marked, untouched fields stay unchanged, and the instance ID cannot be renamed. Saving shows changes, authorizes only newly connected channels, writes configuration, and restarts that instance. Discarding leaves everything unchanged. Add/remove mailboxes or change the primary channel here too.

To remove an instance, choose deletion and confirm (cancel is the default). Configuration and managed processes are removed, while workspace, history, credentials, and OV memory remain. Configuration is backed up with `.bak`. Deleting the default requires selecting another, automatically if only one remains. Removing the last instance also stops the console and removes the active configuration, allowing fresh setup later.

The setup animation stays above the questions and yields the screen to QR codes. Terminals shorter than 30 lines show one full animation followed by a small banner. `OV_SUPERAGENT_NO_ANIMATION=1` draws one frame. Language is selected first: Chinese locales skip the question; other locales such as `en_US` or `C` ask once, with Chinese preselected. The answer persists in `~/.ov-superagent/language` for setup, login, and status; change it with `ovsa --lang zh|en`.

During questions, Left or Esc returns to the previous step with prior answers as defaults. Right accepts the current value (in text fields, only before typing). Backtracked steps disappear from the screen. When editing a field, Left returns without changing it; from the field list, Left returns to the action menu. While waiting for a QR scan, Left returns to confirmation or the field list; temporary OV configuration for a new instance is cleaned up on cancellation. Once a scan has actually created or bound an app/account, going back is disabled. If no runtime is ready, open bundled Pi, use `/login`, then `/quit` to resume, or exit and authenticate another CLI.

1. The first instance is `primary`; later instances ask for an ID. Select and validate OV, then set display name, workspace, and an available authenticated runtime. Setup creates and validates instance-specific OV configuration before asking about channels; write or validation failure stops there. Choose Feishu, WeChat, Telegram, Slack, QQ, OneBot, and/or email; email cannot stand alone. With several chat channels, choose where proactive notifications and email approvals go. For Feishu, use one QR entry to create an app or select one you own/administer, or manually enter and validate App ID / Secret. Choose whether to allow owner-identity message reads (default yes; see [message access](usage-reference.md#message-access)). Existing apps must already use long connections for events and callbacks; OpenViking SuperAgent does not switch them from webhooks. A competing receiver can steal randomly distributed long-connection messages. Existing-app QR confirmation lists missing scopes/events/callbacks, publishes a version, and withdraws any version already under review. OV cannot be skipped and is rechecked before scans or credential entry. Uncommitted OV configuration is cleaned up on cancellation/failure. Email setup validates IMAP and SMTP immediately and can add several accounts; Gmail, QQ, and 163/126/yeah.net have server presets.
2. Feishu uses two scans: app creation/selection with `permission.json` permissions and long-connection subscriptions, then owner user authorization for enabled user scopes. Publication may require administrator approval. Manual app credentials require only the second scan; OpenViking SuperAgent lists missing scopes, `im.message.receive_v1`, `drive.notice.comment_add_v1`, and `card.action.trigger`, but cannot read the message-event transport setting, which you must check yourself. Webhook card callbacks are rejected: immediately for manual credentials, or after confirmation for QR selection. `code=21001` similarly prevents configuration writes and returns to the previous screen with answers preserved; an app already created by QR remains in the platform and can be deleted there. Reusing a local instance's app prompts a warning. If app and entered bot names differ, setup offers the Feishu name by default, without renaming the platform app. WeChat uses one scan; Telegram uses token + Start; Slack uses two tokens + direct-chat passphrase; QQ uses AppID/Secret + direct-chat code; OneBot uses WebSocket address/token + private-chat code. Authorization starts after questions, and the manifest is written only after every channel succeeds. QR screens include backup links; Feishu's first link exceeds 1,000 characters and is shown with `l`. Oversized codes show a required terminal size and an image path, redraw after resizing, and delete the image after scanning. Use `i` in VS Code to open the image or `o` on a desktop to open the link. Colored terminals render black blocks with backgrounds and full quiet zones to avoid character gaps.
3. Setup writes `~/.ov-superagent/config.json`, starts the instance, and ensures `superagent-console` (the console on 3737, which also runs upgrades) is running. Autostart is offered right there, before any greeting: whenever it finds autostart off - for a first instance or a change to an existing one - it asks, and a terminal answers with y, n or Enter (`y`/`n`/`yes`/`no`, any case, anything else asks again; two minutes without a line applies the value in brackets). The answer arrives on Enter, so it can be changed before it counts. Enabling can fail after the startup file is written, for example when a Linux user service is refused; setup says so and the closing summary shows the failure with the command that retries it. Setup then sends a Feishu greeting and, in a terminal, waits up to three minutes for your reply (`s` skips). Failure shows a checklist covering long connections, events, publication, competing receivers, and logs. The closing summary gives chat, console, and command instructions plus where autostart stands.

```bash
ovsa start|stop|restart [instance|console]   # Uses installed release; does not fetch source
ovsa status                                    # pid, start time, restarts; why an instance is not serving
ovsa lock [instance] [--break]                 # Whose the instance lock is; --break removes one nothing holds
ovsa logs [instance]
ovsa login lark|weixin|email|telegram [instance] # Reauthorize after expiry or password changes
ovsa pi                                        # Open bundled Pi, e.g. /login
```

`ovsa status` names each process with its pid, start time, restart count and last exit code, and for a ready instance its model and connector states. An instance that is not serving (including pm2's `waiting restart` between two failed starts) adds what explains it: whose `daemon.lock` is (for example that the pid in it is gone, is now a thread of another process, or that the lock is from an earlier boot), the last start failure the daemon recorded in `<dataDir>/daemon.last-start.json`, and the log to read. For the console it says when `updater.sock` is missing, or answered by another process than the one pm2 runs. `ovsa lock` shows whose the lock is on its own; with `--break` it removes a lock no running process holds and leaves a held one alone. A daemon removes a stale lock by itself when it starts.

`ovsa login` reauthorizes already connected channels. Feishu first checks scopes, message/comment events, and callbacks, then offers an owner/admin QR scan to repair missing items (`s` skips). If a version is under review, it warns that scanning withdraws it and defaults to skipping. User authorization follows. WeChat rescans; Telegram rebinds token + Start; Slack verifies tokens + passphrase; QQ verifies credentials + direct-chat code; OneBot verifies the WebSocket address/token + private-chat code; email selects an account and replaces its password. A sole instance need not be named; otherwise choose among instances using the channel. Adding a channel or changing a Feishu app uses setup instead. A newly connected Feishu bot introduces itself; WeChat requires an incoming message after every scan before proactive delivery. Bare `ovsa` lists instances and channels.

## Upgrade and rollback

`ovsa upgrade` works on macOS, Linux and Windows:

```bash
ovsa upgrade <instance-id>
ovsa upgrade all        # Also removes instances deleted from the manifest
ovsa upgrade all --wait # Follow the upgrade job to its end
ovsa job <job-id>       # How a job handed to the console went; --wait follows it
```

`ovsa restart` and `ovsa upgrade` go through `superagent-console` in two steps. First a blocking request (`POST /v1/updater`): for `upgrade` the console publishes the latest release (the download, checks and `current` switch described below); then, if the console does not run from `current` (or for `ovsa restart console`), it restarts itself onto it, and the command waits until the new console answers `/ready` from that release. If no console answers, the command starts it through PM2 first. Second, the command posts the work as a job (`POST /v1/jobs`, `{"action": "restart"|"upgrade", "target": ...}`); the console answers `202` with a job id at once and does the work itself, so it survives the command, or the instance that ran it, being restarted. Without `--wait` the command returns there; with `--wait` it polls `GET /v1/jobs/<id>` until the job is `succeeded` or `failed` and exits 0 or 1. The console runs one thing at a time: while a job runs, another job or a self-update gets `409`, so the console never restarts under a job. Jobs are kept in the console's memory (the last 50); a job id is unknown after the console restarts. Without `--wait`, `ovsa job <id>` shows later how the job went. A bare `ovsa restart` restarts every instance (`all`); setup and `ovsa login` still restart in-process.

Both requests carry the command's own PM2 control environment (`env`), the one it would restart the apps with in-process, so a change to `~/.ov-superagent/secrets.env` or to the shell's environment counts at once, as it did before the console did the restarts; the console keeps its own `HOME`, `PM2_HOME` and `OV_SUPERAGENT_CONFIG`. That environment is used for the work and never kept in the job record. The console remembers what the blocking step published in `~/.ov-superagent/publication.json` and the upgrade job consumes it, so a command that was interrupted between the two steps can simply be run again: on Windows the job still knows which release to switch back to if an instance cannot start. A self-restart that does not take (the console keeps answering from its old process) leaves it refusing work with `503` for at most 90 seconds; the command waits for a new console and, if none comes, starts it through PM2 itself, once, and asks again without publishing a second time. An `ovsa` from before jobs, for example one still on `current` after a Windows rollback, keeps working: its blocking `POST /v1/upgrade` publishes, upgrades and then moves the console, as before.

The console listens on a name of its own (`updater.sock.<pid>~`, which is what `ss -xl` shows) and links `updater.sock` to it, because Node removes the path a server listened on when it closes: a console that stopped after another one had taken `updater.sock` used to delete the other's socket. A start refuses to replace a socket a live console answers on and names that pid and release; a socket nobody answers on is removed. While running, the console checks every few seconds that `updater.sock` is still its socket and takes the name back when it is free; a name another live console answers on is left to that console. When the console cannot be reached at all, `ovsa` says which it was: no socket, nothing answering on one, a socket that holds the request without answering, or a request that reached it and was refused.

Releases from before the console ran it as the PM2 app `superagent-updater`. The socket (`~/.ov-superagent/updater.sock`), the token file and `POST /v1/updater` keep that name, because the `ovsa` and the process of such a release are what move an install onto this one. That process starts the new release's `ecosystem.config.cjs` with `--only superagent-updater`; the entry of that name only replaces itself with `superagent-console`, and the waiting command gets its `/ready` from there.

When an upgrade job ends, the owner of each instance it upgraded hears it in their IM: the new version, the version it ran before, and that the instance is ready again. When the job fails, the owner of every instance it targeted hears that and how to retry (`ovsa status`, `ovsa upgrade`). A restart job tells the owner of each instance it restarted, `ovsa restart all` included, that the instance is ready again and on which version, or, for one that did not come back, why and how to retry (`ovsa restart <id>`); this is also how an owner hears that an instance which restarted itself from its own shell is back, since the turn that ran `ovsa restart` ends with it. Setup and `ovsa login`, which restart in-process, send none. The console leaves the notice in the instance's data directory (`<dataDir>/owner-notices/`) and the instance's daemon sends it once it is up, through the same owner route as its other operational notices; it is sent once even across a restart, waits while the owner is not known yet, and is dropped after a day. `ovsa job <id>` and `--wait` name the instances whose owner was told.

On macOS / Linux the command asks `superagent-console` to read the release host's `latest`, download the platform archive, verify manifest SHA-256 and size, and smoke-test bundled Node, managed Pi, and `ovsa --version`. Only then does it switch `~/.ov-superagent/current`, retaining the previous version as `~/.ov-superagent/rollback`. It restarts target instances one at a time and waits for `/ready`; failed instances revert to their previous release. The console itself moved onto the new release in the blocking step, before the job started. User machines do not run `npm ci` or tests and need no git; packaging already ran tests. Repeating an upgrade to the same version reuses it. This flow requires a published `latest` endpoint; the pinned preview above does not make that endpoint available. The release hosts are the `sources` in the installed release's `release.json`, tried in order - the TOS bucket, then GitHub Releases - with `latest`, the manifest and the archive always from one host; a host that cannot serve a verified archive gives way to the next. Releases from before `sources` keep upgrading from their `downloadBase` (TOS) alone, and `OV_SUPERAGENT_DOWNLOAD_BASE` limits upgrades to that host unless `OV_SUPERAGENT_GITHUB_BASE` is also set.

On Windows, releases are ZIP previews with their own channel (`.../superagent/windows-preview/latest`), so the console does not fetch them itself: it runs the `install-preview.ps1` that ships inside the installed release, with `-NoSetup`. That installer verifies the ZIP SHA-256, rejects unsafe archive entries, checks the bundled runtime, unpacks into `~\.ov-superagent\releases\<version>`, and moves `current`/`rollback` with recovery, so a failed download, verification or unpack leaves the running release untouched. The console then restarts the target instances one at a time and waits for `/ready`. If a release installs but an instance cannot start, the publication is switched back to the previous version and the instances that had already moved are restarted from it, so `current`, `rollback` and the next `restart` all name the release that was working. Windows follows the preview channel: `upgrade` installs the newest Windows preview, not the stable macOS/Linux `latest`. The installer keeps every installed release under `~\.ov-superagent\releases`, and the deployment lock is the installer's own, so a manual install and an upgrade never overlap while the lock is held - that covers downloading, verifying, unpacking and switching `current`/`rollback`; the instance restarts that follow run after the installer exits and take no lock. A Windows install made before `upgrade` existed ships no console, so it needs one manual install of a release that has it before `upgrade` works; and when an instance cannot start after a publication, the rollback switches back to the release still on disk, so it works without the channel or the network.

The console is a separate process, so it can finish even when the bot's own process restarts.

Rollback on macOS / Linux: `ln -sfn "$(readlink ~/.ov-superagent/rollback)" ~/.ov-superagent/current && ovsa restart`. On Windows, rerun the installer with the version named by `~\.ov-superagent\rollback`: `& ([scriptblock]::Create((irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1))) -Version <version> -NoSetup`, then `ovsa restart`.

```bash
ovsa status
ovsa logs <instance-id>
curl http://127.0.0.1:3737/ready
```

`/ready` returns 200 while at least one Connector is running. If others are unavailable, the body reports `status: degraded` with `connectors.<id>.error` and `retryAt`.

OpenViking SuperAgent uses its bundled, pinned PM2 with state under `~/.ov-superagent/pm2`, independent of your own PM2.

## Autostart

```bash
ovsa autostart enable    # Linux user unit; macOS LaunchAgent; Windows Startup folder
ovsa autostart disable
```

Autostart executes `ovsa start` and captures the enabling shell's PATH so it can find codex and claude. Linux servers also need `loginctl enable-linger` to continue after logout. When run as root (containers and servers usually have no systemd user bus), it installs a system unit instead, named `superagent-<suffix>.service`, where the suffix is the first 8 hex chars of the sha256 of the instance's home directory path; the unit runs as that directory's owner, so a root-owned home means the agent runs with full root privileges. On Windows it is a `.vbs` in the current user's Startup folder: no service, no administrator, hidden at logon, logging to `~/.ov-superagent/logs/autostart.log`, and listed in Task Manager's Startup tab. `setup` asks the same question right after the instance starts, while it is off, and its closing summary always shows whether it is on - including when turning it on failed, with the command that retries it.

## Publishing releases

Maintainers publish through `.github/workflows/superagent-release.yml`; see the OpenViking SuperAgent section of the [release guide](../../docs/repository/RELEASE_CN.md). Update `superagent/package.json`, merge, and push `openviking-superagent@<version>`. CI checks and tests, packages four platforms, uploads to `https://ovrelease.tos-cn-beijing.volces.com/superagent/releases/<version>/`, then updates `latest`. A manual workflow creates a `<version>-<commit>` preview without changing `latest`.

Local packages are for testing:

```bash
node scripts/build-release.mjs --all --download-base https://ovrelease.tos-cn-beijing.volces.com/superagent
```

Published `install.sh` and each archive record the download base used by the console; each archive's `release.json` also lists the console's `sources` (that base, then GitHub Releases; `--github-base ''` or an empty `OV_SUPERAGENT_GITHUB_BASE` leaves GitHub out).

## Multiple agents

Add entries to `agents` in `config.json`, each with separate ID, port, dataDir, workspace, OV configuration, and (for Feishu) profile. They share the release and the console. `channel` preserves single-Connector compatibility; optional `connectors` can start `lark`, `weixin`, `telegram`, `slack`, `qq`, `onebot`, `dingtalk`, and `email` together, with at least one chat IM for email. An id declared in `externalConnectors` may be listed in `connectors` too, and may be `channel`. Omitting both selects Feishu. See [External Connector](external-connector.md). The easiest path is another `ovsa setup`; after manual edits, run `ovsa start <new-instance>` and `ovsa restart web`. The console rereads the manifest per request and needs no restart.

OpenViking SuperAgent owns OpenViking memory, the same for every runtime. The daemon syncs the conversation into the instance's own OV user, naming each line's speaker in `from=` and attaching no peer; extraction keeps profile, entities and events, each event once. Preferences are not extracted: when the agent calls `openviking_remember`, the Core writes the preference into the directory of the person who sent that message, `memories/preferences/owner/` for the owner and `memories/preferences/<name>~<id>/` for anyone else (the id comes from the channel identity, so namesakes stay apart). Before forwarding direct chats, mentioned group messages, document comments, and non-chat events such as mail, the daemon attaches the owner's preferences (the owner's standing rules) and the sender's; set `agents[].ovAutoRecall` to `true` in `config.json` (default `false`, not in setup) to also run one semantic search of memories and resources per such line. OpenViking Skills show where the work looks things up (see the usage reference); `agents[].ovSkillRecall` (default `false`, in setup's Other settings) also pushes the ones that may fit. OV outages do not stop messaging; new sessions can skip history temporarily while synchronization retries.

Runtimes started by OpenViking SuperAgent do not load their own OpenViking plugins: Codex and TraeX get launch overrides that disable the OV plugin, any MCP server running OV, and their own memory feature; Claude Code gets one `--settings` layer that disables the plugin and denies those servers; Pi turns extension discovery off and loads its built-in extensions and your other extensions by path; OpenCode reads an OpenViking SuperAgent-prepared config directory without the OV plugin and servers; Antigravity runs against an OpenViking SuperAgent-prepared `--gemini-dir` that links your sign-in and sessions and leaves out OV's plugins, skills, rules, hooks, and MCP servers; GitHub Copilot CLI runs with an OpenViking SuperAgent-prepared `COPILOT_HOME` that keeps your sign-in and other configuration and leaves out OV's plugins, skills, hooks, instructions and MCP servers; Factory Droid runs with `FACTORY_HOME_OVERRIDE` pointing at an OpenViking SuperAgent-prepared `.factory` that links your login and leaves out OV's MCP servers, plugins, skills, hooks, droids and commands; Qoder starts its session worker with `--setting-sources ''`, `--disable-builtin-skills` and `--strict-mcp-config` plus a generated `--mcp-config` naming only `personal_agent`, leaving its CLI config home and login intact; DSH uses an isolated `DSH_HOME` under `<dataDir>/dsh/home` by default, or the host `~/.dsh` and `~/.agents` when setup's shared mode is selected. Its OpenViking SuperAgent-generated `--patch` overlay loads only the skill roots checked in setup; isolated mode does not read your host DSH credentials, while shared mode deliberately uses the same settings and credentials as host DSH. Should a plugin still load, the instance environment keeps it from writing or recalling, with its state in `<dataDir>/openviking/`. All of this applies only to processes OpenViking SuperAgent starts; Codex, Claude Code, Pi, DSH, OpenCode, Antigravity, Copilot, Droid, and Qoder you run yourself keep their behavior.
