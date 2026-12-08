# OpenClaw

> **Recommended: connect through [OpenViking Gateway](../guides/15-gateway.md).** Turn the plugin below off, point the model base URL at the gateway, and use a gateway key instead of the provider key. The gateway then recalls context for each new user message and saves the conversation. The [upstream](../gateway/07-upstreams.md#upstreams) needs its own provider API key, so a subscription login cannot be used. Settings are in [Connect clients](../gateway/03-connect-clients.md#openclaw-and-hermes), with [Get started with OpenViking Gateway](../gateway/02-quickstart.md) for a first key; [Gateway or plugin?](../guides/15-gateway.md#gateway-or-plugin) covers which fits better. The official page is [openviking.ai/gateway](https://openviking.ai/gateway).

Add persistent context to [OpenClaw](https://github.com/openclaw/openclaw). After installation, OpenClaw automatically saves useful context from conversations and recalls relevant context before every reply.

Source: [examples/openclaw-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin)

## Prerequisites

| Component | Required Version |
| --- | --- |
| Node.js | >= 22 |
| OpenClaw | >= 2026.8.1 |

The plugin connects to a running OpenViking server — see the [Deployment Guide](../guides/03-deployment.md) if you need one.

<details>
<summary><b>Upgrading from the legacy <code>memory-openviking</code> plugin?</b></summary>

The old plugin is not compatible. Run the cleanup script first:

```bash
curl -fsSL https://raw.githubusercontent.com/volcengine/OpenViking/main/examples/openclaw-plugin/upgrade_scripts/cleanup-memory-openviking.sh -o cleanup-memory-openviking.sh
bash cleanup-memory-openviking.sh
```

</details>

## Install

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
openclaw openviking setup --base-url https://openviking.example.com --api-key sk-xxx --json
openclaw gateway restart
```

The `setup` wizard writes configuration and activates the plugin. After install, start a conversation — OpenClaw will begin capturing and recalling context automatically.

<details>
<summary><b>Alternative: install via <code>ov-install</code></b></summary>

If ClawHub is unavailable:

```bash
npm install -g openclaw-openviking-setup-helper
ov-install --base-url https://openviking.example.com
```

Key parameters:

| Parameter | Meaning |
| --- | --- |
| `--workdir PATH` | OpenClaw data directory (default `~/.openclaw`) |
| `--plugin-version=VER` | Plugin version: npm version, dist-tag, or Git ref |
| `--base-url URL` | OpenViking server URL |
| `--api-key KEY` | OpenViking API key |
| `--peer-role ROLE` | Context scope: `none`, `assistant`, or `sender` |
| `--uninstall` | Uninstall the plugin |

Full parameter list in the [install guide](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/INSTALL.md).

</details>

## Choose the context scope

`peer_role` selects whose context is associated with a conversation. Peers organize context within one authenticated OpenViking user; they are not an authorization boundary between users.

| Value | Context layout | Behavior |
| --- | --- | --- |
| `sender` (default) | `viking://user/<user_id>/peers/<sender_id>/memories/...` | User messages carry their sender's peer; assistant and tool messages carry none. Recall and tools use the current sender. |
| `assistant` | `viking://user/<user_id>/peers/<assistant_id>/memories/...` | Assistant messages and automatic recall use the agent peer. MCP tools carry no agent peer because OpenClaw's connection resolver does not provide the agent ID. |
| `none` | `viking://user/<user_id>/memories/...` | No peer is attached. An explicitly configured `none` is preserved on upgrade. |

For example:

```bash
openclaw openviking setup --base-url https://openviking.example.com --api-key sk-xxx --peer-role sender --json
```

The legacy value `person` remains an alias for `sender`; use `sender` in new configuration. `peer_prefix` applies only when `peer_role` is `assistant`: it prefixes the peer ID derived from the agent ID. Sender peer IDs are never prefixed. Changing the scope does not move existing context.

In `sender` mode, the owner's messages use the owner's sender ID, just like any other sender. Different channels can assign the same person different IDs: context under one channel's peer is not recalled for the other channel. Recall still includes the user's shared root. The plugin does not merge identities across channels.

## What runs automatically

OpenClaw uses the shared OpenViking flow for recall, profiles, capture, commits, and the offline queue. OpenClaw continues to manage its conversation history and compaction.

- **Before a prompt:** `before_prompt_build` adds `<openviking-context>` through `prependContext`. The first prompt includes the user profile and catalog; a peer's first appearance adds its profile. The plugin reuses the same block when OpenClaw rebuilds that prompt for a retry. After compaction, profile context can be injected again.
- **After a turn:** new messages are sent to the OpenViking session. Supported OpenClaw hosts deliver admitted turns through `commitTurn`; standalone runners can still use `afterTurn`. A `commitTurn` turn is acknowledged only after the server takes it; otherwise OpenClaw keeps it in its outbox and delivers it again. Delivery is at least once: a lost acknowledgement can cause duplicate messages, even with stable turn IDs.
- **During a session:** the server applies the session's token and idle commit policy. The plugin also commits before compaction, on reset, and at session end. Idle commits require the server's `memory.session_auto_commit.enabled` setting; see [Capture and commits](./16-capability-reference.md#capture-and-commits).
- **When the server is unavailable:** recall contributes no context, and a `commitTurn` turn stays in OpenClaw's outbox until the server takes it. `afterTurn` writes from standalone runners go to the plugin's own offline queue and are replayed at session start.

Automatic recall requires `plugins.entries.openviking.hooks.allowConversationAccess`, which setup grants. If a manually configured installation lacks it, rerun setup. There is no recall fallback through `assemble()`.

The plugin keeps the `contextEngine` slot to receive reliable turn delivery. `assemble()` passes host messages through and `compact()` delegates to OpenClaw. Saved session history is available through `openviking__session_history`; the plugin does not rebuild the model's history from OpenViking archives.

## Tools

OpenClaw connects directly to the server's `/mcp` endpoint. The server supplies the tool names and schemas, such as `openviking__search`, `openviking__read`, `openviking__remember`, `openviking__add_skill`, and `openviking__session_history`. The list includes write and delete tools; select tools with OpenClaw's `tools.deny` or `mcp.servers.openviking.toolFilter`.

Tools are available only when OpenClaw supplies a requester with a sender ID. Runs without a sender, including cron jobs, heartbeats, and subagents, and CLI backends have no OpenViking MCP tools. Automatic recall and capture still follow the plugin's lifecycle settings.

Local file and directory packaging for `add_resource` has been removed. Remote URLs and the server's upload flow remain available; a local path alone does not upload the client's files.

## Upgrade notes

- Upgrade OpenClaw to **2026.8.1 or later** before updating the plugin. New and previously unset `peer_role` values default to `sender`; explicit `none` stays unchanged.
- Replace old tool names in prompts and skills with the server MCP names. For example, use `openviking__search` for search, `openviking__remember` for explicit storage, and `openviking__session_history` for saved conversations. The old tool catalog and `/add-resource`, `/add-skill`, and `/ov-search` commands are removed.
- `contextManagementMode=openviking` is still accepted, but runs with OpenClaw's native history and compaction and emits a migration notice. `commitTokenThresholdRatio`, `commitRetentionMode`, and `commitKeepRecentCount` no longer control commits; use the server session policy.
- `enabledTools`, `disabledTools`, and `enableAddResourceTool` are retired. Use the host's tool controls above. The plugin's resolver takes over an existing server named `mcp.servers.openviking`; review that entry if you configured one yourself.
- `/ov-recall-trace`, `/ov-query-config`, `ov_recall_trace`, and `/api/openviking/recall-traces*` are removed. Overrides in `runtimeQueryConfigPath` no longer apply; use `debug` logs for diagnosis.
- `recallTargetTypes`, `recallResources`, `recallMaxInjectedChars`, `ingestReplyAssist*`, `agentExperience`, `traceRecall*`, `runtimeQueryConfigPath`, `targetUri`, and `logFindRequests` are also retired. Legacy configuration keys remain accepted with notices so an existing configuration can load.
- Existing OpenViking session IDs are preserved, and turns already waiting in OpenClaw's outbox still pass through `commitTurn` after the upgrade.

## Verify

```bash
openclaw openviking status
```

This checks plugin registration, server connectivity, and version compatibility in one command. Append `--json` for machine-readable output.

<details>
<summary><b>Manual verification</b></summary>

Check the plugin owns the `contextEngine` slot:

```bash
openclaw config get plugins.slots.contextEngine
# expect: openviking
```

From the OpenViking checkout, run the end-to-end test below after enabling the Gateway `/v1/responses` endpoint described in HEALTHCHECK.md. It sends real model requests and writes test conversations:

```bash
python examples/openclaw-plugin/health_check_tools/ov-healthcheck.py
```

See [HEALTHCHECK.md](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/health_check_tools/HEALTHCHECK.md) for details.

</details>

<details>
<summary><b>Configuration</b></summary>

Plugin config lives under `plugins.entries.openviking.config`. Setup usually writes this for you.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:1933` | OpenViking server endpoint |
| `apiKey` | empty | OpenViking API key |
| `peer_role` | `sender` | `none`, `assistant`, or `sender`; legacy `person` is accepted as `sender` |
| `peer_prefix` | empty | Optional prefix for the agent peer ID; used only when `peer_role` is `assistant` |
| `autoRecallTimeoutMs` | `15000` | Outer timeout (ms) for the whole auto-recall flow; increase for slow local embedding hardware (clamped 1000–300000) |

```bash
openclaw config set plugins.entries.openviking.config.baseUrl https://openviking.example.com
openclaw config set plugins.entries.openviking.config.apiKey your-api-key
```

</details>

## Uninstall

```bash
curl -fsSL https://raw.githubusercontent.com/volcengine/OpenViking/main/examples/openclaw-plugin/upgrade_scripts/uninstall-openclaw-plugin.sh -o uninstall-openviking.sh
bash uninstall-openviking.sh
```

## See also

- [Capability Reference](./16-capability-reference.md)
- [Full install guide](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/INSTALL.md) — every install path and parameter
- [Plugin design notes](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/README.md) — architecture, identity & routing, hook lifecycle
- [Agent operator guide](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/INSTALL-AGENT.md) — for agents driving installation on behalf of a user
