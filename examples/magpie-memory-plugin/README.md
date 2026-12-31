# OpenViking for Magpie

The `@openviking/magpie-plugin` package recalls context before model requests,
captures completed conversation exchanges, and bridges the OpenViking server's
MCP tools. It also provides independently controlled OV/VikingBot model
management in **Agents → OpenViking**.

[中文](README_CN.md) · [Model management](models/README.md)

## Install

Use Magpie with asynchronous gateway hooks and host-derived request origins.
Recognition of `magpie-key` origins requires Magpie v0.1.2208 or later. Plugins
run in Magpie's Bun host. Unknown origins on older hosts are skipped.

```sh
magpie plugin add @openviking/magpie-plugin
```

To update or remove it:

```sh
magpie plugin update
magpie plugin rm @openviking/magpie-plugin
```

`magpie plugin update` updates every npm-installed plugin; plugins added from a
path are skipped.

For a source checkout, generate the shared modules first:

```sh
node examples/memory-plugin-shared/sync.mjs
magpie plugin add ./examples/magpie-memory-plugin
```

`npm pack` runs the generator automatically. Source-folder installations and
npm installations may receive different tool prefixes from Magpie. Installing
the whole OpenViking repository does not select this package's subdirectory.
The OpenViking service needs MCP and session auto-commit policy support
(OpenViking 0.4.14 or newer). OpenViking Context API does not need to be enabled.

## Connection and switches

The plugin reads `~/.openviking/ovcli.conf`, or the file named by
`OPENVIKING_CLI_CONFIG_FILE` in **Magpie's process environment**. A remote host
reads its own file. File edits apply to subsequent hooks; restart Magpie after
changing its environment.

```json
{
  "url": "http://127.0.0.1:1933",
  "api_key": "<your-user-api-key>",
  "plugin": {
    "magpie": {
      "autoRecall": true,
      "autoCapture": true,
      "mcpEnabled": true,
      "recallPeerScope": "all",
      "recallContextTimeoutMs": 2000
    }
  }
}
```

Connection fields are `url`, `api_key`, `account`/`account_id`, `user`/`user_id`,
`actor_peer_id`/`peer_id`, `timeout` in seconds, and `extra_headers` (alias
`extra_header`). LDAP uses `auth_mode: "ldap"`, `ldap_username` (or `user`) and
`ldap_password`; OIDC uses `auth_mode: "oidc"` and `oidc_token` (or `api_key`).
LDAP/OIDC authorization wins over an API key and does not assert account/user
headers. Extra headers cannot override authentication, identity or transport
headers. Credentials from other environment variables, `ov.conf`,
`root_api_key` and `gateway_token` do not configure context hooks or tools.
The client file is read-only, and redirects are refused.

`memoryEnabled` and `modelsEnabled` in Magpie Options independently control the
two features and default to true. Global `plugin.enabled: false` disables
context hooks, tools and automatic model synchronization/restarts. Disconnect
the model Agent to restore the original model before removing it; the explicit
recovery CLI remains available. Root credentials are used only for model
administration. See [model management](models/README.md) for setup, permissions
and recovery, including migration from the old standalone model package.

Options may override `autoRecall`, `autoCapture`, `mcpEnabled`,
`captureWithoutSession`, `recallMaxTokens`, `recallContextTimeoutMs` and
`nativeAgents`. These override `plugin.magpie`, then shared `plugin` settings.
Connection identity always comes from the file. Explicit disabled switches
remain disabled when upgrading. Tools and capture now default to enabled.

## Recall and positional replay

Only requests classified by Magpie as `local` or `magpie-key` use this file's
identity. Shared/remote and unknown origins, title/compaction utilities,
explicit auxiliary/subagent requests and bypassed sessions skip the hooks.
Set `bypassSession` or `bypassSessionPatterns` to bypass a session ID or cwd.

On a new user turn the shared flow reads profile and relevant context in
parallel. The result is appended to that user message inside
`<openviking-context source="magpie-recall">`. A private ledger saves each
message-prefix hash and its exact injected block before returning the request.
Later requests replay those blocks in their original positions. Repeated text,
branches and replaced histories have distinct anchors; unknown history or a
missing/corrupt ledger skips injection. Tool continuations only replay context.
Disabling `autoRecall` stops new searches while preserving existing replay.
The profile follows `profileTokenBudget` and recall follows `recallMaxTokens`,
the same budgets the shared flow applies for every other host.

Chat Completions, Anthropic Messages and Gemini retain their original system,
image/tool, model and streaming fields. Responses requires `store: false` and
full input history; `previous_response_id`, `conversation`, `background` and
`item_reference` are unsupported. Anthropic cache annotations do not change
anchors. Request histories are bounded to 2 MiB and 2,000 messages.

Magpie's default hook budget is 1,000 ms. The adapter subtracts time already
spent and reserves 200 ms for assembly, state writes and serialization; shared
flow requests may start with as little as 100 ms remaining. For remote services,
save both values in Magpie Options:

```json
{ "recallContextTimeoutMs": 2000, "gatewayTimeoutMs": 3000 }
```

The package supplies an Options example; upgrading does not rewrite saved
options. The host permits 100–30,000 ms. Keep the gateway budget above the recall
budget and set the client `timeout` sufficiently high. The host's request-chain
deadline may expire earlier. Failed recall leaves the model request usable.

## Capture, peer and commit timing

The first request binds a conversation to its connection identity, Magpie
agent/session/cwd, protocol and first user message. Unknown existing history,
including after a credential change, is not copied into a new identity.
Completed exchanges go through the shared flow; incomplete tool exchanges and
unsuccessful completion callbacks do not count as completed turns. System
instructions, injected context and private reasoning are filtered by the shared
capture logic. A later full-history request recovers a missed `onResponse`,
including after a host restart.

Within one session the order is **prompt → start/replay → catch-up capture**.
The first step is awaited for injection. Writes continue in the session queue
after the request hook returns, and response capture uses the same queue.
There is no detached capture worker or per-turn commit.

Captured messages use the workspace peer derived from the client's `ctx.cwd`
through the shared library. An explicit `actor_peer_id` takes precedence. An
empty or unreadable directory supplies no workspace peer. Git identity comes
from local repository files without spawning Git. Default `recallPeerScope:
"all"` includes the user's shared and peer context; `"actor"` scopes retrieval
to the current effective peer. Actor-scoped recall fails closed on server errors
and is skipped without an effective peer; it never falls back to an unscoped
search. Tools have no client cwd and use only the
configured peer, so tool writes can have a different peer from captured turns.

### Project-based peer routing (optional)

By default capture attributes a whole session to one workspace peer (from `ctx.cwd`).
When one chat session discusses or operates on several project directories in turn,
you can opt into **per-exchange project peer routing** via `ovcli.conf`
`plugin.magpie` (client file only — not host Options or environment variables):

```json
{
  "plugin": {
    "magpie": {
      "projectPeerRouting": {
        "enabled": true,
        "projects": [
          { "peerId": "team-backend", "roots": ["E:/work/backend"] },
          { "peerId": "team-web", "roots": ["E:/work/web", "D:/worktrees/web"] }
        ],
        "matchTextPaths": true,
        "sticky": true,
        "fallback": "global",
        "caseSensitive": false
      },
      "projectProfileRecall": true,
      "commitTokenThreshold": 8000
    }
  }
}
```

How capture works when `projectPeerRouting.enabled` is `true`:

- **Per-peer OpenViking sub-sessions (deterministic server routing).** Messages are
  grouped into user exchanges (from one user query to the next, including tool
  calls/results and assistant steps). Each exchange's target peer is resolved and
  its turns are captured via `runStage` into a dedicated child flow whose OpenViking
  session id is `<baseSessionId>__ppr-<peer>` (`__ppr-global` for the global `""`
  bucket). Each child flow has its own flow state file, lock, cursor, offline queue
  and auto-commit threshold accounting. Splitting sessions matters because OpenViking
  routes `events` by `ranges` of `role: "user"` messages but `entities`/`preferences`
  by the extractor's `peer_id` argument (falling back to global `self` memory when
  unset and `allow_self` is true). The plugin creates each peer sub-session at
  `POST /sessions` time with `memory_policy: { self: { enabled: false }, peer: { enabled: true } }`,
  so `allow_self` is false: project memories always resolve to the sole peer in that
  session, never falling back to global memory or fanning out across projects via
  broad `ranges`. The global `""` bucket session is created with
  `{ self: { enabled: true }, peer: { enabled: false } }`, keeping unrouted messages
  strictly in global memory. If a peer session cannot be confirmed (`POST` neither
  `200` nor `409`), that bucket's capture is skipped with its cursor unmoved so a
  later turn retries cleanly and never writes unguarded messages.
- Priority for each exchange:
  1. Last `tool_use` input path matching a configured `roots` entry (hard tool-path
     evidence; paths mentioned only in `tool_result` text never switch projects);
  2. Last `roots` path mentioned in user text when `matchTextPaths` is `true`;
  3. When `sticky` is `true`, inherit the previous evidence peer so bare follow-ups
     ("go with option B") do not fall back to the launch directory;
  4. `fallback`: `"cwd"` matches `ctx.cwd` against `roots` (then global), `"global"`
     uses the global `""` bucket, or an explicit `peerId` bucket.
- Cursor partitioning and seeding: each child bucket keeps a global-prefix cursor
  (`hashes` prefix of the canonical decoded message list plus `projectPeer`). Its
  wrapped `decode` emits only turns of its own peer and advances `cursorAfter(k)`
  past the global position of the `k`-th kept turn; interleaved turns of other peers
  remain unpassed in their own independent cursors, so nothing is lost or duplicated.
  A brand-new bucket seeds its initial cursor from the main (non-bucket) flow's
  already-captured cursor (if any) so enabling routing mid-session does not re-capture
  history. Messages are captured with `turn.peer` set to the bucket peer, while
  capture `workspacePeer` and configured `peerId` are cleared in `captureFlowConfig`
  so no extra default `peer_id` is stamped onto global-bucket messages. The prompt
  flow (`"prompt"`) and session-start (`"open"`) flow config are unchanged.
- Matching is case-insensitive unless `caseSensitive: true`, normalizes backslashes
  (including JSON-escaped ones), requires path-boundary separation so a root never
  matches a sibling folder with a glued-on suffix, and prefers the longest
  (most specific) root on nested roots. When `projectPeerRouting` is absent or
  `enabled` is `false`, `decode` and single-session capture are unchanged.
- `projectProfileRecall` (default `false`, boolean in `plugin.magpie`) makes fresh
  prompt recall also read the matching project's `peers/<peerId>/memories/profile.md`
  and append it inside the existing recall block, bounded by the remaining prompt
  hook budget. Failures or missing profiles degrade silently to normal recall.

`projectPeerRouting` fields:
- `enabled` (boolean, default `false`); `projects` (array of `{ peerId, roots, remote? }`,
  each `roots` non-empty strings, bare drive roots like `"E:"` rejected); `matchTextPaths`
  (default `true`); `sticky` (default `true`); `caseSensitive` (default `false`);
  `fallback` (default `"global"`, accepts `"global"`, `"cwd"`, or a valid `peer_id`).

The flow sets a server session policy: by default 100,000 pending tokens or
1,800 seconds idle. Configure `commitTokenThreshold` / `commitIdleSeconds` to
change these. **Idle commit requires server setting
`memory.session_auto_commit.enabled: true`, which defaults to false.** Without
it, short conversations wait until the token threshold is reached. Magpie has
no session-end event. A commit schedules extraction; it does not prove that
new context has been extracted.

Without a host session ID, flow state and the replay ledger are separated by
connection scope and the first message anchor. Retried requests replay the same
block; another opening message starts independent profile and recall state. Capture remains off unless `captureWithoutSession: true`.
That opt-in preserves the existing derived session identity (agent, cwd,
protocol and first normalized user message). Independent conversations with
identical openings can share it; a diverged captured prefix is skipped. Start
a new conversation after enabling capture. A crash without a later full-history
request cannot recover a reply that was never observed.

## Native-plugin ownership and Library tools

Like OpenViking Context API, Magpie yields automatic recall and capture when it sees a
complete, nonempty native plugin envelope: `openviking-context`,
`relevant-memories`, `relevant-memory` or `memory-context`. The names come from
the shared library. Magpie's own `source="magpie-recall"` envelope is excluded,
as are code fences, blockquotes, inline examples, incomplete tags and
assistant/tool output. An unquoted example formatted exactly like an injection
cannot be distinguished. Configure `nativeAgents` for known native-managed
agents, for example `["pi", "codex", "claude"]`. IDs must match Magpie's IDs.
The internal `openviking-models` agent always yields.

Ownership sticks for the entire conversation, even if the envelope later
vanishes. Takeover cancels the active writer before another batch starts and
deletes pending writes for that exact scope after the writer settles. Messages
already sent to the server cannot be undone. Start a fresh chat after removing a
native plugin. Magpie cannot read `X-OpenViking-Plugin` request headers. Before a
native plugin has injected anything (empty profile/recall), both plugins may
capture the first turns.

**MCP tools alone do not trigger yielding.** A client that mounts only the
OpenViking MCP server still receives automatic recall and capture. Magpie's
plugin tool list is fixed at load and cannot be filtered per request or agent.
When a native plugin and this plugin coexist, disable this plugin's server for
that agent in **Magpie Library** to avoid duplicate tools. Per-agent and per-tool
switches belong to Magpie, not the plugin.

## Server MCP tools

Tools default to enabled. During plugin load the adapter uses the shared MCP
proxy to initialize, list the server's tools and register each server-provided
schema. Tool calls forward to `tools/call`; the plugin owns no tool definitions.
Discovery is bounded by the configured timeout (and 15 seconds total), and
failure leaves hooks and model management available. Reload the plugin after
the server becomes available to populate the fixed catalog.

`find`, `read` and `remember` retain their base names with server
parameters. `ls` becomes `list`. Other server tools,
including writes, appear automatically. Magpie adds installation-dependent
prefixes. `session_history` requires the session argument explicitly. Calls
recheck global enable and `mcpEnabled` immediately. MCP authentication/session
recovery is provided by the shared proxy. Results, including media content
blocks, are returned through Magpie's JSON/text tool result interface.

Rule checks require a Python SDK or trusted HTTP client already authorized for
the same server and user (`POST /api/v1/rules/search`). Built-in MCP alone
cannot check Rules.

Enabling the Library server delegates the configured file identity to callers
Magpie permits. Server ACLs remain authoritative; tool arguments cannot change
the connection identity. Disable `mcpEnabled` or the Library switches when that
access is unwanted. Enabling an initially disabled catalog requires a reload.

## State and upgrade to 0.3

State stays below `~/.openviking/magpie/` (override `plugin.magpie.dataDir`):
`recall/` keeps its existing ledger format; `flow-state/` stores flow state;
`state/<scope>/` holds recall caches; `pending/<scope>/` holds offline writes.
Scope includes the connection identity, so changed credentials cannot replay an
old connection's writes. Queues replay on the next request for that same
conversation. Native ownership and first-message bindings stay in `capture/`.
Private state can contain recalled context, conversation text and tool output;
it contains no connection credentials. Keep replay state for active chats.
Ledger directories/files use modes 0700/0600 and atomic updates, with a 1 MiB
limit per ledger.

Existing `capture/state/<scope>.json` delivered hashes are adopted by
`legacyCursor`, so confirmed messages are not resent. Old pending snapshots for
that scope are deleted after the new cursor is persisted. A conversation with
no later request loses its final old queued turn; restart/continue active chats
after upgrading. An old uncertain append may be repeated during migration.
Delivery is now **at least once**: loss of an acknowledgement can duplicate a
message, because server `turn_id` is provenance and does not deduplicate writes.
These replace the old worker's receipt reconciliation and per-turn submission.

## Development and marketplace

```sh
node examples/memory-plugin-shared/sync.mjs
npm run check --prefix examples/magpie-memory-plugin
npm test --prefix examples/magpie-memory-plugin
npm pack ./examples/magpie-memory-plugin
```

Unit/integration tests use temporary configuration and local recording HTTP
fixtures. The optional `test:host` script runs the actual Magpie Bun plugin host;
`test:cli` runs Claude Code through Magpie. See each script's required executable
environment variables. Set `NATIVE_PLUGIN_DIR` to `examples/agent-hook-plugin`
for the additional installed-native-hook lifecycle check; without it, the
ownership scenario uses a marker. Its recording OpenViking
fixture is not a real OpenViking deployment. Host and service acceptance evidence
must distinguish these modes.

[marketplace.json](marketplace.json) supplies the proposed middleware listing.
The package also declares its Agent, hooks and icon. npm publication does not
add the entry to the [Magpie community registry](https://github.com/magpie-community/plugins/blob/main/registry.json).
