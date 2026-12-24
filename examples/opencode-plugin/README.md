# OpenViking OpenCode Plugin

A unified OpenCode (2.0.15+) plugin for OpenViking repository retrieval and persistent context. It runs the same capture, recall and commit flow as the other OpenViking plugins, in-process through OpenCode's plugin hooks, and registers OpenViking's standard stdio MCP proxy for model tools. Agents do not need to run `ov` shell commands.

## Installation

### One-line Installer (Recommended)

```bash
curl -fsSL https://openviking.ai/install | bash
```

On Windows (Beta), in PowerShell:

```powershell
irm https://openviking.ai/install.ps1 | iex
```

OpenCode shares the unified installer with the other OpenViking plugins. It asks which harnesses to install and for your OpenViking credentials.

The installer copies the plugin into `~/.config/opencode/plugins/` as a local file plugin, writes the `openviking` MCP server entry into `~/.config/opencode/opencode.json`, and configures `~/.openviking/ovcli.conf`.

### Published Package

To enable it through OpenCode's package plugin mechanism instead:

The published npm package is `@openviking/opencode-plugin`; verify availability with:

```bash
npm view @openviking/opencode-plugin version
```

```json
{
  "plugin": ["@openviking/opencode-plugin"]
}
```

### Source Install

For development or PR testing, copy the package into OpenCode's plugin directory with a top-level wrapper:

```bash
node examples/memory-plugin-shared/sync.mjs
mkdir -p ~/.config/opencode/plugins/openviking
cp examples/opencode-plugin/wrappers/openviking.js ~/.config/opencode/plugins/openviking.js
cp examples/opencode-plugin/index.mjs examples/opencode-plugin/package.json ~/.config/opencode/plugins/openviking/
cp -r examples/opencode-plugin/lib ~/.config/opencode/plugins/openviking/
cp -r examples/opencode-plugin/servers ~/.config/opencode/plugins/openviking/
```

`sync.mjs` generates `lib/shared/`, the shared modules the plugin and its MCP proxy import. That directory is not in git, so run it before copying, and again after every `git pull`.

This creates a stable OpenCode plugin layout:

```text
~/.config/opencode/plugins/
├── openviking.js
└── openviking/
    ├── index.mjs
    ├── host.mjs
    ├── package.json
    ├── lib/
    └── servers/
```

The top-level `openviking.js` is only a wrapper:

```js
export { OpenVikingPlugin, default } from "./openviking/index.mjs"
```

This wrapper is only for source installs with the directory layout shown above. npm package installs load `index.mjs` directly through `package.json`. Use the `.js` wrapper for source installs; OpenCode's local plugin scanner discovers JavaScript/TypeScript plugin files.

## Requirements

- OpenCode 2.0.15+
- OpenViking HTTP server
- Node.js 18+ (22+ on Windows)
- An OpenViking API key if your server requires authentication

OpenCode 2 calls `setup()`. OpenCode 1.x is no longer supported: loaded through `server()` (or the named `OpenVikingPlugin` export), the plugin writes one line saying so to its log and does nothing. OpenCode 2 normalizes the installer's `"plugin"` key to `"plugins"`. On v2, the bundled MCP server uses `codemode: false`, preserving the documented `openviking_*` tool names.

For a self-hosted server, start OpenViking:

```bash
openviking-server --config ~/.openviking/ov.conf
```

> **Requires an OpenViking server with `viking://~` home-alias support.** Recall targets the caller's own context space through `viking://~/memories` and `viking://~/skills`; the uid-less `viking://user/memories` shorthand is rejected by newer servers.

> **Working memory is now opt-in.** Update installed plugins separately from the OV server, then restart the host. Existing explicit settings still take precedence. See the [default-off upgrade guide](../../docs/en/operate/deployment/upgrade.md#working-memory-migration) for native history, re-enabling WM, and old-conversation handoffs.

## What is specific to OpenCode

User guide: [OpenCode](../../docs/en/agents/opencode.md). Shared behaviour (capture and commits, recall, session-start context, offline retries, subagents, compaction) and every setting: [capability reference](../../docs/en/agents/plugin-development.md) and [client configuration](../../docs/en/reference/config/client.md).

- Injects indexed `viking://resources/` repositories into the system prompt (`repoContext`).
- The profile, memory indexes and `<available-skills>` catalog are injected with the first message of each session, and again with the next message after OpenCode compacts the session.
- On OpenCode v2, reads the structured session context at execution boundaries, so tool calls and results are captured too. New messages are captured after every execution (succeeded, failed, or interrupted) and before compaction; the session is committed at compaction and at session deletion.
- Subagent sessions are captured as `oc-<parent>__subagent-<child>`.
- Each plugin instance handles only the sessions of its own location; the capture cursor is kept under `~/.openviking/hook-state/opencode/`, so a reloaded instance does not resend earlier turns.
- Blocks local `read`, `glob` and `grep` calls on `viking://` URIs and points the agent to `openviking_read`, `openviking_glob` or `openviking_search`. A `bash` command that contains a `viking://` URI still runs, with a notice appended to its output.
- When the model calls the bundled server's `openviking_session_history` without a `session`, the plugin fills in the calling session's OpenViking id (`oc-<id>`). In hook-only mode the session-history note tells the model to pass `session="oc-<id>"` explicitly.
- OpenCode v2 has no plugin toast API: non-fatal notices go to `openviking-memory.log`.
- Ships the `openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search` and `ov-memory-doctor` skills, added to OpenCode's skill paths together with the MCP server and left out in hook-only mode.

## Files

```text
examples/opencode-plugin/
├── index.mjs
├── host.mjs
├── package.json
├── README.md
├── INSTALL-ZH.md
├── lib/
│   ├── config.mjs
│   ├── mcp-config.mjs
│   ├── repo-context.mjs
│   ├── v2-plugin.mjs
│   └── utils.mjs
├── servers/
│   └── mcp-proxy.mjs
├── scripts/
│   ├── setup.mjs
│   └── ov-memory-doctor.mjs
├── skills/              # generated by memory-plugin-shared/sync.mjs
├── tests/
└── wrappers/
    └── openviking.js
```

`lib/shared/` (the shared library, including the flow) is generated by `node examples/memory-plugin-shared/sync.mjs` and is not in git.

## Configuration

Settings live in `~/.openviking/ovcli.conf` beside the connection fields, in the shared `plugin` section or in the `plugin.opencode` override. Keys in `plugin` apply to every harness; keys in `plugin.opencode` apply to this one and override them. Resolution order, peers, recall isolation and every shared setting are described in [client configuration](../../docs/en/reference/config/client.md); every knob is declared in [`examples/agent-hook-plugin/lib/config-schema.mjs`](../agent-hook-plugin/lib/config-schema.mjs).

```json
{
  "url": "http://127.0.0.1:1933",
  "api_key": "your-api-key-here",
  "plugin": {
    "opencode": {
      "enabled": true,
      "mcpEnabled": true,
      "timeoutMs": 30000,
      "repoContext": true,
      "repoContextCacheTtlMs": 60000
    }
  }
}
```

Settings specific to this plugin:

| Key | Meaning |
|---|---|
| `mcpEnabled` | Register the bundled `openviking` MCP server (default `true`). See hook-only mode below. |
| `repoContext` | Inject indexed `viking://resources/` repositories into the system prompt. |
| `repoContextCacheTtlMs` | How long the repository list is cached. |
| `dataDir` | Directory for runtime files (default `~/.config/opencode/openviking/`). |

`OPENVIKING_CLI_CONFIG_FILE` points the plugin at an `ovcli.conf` somewhere other than `~/.openviking/ovcli.conf`.

### Hook-only mode

When OpenViking is already exposed through another MCP server, retain the lifecycle hooks while skipping this plugin's bundled MCP registration:

```json
{
  "plugin": {
    "opencode": { "mcpEnabled": false }
  }
}
```

This leaves repository context, automatic recall, message capture, and lifecycle commits enabled. It does not add or overwrite OpenCode's `mcp.openviking` entry.

## MCP Tools

OpenCode sees the OpenViking MCP server as `openviking`, so tool names are namespaced with `openviking_` (`openviking_search`, `openviking_read`, `openviking_grep`, `openviking_add_resource`, ...). The proxy forwards the server's real `tools/list` response; the plugin does not maintain a separate native tool list.

`openviking_add_resource` accepts a remote `http(s)` URL, a local file path (uploaded through `/api/v1/resources/temp_upload`) or a `file://` URL. Relative paths are resolved against the current OpenCode project directory. Local directories are not uploaded; passing one returns an error.

## Runtime Files

The plugin writes runtime files to `~/.config/opencode/openviking/` by default:

- `openviking-memory.log`
- `openviking-session-state.json`

Set `dataDir` in `plugin.opencode` to override this directory.

## Diagnostics

`scripts/ov-memory-doctor.mjs` checks the plugin install, the client configuration, and the server connection, and lists a fix for every problem it finds. For the installer's file plugin:

```bash
node ~/.config/opencode/plugins/openviking/scripts/ov-memory-doctor.mjs
```

Options: `--json`, `--offline`, `--timeout <ms>`, `--no-color`. The `ov-memory-doctor` skill runs the same script from inside a session.

| Issue | What to check |
|-------|---------------|
| Plugin does not load | For package installs, confirm `~/.config/opencode/opencode.json` contains `@openviking/opencode-plugin`; for source installs, confirm `~/.config/opencode/plugins/openviking.js` exists |
| Log says OpenCode 1.x is no longer supported | Upgrade to OpenCode 2 |
| Load fails with a missing `lib/shared/*.mjs` module | The source copy was made without running `sync.mjs` first. Run `node examples/memory-plugin-shared/sync.mjs` from the repository root and copy `lib/` again |
| MCP tools call the wrong server | Check `~/.openviking/ovcli.conf`, or set `OPENVIKING_*` env vars / `OPENVIKING_CLI_CONFIG_FILE` to the intended config path |

## Automated npm releases

Changes merged into upstream `main` under `examples/opencode-plugin/` trigger `.github/workflows/plugin-npm-release.yml`. Releases use the same calendar version convention as the OpenClaw plugin: `YYYY.M.D`, then `YYYY.M.D-N` for subsequent releases on that date (Asia/Shanghai). No manual source version bump is required. The workflow changes the version only in the package being published; it does not commit generated version changes back to the repository.

Releases are serialized. A queued run checks out current `main`, so several quick merges may be included in one package. The npm manifest records `openvikingSourceCommit`; rerunning a successfully published commit skips publication. Registry failures stop the workflow instead of treating an unavailable registry as an unused version. Only upstream `main` can publish the official npm `latest` tag. Manual dispatch on `main` retries a failed release using the existing npm credentials or Trusted Publishing configuration.
