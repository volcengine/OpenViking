# OpenViking OpenCode Plugin

A unified OpenCode plugin for OpenViking repository retrieval and long-term memory.

> **Requires an OpenViking server with `viking://~` home-alias support.** Recall targets the
> caller's own context space through `viking://~/memories` and `viking://~/skills`; the uid-less
> `viking://user/memories` shorthand is rejected by newer servers.

This is the only OpenCode plugin example maintained in this repository. It supersedes the former split examples for indexed repository prompt injection and long-term memory.

The plugin uses OpenCode hooks for lifecycle behavior and registers OpenViking's standard stdio MCP proxy for model tools. It does not install or require an OpenCode skill, and agents do not need to run `ov` shell commands.

## What It Does

- Injects indexed `viking://resources/` repositories into the system prompt.
- Exposes the same OpenViking MCP tools used by the Claude Code and Codex memory plugins.
- Maps each OpenCode session to an OpenViking session.
- Captures user and assistant text messages into OpenViking.
- Commits sessions at lifecycle boundaries for memory extraction.
- Automatically recalls relevant memories and injects them as hidden synthetic context for the current user message.
- Blocks accidental local filesystem reads of `viking://` URIs and points the agent back to `openviking_read`, `openviking_glob`, or `openviking_search`.

## Files

```text
examples/opencode-plugin/
├── index.mjs
├── package.json
├── README.md
├── INSTALL-ZH.md
├── lib/
│   ├── config.mjs
│   ├── mcp-config.mjs
│   ├── runtime.mjs
│   ├── repo-context.mjs
│   ├── memory-session.mjs
│   ├── memory-recall.mjs
│   ├── session-inject.mjs
│   ├── viking-uri-guard.mjs
│   └── utils.mjs
├── servers/
│   └── mcp-proxy.mjs
├── tests/
└── wrappers/
    └── openviking.js
```

There is intentionally no `skills/openviking/SKILL.md`. The tool surface comes from OpenViking's MCP endpoint.

## Requirements

- OpenCode
- OpenViking HTTP server
- Node.js 18+
- An OpenViking API key if your server requires authentication

Start OpenViking first:

```bash
openviking-server --config ~/.openviking/ov.conf
```

## Installation

### Published Package

Normal users should enable it through OpenCode's package plugin mechanism:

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
mkdir -p ~/.config/opencode/plugins/openviking
cp examples/opencode-plugin/wrappers/openviking.js ~/.config/opencode/plugins/openviking.js
cp examples/opencode-plugin/index.mjs examples/opencode-plugin/package.json ~/.config/opencode/plugins/openviking/
cp -r examples/opencode-plugin/lib ~/.config/opencode/plugins/openviking/
cp -r examples/opencode-plugin/servers ~/.config/opencode/plugins/openviking/
```

This creates a stable OpenCode plugin layout:

```text
~/.config/opencode/plugins/
├── openviking.js
└── openviking/
    ├── index.mjs
    ├── package.json
    ├── lib/
    └── servers/
```

The top-level `openviking.js` is only a wrapper:

```js
export { OpenVikingPlugin, default } from "./openviking/index.mjs"
```

This wrapper is only for source installs with the directory layout shown above. npm package installs load `index.mjs` directly through `package.json`.
Use the `.js` wrapper for source installs; OpenCode's local plugin scanner discovers JavaScript/TypeScript plugin files.

## Configuration

Create `~/.config/opencode/openviking-config.json`:

```json
{
  "enabled": true,
  "mcp": { "enabled": true },
  "timeoutMs": 30000,
  "repoContext": { "enabled": true, "cacheTtlMs": 60000, "repos": ["volcengine"] },
  "autoRecall": {
    "enabled": true,
    "limit": 6,
    "scoreThreshold": 0.35,
    "maxContentChars": 500,
    "preferAbstract": true,
    "tokenBudget": 2000,
    "minQueryLength": 3
  },
  "commitTokenThreshold": 20000,
  "commitKeepRecentCount": 10,
  "profileTokenBudget": 10000,
  "resumeContextBudget": 32000
}
```

`autoRecall.limit` is a legacy quota-scaling input, not a final result cap.
Explicit values from 1 through 5 produce an effective total quota of 6 because
each coding category keeps one retrieval slot. Use Context `quotas` directly
when exact category ceilings are required.

`repoContext.repos` is an allow-list of glob patterns matched against the repo
name (the path after `viking://resources/`). The repo block lists the top-level
directories under `viking://resources/` (org slugs such as `volcengine` or
`paleo-universe`), so patterns normally name those slugs: an empty or absent
list keeps every top-level directory; `["volcengine"]` lists one; `["paleo-*"]`
lists several. Note that `["volcengine/**"]` matches nothing, because the
enumerated names carry no `/`. Patterns support `*` (no path separators) and
`**` (anything). A repo's own config (`<repo>/.opencode/openviking-config.json`)
can narrow this per project directory.

API keys are resolved from environment variables or `~/.openviking/ovcli.conf` and sent as `Authorization: Bearer ...` by both hooks and the MCP proxy. Recall goes through the server-side context face (`POST /api/v1/search/search` with `mode="context"`), falling back to the deprecated `/api/v1/search/recall` on older deployments. `account` and `user` are trusted-mode identity
headers sent as `X-OpenViking-Account` and `X-OpenViking-User`; leave them empty
when using API-key mode with user/admin API keys.
By default the plugin derives a peer from the project directory using Claude's
project-directory naming rule: every non-letter-or-digit character becomes `-`,
with no path normalization. For example, `/Users/x/Dev/OpenViking` becomes
`-Users-x-Dev-OpenViking`. Data-plane memory/resource requests send the
effective peer as `X-OpenViking-Actor-Peer`; captured session messages store it
as body `peer_id`. Configure `peerId` or `OPENVIKING_PEER_ID` to override the
workspace-derived peer, or set `workspacePeer=false` /
`OPENVIKING_WORKSPACE_PEER=0` to turn workspace-derived peers off.

Recall defaults to the broad mode: global memory, the current workspace, and
other workspace memories can all be recalled, with other workspaces penalized
and rendered later. Set `recallPeerScope="actor"` or
`OPENVIKING_RECALL_PEER_SCOPE=actor` for the isolation mode, which only sees
global memory plus the current workspace. In deployments where one bot serves
multiple real people, such as zouk, vikingbot, or AstrBot, use the isolation mode
with an explicit actor peer so one person's memories are not recalled into
another person's session.

`OPENVIKING_API_KEY`, `OPENVIKING_ACCOUNT`, `OPENVIKING_USER`,
and `OPENVIKING_PEER_ID` take precedence over values in this file.

For advanced setups, `OPENVIKING_PLUGIN_CONFIG` can point to another config file path.

### Hook-only mode

When OpenViking is already exposed through another MCP server, retain the lifecycle hooks while
skipping this plugin's bundled MCP registration:

```json
{
  "mcp": { "enabled": false }
}
```

This leaves repository context, automatic recall, message capture, and lifecycle commits enabled.
It does not add or overwrite OpenCode's `mcp.openviking` entry.

OpenCode's local `read`, `glob`, and `grep` tools cannot read `viking://` URIs.
When the agent accidentally tries that, the plugin blocks the filesystem tool
call and points it to the OpenViking MCP tools.

## MCP Tools

OpenCode sees the OpenViking MCP server as `openviking`, so tool names are namespaced with `openviking_`.

- `openviking_search`: deep semantic retrieval across memories, resources, and skills; use `mode="context"` for balanced, injection-ready context.
- `openviking_find`: fast semantic retrieval.
- `openviking_remember`: store important facts or decisions for memory extraction.
- `openviking_read`: read one or more `viking://` files.
- `openviking_list`: list a `viking://` directory.
- `openviking_tree`: show a `viking://` directory tree.
- `openviking_grep`: exact text or regex search.
- `openviking_glob`: glob file matching.
- `openviking_write`: create, overwrite, or append to a `viking://` file.
- `openviking_edit`: exact string replacement in a `viking://` file.
- `openviking_add_resource`: add a URL, local file, sitemap, or feed.
- `openviking_forget`: delete a `viking://` URI after explicit user confirmation.
- `openviking_list_watches` / `openviking_cancel_watch`: inspect or cancel resource watches.
- `openviking_health`: check OpenViking server health.

The proxy forwards the server's real `tools/list` response; the plugin does not maintain a separate native tool list.

### Tool permissions

Because the plugin registers the `openviking` MCP server itself, it also injects
a matching `"openviking_*": "allow"` permission rule into the OpenCode config in
the same `config` hook (appended last so it wins over a blanket `"*": "deny"`).
Without that grant, a host whose config denies by default silently drops every
`openviking_*` tool — the server connects and lists, but the agent never gets
the tools. Disabling the plugin (or `mcp.enabled: false` in plugin config, or
`mcp.openviking.enabled = false` in OpenCode config) removes both the server and
the grant.

## Runtime Files

The plugin writes runtime files to `~/.config/opencode/openviking/` by default:

- `openviking-memory.log`
- `openviking-session-state.json`

Set `runtime.dataDir` in config to override this directory.

## Pending Queue (offline capture backlog)

When the server is unreachable or a send fails retryably, captures are queued to
`~/.openviking/pending` and drained later by **background** replay (kicked from
session-manager init and `session.created`; never awaited on startup or event
paths, one pass at a time, `OPENVIKING_PENDING_REPLAY_LIMIT` entries per pass).

Growth is capped: past `OPENVIKING_PENDING_MAX_TOTAL` (default 5000 files) the
plugin stops queueing new captures and logs an ERROR, and every mass-queue is
WARN-logged, so a backlog can neither grow silently nor slow anything down.
Tunables: `OPENVIKING_PENDING_DIR`, `OPENVIKING_PENDING_REPLAY_LIMIT`,
`OPENVIKING_PENDING_MAX_TOTAL`, `OPENVIKING_PENDING_MAX_RETRIES` (3),
`OPENVIKING_PENDING_TTL_DAYS` (7, purge). Invariants and the 2026-12-05
incident that shaped them:
[`docs/design/pending-queue-capture-backlog-design.md`](../../docs/design/pending-queue-capture-backlog-design.md);
regression guards: `tests/pending-queue-regression.test.mjs`.
