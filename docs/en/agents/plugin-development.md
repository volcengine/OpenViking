---
description: Shared hook/recall/capture capability baseline, Agent Plugins 1.0 portable package, and the standard for developing and maintaining OpenViking agent plugins.
---

# Plugin Architecture & Development

This guide defines the shared capability contract across OpenViking agent integrations, the portable [Agent Plugins 1.0](#agent-plugins) package, and the engineering standard for adding or maintaining Hook + MCP plugins.

<a id="shared-baseline"></a>
## Shared Capability Baseline {#capability-baseline}

One shared OpenViking pipeline in `examples/agent-hook-plugin/lib/flow/` handles recall, profiles, capture, commits, and offline retries across coding agents (Claude Code, Codex, Cursor, TRAE, OpenCode, DSH, CodeBuddy Code, Qoder CLI, GitHub Copilot, MiniMax Code, Kilo Code, ZCode, Kimi Code, Antigravity, and pi) as well as [OpenClaw](openclaw.md), the [Hermes catalog plugin](hermes.md), and [magpie](#magpie) (which retain their own installation, identity, and tool connections; older Hermes releases with a bundled provider retain legacy behavior):

| Lifecycle Event | Shared Behavior | Default |
|---|---|---|
| Session start | Inject `<openviking-context>` (user profile, `preferences/` & `entities/` index, `<available-skills>` catalog) and replay offline queue | On (`profileTokenBudget` 10,000; `skillCatalogTokenBudget` 1,200) |
| Every prompt | Context-mode recall injected with the prompt (stripped before capture to prevent backflow) | On; `dedup_turns=5` (server default is `0`) |
| Every turn end | Capture new turns past the session cursor in batches (<= 100 messages) | On |
| During session | Server auto-commit policy registered once after first write (requires server >= 0.4.14) | 100,000 pending tokens (20,000 on Hermes) or 1,800s idle (`memory.session_auto_commit.enabled=true` needed for idle) |
| Before compaction | Capture and commit; post-compaction/resume injects a `session_history` note | On (`autoCommitOnCompact`) |
| Session end | Capture and commit | On (where host fires session end) |
| Write failure | Buffer retryable failures (`408`/`429`/`5xx`/network) on disk (`~/.openviking/pending` for coding hosts; separate state/queue dirs for OpenClaw, Hermes, magpie) and replay at session start (at-least-once delivery) | Retained 7 days (50/start; 2 on Kimi Code; 3 retries) |
| File/shell `viking://` access | Deny local file tools and point to OpenViking tools; attach notice on shell commands | On (where tool hooks support it) |
| Tools & skills | Server MCP tools; availability, installed skills, and configuration differ by host | See below |

### Host Differences {#host-differences}

Blank cells match the baseline. Generated from host modules and hook manifests (`node examples/memory-plugin-shared/host-table.mjs --deltas --lang en`):

<!-- host-deltas:start -->
| Host | Commit at session end | Commit before compaction | Profile injected | `session_history` | Peer | `viking://` guard |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code |  |  |  |  |  |  |
| Codex |  |  |  |  |  | none |
| Cursor | never runs |  |  |  |  | file reads only |
| TRAE | no end event | no, post-compaction event only |  | session required |  | no write guard |
| TRAE CN | no end event | no, post-compaction event only |  | session required |  | no write guard |
| Antigravity | no end event | no compaction event |  |  |  | no shell notice |
| ZCode | no end event | no compaction event |  |  |  | file reads only |
| Kimi Code |  |  | first prompt | session required |  | file reads only |
| CodeBuddy Code |  |  |  |  |  | no shell notice |
| Qoder CLI |  |  |  |  |  |  |
| GitHub Copilot |  |  |  | session required |  |  |
| MiniMax Code |  |  |  | session required |  |  |
| Kilo Code |  |  | first prompt |  |  |  |
| OpenCode |  |  | first prompt |  |  | no write guard |
| DSH |  |  |  |  |  |  |
| pi |  |  |  |  |  |  |
| Magpie | no end event | no compaction event | first prompt | session required |  | none |
| OpenClaw |  |  | first prompt | session required | counterpart | none |
| Hermes |  |  | first prompt | session required | counterpart | none |
<!-- host-deltas:end -->

Notes not captured by the table:

- **Coding hosts**: Codex `SessionEnd` requires >= 0.145; Cursor `sessionEnd` fires too late during window close; CodeBuddy headless `-p` skips `SessionEnd`; Copilot `--acp` fires `sessionEnd` after every prompt; OpenCode without its own MCP server also needs `session` for `session_history`.
- **OpenClaw**: Requires `allowConversationAccess` for recall; MCP tools require a requester with a sender and are unavailable in CLI backends.
- **Hermes**: Requires Node.js for automatic recall/capture (HTTP MCP tools work without it); server commit threshold defaults to 20,000 tokens.
- **magpie**: No session-end or compaction event; tools are discovered at plugin load and require a plugin reload after failed discovery.
- **Subagents**: Claude Code, OpenCode, Kilo Code, and DSH capture subagents (`skipSubagentSessions` disables); Hermes cron, subagent, and flush contexts can recall and invoke MCP tools (including writes) while skipping automatic capture, commits, and mirroring; OpenClaw keeps separate flow state per session ID (filtered by `bypassSessionPatterns`) with no MCP tools on sender-less runs. Hosts without session-end commits rely on server idle commit (`memory.session_auto_commit.enabled=true`).

### magpie {#magpie}

[`examples/magpie-memory-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/magpie-memory-plugin) runs shared-flow recall and capture in Magpie's `onRequest` model path and keeps its position-preserving replay ledger so earlier context replays at the same position. Workspace peers come from the client directory when available; tools have no client directory and use only an explicitly configured peer.

- **Tools**: **On by default**, discovered from server MCP at plugin load (`ls` becomes `list`; schemas and write tools come from the server). Discovery failure leaves hooks working without tools until plugin reload. Tools are fixed at load time—if an agent also has a native OpenViking plugin or MCP connection, disable duplicate tools for that agent in **Magpie Library** (see [When both are in use](gateway/overview.md#when-both-are-in-use)).
- **Commits & coexistence**: Sets the server token/idle policy instead of committing every turn (short conversations require `memory.session_auto_commit.enabled=true`). Native-plugin context blocks or `nativeAgents` pause recall and capture for the session (OpenViking MCP tools alone do not; Magpie does not expose request headers, so `X-OpenViking-Plugin` is unavailable). Delivery is at least once, and `minRequestMs` is lowered to 100 ms inside its 1-second default gateway hook budget.

### Non-Shared-Flow Integrations at a Glance

| Integration | Tools | Recall & Session Start | Commits & Compaction |
|---|---|---|---|
| [OpenViking Gateway](gateway/overview.md) | Server MCP tools as `openviking_<tool>` | Every new message (2s budget); soul + profile at start | 100k tokens or 30m idle; gateway summarizes at 90% context window |
| [LangChain / LangGraph](langchain-langgraph.md) | 12 `viking_*` tools (`viking_forget` opt-in) | `OpenVikingContextMiddleware` before model calls | Caller `CommitPolicy` (default `never`); raises `OpenVikingPartialWriteError` |
| [MCP Clients](mcp.md) / [Agent Plugins](#agent-plugins) | Server MCP tools | Model-driven only | `remember` one-shot session only |
| [ov CLI](../reference/cli/ov.md) | Explicit commands | None | `ov session commit` / `ov add-memory` |

### Core Behavioral Contracts

- <a id="recall-digest"></a>**Recall fallback, dedup & digests**: Shared-flow recall tries `POST /api/v1/search/search` (`mode="context"`, `purpose="coding"`, default 1,600-token budget), falls back to `/api/v1/search/recall`, then local `find` on `viking://~/memories` and `viking://~/skills`. **Counterpart hosts (OpenClaw, Hermes)** never fall back to a broader query when an actor-scoped recall fails (400/422/404/5xx/timeout returns no context). The `dedup_turns` window (shared-flow default `5`, server default `0`) **counts recalls on the session, not messages**, regardless of messages per turn or whether capture is on (`OPENVIKING_RECALL_DEDUP_TURNS=0` disables); counterpart hosts key recall cache and duplicate-prompt checks by current peer. `recallCompress` (`OPENVIKING_RECALL_COMPRESS`, default `off`) accepts `off`, `server` (`rewrite: true`), `client` (Claude Code, Codex, DSH), or `auto`; OpenClaw, Hermes catalog plugin, and magpie support server digests when the server and host budget permit. A `no_relevant` result suppresses injection. See [Retrieval & Recall Tuning](../features/retrieval.md).
- <a id="capture-and-commits"></a><a id="what-happens-at-exit"></a><a id="subagents"></a><a id="pi-takeover"></a>**Profiles, capture & compaction**: Counterpart hosts share user-root context and inject each peer's profile on first appearance (reset after compaction); profile and recall requests run concurrently. `keep_recent_count` defaults to `0` across shared-flow hosts (including OpenClaw, Hermes, and magpie; only pi takeover sends the message count of its last 3 user turns). Shared capture strips injected context wrappers; OpenClaw also cleans sender envelopes and compactor messages, and Hermes captures its own tool calls/results. OpenClaw and Hermes delegate compaction to the host; only pi retains optional archive-based takeover.
- **Timeouts, locks & delivery**: Shared HTTP timeout defaults to 15s (1s min; hosts may lower `minRequestMs`, e.g., 100 ms on magpie; raised for expansion/digest). All requests in one event share a `budgets` deadline (20s Claude Code, 125s Codex, 25s pi, 17s other hook hosts; OpenClaw maps `autoRecallTimeoutMs` [15s default], Hermes fits 4s recall inside its 8s prefetch deadline, magpie defaults to 1s). Per-session locks order events and capture reports `Outcome.error` on lock failure or unavailable transcript (OpenClaw rejects `commitTurn` ack on error or held capture so the host retries). Offline replay is **at least once** (a lost acknowledgement can cause duplicates; stable `turn_id` is metadata, not server-side idempotency). `sessionStartMaxBytes` caps session-start context at 9,500 bytes (Claude Code/Codex) or 20,000 bytes (ZCode).
- **Write, delete & rule boundaries**: `write`/`edit` allow text extensions (`.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.toml`, `.py`, `.js`, `.ts`) under `viking://resources`, `viking://user`, and `viking://agent` (excluding read-only `skills/`, `peers/`, `privacy/`, `sessions/`). Manage skills via `add_skill` / `DELETE /api/v1/skills/{name}`. The open-source `/mcp` endpoint provides **18 tools** (`rm` replaces `forget`, `mv` moves/renames resources or memories; check `tools/list` as older or commercial deployments may still expose `forget`). OpenClaw and Hermes invoke the server's MCP tools under host tool permissions and server ACLs. Open-source `/mcp` no longer exposes `rule_search` — coding-host plugins, OpenClaw, and Agent Plugins bundle the `openviking-rule-search` skill calling `client.rule_search(task_context=...)` or `POST /api/v1/rules/search` (VikingBot `openviking_rule_search`, Open WebUI `ov_rule_search`, and LangChain `viking_rule_search` remain available natively). See [MCP Integration](mcp.md#available-mcp-tools).

## Agent Plugins 1.0 Package {#agent-plugins}

[Agent Plugins 1.0](https://agent-plugins.org/specification) is a vendor-neutral format (`plugin.json` + `skills/` + `mcp.json`) shipped at [`agent-plugins/`](https://github.com/volcengine/OpenViking/tree/main/agent-plugins) with zero npm dependencies (Node.js 18+, 22+ on Windows):

```text
agent-plugins/
├── plugin.json                              # Agent Plugins 1.0 manifest (name: openviking)
├── mcp.json                                 # stdio MCP server: "openviking"
├── servers/mcp-proxy.mjs                    # stdio -> streamable-HTTP proxy to /mcp
├── servers/shared/                          # generated from examples/agent-hook-plugin/lib
├── skills/{openviking-memory,ov-experience-memory,ov-memory-troubleshoot,openviking-skills}/SKILL.md
└── plugin.test.mjs                          # node --test conformance suite
```

- **Why a stdio proxy**: Static `streamable-http` entries in `mcp.json` cannot hold per-deployment URLs or credentials. `mcp-proxy.mjs` resolves both at runtime, picks up `ovcli.conf` edits without restart, and forwards JSON-RPC to `/mcp`.
- **Credential resolution** (highest to lowest; pinned by `OPENVIKING_CREDENTIAL_SOURCE=auto|cli|env`):
  1. Environment variables: `OPENVIKING_URL` (`OPENVIKING_BASE_URL`), `OPENVIKING_MCP_URL`, `OPENVIKING_API_KEY` (`OPENVIKING_BEARER_TOKEN`), `OPENVIKING_ACCOUNT`, `OPENVIKING_USER`, `OPENVIKING_PEER_ID`, `OPENVIKING_AUTH_MODE`.
  2. `~/.openviking/ovcli.conf` (`OPENVIKING_CLI_CONFIG_FILE`), then its `plugin.agent_plugins` and `plugin` blocks.
  3. `~/.openviking/ov.conf` (`OPENVIKING_CONFIG_FILE`) `agent_plugins` section, then `server` section.
  4. Defaults: `http://127.0.0.1:1933`, local unauthenticated mode. Use a User/Admin key for `/mcp` (root keys are rejected with 403).
- **Scope**: Covers skills and MCP tools only—no lifecycle hooks. The bundled `openviking-memory` skill instructs the model to recall via `search(mode="context")` and save via `remember`. Prefer a dedicated hook plugin when your host supports hooks. Debug with `OPENVIKING_DEBUG=1` (`~/.openviking/logs/agent-plugins.log`) and verify conformance with `node --test agent-plugins/plugin.test.mjs`.

## Hook + MCP Plugin Architecture {#host-contract}

### Developing Plugins with VibeCoding

When using an AI coding agent to add, fix, or refactor an OpenViking plugin, require it to read this page first and verify the host contract before editing:

```text
Before changing any OpenViking agent plugin, read and follow
docs/en/agents/plugin-development.md
(Chinese: docs/zh/agents/plugin-development.md).

Inspect examples/agent-hook-plugin/lib/flow/host.d.mts (the host contract),
lib/flow/index.mjs, and two existing hosts under
examples/agent-hook-plugin/hosts/. Verify the target host's events, payloads,
output schema, time limits, and installation contract.

A host module describes the host and decides nothing: no network, no queue,
no state files. Do not edit generated shared/ copies. Cover configuration,
hook/MCP identity, fixtures, installation, versioning, and bilingual
documentation as applicable.

Before finishing, use the pre-merge checklist and report what was changed,
what was verified, and any remaining limitations.

Task: <describe the plugin addition, fix, or maintenance change>
```

### Design Principles and Integration Form

1. **One authoritative implementation per behavior**: `lib/flow/` decides every stage; host modules supply facts, not rules.
2. **Reuse in the execution path**: Resolve config and credentials through shared loaders—never duplicate defaults.
3. **Derive lists**: Derive config keys from `config-schema.mjs`, copied files from import closures (`sync.mjs`), and host tables from `host-table.mjs`.
4. **Preserve real differences as data**: Express missing events, strict schemas, or tight exit budgets via `events`, `facts`, `budgets`, and `emit`—never branch on host ID in shared code.
5. **Distribution determines generation**: Repo-loaded plugins commit generated `shared/` copies; packaged plugins generate them at pack time.
6. **Minimize maintenance surface**: Extend `host.d.mts` only when a verified host fact cannot be expressed today.

| Host Constraints | Recommended Form | Reference |
|---|---|---|
| Hook commands configured in files | Directory under `examples/agent-hook-plugin/hosts/<id>/` | [`examples/agent-hook-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin) |
| In-process host SDK callbacks | Extension package with `host.mjs` calling `runStage()` | OpenCode, [Kilo Code](kilo.md), DSH, pi, OpenClaw, magpie |
| Native tools only, no MCP client | Official MCP client registering `tools/list` as `openviking_*` | [`examples/pi-coding-agent-extension`](https://github.com/volcengine/OpenViking/tree/main/examples/pi-coding-agent-extension) |
| MCP only, no usable hooks | Portable package with documented limits | [`agent-plugins/`](https://github.com/volcengine/OpenViking/tree/main/agent-plugins) |

### Repository Layout and Host Contract (`host.d.mts`)

```text
examples/agent-hook-plugin/
├── .claude-plugin/plugin.json   # Claude Code manifest + default hooks/commands/statusline
├── .codex-plugin/plugin.json    # Codex manifest -> hosts/codex/{hooks.json,.mcp.json}
├── lib/                         # Shared config, credentials, HTTP, recall, queue, MCP core
├── lib/flow/                    # host.d.mts, index.mjs (runStage), entry.mjs (runHookProcess), stage modules
├── scripts/{hook.mjs,uri-guard.mjs}  # Single hook entry & URI guard entry
├── servers/mcp-proxy.mjs        # Single stdio-to-HTTP MCP proxy
├── skills/                      # Shared skills copy for hook hosts
└── hosts/{index.mjs,<host>/}    # host.mjs, decode.mjs, registration files, fixtures/
examples/memory-plugin-shared/   # installer/ (run by install.sh & install.ps1), sync.mjs, host-table.mjs, release tooling & tests
```

`hook.mjs <event> <host>` loads the host and delegates process handling to `runHookProcess(host)` in `lib/flow/entry.mjs` (event in `argv[2]`, payload on stdin, output via `host.emit(...)`); Hermes calls this entry from its Node.js bridge without detached writes. Keeping the process entry separate from `flow/index.mjs` keeps subprocess handling out of in-process hosts (OpenCode, DSH, pi, OpenClaw, and magpie), which call `runStage(host, event, payload, { cfg, outcome })` directly from their generated `shared/` copy. Kilo Code calls the same entry directly from the installed agent-hook runtime.

For `counterpart` hosts, `Turn.peer` is the sole source of message attribution and `EventRead.peer` is the sole source of read identity (never falling back to cwd or config); failed actor-scoped recall returns no context rather than broadening the query; profile injection and recall caches track peers separately. Hosts can isolate state, queue, and recall-cache directories via `cfg` (including `cfg.stateDir`), as OpenClaw, Hermes, and magpie do. `Outcome.error` reports unaccepted work (such as capture lock failures or unavailable transcripts); OpenClaw acknowledges `commitTurn` only when there is no error and no held capture.

Key fields of [`lib/flow/host.d.mts`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/lib/flow/host.d.mts):

| Field | Responsibility |
|---|---|
| `id`, `sessionPrefix` | Client ID and session prefix (data compatibility contract; use `legacyCursor` when changing) |
| `events` | Map host event names to stages: `start`, `prompt`, `turnEnd`, `compactSoon`, `end`, `compacted`, `toolCall`, `toolResult` |
| `budgets`, `minRequestMs`, `canDetach`, `syncEvents`, `detachEvents` | Shared event deadline (ms), minimum remaining time to start a request (default 1,000 ms; 100 ms on magpie), and verified sync vs detached write execution rules |
| `facts`, `config`, `toolHints` | Declarative flags (`peer` [`"workspace"` \| `"counterpart"`], `profileAt`, `compactionDropsProfile`, `resumeDropsStart`, `historySession`, `transcript`, `replayLimit`), custom log filename, URI-guard hints |
| `read(event, payload, io)`, `locate(ref)`, `decode(input)` | Pure payload/transcript decoders (`cwd: null` means no workspace; optional read `peer` in `read` and per-turn `peer` in `decode`; `io.text` only; zero network, queue, or state file I/O) |
| `emit(event, output, payload)` | Format host-specific envelope for `{ context }`, `{ deny }`, `{ notice }`, `{ input }`, or empty output |
| `tool`, `mcpSession`, `compress`, `observe` | Tool payload shape, `_meta` session extraction, optional local recall compressor, UI-only side effects (e.g. statusline) |

### Host Event Reference {#host-events}

Generated from host modules (`node examples/memory-plugin-shared/host-table.mjs --lang en`):

<!-- host-table:start -->
| Host | Session start | Prompt | Turn end | Before compaction | Session end | Tool call | Peer | Writes may detach |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-code | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd`, `SubagentStop` | `PreToolUse` | workspace | yes |
| codex | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd` | — | workspace | yes |
| cursor | `sessionStart` | `beforeSubmitPrompt` | `stop` | `preCompact` | `sessionEnd` | `beforeReadFile` | workspace | no |
| trae | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (after compaction) | — | `PreToolUse` | workspace | no |
| trae-cn | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (after compaction) | — | `PreToolUse` | workspace | no |
| antigravity | `session-start` | `pre-invocation` | `stop` | — | — | `PreToolUse` | workspace | yes |
| zcode | `session-start` | `user-prompt-submit` | `stop` | — | — | `PreToolUse` | workspace | yes |
| kimicode | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end`, `interrupt` | `PreToolUse` | workspace | yes |
| codebuddy | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | workspace | yes |
| qoder | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | workspace | yes |
| copilot | `sessionStart` | `userPromptSubmitted` | `agentStop` | `preCompact` | `sessionEnd` | `preToolUse` | workspace | yes |
| mcode | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | workspace | no |
| kilo | `session.created` | `chat.message` | `session.idle` | `experimental.session.compacting` | `session.deleted`, `dispose` | `tool.execute.before` | workspace | in-process |
| opencode | `session.created` | `prompt` | `execution.ended` | `compaction` | `session.deleted` | `execute.before` | workspace | in-process |
| dsh | `agent/created` | `agent/pre-step` | `session/event` | `compaction/start` | `session/dispose` | `tools/pre-execute` | workspace | in-process |
| pi | `session_start`, `session_compact` | `context` | `turn_end` | `session_before_compact` | `session_shutdown`, `viking_commit` | `tool_call` | workspace | in-process |
| magpie | `open` | `prompt` | `reply` | — | — | — | workspace | in-process |
| openclaw | `session_start` | `before_prompt_build` | `commitTurn`, `afterTurn` | `before_compaction` | `before_reset`, `session_end` | — | counterpart | in-process |
| hermes | `start` | `prompt` | `turnEnd` | `compactSoon` | `end` | — | counterpart | no |
<!-- host-table:end -->

## Configuration, Credentials, and MCP Parity

- **Single schema (`config-schema.mjs`)**: Declare every setting once with type, default, range, env var, and `sendOnlyWhenConfigured` flag; register coding hosts in `HARNESS_KEYS`. Coding hosts resolve through `buildPluginConfig()` / `loadAgentHookConfig()` in this 8-layer order (highest first): (1) `OPENVIKING_*` env vars, (2) machine workspace registry, (3) `.openviking/config.local.json`, (4) `.openviking/config.json`, (5) `ovcli.conf` `plugin.<harness>`, (6) `ovcli.conf` `plugin`, (7) legacy `ov.conf` host section, (8) schema defaults. OpenClaw (`openclaw.json`), Hermes (profile `.env` and `config.yaml`), and magpie map their own host settings to the flow without reading `ovcli.conf` plugin layers or workspace files.

```json
{
  "plugin": {
    "autoRecall": true,
    "codex": {
      "autoCapture": false
    }
  }
}
```

- **Credentials & MCP parity**: Coding hosts resolve via `resolveConnection()` in `credentials.mjs` and build headers with `buildOvHeaders()` (`Authorization: Bearer` only; tenant headers only when `sendIdentityHeaders` is true). OpenClaw and Hermes use host-managed HTTP MCP connections, and magpie bridges the server catalog into Magpie tools at load time; stdio MCP hosts share `servers/mcp-proxy.mjs`, exporting `readProxyConfig(env)`, mapping through `toMcpProxyConfig()`, covering `MCP_PROXY_ENV_VARS` (or `forwardConnectionEnv()`), and adding a row in `mcp-hook-parity.test.mjs`. Workspace hosts normally share hook and MCP identity; counterpart hosts must document where tool identity differs from capture or recall identity. Never allow URLs or API keys in workspace files (`workspace-config.mjs` enforces this) or bake resolved keys into `.mcp.json`. Use `resolveMcpActorPeerId()` for persistent proxies.
- **URI guards, skills & diagnostics**: Reuse `scripts/uri-guard.mjs` (`isSkillUri()` routes skill writes to `add_skill`). Edit shared skills only in `examples/skills/` and propagate via `SKILL_TARGETS` in `sync.mjs`. Build host doctors on `runDoctor(hostSpec)` in `doctor-core.mjs`; never log API keys or full transcripts by default.

## Adding a Host, Testing, and Releases

### Workflow

1. **Establish the host contract** (versions, install layout, verified events, stdin/stdout schema, timeouts, transcript format, MCP rules, recovery) in `hosts/<id>/DESIGN.md`. Never register an event the host does not emit.
2. **Implement** `hosts/<id>/host.mjs`, `decode.mjs`, hook/MCP registration files, and real-payload `fixtures/` (`read`, `decode`, `emit`, `tool`, `mcp` JSON cases).
3. **Register & sync**: Wire into `hosts/index.mjs`, the Node.js installer under `examples/memory-plugin-shared/installer/` (run by `install.sh` on macOS/Linux and `install.ps1` on Windows; add an agent module under `installer/hosts/` and keep JSON/JSONC merge logic in `lib/install/`—idempotent merge, `.bak` backup, atomic write, surgical uninstall), `sync.mjs`, `host-table.mjs`, version check scripts, and bilingual docs ([Coding Agents](overview.md) + host tables above). Run:

```bash
# Sync generated shared/ copies and skills (committed: true for Agent Plugins; pack-time for OpenCode, DSH, pi, OpenClaw, and Hermes Node bridge)
node examples/memory-plugin-shared/sync.mjs

# Test shared flow and a single host's fixtures
node --test examples/memory-plugin-shared/flow.test.mjs
OV_TEST_HOST=zcode node --test examples/memory-plugin-shared/hosts.test.mjs

# Regenerate host tables if events/facts changed
node examples/memory-plugin-shared/host-table.mjs --lang en
node examples/memory-plugin-shared/host-table.mjs --deltas --lang en

# Run stateful installer and marketplace checks serially
node --test --test-concurrency=1 \
  examples/memory-plugin-shared/install-agent-hooks.test.mjs \
  examples/memory-plugin-shared/release-marketplace.test.mjs

# Verify version bumps against base branch before merging
bash .github/scripts/check-plugin-version-bumps.sh origin/main
```

### Pre-Merge Checklist

- [ ] Host versions, input/output schema, time limits, transcript format, and exit semantics are verified; unsupported capabilities are stated plainly.
- [ ] Host module performs zero network, queue, or state-file I/O; `read` and `decode` are pure.
- [ ] Every event in `events` maps to `scripts/hook.mjs <event> <host>`, with no unused handlers.
- [ ] Real-payload fixtures pass `hosts.test.mjs`, and `mcp-hook-parity.test.mjs` covers the proxy.
- [ ] Config settings live in `config-schema.mjs`, switches govern runtime behavior, and real hook/MCP connections match identity.
- [ ] Generated `host-deltas` and `host-table` blocks match `host-table.mjs` in both English and Chinese.
- [ ] `sync.mjs`, installer/uninstaller, marketplace archive checks (`stage-memory-plugin-marketplace.sh` / `check-marketplace-archive.mjs`), and version bumps pass.
- [ ] English and Chinese docs reflect the final behavior and untested platforms are disclosed.
