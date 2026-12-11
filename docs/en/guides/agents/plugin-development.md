---
description: Shared hook/recall/capture capability baseline, Agent Plugins 1.0 portable package, and the standard for developing and maintaining OpenViking agent plugins.
---

# Plugin Architecture & Development

This guide defines the shared capability contract across OpenViking agent integrations, the portable [Agent Plugins 1.0](#agent-plugins) package, and the engineering standard for adding or maintaining Hook + MCP plugins.

## Shared Capability Baseline {#capability-baseline}

All shared-flow coding agents (Claude Code, Codex, Cursor, TRAE, OpenCode, DSH, CodeBuddy Code, Qoder CLI, GitHub Copilot, ZCode, Kimi Code, Antigravity, and pi) execute one shared pipeline in `examples/agent-hook-plugin/lib/flow/`:

| Lifecycle Event | Shared Behavior | Default |
|---|---|---|
| Session start | Inject `<openviking-context>` (user profile, `preferences/` & `entities/` index, `<available-skills>` catalog) and replay offline queue | On (`profileTokenBudget` 10,000; `skillCatalogTokenBudget` 1,200) |
| Every prompt | Context-mode recall injected with the prompt (stripped before capture to prevent backflow) | On; `dedup_turns=5` (server default is `0`) |
| Every turn end | Capture new turns past the session cursor in batches (<= 100 messages) | On |
| During session | Server auto-commit policy registered once after first write (requires server >= 0.4.14) | 100,000 pending tokens or 1,800s idle (`memory.session_auto_commit.enabled=true` needed for idle) |
| Before compaction | Capture and commit; post-compaction/resume injects a `session_history` note | On (`autoCommitOnCompact`) |
| Session end | Capture and commit | On (where host fires session end) |
| Write failure | Buffer retryable failures (`408`/`429`/`5xx`/network) in `~/.openviking/pending` and replay on next session start | Retained 7 days (50/start; 2 on Kimi Code; 3 retries) |
| File/shell `viking://` access | Deny local file tools and point to OpenViking tools; attach notice on shell commands | On |
| Tools & diagnostics | All server MCP tools via `tools/list` + 5 bundled skills + `ov-memory-doctor` | Shared `ovcli.conf` |

### Host Differences {#host-differences}

Blank cells match the baseline. Generated from host modules and hook manifests (`node examples/memory-plugin-shared/host-table.mjs --deltas --lang en`):

<!-- host-deltas:start -->
| Host | Commit at session end | Commit before compaction | Profile injected | `session_history` | `viking://` guard |
| --- | --- | --- | --- | --- | --- |
| Claude Code |  |  |  |  |  |
| Codex |  |  |  |  | none |
| Cursor | never runs |  |  |  | file reads only |
| TRAE | no end event | no, post-compaction event only |  | session required | no write guard |
| TRAE CN | no end event | no, post-compaction event only |  | session required | no write guard |
| Antigravity | no end event | no compaction event |  |  | no shell notice |
| ZCode | no end event | no compaction event |  |  | file reads only |
| Kimi Code |  |  | first prompt | session required | file reads only |
| CodeBuddy Code |  |  |  |  | no shell notice |
| Qoder CLI |  |  |  |  |  |
| GitHub Copilot |  |  |  | session required |  |
| OpenCode |  |  | first prompt |  | no write guard |
| DSH |  |  |  |  |  |
| pi |  |  |  |  |  |
<!-- host-deltas:end -->

Notes not captured by the table: Codex `SessionEnd` requires >= 0.145; Cursor `sessionEnd` fires too late during window close; CodeBuddy headless `-p` skips `SessionEnd`; Copilot `--acp` fires `sessionEnd` after every prompt; only Claude Code, OpenCode, and DSH capture subagents (`skipSubagentSessions` disables). Hosts without session-end commits rely on server idle commit (`memory.session_auto_commit.enabled=true`).

### Non-Shared-Flow Integrations at a Glance

| Integration | Tools | Recall & Session Start | Commits & Compaction |
|---|---|---|---|
| [OpenClaw](./frameworks.md#openclaw) | 16 native tools (15 enabled by default, incl. `ov_rule_search`) | Every turn (`before_prompt_build` or system prompt); profile every turn | `tokenBudget * 0.5` (64k default), `/new`, `/reset`; owns compaction (`compact()` waits up to 5m); no offline queue |
| [Hermes](./frameworks.md#hermes) | 7 `viking_*` tools in external plugin (6 in older bundled provider) | Before each model call (4s budget); profile + memory index | Session boundaries; external plugin also commits at 20,000 pending tokens |
| [OpenViking Gateway](../gateway/overview.md) | Server MCP tools as `openviking_<tool>` | Every new message (2s budget); soul + profile at start | 100k tokens or 30m idle; gateway summarizes at 90% context window |
| [LangChain / LangGraph](./frameworks.md#langchain-langgraph) | 12 `viking_*` tools (`viking_forget` opt-in) | `OpenVikingContextMiddleware` before model calls | Caller `CommitPolicy` (default `never`); raises `OpenVikingPartialWriteError` |
| [MCP Clients](./mcp.md) / [Agent Plugins](#agent-plugins) | Server MCP tools | Model-driven only | `remember` one-shot session only |
| [ov CLI](../../reference/cli/ov.md) | Explicit commands | None | `ov session commit` / `ov add-memory` |

### Core Behavioral Contracts

- **Recall fallback & digests**: Shared-flow recall tries `POST /api/v1/search/search` (`mode="context"`, `purpose="coding"`, default 1,600-token budget), falls back to `/api/v1/search/recall`, then local `find` on `viking://~/memories` and `viking://~/skills`. `recallCompress` (`OPENVIKING_RECALL_COMPRESS`, default `off`) accepts `off`, `server` (`rewrite: true`), `client` (local compressor on Claude Code, Codex, DSH), or `auto`. A server `no_relevant` digest suppresses injection for that turn. See [Retrieval & Recall Tuning](../features/retrieval.md).
- **Timeouts & locks**: Shared HTTP timeout is 15s (raised to >= 15s for expansion and >= 45s for digest). All requests in one hook event share a single `budgets` deadline (20s Claude Code, 125s Codex, 25s pi, 17s other hook hosts). Per-session file locks wait 5s (stale after 60s). `sessionStartMaxBytes` caps session-start context at 9,500 bytes (Claude Code/Codex) or 20,000 bytes (ZCode). Every hook fails open so agent execution continues when the server is unreachable.
- **Write, delete & rule boundaries**: `write`/`edit` allow text extensions (`.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.toml`, `.py`, `.js`, `.ts`) under `viking://resources`, `viking://user`, and `viking://agent` (excluding read-only `skills/`, `peers/`, `privacy/`, `sessions/`). Manage skills via `add_skill` / `DELETE /api/v1/skills/{name}`. Server delete rules protect root namespaces; `rule_search` is read-only and on-demand (see [MCP Integration](./mcp.md#available-mcp-tools)).

## Agent Plugins 1.0 Package {#agent-plugins}

[Agent Plugins 1.0](https://agent-plugins.org/specification) is a vendor-neutral format (`plugin.json` + `skills/` + `mcp.json`) shipped at [`agent-plugins/`](https://github.com/volcengine/OpenViking/tree/main/agent-plugins) with zero npm dependencies (Node.js 18+):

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
docs/en/guides/agents/plugin-development.md
(Chinese: docs/zh/guides/agents/plugin-development.md).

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
| In-process host SDK callbacks | Extension package with `host.mjs` calling `runStage()` | OpenCode, DSH, pi |
| Native tools only, no MCP client | Official MCP client registering `tools/list` as `openviking_*` | [`examples/pi-coding-agent-extension`](https://github.com/volcengine/OpenViking/tree/main/examples/pi-coding-agent-extension) |
| MCP only, no usable hooks | Portable package with documented limits | [`agent-plugins/`](https://github.com/volcengine/OpenViking/tree/main/agent-plugins) |

### Repository Layout and Host Contract (`host.d.mts`)

```text
examples/agent-hook-plugin/
├── .claude-plugin/plugin.json   # Claude Code manifest + default hooks/commands/statusline
├── .codex-plugin/plugin.json    # Codex manifest -> hosts/codex/{hooks.json,.mcp.json}
├── lib/                         # Shared config, credentials, HTTP, recall, queue, MCP core
├── lib/flow/                    # host.d.mts, index.mjs (runStage), stage modules
├── scripts/{hook.mjs,uri-guard.mjs}  # Single hook entry & URI guard entry
├── servers/mcp-proxy.mjs        # Single stdio-to-HTTP MCP proxy
├── skills/                      # Shared skills copy for hook hosts
└── hosts/{index.mjs,<host>/}    # host.mjs, decode.mjs, registration files, fixtures/
examples/memory-plugin-shared/   # install.sh, sync.mjs, host-table.mjs, release tooling & tests
```

`hook.mjs <event> <host>` loads the host via `hosts/index.mjs`, resolves config, calls `runStage(host, event, payload, { detached, cfg, outcome })`, and prints `host.emit(...)`. In-process plugins (OpenCode, DSH, pi) call `runStage` directly from their generated `shared/` copy.

Key fields of [`lib/flow/host.d.mts`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/lib/flow/host.d.mts):

| Field | Responsibility |
|---|---|
| `id`, `sessionPrefix` | Client ID and session prefix (data compatibility contract; use `legacyCursor` when changing) |
| `events` | Map host event names to stages: `start`, `prompt`, `turnEnd`, `compactSoon`, `end`, `compacted`, `toolCall`, `toolResult` |
| `budgets`, `canDetach`, `syncEvents`, `detachEvents` | Shared event deadline (ms) and verified sync vs detached write execution rules |
| `facts`, `config`, `toolHints` | Declarative flags (`profileAt`, `compactionDropsProfile`, `resumeDropsStart`, `historySession`, `transcript`, `replayLimit`), custom log filename, URI-guard hints |
| `read(event, payload, io)`, `locate(ref)`, `decode(input)` | Pure payload/transcript decoders (`io.text` only; zero network, queue, or state file I/O) |
| `emit(event, output, payload)` | Format host-specific envelope for `{ context }`, `{ deny }`, `{ notice }`, `{ input }`, or empty output |
| `tool`, `mcpSession`, `compress`, `observe` | Tool payload shape, `_meta` session extraction, optional local recall compressor, UI-only side effects (e.g. statusline) |

### Host Event Reference {#host-events}

Generated from host modules (`node examples/memory-plugin-shared/host-table.mjs --lang en`):

<!-- host-table:start -->
| Host | Session start | Prompt | Turn end | Before compaction | Session end | Tool call | Writes may detach |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude-code | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd`, `SubagentStop` | `PreToolUse` | yes |
| codex | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd` | — | yes |
| cursor | `sessionStart` | `beforeSubmitPrompt` | `stop` | `preCompact` | `sessionEnd` | `beforeReadFile` | no |
| trae | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (after compaction) | — | `PreToolUse` | no |
| trae-cn | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (after compaction) | — | `PreToolUse` | no |
| antigravity | `session-start` | `pre-invocation` | `stop` | — | — | `PreToolUse` | yes |
| zcode | `session-start` | `user-prompt-submit` | `stop` | — | — | `PreToolUse` | yes |
| kimicode | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end`, `interrupt` | `PreToolUse` | yes |
| codebuddy | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | yes |
| qoder | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | yes |
| copilot | `sessionStart` | `userPromptSubmitted` | `agentStop` | `preCompact` | `sessionEnd` | `preToolUse` | yes |
| opencode | `session.created` | `prompt` | `execution.ended` | `compaction` | `session.deleted` | `execute.before` | in-process |
| dsh | `agent/created` | `agent/pre-step` | `session/event` | `compaction/start` | `session/dispose` | `tools/pre-execute` | in-process |
| pi | `session_start`, `session_compact` | `context` | `turn_end` | `session_before_compact` | `session_shutdown`, `viking_commit` | `tool_call` | in-process |
<!-- host-table:end -->

## Configuration, Credentials, and MCP Parity

- **Single schema (`config-schema.mjs`)**: Declare every setting once with type, default, range, env var, and `sendOnlyWhenConfigured` flag; register the host in `HARNESS_KEYS`. Resolve through `buildPluginConfig()` / `loadAgentHookConfig()` in this 8-layer order (highest first): (1) `OPENVIKING_*` env vars, (2) machine workspace registry, (3) `.openviking/config.local.json`, (4) `.openviking/config.json`, (5) `ovcli.conf` `plugin.<harness>`, (6) `ovcli.conf` `plugin`, (7) legacy `ov.conf` host section, (8) schema defaults.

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

- **Credentials & MCP parity**: Always resolve via `resolveConnection()` in `credentials.mjs` and build headers with `buildOvHeaders()` (`Authorization: Bearer` only; tenant headers only when `sendIdentityHeaders` is true). Every MCP proxy must export `readProxyConfig(env)`, map through `toMcpProxyConfig()`, cover `MCP_PROXY_ENV_VARS` (or `forwardConnectionEnv()`), and add a row in `mcp-hook-parity.test.mjs`. Never allow URLs or API keys in workspace files (`workspace-config.mjs` enforces this) or bake resolved keys into `.mcp.json`. Use `resolveMcpActorPeerId()` for persistent proxies.
- **URI guards, skills & diagnostics**: Reuse `scripts/uri-guard.mjs` (`isSkillUri()` routes skill writes to `add_skill`). Edit shared skills only in `examples/skills/` and propagate via `SKILL_TARGETS` in `sync.mjs`. Build host doctors on `runDoctor(hostSpec)` in `doctor-core.mjs`; never log API keys or full transcripts by default.

## Adding a Host, Testing, and Releases

### Workflow

1. **Establish the host contract** (versions, install layout, verified events, stdin/stdout schema, timeouts, transcript format, MCP rules, recovery) in `hosts/<id>/DESIGN.md`. Never register an event the host does not emit.
2. **Implement** `hosts/<id>/host.mjs`, `decode.mjs`, hook/MCP registration files, and real-payload `fixtures/` (`read`, `decode`, `emit`, `tool`, `mcp` JSON cases).
3. **Register & sync**: Wire into `hosts/index.mjs`, `install.sh` (idempotent merge, `.bak` backup, atomic `0600` write, surgical uninstall), `sync.mjs`, `host-table.mjs`, version check scripts, and bilingual docs ([Coding Agents](./coding-agents.md) + host tables above). Run:

```bash
# Sync generated shared/ copies and skills (committed: true for repo-loaded plugins; pack-time for npm/tarball)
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
