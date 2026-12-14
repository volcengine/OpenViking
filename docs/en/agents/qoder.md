---
description: "Give Qoder CLI OpenViking context across projects and sessions. After installation, OpenViking Hooks inject relevant context (memories, resources and sk…"
---

# Qoder CLI

Give Qoder CLI OpenViking context across projects and sessions. After installation, OpenViking Hooks inject relevant context (memories, resources and skills) at session start and before each request, then capture new conversation turns after the response. MCP is available for explicit memory search, reading, and management.

## Install

Prerequisites: Node.js 18+ (22+ on Windows), and Qoder CLI with `qodercli` on `PATH` (or the CN build `qoderclicn`). On Windows, use Qoder CLI 1.1.88 or later, which runs the plugin's hooks without Git Bash. The installer guides you through the OpenViking connection settings; select **Qoder CLI** when it asks which agents to set up.

For a managed connection, select **OpenViking Managed Service**, then:

- **Volcengine:** enter your service API key. The installer supplies the URL.
- **BytePlus:** enter your API key. See [BytePlus setup](../operate/deployment/cloud-providers.md).

Older installers use **Custom URL** for BytePlus.

Select **Self-hosted / local** for a server on this machine (`http://127.0.0.1:1933`). For a remote self-hosted server, select **Custom URL** and enter its URL. If a connection is already saved, this option is named **Custom URL / keep current**.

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

Start a new `qodercli` session after installation.

Once installed, start a new Qoder session and ask it to follow https://docs.openviking.ai/agents/en/onboarding.md. It checks the connection and walks you through the first use; see [One-click setup](../getting-started/agent-onboarding.md).

If you installed the Claude Code plugin into Qoder from the OpenViking GitHub marketplace, the installer replaces that `openviking` marketplace, so the two plugins never capture the same session twice.

## What gets installed

The installer assembles a self-contained plugin under `~/.openviking/agent-integrations/qoder/marketplace/openviking-memory/`, registers it as a local marketplace named `openviking`, and installs it with `qodercli plugins install`. The plugin contains lifecycle hooks, the OpenViking MCP server as a stdio proxy (tools such as `search`, `read`, `remember`, `add_skill`), and the `openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`, and `ov-memory-doctor` skills, listed under the plugin's name, for example `openviking-memory:openviking-skills`.

Every Qoder CLI build on `PATH` gets the plugin: `qodercli` in `~/.qoder` (`QODER_CONFIG_DIR`), and the CN build `qoderclicn` in `~/.qoder-cn` (`QODERCN_CONFIG_DIR`). Uninstall removes it from both.

Hooks and MCP read the same credentials from `~/.openviking/ovcli.conf`. `OPENVIKING_URL` and `OPENVIKING_API_KEY` override that file, and per-plugin settings live under `plugin.qoder` (see [Plugin Settings](../reference/config/client.md#plugin-settings)). Sessions are stored in OpenViking as `qd-<session id>`.

## Verify

1. Run `qodercli plugins list` and confirm that `openviking-memory@openviking` is enabled.
2. Start a new session and confirm that the `openviking` MCP server is connected.
3. Tell Qoder a test preference and end the session normally. After memory extraction completes, start a new session in the same workspace and ask about it.

## Host-specific behaviour

Qoder registers `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop`, `PreCompact`, and `SessionEnd`. Capture, commits, recall, the offline queue, and everything else shared are described in the [Capability Reference](plugin-development.md).

- `UserPromptSubmit` and `SessionEnd` fire in the TUI and in headless `-p` runs alike. Every `-p` run also ends an auxiliary session that has no transcript; nothing is captured from it.
- Qoder loads MCP tools lazily: the model reaches them through `mcp_call`, so the URI guard's deny message names the `mcp_call` form. In headless runs with the default permission mode, the MCP tools need a permission rule or a permissive mode.
- The URI guard covers `Read|Write|Edit|Glob|Grep|Bash`: file tools on a `viking://` URI are denied, and a Bash command containing one still runs with a notice. A second `PreToolUse` entry on `mcp_call` fills in the current session for a `session_history` call that leaves it out.
- Qoder records injected context as separate attachment records in its transcript; capture reads only conversation records, so recalled memories are never captured back.
- Use `qodercli` for the plugin commands: `qoder` opens the Qoder IDE for some arguments.
- Subagents are not captured.

The verified host contract and transcript format are recorded in [`hosts/qoder/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/qoder/DESIGN.md).

## Upgrade and uninstall

Re-run the install command to upgrade. To uninstall, run:

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness qoder
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness qoder
```

:::

Uninstall removes the plugin, its local marketplace, the copy Qoder caches, and the runtime files. Other configuration is preserved.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| MCP tools ask for permission in `-p` runs | Add a permission rule for the `openviking` MCP server or use a permissive permission mode. |
| The plugin is not listed | Re-run the installer and check that `qodercli` is on `PATH`, then start a new session. |
| MCP does not connect | Check the URL/API key in `~/.openviking/ovcli.conf`, then start a new session. |
| Detailed diagnostics are needed | Start Qoder with `OPENVIKING_DEBUG=1` and inspect `~/.openviking/logs/qoder-hooks.log`. |

## See also

- [Capability Reference](plugin-development.md)
- [Authentication](../operate/security/authentication.md)
- [Source: examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- [Qoder CLI plugins](https://docs.qoder.com/cli/plugins)
