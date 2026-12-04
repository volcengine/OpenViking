---
name: install-openviking-memory
description: Install, upgrade, configure, or troubleshoot the OpenViking memory plugin for OpenClaw. Covers plugin-manager installation, setup, requester-scoped MCP tools, conversation access, tenant identity, restart, and verification. Requires an existing OpenViking server.
metadata:
  openclaw:
    requires:
      bins: [node, openclaw]
---

# Install OpenViking memory

Use this skill for installation and configuration. For retrieval or memory use after installation, use `openviking-context-database`. Match the user's language and run the authorized steps yourself. Reuse supplied connection values and explicit preferences; ask only for missing information that prevents setup.

## Prerequisites and inputs

1. Check `node -v` and `openclaw --version`. Require a supported Node.js release (22.22.3+ for OpenClaw 2026.8.1) and OpenClaw 2026.8.1+; follow the host release's more specific Node requirement when applicable.
2. Identify the OpenViking base URL and API key from authorized configuration or the user. Keep keys out of logs, reports, and echoed commands. The plugin does not start a server.
3. Preserve an explicit `peer_role`; otherwise use `sender`. Owner messages follow the same sender rule. `none` opts out of peer attribution. `assistant` keeps agent-scoped recall/capture but tools have no agent peer. Channel sender IDs are separate identities and are not automatically merged.
4. Root-key deployments need `accountId` and `userId`. Do not invent them.
5. Inspect an existing context-engine slot and any `mcp.servers.openviking` entry. The plugin resolver takes over that server name; rename a separate connection if necessary. Replace a different context engine only when authorized.

## Install and configure

Use the plugin manager:

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
openclaw openviking setup --base-url <URL> --api-key <API_KEY> --json
```

`clawhub install openviking` installs a skill, not this plugin. If the plugin manager is unavailable, the backup source installer is:

```bash
npx -y openclaw-openviking-setup-helper@latest --base-url <URL> --api-key <API_KEY>
```

Read the installed [agent installation guide](../../INSTALL-AGENT.md) for source-ref and multi-instance flags. Do not change a different OpenClaw instance accidentally. Prefer supported env/file SecretRef configuration over storing plain keys when the deployment supports it.

Setup writes the plugin config, selects `plugins.slots.contextEngine=openviking`, and grants `plugins.entries.openviking.hooks.allowConversationAccess=true` unless explicitly denied. An explicit denial disables automatic recall; there is no fallback in history assembly.

Parse setup JSON:

| Result | Next step |
| --- | --- |
| `success: true` | Restart and verify. |
| `action: "slot_blocked"` | Preserve the current slot unless replacement is authorized; `--force-slot` performs replacement. |
| `action: "error"` | Report the actual error and repair its cause. |
| `health.ok: false` | Check reachability; `--allow-offline` saves config but does not establish a working connection. |
| `keyProbe.keyType: "root_key"` | Supply the known `--account-id` and `--user-id`. |

Then run:

```bash
openclaw gateway restart
openclaw openviking status --json
```

Require `configured=true`, `slotActive=true`, and `health.ok=true` before reporting a healthy connection. These fields do not prove end-to-end recall or MCP tool access.

## Functional verification

Use a supported backend and a real channel sender. Check automatic `<openviking-context>` injection, sender-attributed captured user messages, and an actual `openviking__search` call. MCP tools are unavailable without a requester and on CLI backends. Check `bundle-mcp` / `group:plugins`, exact tool allow/deny rules, and sandbox policy if tools are missing.

For an explicit remember request, use `openviking__remember` with the server's schema, currently `messages: [{role: "user", content: "..."}]`. Its success means background extraction was submitted; do not promise a new memory has already been created. To check original conversation detail, use `openviking__session_history` with the explicit OpenViking session ID from context.

Normal extraction follows server session policy; idle commits require `memory.session_auto_commit.enabled`. End and compaction still trigger commits. Capture is at least once and a lost acknowledgement can duplicate messages.

## Upgrade and recovery

Read [the migration reference](../../docs/openviking-plugin-reference.md#upgrade-from-the-legacy-plugin). Managed context now runs as native; legacy hand-written tools, recall traces, runtime query overrides, and import slash commands are removed. Use server `openviking__*` tools and current schemas. Plugin tool filters are retired; use host policy. Local file packaging/upload is no longer available.

Use Gateway logs with `OPENVIKING_DEBUG=1` for diagnostics. Do not delete pending writes to hide capture errors. Configuration remains in OpenClaw and its environment, not shared `ovcli.conf` or workspace layers.

To uninstall when requested:

```bash
openclaw plugins uninstall openviking
openclaw config set plugins.slots.contextEngine legacy
openclaw gateway restart
```

Removing the plugin does not delete the user's OpenViking server data.
