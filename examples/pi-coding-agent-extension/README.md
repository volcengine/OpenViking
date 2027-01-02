# OpenViking Context Extension for Pi Coding Agent

> **Working memory is now opt-in.** Update installed plugins separately from the OV server, then restart the host. Existing explicit settings still take precedence. See the [default-off upgrade guide](../../docs/en/guides/working-memory-default-off.md) for native history, re-enabling WM, and old-conversation handoffs.

OpenViking context for [pi](https://github.com/earendil-works/pi) sessions: automatic recall of memories and skills, session capture and commit, and optional context takeover, powered by [OpenViking](https://github.com/volcengine/OpenViking). Recall happens automatically before every prompt, capture happens after every turn, and, when takeover is turned on (it is off by default), OpenViking can own long-term context by replacing committed history with an archive overview in pi's `context` hook.

> **Requires an OpenViking server with `viking://~` home-alias support.** Recall targets the caller's own context space through `viking://~/memories` and `viking://~/skills`; the uid-less `viking://user/memories` shorthand is rejected by newer servers.

User guide: [pi](../../docs/en/agent-integrations/11-pi.md). Shared behaviour (capture and commits, recall, session-start context, offline retries, subagents, compaction) and every shared setting: [capability reference](../../docs/en/agent-integrations/16-capability-reference.md) and [client configuration](../../docs/en/configuration/02-client.md). Module-by-module design, including the context-takeover layer: [DESIGN.md](./DESIGN.md).

## Quick Start

### Prerequisites

- **pi coding agent** installed (`npm i -g @earendil-works/pi-coding-agent`)
- **Node.js 22.19.0+** and **npm**
- **An OpenViking server** reachable — local or remote

### 1. Have an OpenViking server reachable

Either run one locally or point at a remote one. The [quickstart guide](../../docs/en/getting-started/02-quickstart.md) walks through both options. Default port is `1933`; local mode runs without authentication.

Verify it's up:

```bash
curl http://localhost:1933/health   # or your remote URL
```

### 2. Install the extension

pi shares the unified installer with the other OpenViking plugins. It asks which harnesses to install and for your OpenViking credentials:

```bash
curl -fsSL https://openviking.ai/install | bash
```

On Windows (Beta), in PowerShell:

```powershell
irm https://openviking.ai/install.ps1 | iex
```

From a repository checkout, `bash examples/memory-plugin-shared/install.sh --harness pi` installs the checkout's extension instead; on Windows, run `node examples\memory-plugin-shared\installer\install.mjs --harness pi`.

The installer installs the locked npm dependencies in a temporary directory before replacing the extension at `~/.pi/agent/extensions/openviking`, which is one of pi's auto-discovery roots, so pi loads it on the next `pi` invocation — no `packages` entry is needed. (Registering the same path with `pi install` would load it twice, so the installer avoids that and clears any stale entry left by older versions.)

For a manual copy, generate the shared runtime first, copy the extension, and install its dependencies:

```bash
node examples/memory-plugin-shared/sync.mjs
mkdir -p ~/.pi/agent/extensions/openviking
cp -R examples/pi-coding-agent-extension/. ~/.pi/agent/extensions/openviking/
npm ci --prefix ~/.pi/agent/extensions/openviking --omit=dev --ignore-scripts
```

### 3. Configure (optional)

Credentials are resolved from `OPENVIKING_*` environment variables, `~/.openviking/ovcli.conf`, then `~/.openviking/ov.conf`. Run the setup wizard when you need to configure a remote server:

```bash
node ~/.pi/agent/extensions/openviking/scripts/setup.mjs
```

Settings live in `~/.openviking/ovcli.conf` beside the credentials, in the shared `plugin` section or in the `plugin.pi` override (which wins for pi). The extension has no configuration file of its own:

```json
{
  "url": "http://127.0.0.1:1933",
  "api_key": "your-api-key-here",
  "plugin": {
    "pi": {
      "enabled": true,
      "autoCapture": true,
      "takeoverEnabled": false
    }
  }
}
```

Resolution order, identity headers, peers, recall isolation and every shared setting are described in [client configuration](../../docs/en/configuration/02-client.md); every knob is declared in [`examples/agent-hook-plugin/lib/config-schema.mjs`](../agent-hook-plugin/lib/config-schema.mjs). `syncTurns` still works wherever `autoCapture` is written. `OPENVIKING_DEBUG_LOG` writes JSON Lines debug records to that path (`OV_DEBUG_LOG` is a deprecated alias kept for existing setups).

### 4. Start Pi

```bash
pi
```

The extension shows an `[OpenViking]` status line on startup. The server's own MCP tools (`openviking_search`, `openviking_remember`, and the rest of whatever it exposes) are registered automatically. Memories persist across sessions — no additional setup.

## Configuration Reference

The settings below are specific to pi or behave differently on pi. They live in `ovcli.conf`'s `plugin` section, or in the `plugin.pi` override. Defaults are shown. Shared recall, capture, commit and session-start settings are listed in [client configuration](../../docs/en/configuration/02-client.md#plugin-settings).

| Field                    | Default    | Description                                                              |
|--------------------------|------------|--------------------------------------------------------------------------|
| `recallLedger`           | `true`     | Persist injected blocks and re-apply them to historical user messages so provider prompt-prefix caches keep hitting |
| `captureToolResults`     | `false`    | Declared in the shared schema, but this extension never reads it: capture keeps every structured tool part, so tool results are captured either way, bounded by `captureToolMaxChars` |
| `commitTokenThreshold`   | `100000`   | Pending-token threshold the server commits at (set as the session's auto-commit policy); not used with takeover on |
| `logLevel`               | `"error"`  | `"silent"`, `"error"`, or `"info"`                                      |
| `debugLogPath`           | `""`       | Write JSON Lines debug records to this path; empty disables the log      |

### Recall injection ledger

Pi's `context` hook hands extensions a deep copy of the session messages, so an injected `<openviking-context>` block is never written back to session storage. Without compensation, every request's history diverges from what the provider saw last turn, and strict-prefix prompt caches (DeepSeek and other OpenAI-compatible providers) miss from the first injected message onward (#4137). The ledger records exactly which block was injected into which user message (keyed by stable Pi entry id + content hash) in `~/.openviking/pi-recall-ledger/<session>.json` and re-applies them on every request, keeping the prefix byte-identical across turns while the newest message still gets fresh, current-query recall. Disable with `"recallLedger": false` or `OPENVIKING_RECALL_LEDGER=0`. Losing the ledger file only costs one cache miss; alignment resumes on the next turn. Stable entry ids let compacted retained messages and `/tree` branches recover their own original blocks even when active-context positions change.

### Context takeover

Takeover is disabled by default; Pi manages compaction. When explicitly enabled, OpenViking commits archived history, reads the overview of that exact archive, then the `context` hook replaces covered conversation turns with a synthetic `[OpenViking Session Context]` user message while keeping the recent live tail. The boundary advances only after every captured message in the cut has reached the server and the new archive has a non-empty overview. Permanent capture gaps leave the local history with Pi.

Takeover never waits for the summary inside a turn: pi hosts cap each extension event handler at 30s, so a summary that is not ready yet is checked once per later turn and before the next prompt. An archive the server marks finished or failed without a summary (for example with Working Memory disabled) is dropped instead of being checked forever.

When `openviking_list` and `openviking_read` are active, the injected overview also includes the archive URI and a short recovery instruction. `openviking_list` locates the archive and `openviking_read` reads `messages.jsonl` in `offset` / `limit` chunks. This file contains captured historical messages; semantic search does not return the archive source verbatim, and capture may have sanitized, filtered or truncated the original Pi transcript.

| Field                    | Default    | Description                                                              |
|--------------------------|------------|--------------------------------------------------------------------------|
| `takeoverEnabled`        | `false`     | Let OpenViking own long-term context through the `context` hook. Env: `OPENVIKING_TAKEOVER` |
| `takeoverTokenThreshold` | `30000`    | Synced-token pressure that triggers commit and boundary advance           |
| `takeoverKeepRecentTurns`| `3`        | Recent user turns retained in full fidelity                              |
| `takeoverOverviewBudget` | `3000`     | Token budget for the injected archive overview                           |
| `takeoverOverviewPollMs` | `2000`     | Delay between overview reads while answering pi's compaction             |
| `takeoverOverviewPollMax`| `15`       | Max overview reads for pi's compaction; capped by the 25s handler budget |

### Session-start context on pi

The profile block is built at session start and added to pi's system prompt on every turn. The model reads a skill's `SKILL.md` with `openviking_read` before following it.

`bypassSessionPatterns` globs follow the shared matcher: `*` stops at a path separator and `**` crosses them, so a bare path does not match its subdirectories; write `"/tmp/scratch**"` to cover a directory tree.

### Secret sealing

| Field                    | Default    | Description                                                              |
|--------------------------|------------|--------------------------------------------------------------------------|
| `sealSecrets`            | `false`    | Keep secrets the OpenViking server knows out of what the model sees, and give tools the real values. Env: `OPENVIKING_SEAL_SECRETS` |
| `enrollToolSecrets`      | `false`    | With `sealSecrets` on, also store new secrets found in tool results (not only in what you type). Env: `OPENVIKING_ENROLL_TOOL_SECRETS` |

None has a workspace key, so a repository's committed `.openviking/config.json` cannot turn them off; set them in `ovcli.conf`'s `plugin.pi` (or `plugin`) section or through the environment. Sealing needs OpenViking server 0.5.7 or newer (a development build such as `0.5.7.dev44` counts as 0.5.7): on the first hook that needs it, the extension reads the server's version from `/health` once for the session and compares it with the feature table it ships (`shared/server-features.json`).

With `sealSecrets` on, the extension calls the server at three points:

- **What you type** (`input`): registered secrets are replaced with their references (`{{ov_privacy:…}}`), and tokens the server's detector recognises are stored under `viking://~/privacy/auto/…` and replaced too. pi stores and sends the sealed text. For reusable secrets, a note asks the model to save the entry with `ov privacy upsert` if the CLI is available for this account. Otherwise the model keeps using the original reference. Empty input is left alone; text starting with `/` is sealed as well, because everything that reaches `input` (skill and template arguments included) goes to the model. When sealing cannot be done, the message is not sent and you are told why.
- **Tool results** (`tool_result`): every text block, the persisted `details` and `structuredContent` are sealed (with `enroll` only when `enrollToolSecrets` is on); images are left as they are. When sealing cannot be done, the result is replaced with a short "withheld" text and marked as an error, so the model never sees the original.
- **Tool arguments** (`tool_call`): a reference the model wrote is replaced with the real value for the tool that runs, after the server resolved it and a round trip through the seal endpoint gave the same reference back. pi keeps what the model wrote in the session. OpenViking's own tools (`openviking_*`), agent-spawning tools (`subagent`, `agent`) and any string containing an `ov privacy` command get the references as written. A reference the server does not know is left as it is; any other failure blocks the call with a reason.

Sealing cannot be done when the server is older than 0.5.7, its `/health` fails (the version is unknown), or a seal or resolve call fails (unreachable, an error, a bad answer, a timeout). Each of these stops at the points above. The message pi shows names the reason (for a version, the required and the actual one) and what to do: upgrade or reach the server, or turn `sealSecrets` off. To a server that is too old or whose version is unknown, no seal or resolve call is made at all. The version is read again for the next message, so sealing resumes once the server can seal.

The model is also told, in the system prompt of every turn, how references work. The session file holds references, not the values.

Not covered, because it reaches the model without passing these events: the system prompt and context files (`AGENTS.md`), the text of skills and prompt templates (`/skill:…`, `/template` expand after `input`), recall blocks injected from OpenViking, compaction and branch summaries pi asks the model for, and history written before sealing was turned on. A bypassed directory does no sealing either. A tool this extension did not register counts as OpenViking's only when its name contains `openviking`, so an OpenViking MCP server bridged in under another name gets the values in place of the references in its arguments.

## Architecture

```
┌──────────────────────────────────────────────────────┐
│                    Pi Coding Agent                    │
│                                                      │
│  session_start  before_agent_start  context  turn_end│
│  session_before_compact  session_shutdown            │
└────────┬──────────────────┬───────────┬──────────────┘
         │                  │           │
         │  ┌───────────────▼───────────▼────────┐
         │  │   extension modules (.ts)           │        OpenViking
         │  │   host / recall / takeover → flow   │──────►  REST API
         │  └─────────────────────────────────────┘        (recall, session
         │                                                  capture, commit,
         │                                                  takeover)
         │  ┌──────────────────────────────────────┐
         └──►  tools.ts + lib/mcp-bridge.mjs       │──────►  OpenViking
            │  the server's own tools/list,        │         /mcp endpoint
            │  prefixed openviking_                │         (model tools)
            └──────────────────────────────────────┘
```

The extension's TypeScript files are loaded by pi's `jiti` transpiler without a build step. Capture, commits, recall and the session opening run through the shared flow every OpenViking harness runs; context takeover also uses the REST API directly. Model-facing tools use the official `@modelcontextprotocol/client` SDK over Streamable HTTP and mirror the server's `/mcp` catalogue. Configuration and identity headers reuse the shared library.

MCP initialization and tool discovery share a 5-second deadline. Each tool call uses `timeoutMs` (15 seconds by default), including any reconnection. Credentials and connection settings are reloaded before calls; a transport failure is returned immediately and the next call reconnects. Calls are never automatically replayed. Cancellation ends the client's wait and cannot undo a write already accepted by the server.

When the model calls `openviking_session_history` without `session`, the extension fills it with the current session's OV id. Arguments are checked against the server's original schema before pi's own validation. Invalid nulls, scalar-to-array substitutions and stringified JSON are rejected rather than repaired. Text results share a 50 KiB / 2000-line limit across all content blocks.

### Event Flow

| Pi Event               | Extension Action                                                                 |
|------------------------|----------------------------------------------------------------------------------|
| `session_start`        | Native pi prefetches session context; operation-scoped hosts defer to `before_agent_start` |
| `input`                | With `sealSecrets`: seal the typed text; stop it when sealing fails              |
| `before_agent_start`   | Idempotent startup for `pi -c` + queue the current prompt for recall; with `sealSecrets`, add the sealing paragraph and the turn's enrollment note |
| `context`              | Run current-prompt recall after UI rendering, then inject takeover and recall context |
| `tool_call`            | URI guard, then with `sealSecrets`: put the real values in for references         |
| `tool_result`          | With `sealSecrets`: seal the result (or withhold it), then the viking:// notice   |
| `turn_end`             | Flow capture of the branch (sent or queued) → maybe advance boundary              |
| `session_before_compact`| Takeover mode returns OV overview as pi compaction summary; otherwise the flow captures and commits |
| `session_shutdown`     | Persist takeover state, or the flow's final capture and commit                   |

Hosts that abort an event's `ctx.signal` when its handler returns are initialized inside the awaited `before_agent_start` handler. This keeps the first prompt's recall on a live context. On such hosts the first prompt may wait for the health check and profile fetch; native pi retains the `session_start` prefetch.

Startup replays older pending writes in the background, without retaining the host's event context. The footer shows `replay …` while this runs. Turns completed during replay are written to the durable pending queue in branch order; takeover and commits wait until replay and the current session's queued writes are delivered. Distinct Pi entries with identical text keep separate queue records, while retrying one entry reuses its record. A failed replay shows `replay ✗` and `/viking` reports the error; commits remain blocked so an incomplete archive is not presented as complete.

If the session shuts down before replay finishes, captured turns stay queued and the ordinary final commit is skipped. Because an in-flight replay may drop an older write after shutdown, the extension persists a conservative capture gap in Pi's session history. Continuing **the same Pi session** can replay pending writes and capture new turns, but automatic, manual, and shutdown commits stay blocked for that session even when those writes later succeed. The extension does not clear this gap automatically; start a new Pi session for future automatic commits and reconstruct the old session manually if its archive is needed. The already-started background replay may continue processing older disk entries after shutdown, including a previously queued commit, but it never uses the retired event context or starts a new commit for this turn. Takeover leaves compaction to Pi when delivery is unconfirmed.

A permanent server rejection or a permanent loss during replay also persists a capture gap in ordinary mode. The footer shows `capture ✗`, `/viking` reports `capture: unavailable or incomplete`, and the commit block survives a restart of the same Pi session.

Capture and takeover require a working `SessionManager.getBranch()`. An empty branch during startup is normal, so the extension checks after a completed turn. If the branch is still empty, the footer reports `capture ✗` (and `takeover ✗` when enabled), `/viking` reports the unavailable history, and manual, compaction and shutdown commits are skipped in both ordinary and takeover modes. Recall remains available. A later nonempty branch clears the warning and resumes capture. Hosts such as PI-Desktop that expose a permanently empty branch can use recall but cannot supply the history needed for capture or takeover.

### Recall: Synchronous, Not Stale

Unlike Hermes's stale prefetch (recall from previous turn's query, injected one turn late), this extension searches OpenViking with the **current** user prompt via pi's `context` event. Pi renders the submitted user message before this hook, so recall latency does not hold the message off-screen. Results are still injected into the same model turn as `<openviking-context>` blocks. This means:

- **First turn** of a session gets relevant context immediately
- **Topic switches** within a session get correct recall
- No waiting for the next turn to see relevant memories

## LLM Tools

The extension keeps no tool catalogue of its own. At session start it asks the server's `/mcp` endpoint for `tools/list` and registers one pi tool per descriptor it gets back, named `openviking_` + the server's own name, with the server's description and argument schema. A server that gains, drops or re-documents a tool changes pi's tool surface at the next session, with no extension release.

The table shows examples of tools the server can provide.

| Tool                        | Description                                                             |
|-----------------------------|-------------------------------------------------------------------------|
| `openviking_find`           | Fast ranked retrieval across memories, resources and skills             |
| `openviking_search`         | Deep retrieval with session context and intent analysis; `mode="context"` returns an assembled block |
| `openviking_read`           | Read one or more `viking://` file URIs, with line-based `offset`/`limit` |
| `openviking_download`       | Get a one-time URL for fetching a file's original bytes with `curl`     |
| `openviking_list`           | List one sorted page under a `viking://` directory                      |
| `openviking_tree`           | Show a recursive directory tree, optionally with abstracts              |
| `openviking_remember`       | Submit messages for long-term memory extraction; returns the background extraction `task_id` right away |
| `openviking_write`          | Write text to a `viking://` file                                        |
| `openviking_edit`           | Replace an exact string in an existing `viking://` file                 |
| `openviking_add_resource`   | Ingest a URL, repository or local file as a resource                    |
| `openviking_grep`           | Regex search inside `viking://` files                                   |
| `openviking_glob`           | Find `viking://` files matching a glob pattern                          |
| `openviking_rm`             | Permanently delete a resource or memory by exact URI                   |
| `openviking_mv`             | Move or rename a resource or memory                                   |

Use `/viking` to check how many tools registered for your server. Follow the names advertised by `tools/list`. Older servers may offer `openviking_forget` instead of `openviking_rm`. Check any tool allowlists or exclusions when upgrading.

`openviking_rm(uri, recursive=false)` deletes a resource or memory immediately. Show the exact URI and wait for the user's approval before calling it. If the user cancels, skip the call. Set `recursive=true` only with explicit approval to delete the whole subtree.

For `openviking_mv(from_uri, to_uri)`, include the new name in the full destination URI. This merges directories and overwrites files at matching paths. Delete skills with `ov skills remove <name>`.

For auto-refresh watches, list tasks with `ov task watch ls` and cancel a specific watch with `ov task watch rm <target-uri>`.

The extension also ships the `openviking-memory`, `openviking-skills`, `ov-experience-memory`, and `openviking-rule-search` skills, and `ov-memory-doctor`, which runs the extension's doctor. It adds them through pi's `resources_discover` event, and leaves them out when `mcpEnabled` is `false`.

For Rule checks, follow `openviking-rule-search` with a Python SDK or trusted HTTP client already authorized for the same server and user. With built-in MCP alone, report the check as unavailable. General search cannot verify Rules.

If an older server still advertises `rule_search`, the bridge applies the 50 KiB / 2,000-line inline budget to its results. Delivery stops between complete Rule blocks so no condition or exception is cut off. Check any omitted Rules marked by `delivery.complete=false` before acting.

The canonical `/viking` command (type `/viking` in pi's chat) displays session info, how many tools registered — or the handshake error when none did — and accepts `commit` for manual synchronous commit.

## Upgrading from 0.3.x

0.4.2 makes context takeover conservative: it keeps Pi's system/tool state, anchors the trim boundary on a Pi entry id, waits for confirmed capture delivery, reads the overview belonging to the exact new archive without blocking a turn on it, and exposes a paginated archive-recovery hint when the required MCP tools are active. Sessions with a permanent capture gap stay on Pi's native compaction. A boundary saved by 0.4.1 or earlier is converted on the first request.

0.4.0 replaces the seven hand-written `viking_*` REST tools with the server's own MCP tool surface. There is no alias period: the old names are gone.

- **Tool names.** Every tool is now `openviking_` + the server's own name: `viking_search` → `openviking_search`, `viking_read` → `openviking_read`, `viking_remember` → `openviking_remember`, `viking_forget` → `openviking_forget`, `viking_add_resource` → `openviking_add_resource`. `viking_browse` is covered by `openviking_list`, `openviking_tree` and `openviking_glob`; its stat mode and `viking_archive_expand` have no successor.
- **`--tools` / `--exclude-tools` allowlists.** pi matches those by exact name, so an allowlist that still says `viking_search` drops the tool silently instead of erroring. Rename the entries by hand.
- **`remember` is its own session.** It used to append a message to the live pi session and wait for that session's commit. The MCP tool opens a dedicated `mcp-store-*` session, writes the messages and commits it immediately, so what you asked to remember goes into extraction on the spot.
- **`read` returns full text only.** The `level="abstract"` and `level="overview"` tiers are gone, and MCP `read` cannot read a directory's overview — `.overview.md` does not appear in `list` either. Use `openviking_search(mode="context", detail="overview")` or `openviking_tree(include_abstract=true)` instead. Context takeover is unaffected: the extension still fetches the archive overview itself over REST.
- **`forget` is URI-only.** It deletes the URI it is handed. The old deletion-by-query path, with its score > 0.8 guard and its `recursive=false` default, went with the tool that had it.
- **`add_resource` and local files.** For a filesystem path the server answers with a one-time upload URL, and the model has to POST the file there with `bash`. Remote URLs still ingest directly. This is how every other MCP harness behaves.
- **A ROOT api key now leaves the session with no tools.** Root keys are refused on `/mcp` with 403. Before, the REST tools registered and every call came back empty; now nothing registers, the status line shows `tools ✗`, and `/viking` names the 403. Create a user or admin key and put that in `ovcli.conf`.
- **`mcpEnabled: false` now applies to pi.** The shared key in `ovcli.conf`'s `plugin` section already turned the MCP surface off for other harnesses. Set for pi it means no handshake and no tools — and that is not reported as a failure; recall, capture and takeover carry on.
- **Already running pi-mcp-adapter?** Do not also point it at OpenViking. The same tools would then appear twice in one session under two different names.

A failed handshake never fails startup: recall, session sync and takeover keep working, the session simply has no OpenViking tools. The bridge retries on a later turn, so a server started after pi is picked up without restarting pi.

## Compared to Pi's Built-in Memory

Pi has a built-in `MEMORY.md` file system. This extension **complements** it:

| Feature      | Built-in `MEMORY.md`              | OpenViking extension                              |
|--------------|-----------------------------------|---------------------------------------------------|
| Storage      | Flat markdown                     | Vector DB + structured extraction                 |
| Search       | Loaded into context wholesale     | Semantic similarity + ranking + token budget      |
| Scope        | Per-project                       | Cross-project, cross-session, cross-agent         |
| Capacity     | Context-limited                    | Unlimited (server-side storage)                   |
| Extraction   | Manual rules                      | LLM-powered entity / preference / event extraction|
| Subagents    | Same as parent                    | Isolated session + typed agent namespace          |

## Extension Structure

See [DESIGN.md](./DESIGN.md) for what each module is responsible for, how the modules meet pi's events, and the design ancestry shared with the other OpenViking plugins.

```
pi-coding-agent-extension/
├── config.ts            # Config loader (shared schema + ovcli.conf layers)
├── client.ts            # OpenViking HTTP client (fetch + response envelope)
├── host.mjs             # What pi's events and payloads mean to the shared flow
├── decode.mjs           # A pi branch -> captured turns, and the cursor
├── recall.ts            # Places the flow's recall block in each request
├── takeover.ts          # Thin pi binding around lib/takeover-core.mjs
├── tools.ts             # Publishes the server's MCP tools as pi tools
├── lib/mcp-bridge.mjs   # Official SDK connection lifecycle
├── lib/mcp-result.mjs   # pi content conversion and output limit
├── lib/takeover-core.mjs # Pure context-takeover state machine
├── lib/recall-ledger.mjs # Injected recall blocks, replayed to keep prompt caches warm
├── lib/seal-adapter.mjs # Secret sealing on input, tool_call and tool_result (shared/seal-core.mjs)
├── index.ts             # Extension entry point (event handlers + /viking command)
├── scripts/ov-memory-doctor.mjs # Client-side doctor (install, config, connection)
├── skills/              # generated by memory-plugin-shared/sync.mjs
├── package.json         # Name and version (the User-Agent's, and the release gate's)
├── DESIGN.md            # Module-by-module design, including context takeover
└── README.md
```

TypeScript is loaded directly by pi's jiti transpiler. The official MCP client is installed from the committed npm lockfile; node_modules is not bundled in marketplace archives.

## Troubleshooting

Run the doctor first. It checks the extension install, the client configuration, and the server connection, and lists a fix for every problem it finds (`--json`, `--offline`, `--timeout <ms>`, `--no-color`); the `ov-memory-doctor` skill runs it from inside a session:

```bash
node ~/.pi/agent/extensions/openviking/scripts/ov-memory-doctor.mjs
```

| Symptom                                 | Cause                                                | Fix                                                         |
|-----------------------------------------|------------------------------------------------------|-------------------------------------------------------------|
| Extension not loading                   | `enabled: false` in `ovcli.conf`'s `plugin` section  | Set `"enabled": true`                                       |
| No recall on first prompt               | OpenViking server not running or wrong URL           | `curl http://localhost:1933/health`                         |
| Tools not showing after `pi -c` resume  | Known pi issue (tools not re-registered on resume)   | Workaround built in — tools register in `before_agent_start`|
| Extension crashes on load               | Wrong OV server URL or network issue                 | Check `logLevel` and server accessibility                   |
| No memories extracted                   | Wrong embedding/extraction model in OV config        | Check OV's `embedding` / `vlm` configuration                |
| Takeover never advances                  | Pending addMessage replay or commit failed, or the archive summary never arrives (Working Memory disabled on the server) | Set `OPENVIKING_DEBUG_LOG=/tmp/ov-pi.log` and retry `/viking commit` |
| `/viking commit`: `nothing new to archive … (all_within_keep_window)` | The server already archived everything older than the last `takeoverKeepRecentTurns` user turns (an earlier archive whose summary failed, a native-compaction archive, or a 0.3.x commit) | Nothing to fix; the next commit archives once more user turns accumulate. If it follows `archive_NNN failed on the server`, check the server log for the Phase 2 (Working Memory) error |

## License

Apache-2.0 — same as [OpenViking](https://github.com/volcengine/OpenViking).

Startup replay uses an independent transport and does not hold the first turn's recall. Turns completed during replay enter the durable queue in branch order. A host whose session branch stays empty reports capture and takeover as unavailable in the footer and `/viking`; a later nonempty branch clears this limitation. An unresolved replay at shutdown records a conservative capture gap before the handler returns.
