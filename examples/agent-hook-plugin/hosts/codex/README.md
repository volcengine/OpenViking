# OpenViking Context Plugin for Codex and TraeCode CLI 2.0

> **Working memory is now opt-in.** Update installed plugins separately from the OV server, then restart the host. Existing explicit settings still take precedence. See the [default-off upgrade guide](../../docs/en/guides/working-memory-default-off.md) for native history, re-enabling WM, and old-conversation handoffs.

Persistent context for [Codex](https://developers.openai.com/codex), powered by [OpenViking](https://github.com/volcengine/OpenViking).
TraeCode CLI 2.0 supports the same plugin format; use the shared installer's dedicated `--harness trae-cli` entry.

> **Requires an OpenViking server with `viking://~` home-alias support.** Recall targets the
> caller's own context space through `viking://~/memories` and `viking://~/skills`; the uid-less
> `viking://user/memories` shorthand is rejected by newer servers.

Codex is a host of the merged plugin in `examples/agent-hook-plugin`, next to [Claude Code](../claude-code): every hook runs `scripts/hook.mjs <Event> codex` on the shared `lib/flow/`. It hooks Codex's lifecycle to:

- **Session-start profile injection** on `startup`, `clear`, and `resume`: load `profile.md` plus abstract-annotated indexes of `preferences/` and `entities/` through the shared CJK-aware profile builder, followed by an `<available-skills>` catalog of your own and account-shared OpenViking skills.
- **Auto-recall** relevant context (memories, resources and skills) on every `UserPromptSubmit` and inject them via `hookSpecificOutput.additionalContext`
- **OV-Usage source summaries** after each answer: show sources made available through automatic recall and explicit OpenViking lookups, with optional source URI and query details.
- **Incremental capture on `Stop`** (turn end): append the new user/assistant turns to a deterministic OpenViking session id `cx-<codex_session_id>`. The plugin does not commit at `Stop`: the session carries an auto-commit policy, and the server commits by its pending-token threshold and idle time.
- **Commit on `PreCompact`**: trigger OpenViking's memory extractor on the full pre-compact transcript before Codex summarizes it.
- **Commit on `SessionEnd`** (Codex ≥ 0.145): when a thread shuts down gracefully, catch up any turns `Stop` never sent and commit the OV session, so the extractor runs on the whole conversation the moment you leave.
- **No client-side sweep**: a session that ends without `SessionEnd` (signals, crashes, older Codex) is committed by the server's auto-commit policy. `source=resume` never commits; if the OV session was already committed, it combines the profile block with the latest archive summary for continuity.

It also starts a local stdio MCP proxy that forwards to OpenViking's native `/mcp` endpoint with credentials resolved from env / `ovcli.conf`, so the model has direct access to the server's retrieval, memory, resource, skill (`add_skill`), watch, filesystem, and code-navigation tools.

## Quick Start

There are two install paths. **Pick one — don't mix them** (both surface the same `openviking-memory` plugin; enabling it from both would run the hooks twice). The **one-line installer (A)** is the recommended path for most users; the marketplace install (B) is useful when you already manage `~/.openviking/ovcli.conf` yourself.

### A. One-line installer — `curl | bash` (recommended)

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --harness codex
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

On Windows (Beta), in PowerShell:

```powershell
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --harness codex
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

For TraeCode CLI 2.0:

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --harness trae-cli
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

On Windows (Beta), in PowerShell:

```powershell
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --harness trae-cli
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

Claude Code and Codex share this installer (drop `--harness codex` to pick interactively). It asks for your OpenViking server and API key, checks the server, shows what it will change and waits for your confirmation. It:

1. Checks `codex` and Node.js 18+ (22+ on Windows; the plugin itself wants Codex's bundled Node 22+ at runtime)
2. Sets up `~/.openviking/ovcli.conf` interactively
3. Registers the `openviking` marketplace — a git repository on the OpenViking release, which Codex upgrades when it starts; the release's plugin bundle if that fails, or this checkout when run from one — and enables `openviking-memory@openviking` with `features.plugin_hooks = true`
4. Keeps the checked-in stdio `hosts/codex/.mcp.json` intact; the shared `servers/mcp-proxy.mjs` reads your active `ovcli.conf` at runtime
5. Runs plugin-list and stdio MCP validation

After install:

```bash
codex             # first run: pick "Trust all and continue" at the hook review prompt
```

Startup may stop at a hook review prompt — pick **Trust all and continue**. Every later update that touches a hook asks again, for however many changed. Choosing *Continue without trusting*, or skipping the prompt, leaves the hooks off: MCP tools still work, but recall and capture never fire. Two independent switches have to be on to get them back: `/hooks` (hook trust and on/off) and `/plugins` (the plugin's own enabled state). The same applies to TraeCode CLI 2.0, which runs this plugin under `trae-cli`.

### B. Codex marketplace install

This path uses the same checked-in stdio MCP proxy as the installer path. Authenticated and remote/cloud servers work when `~/.openviking/ovcli.conf` or the relevant `OPENVIKING_*` env vars are present in Codex's environment.

The repo ships a Codex marketplace catalog at `.agents/plugins/marketplace.json`, so you can install with Codex's native commands:

```bash
# 1. add the OpenViking marketplace
codex plugin marketplace add volcengine/OpenViking

# 2. install the plugin from that marketplace
#    (older Codex builds spell this `codex plugin install`)
codex plugin add openviking-memory@openviking
```

Then enable plugin hooks (if your Codex build doesn't already) by adding to `~/.codex/config.toml`:

```toml
[features]
hooks = true
# plugin_hooks = true  # for older Codex releases
```

Finally start Codex and trust the plugin hooks once:

```bash
codex            # then trust the hooks at the startup prompt, or via /hooks
```

> **Requirements & notes**
>
> - **Codex version**: this path relies on Codex injecting and inline-substituting `${PLUGIN_ROOT}` in plugin hook commands (current Codex does both). On an older Codex that doesn't substitute `${PLUGIN_ROOT}`, the hook script paths won't resolve — use path **A**.
> - **Catalog source**: the catalog entry (`.agents/plugins/marketplace.json`) uses a relative source (`./examples/agent-hook-plugin`). `codex plugin add` therefore installs the plugin from the same marketplace snapshot/ref that you added. This keeps fork, branch, tag, and upstream-main installs reproducible and testable without rewriting the catalog.

This path works out of the box against an unauthenticated local OpenViking at `http://127.0.0.1:1933`. For remote/cloud servers, create `~/.openviking/ovcli.conf` with `url`, `api_key`, and optional `account` / `user`; the proxy reads it when Codex starts.

### Manual setup

If you don't want the installer touching your rc, do these things yourself:

1. **Write `ovcli.conf` once** so hooks and MCP share the same connection:

   ```json
   {
     "url": "https://your-openviking-server.example.com",
     "api_key": "<your-api-key>",
     "account": "my-team",
     "user": "alice"
   }
   ```

   Or run the bundled interactive wizard: `node hosts/codex/setup.mjs` (from the plugin directory).

2. **Add the plugin** via the remote marketplace (path B above), or via a local directory marketplace: `codex plugin marketplace add <checkout>/examples` reads `examples/.agents/plugins/marketplace.json` and yields the same `openviking-memory@openviking` id. `hosts/codex/hooks.json` needs no rendering on modern Codex: it uses the native `${PLUGIN_ROOT}` token, which Codex injects into the hook env and substitutes inline.

## Configuration

Connection / identity source (applies to hooks, MCP, and `ov` commands run inside Codex):

1. **Default (auto)**: env-var credentials (`OPENVIKING_URL` / `OPENVIKING_BASE_URL`, `OPENVIKING_API_KEY` / `OPENVIKING_BEARER_TOKEN`, `OPENVIKING_ACCOUNT`, `OPENVIKING_USER`, `OPENVIKING_PEER_ID`) win when any is set; otherwise the active `ovcli.conf` is used: `OPENVIKING_CLI_CONFIG_FILE` or `~/.openviking/ovcli.conf`. With no credential env vars set, `ov config switch <name>` changes the active credentials for the CLI, hooks, MCP, and child `ov` commands together.
2. **Forced**: set `OPENVIKING_CREDENTIAL_SOURCE=cli` to force `ovcli.conf`, or `OPENVIKING_CREDENTIAL_SOURCE=env` to read env vars only, with neither config file.
3. **Fallback**: without credential env vars or an ovcli config, `ov.conf` is used (`server.url` / `server.root_api_key` plus legacy `codex.*` tuning); then `http://127.0.0.1:1933` unauthenticated.

The MCP proxy loads its connection through the same `loadConfig()` as the hooks, so the model tools and lifecycle hooks use the same target and key, including one set only in ovcli.conf's `plugin.codex` section. Codex passes the proxy only the variables `.mcp.json` lists, and that list covers every variable the connection reads.

Auth is sent as `Authorization: Bearer <api_key>` to both the REST API (used by hooks) and the `/mcp` endpoint (used by the model), and as nothing else — the hooks used to repeat the key as `X-API-Key`, which a gateway of your own can still add if it needs one. `account` and `user` go out as `X-OpenViking-Account` / `X-OpenViking-User` only in trusted mode; an `api_key` server reads both out of the key and ignores the headers.

By default the hooks derive the peer from git rather than from where the repository happens to sit: the normalized `origin` URL, else the repository root path. Outside a repository nothing is sent, and what is remembered there goes to your user-level space at `viking://user/<you>/memories`. In `/Users/x/Dev/OpenViking/examples/agent-hook-plugin` with origin `git@github.com:volcengine/OpenViking.git` the peer is `github.com-volcengine-openviking`, and it stays that from any subdirectory, worktree, machine or clone. Every clone of one repository therefore shares one project memory; a fork has a different origin and stays separate, and `gh pr checkout` of an external PR leaves `origin` alone, so reviewing one does not move the identity. Derivation is pure filesystem work — no `git` subprocess — so it also holds where `git` is missing from `PATH` or would refuse the repository over dubious ownership. Hooks pass the effective peer as `peer_id` for captured session messages and as `X-OpenViking-Actor-Peer` for retrieval and filesystem calls.

`OPENVIKING_PEER_SOURCE` (or `plugin.peerSource` / `plugin.codex.peerSource` in `ovcli.conf`, or `peer.source` in a workspace config file) picks the rule:

| Value | Meaning |
|---|---|
| `git` | Default. Same as `["{git_remote}", "{git_root}"]`: normalized origin, else repository root. Outside a repository nothing is sent. No prefix is added. |
| `cwd` | The previous behaviour, byte for byte — every non-letter-or-digit character becomes `-`, so `/Users/x/Dev/OpenViking` becomes `-Users-x-Dev-OpenViking`. |
| `none` | Send no peer at all; `OPENVIKING_WORKSPACE_PEER=0` and `codex.workspacePeer=false` still mean this. |
| a template | `"git-{git_remote}"`, `"team-{dir}"`, or a list tried in order; a template with an empty variable falls through to the next. |

The variables are `{git_remote}`, `{git_root}`, `{cwd}` and `{dir}` — see [Workspace Peers](../memory-plugin-shared/README.md#workspace-peers) for what each resolves to. `{git_root}` is empty outside a repository; `{cwd}` is never empty but sits in no default chain, so a bare path becomes a peer only when you ask for one; `{dir}` is the workspace root's directory name — the repository root, or the directory holding `.openviking/config.json` — and is empty when the directory is not a workspace.

To give a directory that is not a repository its own peer, create `.openviking/config.json` there holding `{"version": 1, "peer": {"id": "my-project"}}`.

Set `actor_peer_id` in `ovcli.conf` (or `OPENVIKING_PEER_ID` with `OPENVIKING_CREDENTIAL_SOURCE=env`) to pin an explicit peer instead of deriving one. The legacy `codex.peerId` / `codex.peer_id` fields in `ov.conf` still resolve as a fallback.

Upgrading from the path-derived peer needs no action: memories written under the old id stay reachable. With the default `peer_scope: "all"` the server's cross-peer sweep already covers them at no cost; with `actor` scope the hooks ask the old peer separately. There is no deadline, and `OPENVIKING_PEER_SOURCE=cwd` restores the old id outright.

Recall defaults to broad mode: global memory, the current workspace, and other workspace memories can all be recalled, with other workspaces ranked lower and rendered later. In this mode, the MCP proxy omits `X-OpenViking-Actor-Peer` so it can read any URI returned by broad recall for the authenticated user.

Set `OPENVIKING_RECALL_PEER_SCOPE=actor` or `codex.recallPeerScope="actor"` for isolation mode, which only sees global memory plus the configured peer. The MCP proxy requires `actor_peer_id` or `OPENVIKING_PEER_ID` in this mode and exits with a configuration error if neither is set. In deployments where one bot serves multiple people, such as zouk, vikingbot, or AstrBot, use isolation mode with an explicit actor peer so sessions cannot read another person's memories.

The checked-in `.mcp.json` contains only a stdio command. It never stores server URLs, bearer-token env mappings, or identity headers, so switching `ovcli.conf` changes the MCP target on the next Codex launch without cache rendering.

### Tuning the plugin

All plugin behavior is controlled by `OPENVIKING_*` environment variables. Connection and identity should normally live in `ovcli.conf`; tuning vars can be exported in your shell rc when you want every Codex launch to pick them up.

```sh
# ~/.zshrc — examples
export OPENVIKING_RECALL_LIMIT=10
export OPENVIKING_RECALL_COMPRESS=1
export OPENVIKING_RECALL_COMPRESS_MODEL=gpt-6-luna
export OPENVIKING_RECALL_COMPRESS_THINKING=low
export OPENVIKING_RECALL_COMPRESS_BASE_URL=https://api.example.com/v1
export OPENVIKING_RECALL_TIMEOUT_MS=120000
export OPENVIKING_CAPTURE_ASSISTANT_TURNS=1
export OPENVIKING_AUTO_COMMIT_ON_COMPACT=1
export OPENVIKING_PROFILE_TOKEN_BUDGET=10000
export OPENVIKING_SKILL_CATALOG=1
export OPENVIKING_SKILL_CATALOG_TOKEN_BUDGET=1200
export OPENVIKING_SESSION_START_MAX_BYTES=9500
export OPENVIKING_DEBUG=1
```

Full list: see `lib/config-schema.mjs`. Tuning fields have `OPENVIKING_*` counterparts and env vars win for those tuning fields.

#### Private-gateway extra headers

Some private OpenViking deployments sit behind a gateway that requires custom headers on every request. The stdio MCP proxy reads those from `OPENVIKING_EXTRA_HEADERS`, a JSON object of scalar values (header name → header value) — see your deployment's gateway docs for the exact header names it expects.

```sh
export OPENVIKING_EXTRA_HEADERS='{"<header-name>":"<header-value>"}'
```

Reserved headers (`Content-Type`, `Accept`, `MCP-Protocol-Version`, `Mcp-Session-Id`, `Authorization`) are dropped with a stderr warning: the proxy owns those and letting an env var override them would break session negotiation or expose the wrong credential. Bad JSON is ignored with a warning rather than crashing the proxy. This env var is scoped to the stdio MCP proxy; hooks read credentials through the ovcli chain and do not consult it.

#### Input filters

Two knobs put an ordered list of regex rules in front of the text the plugin sends: `recallQueryFilters` / `OPENVIKING_RECALL_QUERY_FILTERS` shapes the prompt before it becomes a search query, and `captureFilters` / `OPENVIKING_CAPTURE_FILTERS` shapes every turn on the write path before it is stored.

Rules are sed-style strings applied in order to one piece of text: `s<d>pattern<d>replacement<d>[flags]` substitutes, `d<d>pattern<d>[flags]` drops the text on a match, and `k<d>pattern<d>[flags]` keeps it only on a match (chain them for AND). `<d>` is any punctuation delimiter — `/`, `|`, `#`, `:` — escaped with `\` inside the pattern; flags are `i`, `m`, `s`, `u`, `g`. A `user:` or `assistant:` prefix limits a rule to that role.

```sh
# strip a thinking-keyword prefix, and don't recall on slash / bash-mode prompts
export OPENVIKING_RECALL_QUERY_FILTERS='s/^\s*(ultrathink|think harder?)\s+//i,d|^\s*[/!]|'
# redact tokens before they are stored, and never store /clear or /compact turns
export OPENVIKING_CAPTURE_FILTERS='s/\b(sk|ghp|xoxb)_[A-Za-z0-9_-]+/[redacted]/g,user:d/^\s*\/(clear|compact)\b/'
```

The env vars are comma-separated lists, split before parsing, so a rule needing a literal comma — a bounded `{10,}` quantifier, say — belongs in the `ovcli.conf` array instead, where only trimming happens:

```json
{
  "plugin": {
    "codex": {
      "captureFilters": ["s/\\b(sk|ghp)_[A-Za-z0-9_-]{10,}/[redacted]/g"]
    }
  }
}
```

Rules run top to bottom and the first `d` that matches (or `k` that does not) ends the decision; text a substitution empties is not a drop, just too short to recall on. Filters run before `OPENVIKING_MIN_QUERY_LENGTH` and before the built-in ack / slash-command heuristics. A capture rule shapes what is sent, not what is already stored, and anything already in the pending queue carries the rules that were in effect when it was enqueued; adding a `d`/`k` rule mid-session also shortens the turn list the cursor counts, which reads as a transcript rewrite and replays from the last user turn. On the capture path an `s` rule also rewrites every string value in a tool call's input and a tool result's output, so a redaction rule covers a secret that reached a command or its output; `d`/`k` rules look only at the turn's text. A rule that fails to compile is skipped, never fatal — `ov-memory-doctor` lists the active rules and reports the exact error for the ones it could not parse.

#### Workspace configuration files

A repository can carry its own plugin settings in `<repo-root>/.openviking/config.json`, which the team commits, and `<repo-root>/.openviking/config.local.json`, which stays private and gitignored. A third layer, this machine's entry under `~/.openviking/workspaces/`, outranks both, and all three outrank `ovcli.conf`.

```json
{
  "version": 1,
  "peer": { "source": "git" },
  "recall": { "peer_scope": "actor" },
  "bypass": { "session_patterns": ["**/fixtures/**"] }
}
```

`version: 1` is required; a file declaring another version is skipped with a warning. Schema v1 is `peer.source`, `peer.id`, `recall.enabled`, `recall.peer_scope`, `recall.dedup_turns`, `recall.max_items`, `recall.score_threshold`, `capture.enabled`, `capture.commit_token_threshold`, `bypass.session_patterns`, `usage.view`, `usage.output`, and `labels`. Lists union across layers, and a leading `"!reset"` drops what was inherited. Unknown keys are kept and ignored.

These files are trusted without a prompt, because a hook is non-interactive and an approval gate would mean one command per workspace. What is refused is structural: connection and credential keys (`url`, `api_key`, `account`, `user`, `extra_headers`, …) are stripped with a warning and `${VAR}` is never expanded in them. What a committed file switches off is announced by `$ov-memory-doctor` rather than blocked.

Keep `.gitignore` from ignoring all of `.openviking/`, or `config.json` can never be committed — narrow the rule to `.openviking/media/` and `.openviking/downloads/`. The doctor warns while the blanket rule is in place.

#### Legacy `codex` block in `ov.conf`

Earlier plugin versions configured tuning fields under a `codex` block in `~/.openviking/ov.conf`. That still works for backward compat — every env var above has a camelCase counterpart (`OPENVIKING_RECALL_LIMIT` → `codex.recallLimit`, etc.) — but **new deployments should prefer env vars**: this is the codex CLI's per-machine plugin tuning, and the server-side `ov.conf` is the wrong place for it. (It's read from `ov.conf`, not `ovcli.conf`, by historical accident.)

## Architecture

```
   ┌────────────────────────────────────────────────────────────────────────┐
   │                                 Codex                                  │
   └──┬─────────────────┬────────────────┬──────────────────┬───────────┬───┘
      │                 │                │                  │           │
 SessionStart      UserPromptSubmit    Stop             PreCompact   SessionEnd
 (startup|clear|resume) │              (per turn)           │      (graceful exit)
      │                 │                │                  │           │
 ┌────▼─────────────────▼────────────────▼──────────────────▼───────────▼───┐
 │            scripts/hook.mjs <Event> codex  (lib/flow, hosts/codex)        │
 │  profile + archive │ recall + compress │ append │ append + commit │ commit │
 └────┬─────────────────┬────────────────┬──────────────────┬───────────┬───┘
 │                 │                │                  │           │
      │             ┌───▼────────────────▼──────────────────▼───────────▼──┐
      └────────────►│                OpenViking REST API                   │
                    │ /api/v1/search/{recall,search}                       │
                    │ /api/v1/sessions [+/{id}/{messages,commit}]          │
                    │ /api/v1/content/read                                 │
                    └─────────────────┬───────────────────────────────────┘
                                      │
   Codex ◄── stdio MCP proxy ──► /mcp (find, search, read,
              (env/ovcli.conf)      remember, resources, add_skill,
                                  watches, filesystem)
```

The checked-in `hosts/codex/.mcp.json` starts the shared `servers/mcp-proxy.mjs` with `node` and `OPENVIKING_HOOK_SOURCE=codex`. The proxy keeps stdout protocol-clean, reads the same credential sources as the hooks, sends auth and identity headers to `/mcp`, caches the server `mcp-session-id`, and transparently reinitializes once if the server restarts.

For details on OpenViking's MCP endpoint, tools, and protocol, see the [MCP Integration Guide](../../docs/en/guides/06-mcp-integration.md). The tools list and per-tool semantics are documented there once, not duplicated here.

## How It Works

> See [`DESIGN.md`](./DESIGN.md) for the commit decision tree — it's the source of truth for *which* OpenViking session is sealed by *which* hook event.

### SessionStart profile injection

Codex fires `SessionStart` with one of four `source` values the plugin handles: `startup` (fresh process / `/new` / zouk daemon spawn-without-sessionId), `resume` (`/resume` or short reconnect), `clear` (`/clear` — the previous transcript is orphaned and a new session_id is created), and `compact` (the thread was just compacted; same session_id). No `SessionStart` commits anything.

`hooks.json` registers `SessionStart` with `matcher: "clear|startup|resume|compact"` so codex's dispatcher invokes the hook on all relevant sources. On `resume` and `compact` the hook adds a short `<openviking-context source="session-history">` note naming the `cx-` session and how to look up exact details with the server's `session_history` MCP tool. On `resume` it follows the profile and archive context and is sent even when the server is unreachable; on `compact` it is the only output, and the hook reads no state and calls no server. Set `OPENVIKING_SESSION_HISTORY_POINTER=0` or `plugin.codex.sessionHistoryPointer=false` to turn it off. When Codex passes the calling session in the tool call's `_meta.sessionId`, the MCP proxy fills `session_history`'s `session` with that session's OV id.

On `startup`, `clear` and `resume`, the hook uses the same shared `buildProfileBlock()` implementation as the Claude Code, OpenCode, and pi integrations. It reads the user's `profile.md` and adds URI plus abstract indexes for `preferences/` and `entities/`, with a CJK-aware token budget. The default budget is `10000`; set `OPENVIKING_PROFILE_TOKEN_BUDGET` or `plugin.codex.profileTokenBudget` to change it. Set `OPENVIKING_NO_AUTO_INJECT=1` or `plugin.codex.noAutoInject=true` to disable only this fixed profile/background injection, skill catalog included; per-prompt semantic recall remains controlled separately by `OPENVIKING_AUTO_RECALL`.

The same builder appends an `<available-skills>` block after `<user-profile>` and `<available-memories>`, inside the same `<openviking-context source="session-start">` envelope. One `GET /api/v1/skills?node_limit=200` call returns your own skills and the ones shared with the account under `viking://agent/skills`. Your own skills are listed first, and a shared skill with the same name as one of yours is left out. Each description is cut to about 40 tokens (CJK-aware), and envelope tags inside a description are escaped.

```text
<openviking-context source="session-start">
<user-profile uri="viking://user/default/memories/profile.md">...</user-profile>
<available-memories>...</available-memories>
<available-skills>
  OpenViking skills (stored in OpenViking, not local files). Before following one, read <dir>/<name>/SKILL.md with the OpenViking read tool.
  viking://user/default/skills/
    - pr-review — Review a pull request against the team checklist.
  viking://agent/skills/
    - deploy-runbook — Shared deployment runbook for the payments service.
</available-skills>
</openviking-context>
```

The catalog has its own budget, `OPENVIKING_SKILL_CATALOG_TOKEN_BUDGET` or `plugin.codex.skillCatalogTokenBudget` (default `1200`, range `0`–`20000`), and never draws on the profile budget. Every entry keeps its description when that fits; otherwise the catalog lists names only, ending with `... +N more, search OpenViking skills to find the rest` if even the names do not all fit; when not even one name fits, the block shrinks to the single line `<available-skills>N OpenViking skills; search OpenViking skills to find them.</available-skills>`. Set `OPENVIKING_SKILL_CATALOG=0`, `plugin.codex.skillCatalog=false`, or the budget to `0` to leave the catalog out. With no skills, or against a server without `GET /api/v1/skills`, the block is omitted. The bundled `$openviking-skills` skill tells the model how to find a skill, create or replace one with MCP `add_skill`, install one from Git or a local folder, share one to `viking://agent/skills`, and run a one-time migration of local skills that the user asks for and approves skill by skill.

On `resume`, the hook injects the profile block. If the OV session was already committed, it also reads `/api/v1/sessions/{cx-session-id}/context` and combines the latest committed archive overview into the same `SessionStart` output. The archive block includes a `viking://~/sessions/{cx-session-id}/history/` URI and tells the model to use the OpenViking MCP `read`/`search` tools for exact prior commands, file paths, tool outputs, or messages. Set `OPENVIKING_RESUME_ARCHIVE_INJECT=0` to disable the archive half without disabling profile injection.

### Auto-recall (every UserPromptSubmit)

The `UserPromptSubmit` hook adapts the Codex prompt/session payload and calls the shared
`buildRecallBlockDetailed()` pipeline. The shared core owns context search,
raw-search fallback, ranking, injection budgets, digest selection,
compression caching and URI repair. Codex owns the `cx-<safe-session-id>` mapping,
model/profile selection, CLI execution and the hook deadline.

```json
{ "hookSpecificOutput": { "hookEventName": "UserPromptSubmit", "additionalContext": "<openviking-context>\n...\n</openviking-context>" } }
```

The shared core prefers a server digest and suppresses injection for
`no_relevant` / `NO_RELEVANT_MEMORY`. Local compressor failures retain bounded
retrieved context. Raw fallback uses session-aware search when a session exists,
then retries without the session if all targets are empty; unavailable search
can fall back to `find`. Explicit user targets retain the home-alias fallback.
Local compression receives bounded full leaf content before injection truncation.
Without local compression, `recallPreferAbstract` and the shared token budget
control the fallback (including URI and wrapper overhead).

Each request the hook sends is capped at `OPENVIKING_TIMEOUT_MS`, except the
context search, which uses `OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS` when set and
otherwise gets at least 15s when it runs query expansion (45s with server
rewrite). All the requests of one prompt share a 125s budget. The nested
compressor runs on top of that and is killed after `OPENVIKING_RECALL_COMPRESS_TIMEOUT_MS` (default:
`OPENVIKING_RECALL_TIMEOUT_MS` minus 10s, so 110s). The bundled hook allows 130s;
if search and compression together run past it, Codex drops the hook and the
prompt goes without recalled context. Nested compressor calls disable automatic
OpenViking hooks. A failed compressor is not restarted for a legacy-peer pass
within the same turn. Capture recognizes the shared `<openviking-context>` wrapper
and removes injected context from newly captured messages.

The compressor profile is recreated on every `SessionStart` and cached under `OPENVIKING_CODEX_STATE_DIR` so cross-session config changes are picked up but each `UserPromptSubmit` does not probe models. Default fallback order:

1. configured `OPENVIKING_RECALL_COMPRESS_MODEL` + `OPENVIKING_RECALL_COMPRESS_THINKING`
2. `gpt-6-luna` with thinking `low`
3. `gpt-5.6-luna` with thinking `low`
4. off (deterministic digest, no `codex exec` compression)

Config knobs:

| Env var | Default | Meaning |
|---|---|---|
| `OPENVIKING_RECALL_LIMIT` | `10` | Legacy quota-scaling input; explicit values are converted to six coding quotas, not enforced as a final result cap. |
| `OPENVIKING_RECALL_COMPRESS` | `auto` | `server`: cloud rewrite, never launches `codex exec`; `client`: local only; `auto`: local when available, otherwise cloud; `off` / `0`: uncompressed. `1` aliases `auto`. |
| `OPENVIKING_RECALL_COMPRESS_MODEL` | unset | Custom first-choice compressor model. Set `off` to disable the local compressor (`auto` then uses cloud compression). |
| `OPENVIKING_RECALL_COMPRESS_THINKING` | unset | Custom `model_reasoning_effort`; `default` omits the Codex config override. Alias: `OPENVIKING_RECALL_COMPRESS_REASONING_EFFORT`. |
| `OPENVIKING_RECALL_COMPRESS_BASE_URL` | unset | Base URL for the nested compressor's provider. When unset, the compressor reuses the custom `model_provider` selected in `config.toml`, including its auth settings. |
| `OPENVIKING_RECALL_COMPRESS_MIN_INPUT_CHARS` | `1500` | Skip the nested compressor below this recalled-context size. Set `0` to compress every non-empty result. |
| `OPENVIKING_RECALL_COMPRESS_DETECT_ON_STARTUP` | `1` | Recreate/cache compressor profile in `SessionStart`. |
| `OPENVIKING_RECALL_COMPRESS_DETECT_TIMEOUT_MS` | `15000` | Per-candidate startup probe timeout. |
| `OPENVIKING_RECALL_COMPRESS_DETECT_TTL_MS` | `604800000` | Cache TTL used by `UserPromptSubmit` when reading the latest profile. |
| `OPENVIKING_RECALL_MAX_TOKENS` | `1600` | Token budget the server assembles the context block within, independent of the local compressor input limit. |
| `OPENVIKING_RECALL_DEDUP_TURNS` | `5` | Cross-turn cooldown: URIs served in the last N turns are skipped. |
| `OPENVIKING_RECALL_EVENTS_DECAY_PROTECTION` | `30d` | Auto recall keeps event scores unchanged for this long after the event record was updated and decays them afterward. Set `off` to disable decay, or set another period such as `7d` or `12h`. |
| `OPENVIKING_RECALL_QUERY_EXPANSION` | `auto` | `auto` lets the server widen short prompts using session context; `off` disables it. |
| `OPENVIKING_RECALL_QUERY_FILTERS` | `""` | Comma-separated regex rules applied to the prompt before it becomes a query — see [Input filters](#input-filters). |

Recall now asks the server to assemble the context block in one request
(`POST /api/v1/search/search` with `mode="context"`), so budgeting, detail tiers
and cross-turn dedup are shared with every other harness. Server-owned Context defaults are omitted
unless explicitly configured, so the plugin follows the server instead of copying
values such as `limit=10` or `max_tokens=1600`. An explicit legacy `recallLimit`
is converted to per-category coding quotas, not a final result cap. Values
from 1 through 5 therefore produce an effective total quota of 6, one retrieval
slot for each coding domain. Eligible cache misses still use local `codex exec`
compression on top of whichever path answered.

The `mode="context"` request covers skills as well as memories, from both your own `skills/` and the account-shared `viking://agent/skills`, so a skill that fits the prompt can show up in the digest with its `viking://` URI.

Client-side knobs can also live in `~/.openviking/ovcli.conf` under
`plugin` (shared) or `plugin.codex` (this harness only), or in the workspace
layers; resolution order is env vars → the workspace layers → `plugin.codex` →
`plugin` → the legacy `codex` block in `ov.conf` → defaults.

### Stop (turn end → `add_message`)

The `Stop` hook derives one long-lived OpenViking session id per Codex `session_id` as `cx-<safe-session-id>` and incrementally appends every new user/assistant turn via `/api/v1/sessions/{id}/messages`. The `/messages` endpoint auto-creates the session on first append. Per-codex-session state lives at `~/.openviking/hook-state/codex/<safe-session-id>.json` (`OPENVIKING_HOOK_STATE_DIR`); an older plugin's `~/.openviking/codex-plugin-state/<safe-session-id>.json` is read once as the starting cursor. Capture sanitizes obvious hook noise, metadata wrappers, and plugin-injected `<openviking-context ...>` blocks before append. Tool calls and results become dedicated `tool` parts and `tool_output` is reported verbatim — the server externalizes anything larger than `tool_output_externalization.threshold_chars` (default `20000`) and leaves a synopsis stub plus `tool_output_ref`, so the original stays readable via `/api/v1/sessions/{id}/tool-results`. `OPENVIKING_CAPTURE_TOOL_MAX_CHARS` (default `1000000`) is only a guard against pathological payloads. Configured `captureFilters` rules run last, just before the payload is sent — see [Input filters](#input-filters).

After a write the session carries this config's auto-commit policy (`OPENVIKING_COMMIT_TOKEN_THRESHOLD`, `commitIdleSeconds`), and the server commits when the threshold or the idle time is reached. `PreCompact` and `SessionEnd` commit in the hook, whatever `pending_tokens` is.

### PreCompact (deterministic commit)

When Codex delivers a subagent rollout to a capture hook, its new turns go to `cx-<child-thread-id>` with a separate cursor. Inherited turns stay in the parent session. Set `skipSubagentSessions` to `true` to skip these hooks. This does not install a separate `SubagentStop` hook.

The `PreCompact` hook catches up any turns `Stop` has not captured yet and commits the OV session so the extractor runs against the full pre-compact transcript; the post-compact half is appended to the same `cx-<safe-session-id>`.

### Session end

`SessionEnd` exists since Codex `rust-v0.145.0`. It fires when a thread shuts down gracefully — `/quit`, `/exit`, double Ctrl-C, EOF, and the end of a `codex exec` run — and at TUI exit every thread the process touched gets one, as a burst. `/new` on its own does not end the previous thread; its `SessionEnd` arrives when the process exits.

The `SessionEnd` hook catches up whatever turns the last `Stop` never sent, then commits the OV session so the extractor runs on the whole conversation. Codex budgets the hook at 1s by default and clamps `timeout` in `hooks.json` to 3s, forces `async: true` hooks to run synchronously, and ignores their stdout — far too little for a commit. So the hook detaches a worker that does the catch-up and the commit; Codex deliberately leaves cleanly detached helpers running after a hook exits.

`SessionEnd` does not fire on `SIGTERM`, `SIGHUP`, a closed terminal, `kill -9`, or a crash. When the TUI is attached to a `codex app-server` daemon, it is deferred to thread unload (30 min) or daemon shutdown. Those cases, and Codex older than 0.145 (and any TraeCode CLI build without it), are committed by the server's auto-commit policy.

> **Upgrading to 1.0 (from any 0.x release)**: the hooks file moved to `hosts/codex/hooks.json`, so after the update Codex has no trust record for any OpenViking hook and asks to review them all. Trust them at the startup prompt or in `/hooks`; until then recall and capture do not run, though the MCP tools still work.

## Codex hook output schema

Codex's hook output schema differs from Claude Code's. Notably:

| Hook | Input field of interest | Output channel for context injection |
|------|------------------------|--------------------------------------|
| `SessionStart`   | `source` (`startup`/`resume`/`clear`), `session_id`, `cwd` | `hookSpecificOutput.additionalContext` |
| `UserPromptSubmit` | `prompt`, `session_id`                     | `hookSpecificOutput.additionalContext` |
| `Stop`           | `last_assistant_message`, `transcript_path`, `session_id` | none (the usage report hook may add `systemMessage`) |
| `PreCompact`     | `trigger` (`manual`/`auto`), `transcript_path`, `session_id` | none |
| `SessionEnd`     | `session_id`, `transcript_path`, `cwd`, `reason` (constant `other`) | none — Codex ignores the output; the hook prints `{}` for symmetry |

Unlike Claude Code, **Codex does not support `decision: "approve"`**; only `decision: "block"`. A no-op is `{}` (which is what these hooks emit when there's nothing to add).

## Troubleshooting

Start with the bundled doctor — it checks the install (marketplace, `config.toml` enablement, hook trust records, MCP wiring), the resolved config (which file won, API key shown masked), the connection (reachability, auth, `/mcp`) and the session state left by the hooks, and prints a fix for every finding:

```bash
node "$(ls -d ~/.codex/plugins/cache/openviking/openviking-memory/*/ | sort -V | tail -1)hosts/codex/ov-memory-doctor.mjs"
```

Or invoke the `$ov-memory-doctor` skill in Codex, which runs the same script and walks the report. When the server runs on the same machine (loopback url) the report adds a Server health section — whether anything listens on the port, plugin-only keys in ov.conf that stop the server from starting, and `GET /ready`; everything else server-side (config validation, live embedding probe, native engine, disk) stays with `openviking-server doctor`.

## Testing

There is no `package.json` and no build step, so the suite runs straight through Node's own test runner:

```bash
node --test examples/agent-hook-plugin/hosts/codex/*.test.mjs examples/memory-plugin-shared/*.test.mjs
```

CI runs the same files (`.github/workflows/pr.yml`), so a green local run is the same signal. The Codex decoder and envelopes are pinned by the fixtures under `hosts/codex/fixtures/` (`examples/memory-plugin-shared/hosts.test.mjs`), the shared flow by `flow.test.mjs`, and the Codex-only parts (compressor, usage report, doctor, packaging) by `hosts/codex/*.test.mjs`. The MCP proxy is shared code and its contract is tested once, in `examples/memory-plugin-shared/mcp-proxy-core.test.mjs`.

### Live checks

Two legs need a real server and real Codex auth, so they stay manual. Prerequisites: the `ov` CLI installed and reachable, Node.js 22+, and `~/.openviking/ovcli.conf` (or a per-tenant variant like `ovcli.conf.bob`) pointing at the OpenViking server you want to write to. The plugin sends `Authorization: Bearer <api_key>` from this file, and `X-OpenViking-Account` / `X-OpenViking-User` only in trusted mode.

**Memory extraction landed in the user namespace.** After a session commits, wait ~60 s for OV's extractor, then:

```bash
export OV_CONF=$HOME/.openviking/ovcli.conf.bob   # or whichever tenant
OPENVIKING_CONFIG_FILE=$OV_CONF ov ls viking://user/<your-user>/memories/
OPENVIKING_CONFIG_FILE=$OV_CONF ov read viking://user/<your-user>/memories/profile.md
```

Expect new entries describing the preferences the conversation stated, with timestamps from this run.

**Codex CLI smoke test** (requires codex auth):

```bash
codex plugin marketplace add /path/to/OpenViking-codex-marketplace   # if not already
codex                                                                 # interactive
# Have a brief conversation that mentions a clear preference,
# then /compact (manual PreCompact) to force a commit, then exit.
```

Then re-run the extraction check above.

## Plugin Structure

```
agent-hook-plugin/
├── .codex-plugin/
│   └── plugin.json              # Codex manifest: points hooks and MCP at hosts/codex/, skills at skills/, "commands": []
├── scripts/hook.mjs             # Every lifecycle hook: hook.mjs <Event> codex
├── scripts/ov-memory-doctor.mjs # Doctor entry; hands over to hosts/codex/ov-memory-doctor.mjs
├── skills/                      # openviking-memory, openviking-skills, ov-experience-memory,
│                                  openviking-rule-search, ov-memory-doctor
├── servers/mcp-proxy.mjs        # Shared stdio -> OpenViking /mcp bridge (OPENVIKING_HOOK_SOURCE=codex)
├── lib/                         # Shared config, HTTP, recall, capture and the hook flow (lib/flow/)
└── hosts/codex/
    ├── host.mjs, decode.mjs     # Codex events, budgets, payload reader, rollout decoder, envelopes
    ├── hooks.json               # SessionStart + UserPromptSubmit + Stop + SessionEnd + PreCompact
    │                              + the usage hooks (Codex's native ${PLUGIN_ROOT} token)
    ├── .mcp.json                # stdio MCP wiring
    ├── host-compressor.mjs, recall-compressor-profile.mjs, codex-launch.mjs  # local recall compressor
    ├── usage/                   # OV-Usage source summaries (track-lookup, report)
    ├── ov-memory-doctor.mjs     # Diagnostics script ($ov-memory-doctor skill)
    ├── setup.mjs                # ovcli.conf wizard
    ├── setup-helper/            # One-line installer wrappers
    ├── assets/, fixtures/, *.test.mjs
    ├── DESIGN.md
    └── README.md
```

No `src/` or `package.json`: there is no build step. The hook entry and the MCP proxy are zero-dep `.mjs` files running on Codex's bundled Node 22 or a compatible system Node.

The Codex marketplace catalog that exposes this plugin for `codex plugin marketplace add` lives at the **repo root** in `.agents/plugins/marketplace.json` (Codex resolves a marketplace manifest from the source root, not from this subdirectory). The catalog points at `./examples/agent-hook-plugin` using a relative source, so the installed plugin follows the same marketplace snapshot/ref that the user added.

## Differences from the Claude Code Plugin

| Aspect | Claude Code Plugin | Codex Plugin |
|--------|--------------------|--------------|
| Plugin root env var | `CLAUDE_PLUGIN_ROOT` (expanded by CC) | `${PLUGIN_ROOT}` (injected into hook env + substituted inline by modern Codex; installer also renders it to absolute paths for older Codex) |
| `UserPromptSubmit` injection | `decision: "approve"` + `hookSpecificOutput.additionalContext` | `hookSpecificOutput.additionalContext` only — `approve` is not a Codex output |
| `Stop` decision | `decision: "approve"` no-op | `{}` no-op — only `block` is a valid Codex `decision` |
| Compaction hook | n/a (Claude Code does not expose one) | `PreCompact` — full-transcript commit before context loss |
| Config section | `claude_code` | `codex` |
| Default config file | `~/.openviking/ov.conf` | `~/.openviking/ovcli.conf`, falls back to `ov.conf` |
| MCP server | Local stdio proxy to OpenViking `/mcp` | Local stdio proxy to OpenViking `/mcp` |

## License

Apache-2.0 — same as [OpenViking](https://github.com/volcengine/OpenViking).


### Cloud recall compression

Set `OPENVIKING_RECALL_COMPRESS=server` to request `POST /api/v1/search/search`
with `mode: "context", rewrite: true`. This also disables local startup compressor
probes. A returned server digest is injected without a second local compression
pass; a server `no_relevant` result injects nothing. If rewrite is unavailable,
the hook preserves the existing raw-context / legacy retrieval fallback.

`auto` uses `rewrite: "auto"` when the Codex executable or its compressor profile
is unavailable (including a cached runtime failure). A first local failure still
uses the deterministic fallback for that turn; later turns use the server.

## OV-Usage source summaries

OV-Usage is built into the plugin; no separate plugin is needed. A
`PostToolUse` hook records explicit OpenViking lookups, and the `Stop` hook
summarizes them together with automatic recall.
A typical summary is:

```text
OpenViking · 3 sources · 1 past event · 2 team docs · 1 read
```

Sources were made available during the turn; the count does not prove that the
answer relied on each source. `read` counts distinct sources read successfully, including
partial reads, and does not mean the entire file was read. Failed lookups are
excluded from source counts.

### Configure the output

Set `OPENVIKING_USAGE_VIEW` before launching Codex, or `usageView` in `ovcli.conf`'s `plugin` / `plugin.codex` section (also `usage.view` in a workspace config file, or `codex.usageView` in `ov.conf`). The environment variable wins over the files:

| Value | Behavior |
| --- | --- |
| `summary` (default) | One-line source and read counts |
| `expanded` | Source titles, URIs, and lookup details |
| `off` | Disable reporting and new usage metadata writes |

```bash
OPENVIKING_USAGE_VIEW=expanded codex
```

```json
{ "plugin": { "codex": { "usageView": "off" } } }
```

Usage uses one display channel per client. In terminal mode, the Stop hook emits
an informational `systemMessage`; the recall hook does not request an answer
footer. In desktop mode, the recall hook supplies `additionalContext` for a
model-rendered answer footer covering automatic recall, and Stop does not emit a
second message. The lookup hook never returns `additionalContext`: Codex would
insert it between the outputs of parallel tool calls, which strict model
providers reject. Higher-priority formatting requirements can suppress the footer.
Interactive expand/collapse controls are not implemented.

Set `OPENVIKING_USAGE_OUTPUT=terminal` or `desktop` (file key `usageOutput`, workspace `usage.output`) to select the channel explicitly.
The default `auto` selects terminal when `TERM_PROGRAM` or a non-`dumb` `TERM` is
present, and desktop otherwise. This is a heuristic, not a guaranteed client ID;
use the explicit setting if your client inherits a terminal environment. This
setting is independent of `OPENVIKING_USAGE_VIEW` (summary, expanded, or off).
Turns with no recall or lookups produce no summary.

### Verify after installation

1. Run `codex plugin list` and confirm `openviking-memory@openviking` is enabled.
2. Start a new Codex session with your OpenViking server configured. Review and
   trust the updated hooks at startup or with `/hooks`, including `PostToolUse`
   and `Stop`.
3. Ask the agent to find and read a known OpenViking document. Check the source
   summary; with `expanded`, check that its URI matches the document.

Working MCP tools alone do not establish that hooks are enabled. If a summary is
missing, check hook trust and `OPENVIKING_USAGE_VIEW` / `usageView`, then restart Codex after
changing environment variables. With `OPENVIKING_DEBUG=1`, reporting failures
write a generic notice to the existing Codex debug log. Exception text and hook
input are never logged; reporting and logging failures leave OpenViking hooks intact.

### Limits and local storage

The observer recognizes direct OpenViking MCP calls, `ov`/`openviking` CLI calls
through `Bash`, and MCP lookups nested in `functions.exec` or `exec`.
For wrappers, only source URIs present in successful output count; failed result
blocks are excluded independently. Wrapper code cannot prove which reads ran,
so wrapped lookups do not increment the read count. Bodies returned without a
source URI cannot be attributed. Experience files use the same generic
`find`/`search` and `read` tools as other sources.

Wrapper detection and automatic-recall attribution from Codex rollout records
are best effort; missing or unrecognized records can omit attribution.

The observer reads at most the last 8 MiB of the current rollout in memory and
stores source metadata and redacted, truncated lookup terms under
`~/.openviking/codex-plugin-state/ov-usage` (`OPENVIKING_CODEX_STATE_DIR`). Completed-turn reporting prunes storage
to at most 50 turns per session across 20 sessions, retaining the current session
and turn and ordering other metadata by write activity. Disabling reporting does not
delete existing metadata. The observer makes no network calls and adds no
project-directory gate.

### Contributor validation

From the repository root:

```bash
node --test examples/agent-hook-plugin/hosts/codex/*.test.mjs
```

The marketplace contract tests cover package wiring and usage attribution;
other plugin tests exercise recall and capture with local mocks. Validate the
installed package and a fresh interactive session as well: passing script tests
does not establish visible output in the Codex UI.
