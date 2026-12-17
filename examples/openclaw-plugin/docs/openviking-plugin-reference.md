# OpenViking plugin reference

Requires OpenClaw 2026.8.1 or later. OpenClaw owns native history and compaction; the plugin translates lifecycle events to the shared OpenViking flow and declares a requester-scoped MCP connection.

## Configuration

Set plugin options under `plugins.entries.openviking.config`. Setup and status remain available:

```bash
openclaw openviking setup --base-url <URL> --api-key <API_KEY> --json
openclaw openviking status --json
```

| Option | Behavior |
| --- | --- |
| `baseUrl` | Existing OpenViking HTTP service; default `http://127.0.0.1:1933`. |
| `apiKey` | String or supported SecretRef; may also come from `OPENVIKING_API_KEY`. |
| `accountId`, `userId` | Explicit tenant identity for root-key or trusted deployments. |
| `peer_role` | Defaults to `sender`. Explicit `none` is retained. `assistant` uses the agent peer for capture and recall, but tools have no agent peer. Legacy `person` parses as `sender`; setup uses `sender`. |
| `peer_prefix` | Optional assistant peer prefix. Does not change sender IDs. |
| `autoCapture`, `autoRecall` | Enable automatic capture and recall. |
| `recallLimit`, `recallScoreThreshold` | Recall selection controls consumed by shared flow. |
| `bypassSessionPatterns` | Bypass matching OpenClaw sessions. |

Connection/configuration precedence remains the plugin's own `openclaw.json` and environment handling. Neither shared `ovcli.conf` plugin settings nor workspace configuration layers override it. State and pending writes are scoped to the OpenClaw state directory.

Automatic recall also requires:

```json
{
  "plugins": {
    "entries": {
      "openviking": {
        "hooks": { "allowConversationAccess": true }
      }
    }
  }
}
```

Setup adds the grant unless it was explicitly denied. There is no fallback recall in `assemble` when the grant is absent.

## Lifecycle and delivery

| OpenClaw event | Shared flow stage |
| --- | --- |
| `session_start` | `start` |
| `before_prompt_build` | `prompt` |
| `commitTurn` / `afterTurn` | `turnEnd` |
| `before_compaction` / `after_compaction` | `compactSoon` / `compacted` |
| `before_reset`, non-compaction `session_end` | `end` |

Profile injection happens at the first prompt. Each newly encountered sender gets its peer profile, and compaction clears profile injection state. Recall retries for the same admission reuse the first context block. Existing UUID/session-key-derived OpenViking session IDs remain stable.

The published OpenClaw 2026.8.1 package already delivers admitted turns through `commitTurn` and suppresses their `afterTurn` call. The plugin honors each durable callback without a version gate; independent runners still use `afterTurn`. The context-engine slot preserves this reliable delivery contract. A `commitTurn` is acknowledged only after the server takes the turn. Otherwise it throws, and OpenClaw keeps the turn in its outbox and delivers it again. A lost server acknowledgement can still produce duplicates on replay; delivery is at least once.

The server applies the session's commit policy. Session end and compaction still trigger explicit commits. Server idle commits require `memory.session_auto_commit.enabled`. Extraction may complete after the triggering operation returns.

## Sender identity

With `sender`, each persisted user message uses its own `__openclaw.senderId`; owner messages follow the same rule. Assistant and tool messages have no sender peer. Recall and tools use the current requester. Synthetic input without sender metadata stays unattributed.

Actor-scoped automatic recall includes shared user memory plus the current peer and fails closed on server errors. Different channel sender IDs are separate peers; memory from another channel's peer is not automatically included. Changing peer mode does not move stored memory.

With `assistant`, assistant messages and recall use the agent peer. The MCP resolver has no agent ID, so tools use user-level identity without an actor peer. With `none`, capture, recall, and tools send no peer.

## MCP tools and policies

The server provides the catalog and input schemas. OpenClaw exposes tools as `openviking__<server-tool>`, including `openviking__find`, `openviking__search`, `openviking__read`, `openviking__remember`, and `openviking__session_history` where the server exposes them.

Rule checks follow the [`openviking-rule-search` skill](../skills/openviking-rule-search/SKILL.md) and require a Python SDK or trusted HTTP client already authorized for the same server and requester.

`openviking__remember` takes `messages` containing `role` and `content`; it submits background extraction. Report its actual result rather than claiming extraction has completed. `openviking__session_history` requires an explicit `session`; use the ID in the injected context, not a guessed OpenClaw session key.

The MCP catalog belongs to `bundle-mcp` / `group:plugins`. `coding` and `messaging` profiles include `bundle-mcp` in current OpenClaw. Explicit allow/deny rules, per-agent restrictions, and sandbox policy can still hide tools. An example host-level deny rule is:

```json
{
  "tools": {
    "deny": ["openviking__add_resource", "openviking__add_skill"]
  }
}
```

Alternatively configure `mcp.servers.openviking.toolFilter` using the schema in your OpenClaw version. A restrictive sandbox can allow this server specifically with `openviking__*`. Do not broaden unrelated tool permissions just to make memory tools visible.

Runs without a requester sender and CLI backends receive no requester-scoped MCP server. Automatic capture/recall can still run subject to their own configuration and event metadata. The plugin resolver takes over any existing server named `openviking`, including a user-defined `mcp.servers.openviking`; rename an independent connection to avoid that collision.

MCP import tools execute on the server. The plugin no longer packages/uploads OpenClaw-local files. Use server-accessible URLs or the server's documented upload workflow; do not pass a local path as if it were remotely accessible.

## Upgrade from the legacy plugin

1. Upgrade OpenClaw to at least 2026.8.1, then upgrade the plugin and restart the Gateway.
2. Rerun setup to establish the context-engine slot and conversation-access grant. An explicit denial remains a denial.
3. Review `peer_role`: an absent setting now means `sender`; an explicit `none` keeps the old shared-user behavior. Owners are treated like other senders.
4. Replace old tool names and parameters in custom prompts and skills with the server's current `openviking__*` tools and schemas. For example, use `openviking__remember` for explicit memory submission, `openviking__search` for search, and `openviking__session_history` for original conversation content.
5. Replace plugin tool selectors with host tool policy and review any pre-existing `mcp.servers.openviking` entry.

The following legacy options are accepted for configuration compatibility but no longer enable their former behavior. The plugin emits migration notices:

| Retired option | Replacement or effect |
| --- | --- |
| `contextManagementMode: "openviking"` | Runs with native OpenClaw history and compaction. Stored archives remain available through `openviking__session_history`. |
| `enabledTools`, `disabledTools`, `enableAddResourceTool` | Use host `tools.deny` or `mcp.servers.openviking.toolFilter`. The server catalog may contain additional write tools. |
| `commitTokenThresholdRatio`, `commitRetentionMode`, `commitKeepRecentCount` | Server session policy controls normal commits; end/compaction commits remain. |
| `recallTargetTypes`, `recallResources`, `recallMaxInjectedChars`, `targetUri` | Shared flow and server search control retrieval. |
| `ingestReplyAssist*`, `agentExperience` | No plugin-local implementation. |
| `traceRecall*`, `runtimeQueryConfigPath`, `logFindRequests` | Trace/query overrides are removed. Use debug logs. |

Removed interfaces include `/add-resource`, `/add-skill`, `/ov-search`, `/ov-recall-trace`, `/ov-query-config`, the `ov_recall_trace` tool, and `/api/openviking/recall-traces*` HTTP routes. Runtime query override files are ignored. Existing outbox rows are delivered through the new capture path. No configuration cleanup is required before loading the new plugin.

## Troubleshooting

- **No recall:** confirm conversation access, `autoRecall`, peer identity, and server reachability. Actor-scoped failures return no context.
- **No tools:** confirm a real requester, a supported backend, server `/mcp` reachability, and all host tool-policy layers.
- **No new extracted memory:** distinguish successful capture/submission from completed extraction; check server session policy and extraction logs.
- **Capture repeatedly retries:** inspect authentication and server errors before removing local queued data.
- **Need diagnostics:** enable `OPENVIKING_DEBUG=1` for the Gateway process and inspect its logs. The former trace commands and query overrides are unavailable.

With debug enabled, shared-flow diagnostics are written to `$OPENCLAW_STATE_DIR/openviking/debug.log` (default `~/.openclaw/openviking/debug.log`). Also inspect Gateway logs for plugin notices.
