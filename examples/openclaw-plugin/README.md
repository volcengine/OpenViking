# OpenViking for OpenClaw

OpenViking gives OpenClaw automatic memory recall, conversation capture, and access to the server's MCP tools. OpenClaw owns conversation history and compaction. Requires **OpenClaw 2026.8.1 or later** and a Node.js version supported by the chosen OpenClaw release (22.22.3+ for OpenClaw 2026.8.1).

## Quick start

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
openclaw openviking setup --base-url http://my-server:1933 --api-key <API_KEY> --json
openclaw gateway restart
openclaw openviking status --json
```

Setup selects the `openviking` context-engine slot and grants conversation access for automatic recall. An existing explicit denial is preserved; automatic recall requires `plugins.entries.openviking.hooks.allowConversationAccess: true`.

The server must already be running. See [INSTALL.md](./INSTALL.md), [中文安装指南](./INSTALL-ZH.md), or [the agent installation guide](./INSTALL-AGENT.md).

## What the plugin does

| When | Behavior |
| --- | --- |
| Before a reply | The shared flow recalls relevant context and profiles through `before_prompt_build`. The first result is reused when OpenClaw rebuilds the same admitted turn. |
| After a turn | `commitTurn` for admitted turns, or `afterTurn` for independent runners, sends new messages to an OpenViking session. |
| Before compaction, reset, or session end | Pending messages are committed. OpenClaw continues to assemble and compact its own history. |
| When the model needs a tool | OpenClaw connects to the server's `/mcp` endpoint with the current requester's identity. |

The server handles extraction according to its session policy. Idle commits require `memory.session_auto_commit.enabled` on the server. A successful `openviking__remember` call submits information for background extraction; it does not confirm that a new memory has already been created.

`commitTurn` is acknowledged only after the server takes the turn. Otherwise it throws, and OpenClaw keeps the turn in its outbox and delivers it again. Delivery is at least once: a lost acknowledgement can cause duplicate messages. Stable turn identifiers do not establish server-side deduplication.

## Tools

Tool names and schemas come from the connected server. Common examples are:

| Tool | Use |
| --- | --- |
| `openviking__find`, `openviking__search` | Retrieve memories, resources, and skills. |
| `openviking__read`, `openviking__list` | Read exact `viking://` URIs and browse directories. |
| `openviking__remember` | Submit explicit facts or preferences for extraction. |
| `openviking__rule_search` | Retrieve rules applicable to a task. |
| `openviking__session_history` | Find and read original conversation messages; supply the session explicitly. |
| `openviking__add_resource`, `openviking__add_skill` | Import resources and skills using the server's supported sources. |

Use the schema shown by OpenClaw. Local file packaging/upload is no longer provided by this plugin; a remote server cannot read an OpenClaw machine's local path.

These are MCP tools in OpenClaw's `bundle-mcp` tool-policy category, also covered by `group:plugins`. Use host `tools.deny` or `mcp.servers.openviking.toolFilter` for restrictions; sandbox policy remains a separate gate. Requester-scoped tools are unavailable to runs without a sender, including synthetic runs, and to CLI backends.

## Identity and configuration

`peer_role` defaults to `sender`. User messages carry their sender's peer ID, including messages from the owner; assistant and tool messages do not. Recall includes shared user memory and the current sender's memory. Different channel sender IDs stay separate, including an owner's IDs on different channels.

An explicitly configured `none` stays `none`. Under `assistant`, recall and capture still use the agent peer and optional `peer_prefix`, but MCP tools carry no agent peer because OpenClaw's connection resolver does not receive the agent ID. Changing peer mode does not move existing memories.

Set `recallTrackUsage: true` to count URI content finally delivered by automatic recall, profiles, and MCP tool results. It is off by default. `OPENVIKING_RECALL_TRACK_USAGE=true|false` overrides the plugin setting. Reporting uses the existing `batch_set_tags` API, and failures do not interrupt a reply or tool result.

Configuration stays in `openclaw.json` and the plugin's existing environment variables. Shared `ovcli.conf` plugin settings and workspace overrides do not apply. Capture state and offline queues live under the OpenClaw state directory, separately from coding-host plugins.

Messages and tool calls go to the configured OpenViking server. Server-side model/provider configuration determines further processing. API keys and tenant identity are supplied through request headers. Prefer a SecretRef for the key and keep credentials out of logs and reports.

## Upgrading

Read the [migration reference](./docs/openviking-plugin-reference.md#upgrade-from-the-legacy-plugin) before upgrading. Managed context, plugin-defined tools, recall traces, and runtime query overrides have been removed. Existing `contextManagementMode: "openviking"` is accepted with a notice and runs in native mode. The plugin's resolver also takes over an existing `mcp.servers.openviking` entry; rename a separate server before enabling this plugin.

## Documentation

- [Installation and operations](./INSTALL.md)
- [中文说明](./README_CN.md)
- [Configuration and migration](./docs/openviking-plugin-reference.md)
- [Operator and developer guide (中文)](./docs/openviking-openclaw-plugin-guide.md)
- [MCP tools and Gateway RPC](./docs/openviking-websocket-rpc-api.md)
- [Package contract](./docs/openviking-install-package-contract.md)

With debug enabled, shared-flow diagnostics are written to `$OPENCLAW_STATE_DIR/openviking/debug.log` (default `~/.openclaw/openviking/debug.log`). Also inspect Gateway logs for plugin notices.
