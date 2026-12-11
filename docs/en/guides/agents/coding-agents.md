---
description: Install, verify, and troubleshoot the shared OpenViking plugin across 12 supported coding agents including Claude Code, Codex, Cursor, TRAE, OpenCode, and DSH.
---

# Coding Agents

All 12 coding agents below run the same shared OpenViking plugin flow: automatic session-start context (user profile, memory index, and skill catalog), per-prompt recall, per-turn capture, server-managed commits, offline retry queue, a `viking://` URI guard, the server's MCP tools, and 5 skills (`openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`, `ov-memory-doctor`).

Source: [`examples/agent-hook-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin) (plus dedicated in-process bundles for [OpenCode](https://github.com/volcengine/OpenViking/tree/main/examples/opencode-plugin) and [DSH](https://github.com/volcengine/OpenViking/tree/main/examples/dsh-memory-plugin)). For full shared behavior and event tables, see [Plugin Architecture & Development](./plugin-development.md#capability-baseline).

| Host | Prefix | Config Key | Debug Log (`OPENVIKING_DEBUG=1`) |
|---|---|---|---|
| [Claude Code](#claude-code) | `cc-` | `plugin.claude_code` | `~/.openviking/logs/cc-hooks.log` |
| [Codex / TraeCode CLI 2.0](#codex) | `cx-` | `plugin.codex` | `~/.openviking/logs/codex-hooks.log` |
| [Cursor](#cursor) | `cu-` | `plugin.cursor` | `~/.openviking/logs/cursor-hooks.log` |
| [TRAE / TRAE CN](#trae) | `tr-` / `trcn-` | `plugin.trae` | `~/.openviking/logs/trae-hooks.log` / `trae-cn-hooks.log` |
| [OpenCode](#opencode) | `oc-` | `plugin.opencode` | `~/.config/opencode/openviking/openviking-memory.log` |
| [DeepSeek Harness](#dsh) | `dsh-` | `plugin.dsh` | DSH runtime log / doctor |
| [CodeBuddy Code](#codebuddy) | `cb-` | `plugin.codebuddy` | `~/.openviking/logs/codebuddy-hooks.log` |
| [Qoder CLI](#qoder) | `qd-` | `plugin.qoder` | `~/.openviking/logs/qoder-hooks.log` |
| [GitHub Copilot](#copilot) | `cp-` | `plugin.copilot` | `~/.openviking/logs/copilot-hooks.log` |
| [ZCode](#zcode) | `zc-` | `plugin.zcode` | `~/.openviking/logs/zcode-hooks.log` |
| [Kimi Code](#kimicode) | `kc-` | `plugin.kimicode` | `~/.openviking/logs/kimicode-hooks.log` |
| [Antigravity](#antigravity) | `ag-` | `plugin.antigravity` | `~/.openviking/logs/antigravity-hooks.log` |

## Install {#install}

**Prerequisites:** macOS, Linux, or Windows (Beta); Node.js 18+ on macOS/Linux (22+ on Windows and for Codex); and a running OpenViking server (managed or self-hosted).

Run the unified installer and select one or more agents; re-running it is safe and idempotent:

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

:::

If `~/.openviking/ovcli.conf` already holds a saved connection, you can install non-interactively:

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --yes --harness <name>
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --harness <name>
```

:::

### Windows (Beta) Notes

The Windows installer takes the same flags, configures the same agents, and runs in built-in Windows PowerShell without WSL, Git for Windows, or administrator rights. Key differences:

- **Home directory shorthand (`~`)**: `~` on these pages means `%USERPROFILE%` (connection config is `%USERPROFILE%\.openviking\ovcli.conf`). In PowerShell commands, write `$HOME` where a page shows `~` (for example, `node $HOME/.config/opencode/plugins/openviking/scripts/ov-memory-doctor.mjs`).
- **Node.js 22+**: If missing or older than 22, the interactive installer offers to install current LTS per-user under `%LOCALAPPDATA%\OpenViking\node`. With `--yes` or without a terminal, add `--install-node`. Close and reopen terminals and editors before restarting your agents so they can find `node`.
- **Passing options**: Plain `irm ... | iex` takes no CLI flags—use the `& ([scriptblock]::Create(...))` form above or set environment variables first (`OPENVIKING_YES=1`, `OPENVIKING_HARNESS`, `OPENVIKING_URL`, `OPENVIKING_API_KEY`, `OPENVIKING_LANG`, `OPENVIKING_INSTALL_NODE=1`).
- **Permissions, locks & Arm64**: Windows has no `0600` mode (written files keep user-profile permissions excluding other users). If an open agent locks plugin files, quit it and re-run the installer. On Windows on Arm, the `ov` CLI is skipped (no Arm64 build yet); the agents work without it.

### Choose Connection Credentials

When prompted by the installer:

- **OpenViking Managed Service**:
  - **Volcengine**: enter your service API key (the installer fills in the URL).
  - **BytePlus**: enter your API key; see [Cloud Providers](../../operate/deployment/cloud-providers.md) (older installers use **Custom URL**).
- **Self-hosted / local**: connects to `http://127.0.0.1:1933`.
- **Custom URL** (or **Custom URL / keep current**): enter your remote self-hosted server URL and API key.

Hooks and the MCP proxy both read `~/.openviking/ovcli.conf`. `OPENVIKING_URL` and `OPENVIKING_API_KEY` override the file unless `OPENVIKING_CREDENTIAL_SOURCE=cli` is set. Per-host behavior settings live under `plugin.<host>` in `ovcli.conf` (see [Client Configuration](../../reference/config/client.md)).

### Workspace Peer

Memories are filed under a peer derived from the repository you work in (see [Client Configuration](../../reference/config/client.md)). To give a directory that is not a repository its own memory, create `.openviking/config.json` in it containing `{"version": 1, "peer": {"id": "my-project"}}`.

## Onboarding, Verification, and Maintenance

1. **Restart** your agent or IDE completely after installation, then start a new session.
2. **Run onboarding**: ask the agent to follow `https://docs.openviking.ai/agents/en/onboarding.md`. It verifies connectivity and walks through first use (see [Agent Onboarding](../../getting-started/agent-onboarding.md)).
3. **Verify**: confirm the `openviking` MCP server is connected, run the `ov-memory-doctor` skill (or the host's `ov-memory-doctor.mjs`), tell the agent a preference, end the session, and ask about it in a new session once extraction finishes.
4. **Upgrade**: re-run the install command (Claude Code 2.1.224+ and Codex also support marketplace updates).
5. **Uninstall**: removes OpenViking-managed hooks, MCP entries, skills, and runtime files without touching other settings or stored server data:

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness <name>
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness <name>
```

:::

`--uninstall` supports `cursor`, `trae`, `trae-cn`, `codebuddy`, `qoder`, `copilot`, `zcode`, `kimicode`, and `antigravity`. For Claude Code, Codex, TraeCode CLI 2.0, OpenCode, and DSH, uninstall via the host's plugin command listed below.

### Common Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| MCP connects to `127.0.0.1` or returns 401/403 | Check `url` and active User/Admin `api_key` in `~/.openviking/ovcli.conf`, then restart the client. See [Authentication](../../operate/security/authentication.md). |
| Hooks and MCP target different servers | Stale `OPENVIKING_*` env vars override `ovcli.conf`. Unset them or set `OPENVIKING_CREDENTIAL_SOURCE=cli`. |
| Last turns of a session are not extracted | On hosts without a working `SessionEnd` hook, enable `memory.session_auto_commit.enabled` on the server (enabled by default on Volcengine Managed Service). |
| Need detailed hook traces | Launch the agent with `OPENVIKING_DEBUG=1` and inspect the host's log file from the summary table above. |

## Host Differences and Troubleshooting

Only behavior that differs from the shared baseline is listed per host. Deep contract and transcript details live in `examples/agent-hook-plugin/hosts/<host>/DESIGN.md`.

### Claude Code {#claude-code}

- **Install & updates**: Requires Claude Code >= 2.0. On 2.1.224+, the installer registers the docs-hosted marketplace with auto-update enabled; older versions use a local directory marketplace (re-run the installer to update). Manual install:
  ```bash
  claude plugin marketplace add https://raw.githubusercontent.com/volcengine/OpenViking/main/.claude-plugin/marketplace.json
  claude plugin install openviking-memory@openviking
  ```
- **Verify**: `/plugins` (confirm `openviking-memory` and connected `openviking` MCP), `/mcp`, and `/openviking-memory:ov`.
- **Host specifics**: Supports all lifecycle events, subagent capture (`cc-<id>__subagent-<agent_id>`), and a statusline indicator ([STATUSLINE.md](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/claude-code/STATUSLINE.md)). The `viking://` guard runs even when the plugin switch is off; `skillExperience` (`PostToolUse:Read`) is off by default.
- **Source cards**: On Claude Code >= 2.1.286 with plugin hooks modules enabled, each answer shows a collapsed one-line source summary (`OV · … [Expand]`). Toggle all cards with `/openviking-usage expand` or `/openviking-usage collapse`.
- **Seal secrets**: Requires OpenViking server >= 0.5.7 and the same hooks-module requirement as source cards. Set `sealSecrets` (`OPENVIKING_SEAL_SECRETS`, default `false`) to replace known secrets with <code v-pre>{{ov_privacy:…}}</code> in prompts, tool results, and attached files/reminders while restoring real values for tool execution; set `enrollToolSecrets` (`OPENVIKING_ENROLL_TOOL_SECRETS`, default `false`) to also enroll new secrets from tool results. Fails closed if the server cannot seal/resolve. Does not cover system prompts, slash-command arguments, skill bodies, or prior history.
- **Troubleshooting**:
  - *Plugin never activates*: verify `ovcli.conf` / `ov.conf` exists or set `OPENVIKING_MEMORY_ENABLED=1` with `OPENVIKING_URL` and `OPENVIKING_API_KEY`.
  - *Windows: once per session Claude Code says Git Bash wasn't found and a hook ran in PowerShell*: Git for Windows is not installed, so Claude Code ran hooks in PowerShell. Nothing to fix—OpenViking hooks ran correctly; install [Git for Windows](https://gitforwindows.org/) to silence the notice.

### Codex {#codex}

Covers both **Codex** and **TraeCode CLI 2.0** (`trae-cli`, select **TraeCode CLI 2.0** or pass `--harness trae-cli`).

- **Install & hook trust**: Requires Node.js >= 22, Codex >= 0.130.0, and `[features]` `plugin_hooks = true` in `~/.codex/config.toml`. Codex installs from a release git repository with remote update support; on Windows without Git, it installs from the downloaded bundle instead (re-run the installer to update). Manual install:
  ```bash
  codex plugin marketplace add volcengine/OpenViking
  codex plugin add openviking-memory@openviking
  ```
  Update with `codex plugin marketplace upgrade openviking`. On first launch (and after upgrades that move hook definitions), Codex displays **Hooks need review**—select **Trust all and continue** (or enable in `/hooks`) and confirm `openviking-memory` is enabled in `/plugins`. MCP tools work without hook trust, but automatic recall and capture require trusted hooks.
- **Host specifics**: `SessionEnd` requires Codex >= 0.145 and fires only on graceful exit (`/quit`, `/exit`, double `Ctrl-C`, EOF, `codex exec` completion). No subagent capture and no `viking://` guard (Responses API backends such as Volcengine Ark reject `PreToolUse` notices between tool calls and outputs with HTTP 400). Uses a local recall compressor when `recallCompress` is `auto`.
- **Source summaries**: Controlled by `usageOutput` (`OPENVIKING_USAGE_OUTPUT`, default `auto`: `terminal` vs `desktop`) and `usageView` (`OPENVIKING_USAGE_VIEW`, default `summary`: `expanded` or `off`).
- **Verify & troubleshooting**: For TraeCode CLI 2.0, confirm with `trae-cli plugin list` and `/hooks`. If hooks do not fire after an upgrade, re-trust them in `/hooks`.

### Cursor {#cursor}

- **What gets installed**: Lifecycle hooks (`scripts/hook.mjs`), URI guard (`scripts/uri-guard.mjs`), `openviking` MCP server, an always-on Rule, and the 5 skills. Verify in **Cursor Settings → Hooks** and **Tools & MCPs**.
- **Host specifics**: `sessionEnd` fires only on window close after Cursor stops executing hooks—rely on server `memory.session_auto_commit.enabled`. Tool results are captured via `postToolUse`, `postToolUseFailure`, and `afterMCPExecution`. `viking://` guard checks `beforeReadFile` only (no shell check). `preToolUse` auto-fills `session` for `MCP:session_history`. No subagent capture.
- **Troubleshooting**:
  - *Recall runs in logs but does not reach answers*: upgrade Cursor so `beforeSubmitPrompt.additional_context` is supported.
  - *Duplicate hook invocations*: remove legacy Claude Code OpenViking plugin IDs imported by Cursor, then restart.
  - *Every hook is denied on Windows*: Cursor ran hooks through Git Bash, where they fail. In the editor, set the default terminal profile to PowerShell; launch `cursor-agent` from PowerShell rather than Git Bash.

### TRAE {#trae}

Covers **TRAE** (`~/.trae/skills`, prefix `tr-`), **TRAE CN** (`~/.trae-cn/skills`, prefix `trcn-`), and **TraeCode CLI 2.0** (installs the Codex plugin; see [Codex](#codex)).

- **Host specifics**: TRAE and TRAE CN need no hook approval, have no `SessionEnd` or `PreCompact` event (rely on server idle commit), and write separate sessions (`tr-` vs `trcn-`). `PostCompact` adds a `session_history` note naming the session ID. Capture reads the `Stop` payload rather than a transcript. `PreToolUse` denies `Read|Glob|Grep` on `viking://` and attaches a notice to `Bash|RunCommand`. Edited or unmanaged skill directories are preserved on upgrade/uninstall. Installing both TRAE and TraeCode CLI 2.0 causes `trae-cli` to list shared `~/.trae/skills` entries twice. No subagent capture.
- **Uninstall**: Use `--harness trae` or `--harness trae-cn`. For TraeCode CLI 2.0, run `trae-cli plugin uninstall openviking-memory@openviking` (`--harness trae-cli --uninstall` cleans up legacy 1.0 copies).
- **Troubleshooting**: Duplicate capture usually comes from leftover `trae-auto-recall.mjs` / `trae-auto-capture.mjs` hooks—re-run the installer to clean up OpenViking-managed legacy entries.

### OpenCode {#opencode}

- **Install**: Requires OpenCode >= 2.0.15 and Node.js 18+ (22+ on Windows; OpenCode 1.x users must pin `@openviking/opencode-plugin@2026.11.26`). The installer copies a local plugin into `~/.config/opencode/plugins/` and adds `openviking` to `~/.config/opencode/opencode.json`. For npm installation, merge `"@openviking/opencode-plugin"` into the `plugin` array in `~/.config/opencode/opencode.json` (do not overwrite existing config). Source installs require running `node examples/memory-plugin-shared/sync.mjs` before copying.
- **Verify**: Confirm `openviking_*` tools appear; run `node ~/.config/opencode/plugins/openviking/scripts/ov-memory-doctor.mjs` if needed.
- **Host specifics**: Session-start context is delivered with the first prompt. Per-prompt recall is cached in user message metadata to keep prompt caching stable across tool steps. `viking://` guard denies `read`, `glob`, and `grep`. MCP tools are exposed as `openviking_*` with `codemode: false`. Subagents capture to `oc-<parent>__subagent-<child>` (`skipSubagentSessions` disables). Captures at `execution.ended` from in-memory messages (no transcript file) and commits before compaction and at `session.deleted`. Bundled skills register via `skill.transform` only while the OpenViking MCP server is enabled.

### DeepSeek Harness {#dsh}

Covers **DeepSeek Harness CLI** (`dsh` >= 0.1.7-rc.2 with [pnpm](https://pnpm.io/installation) on `PATH`—run `npm install -g pnpm` if missing; <= 0.1.5 stays on unmaintained `@openviking/dsh-memory-plugin@0`) and **DeepSeek Harness Desktop** (macOS/Windows).

- **CLI install**: The installer targets the `web` profile (override with `--dsh-profile <name>`). Manual commands: `dsh plugin --profile web add @openviking/dsh-memory-plugin`, verify `openviking-memory-runtime` via `dsh --profile web --dump-config`, remove with `rm`. Doctor: `node ~/.dsh/profiles/web/node_modules/@openviking/dsh-memory-plugin/scripts/ov-memory-doctor.mjs`.
- **Desktop install**: Uses the dedicated `desktop` profile (`~/.dsh/profiles/desktop`). Launch Desktop once so it creates its profile, quit it completely (`⌘Q` on macOS, or from its tray icon on Windows—closing the window only hides it), then run the installer selecting **DeepSeek Harness Desktop** (`--harness dsh-desktop`); or install `@openviking/dsh-memory-plugin` in Desktop under **Plugins → Add plugin**. On macOS, without Node.js 18+ or if Desktop's `dsh` command cannot be found, the installer prints manual steps instead. Verify under `dsh.profile.bundles` in `~/.dsh/profiles/desktop/package.json` (`--dump-config` does not work for `desktop`). Put settings in `~/.openviking/ovcli.conf` (`plugin.dsh`) because Desktop recovery moves `cordis.patch.yml` aside; Desktop reads login-shell (macOS) or user (Windows) env vars only at app start.
- **Host specifics**: In-process Cordis plugin: recall at `agent/pre-step`, capture at `session/event`, commit at `compaction/start` and `session/dispose` (3s budget). Captures tool results by default (`captureToolResults: true`), captures subagents (`skipSubagentSessions` disables), and exposes `mcp__openviking__*` tools (`mcpEnabled: false` disables both tools and skills). In `cordis.patch.yml`, `ovcli.conf`/env override behavior keys, while credentials named in the patch override all other sources. Supports client-side recall compression using DSH's configured model (`recallCompressModel`, `recallCompressThinking`):

```json
{
  "plugin": {
    "dsh": {
      "recallCompress": "client",
      "recallCompressTimeoutMs": 10000
    }
  }
}
```

### CodeBuddy Code {#codebuddy}

- **Install & verify**: Requires `codebuddy` on `PATH`. Installs a local marketplace `openviking` at `~/.openviking/agent-integrations/codebuddy/marketplace/openviking-memory/`. Start a new session or run `/reload-plugins`, then confirm `openviking-memory@openviking` via `codebuddy plugin list`.
- **Host specifics**: `SessionEnd` fires **only in the interactive TUI** (headless `-p` / `stream-json` sessions capture at `Stop` without a session-end commit). `UserPromptSubmit` supports headless `-p` starting in CodeBuddy Code 2.185.0 (TUI-only before that). Continuation turns skip recall. Session-start context dropped by compaction or `--resume` is re-injected on the next `UserPromptSubmit`. `PreToolUse` guards `Read|Write|Edit|Glob|Grep` only (no shell check). No subagent capture. Internals: [`hosts/codebuddy/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/codebuddy/DESIGN.md).
- **Troubleshooting**: If headless runs have no recall, upgrade to CodeBuddy Code >= 2.185.0 or use the TUI.

### Qoder CLI {#qoder}

- **Install & verify**: Installs a local marketplace for every build on `PATH`: `qodercli` (`~/.qoder` / `QODER_CONFIG_DIR`) and CN build `qoderclicn` (`~/.qoder-cn` / `QODERCN_CONFIG_DIR`), replacing any older GitHub Claude Code `openviking` marketplace so sessions are not double-captured. On Windows, use Qoder CLI >= 1.1.88 so hooks run without Git Bash. Verify with `qodercli plugins list` (avoid `qoder`, which can launch the IDE).
- **Host specifics**: `UserPromptSubmit` and `SessionEnd` fire in both TUI and `-p` runs. Qoder loads MCP tools lazily via `mcp_call` (headless `-p` requires a permission rule or permissive mode for MCP tools). `PreToolUse` guards `Read|Write|Edit|Glob|Grep|Bash` and fills `session` for `session_history` calls through `mcp_call`. Transcript separates injected attachments from conversation records. No subagent capture. Internals: [`hosts/qoder/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/qoder/DESIGN.md).

### GitHub Copilot {#copilot}

- **Install & verify**: Verified with Copilot CLI 1.0.119 on Linux. Writes `$COPILOT_HOME` (default `~/.copilot`): `hooks/openviking-copilot.json` (loaded without trust prompt), `mcp-config.json` (tools appear as `openviking-<tool>`), and `skills/`, backed by `~/.openviking/agent-integrations/copilot/`. Verify with `node ~/.openviking/agent-integrations/copilot/scripts/ov-memory-doctor.mjs`.
- **Host specifics**: `agentStop` captures without committing; `preCompact` and `sessionEnd` capture and commit in a detached worker (`sessionEnd` fires on `/exit`, headless `-p` completion, and after every prompt under `--acp`; reads `$COPILOT_HOME/session-state/<id>/events.jsonl`). On `--resume`/`--continue`, session-start context is re-sent. Model must pass `session` to `session_history`. `preToolUse` guards `view|create|edit|grep|glob|bash|powershell`—**Copilot fails closed on hook crashes**, denying all seven tools if the hook script fails. No subagent recall or capture. Internals: [`hosts/copilot/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/copilot/DESIGN.md).
- **Troubleshooting**:
  - *All seven file/shell tools denied*: run doctor and re-run the installer to repair the runtime.
  - *Installer refuses to edit `mcp-config.json`*: remove JSONC comments (installer edits plain JSON only).
  - *Duplicate hooks or skills*: remove extra OpenViking files in `$COPILOT_HOME/hooks/` or duplicate copies under `~/.agents/skills`. If `COPILOT_HOME` is custom, run the installer with the same value.

### ZCode {#zcode}

- **Install & verify**: Merges `hooks.enabled: true`, `hooks.events`, and `mcp.servers.openviking` into `~/.zcode/cli/config.json`, installs skills into `~/.zcode/skills/` (preserving edited/unmanaged directories), and stores runtime files under `~/.openviking/agent-integrations/zcode/`. Verify with `node ~/.openviking/agent-integrations/zcode/scripts/ov-memory-doctor.mjs`.
- **Host specifics**: No session-end or compaction hook—relies on server auto-commit. `PreToolUse` guards `Read|Glob|Grep` only (ZCode rejects hook outputs with unknown fields). Session-start context is capped at 20,000 bytes (ZCode drops output > 32 KB). Capture reads `~/.zcode/cli/rollout/model-io-<id>.jsonl` (first capture uploads the full existing rollout; falls back to hook payloads if missing). No subagent capture.
- **Troubleshooting**: If MCP tools do not appear, check `mcp.servers.openviking` in `~/.zcode/cli/config.json`; if turns capture twice, uninstall and reinstall to remove stale hook entries.

### Kimi Code {#kimicode}

- **Install & verify**: Installs a native managed plugin under `$KIMI_CODE_HOME/plugins/managed/openviking-memory/` (default `~/.kimi-code`) and updates only its entry in `plugins/installed.json` (leaves `config.toml` and `mcp.json` untouched; preserves disabled state on upgrade). Verify `installed.json` and run `ov-memory-doctor` in a new session.
- **Host specifics**: Only `UserPromptSubmit` output reaches the model, so session-start context is injected as plain text on the first prompt. Model passes `session` to `session_history`. Cancelled turns fire `Interrupt`, which captures and commits synchronously within a 2-second budget. Session start replays at most 2 offline-queue entries. `PreToolUse` guards `Read|Glob|Grep` only. Capture reads `wire.jsonl`. No subagent capture. Internals: [`hosts/kimicode/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/kimicode/DESIGN.md).
- **Troubleshooting**: If recall does not run, confirm `openviking-memory` is enabled in Kimi Code and start a new session.

### Antigravity {#antigravity}

- **Install & verify**: One plugin directory at `~/.gemini/config/plugins/openviking-memory/` serves both the Antigravity desktop app and the `agy` CLI (`hooks.json` uses Antigravity's native format; `mcp_config.json` is skipped if `~/.gemini/config/mcp_config.json` already defines an OpenViking server; skills are also invocable as `/<name>`). Verify with `node ~/.openviking/agent-integrations/antigravity/scripts/ov-memory-doctor.mjs` and confirm `loaded 1 named hooks` in `~/.gemini/antigravity-cli/log/`.
- **Host specifics**: `PreInvocation` runs before every model call, but the plugin recalls only once per user turn and returns a `systemMessage` step in `injectSteps`. No session-end or compaction hook (relies on server auto-commit; detects compaction from transcript checkpoints and re-injects the profile). `PreToolUse` denies file tools whose `*Path`/`*File`/`*Directory` argument is a `viking://` URI (`run_command` is not checked). `Stop` captures from `transcript_full.jsonl`. No subagent capture.
- **Troubleshooting**:
  - *Installer stops at existing plugin directory*: `~/.gemini/config/plugins/openviking-memory` is unmanaged; move it aside and re-run.
  - *Duplicate OpenViking tools*: re-run the installer so it drops the plugin's duplicate `mcp_config.json`.
  - *Windows installer warns hooks need a newer `agy`*: Node.js is not on `PATH`, so hooks start `node.exe` by full path, which requires `agy` >= 1.5.8 or Antigravity app >= 2.33.0. Update `agy`, or add Node.js to `PATH`, then re-run the installer.
  - *Debug logging*: launch `agy` with `OPENVIKING_DEBUG=1` (desktop app launched from the Dock does not inherit shell env vars).
