---
description: "Install OpenViking for Kilo Code and check automatic recall, session capture and project memory."
---

# Kilo Code

The plugin adds your profile and relevant OpenViking context to Kilo's model requests. It records new turns when Kilo goes idle. You can also call the OpenViking MCP tools explicitly.

Tested on Linux with Kilo CLI 7.10.0 and local test endpoints. The VS Code extension, macOS and Windows have not been verified. Check the [host contract](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/kilo/DESIGN.md) before using a different version of the experimental hooks.

## Install

Use Node.js 18+ (22+ on Windows) on Kilo's `PATH`. From a checkout containing the integration, run the following command and follow the connection prompts.

```bash
node examples/memory-plugin-shared/installer/install.mjs --source dev --harness kilo
```

Once the integration is available in a [published installer](overview.md#install-the-plugins), select **Kilo Code** there. Restart Kilo after installation.

The installer places a loader in `~/.config/kilo/plugin/openviking.js` and skills in `~/.config/kilo/skills/`. If set, `XDG_CONFIG_HOME` replaces `~/.config`. The runtime lives under `~/.openviking/agent-integrations/kilo/`. The installer leaves `kilo.json` and `kilo.jsonc` alone.

## Check a session

1. Run `kilo mcp list` to check the `openviking` server. A server you already configured under that name takes precedence.
2. Ask Kilo a question in a Git repository. Before closing the session, use its ID in `ov session get-session-context kilo-<session-id>` to look for the question and answer in the active messages.
3. For installation and connection diagnostics, run `node ~/.openviking/agent-integrations/kilo/scripts/ov-memory-doctor.mjs`.

The plugin uses Kilo's project directory to derive the [workspace peer](plugin-development.md). With actor-scoped recall, it passes the same peer to its MCP proxy. Settings under `plugin.kilo` in `~/.openviking/ovcli.conf` override shared plugin settings. Set `mcpEnabled` to `false` there to use automatic recall and capture without registering the bundled MCP server.

Kilo keeps recalled context in user message metadata so it can resume a session. Review session data before sharing it. Capture excludes this metadata, reasoning and compaction summaries. The plugin commits captured turns before compaction and on session deletion or normal shutdown. Force-quitting Kilo can interrupt the last turn.

## Remove

Run the installer with `--uninstall --harness kilo` and restart Kilo. It preserves edited skills and loaders. If you customized a loader, remove its reference to the uninstalled runtime yourself.
