---
description: Connect Streamable HTTP or OAuth 2.1 MCP clients to OpenViking's /mcp endpoint and use all built-in retrieval, memory, resource, privacy, and ACL tools.
---

# MCP Integration

OpenViking Server includes a built-in [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) Streamable HTTP endpoint at `http://<server>:1933/mcp`, sharing the same process and port as the REST API. Clients that only support stdio can use the proxy in the [Agent Plugins 1.0 package](plugin-development.md#agent-plugins).

The endpoint supports MCP `2026-07-28` and the legacy `2024-11-05`, `2025-03-26`, `2025-06-18`, and `2025-11-25` revisions through Python SDK v2. Legacy clients keep using the initialization handshake; `2026-07-28` requests are stateless and do not require it.

> **Connecting an external MCP server into OpenViking?** See [Live Context](../features/live-context.md) for `ov mcps`, the Tool Catalog, and Context as Code.

## Prerequisites and Authentication

You need a running OpenViking server (see [Quickstart](../getting-started/quickstart.md)). In API Key mode, authenticate with a **User** or **Admin** key (root keys are reserved for administration) using either header:

- `Authorization: Bearer <your-key>`
- `X-Api-Key: <your-key>`

Only `dev` mode disables authentication; binding to `localhost` alone does not. Remote connectors such as Claude.ai, Claude Desktop, and ChatGPT can use OpenViking's native OAuth 2.1 flow. See [Authentication](../operate/security/authentication.md).

### Forwarding Peer to Upstream MCP Servers

Clients can identify the current interaction partner with the request header `X-OpenViking-Actor-Peer: alice`. When executing a registered MCP tool, OpenViking sends the Peer from the request context to the upstream MCP server as the same HTTP header; tool calls triggered by live context reads follow the same rule. This overrides any case-insensitive matching header in the registration configuration, and the header is omitted when the request has no Peer.

Peer does not change the authenticated OpenViking user and is not automatically inferred from session messages. If the upstream MCP server uses this header for authorization, a trusted Bot backend should set the Peer from the actual caller, and the upstream server should authenticate OpenViking's service identity.

## Client Configuration

### Generic Streamable HTTP Clients (Cursor, TRAE, Manus, etc.)

```json
{
  "mcpServers": {
    "openviking": {
      "url": "https://your-server.com/mcp",
      "headers": {
        "Authorization": "Bearer your-api-key-here"
      }
    }
  }
}
```

### Claude Code

Claude Code requires `"type": "http"`. Add via CLI (append `--scope user` to share globally across projects):

```bash
claude mcp add --transport http openviking \
  https://your-server.com/mcp \
  --header "Authorization: Bearer your-api-key-here"
```

Or in `.mcp.json`:

```json
{
  "mcpServers": {
    "openviking": {
      "type": "http",
      "url": "https://your-server.com/mcp",
      "headers": {
        "Authorization": "Bearer your-api-key-here"
      }
    }
  }
}
```

> For automatic pre-prompt recall and turn capture without manual tool calls, use the [Claude Code plugin](claude-code.md) instead. For Codex, use the [Codex plugin](codex.md) so its stdio proxy stays aligned with lifecycle hooks.

### OpenCode

Add to `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "openviking": {
      "type": "remote",
      "url": "https://your-server.com/mcp",
      "enabled": true,
      "oauth": false,
      "headers": {
        "Authorization": "Bearer your-api-key-here"
      }
    }
  }
}
```

### Claude.ai, Claude Desktop, and ChatGPT (OAuth 2.1)

OpenViking ships native OAuth 2.1 (DCR + PKCE + opaque `ovat_` / `ovrt_` / `ovac_` tokens backed by SQLite, with a Studio consent screen and optional 6-character cross-device code). Enable `oauth.enabled` on the server, expose it over HTTPS, point the client at `https://your-server.com/mcp`, and sign in with an existing User/Admin key in the browser. For ChatGPT, create a custom App in developer mode.

See [OAuth 2.1](../operate/security/oauth.md) and [Encryption & Public Access](../operate/security/encryption-and-proxy.md) for HTTPS reverse-proxy templates and the full flow.

## Instructions for the Model (Direct MCP Without a Plugin)

Direct MCP connections do not recall or save automatically. Only add the snippet below to your client's system prompt, custom instructions, or rules file (`AGENTS.md`, `CLAUDE.md`, Cursor rules) when **no OpenViking plugin is installed** (otherwise the model saves twice). Requires OpenViking server >= 0.4.16 for `search(mode="context")` and `viking://~`. Clients using the [Agent Plugins 1.0 package](plugin-development.md#agent-plugins) already get these rules from its `openviking-memory` skill.

```markdown
## OpenViking

OpenViking (OV) is this user's context database: memories (profile, preferences, people, past decisions and lessons), resources (documents and team knowledge) and skills, addressed by `viking://` URIs. You reach it only through the OpenViking tools. No plugin runs here: nothing is recalled or saved for you automatically, so ignore any OV skill text saying context is injected or the conversation is captured for you.

Recall
- For a request that may depend on what the user or their team has said, decided or done before (messages, scheduling, reports, people, incidents, team process, project conventions, past decisions), first call OpenViking's `search` with `mode="context"` and the user's message verbatim as `query`. Don't shorten it into keywords: that drops the user's preferences from the results. On the first such request in a conversation, also read `viking://~/memories/profile.md` in the same turn; it says who the user is and who they work with. Use what comes back and follow stored preferences exactly.
- If you need an exact detail (ID, command, error code, number) that the result only summarizes, use OpenViking's `read` on the cited URI or its `grep` for the literal string.
- You can skip OV for a request that clearly stands on its own (arithmetic, general knowledge, small talk).
- If OV has nothing relevant, carry on with the conversation and your other tools; don't present a guess as something remembered. `viking://` URIs are not local paths: open them only with the OpenViking tools.

Save — you are the only thing that saves
- Save first, then answer. Before you write your reply, check: did the user state something that will still matter in a future conversation? If so, call OpenViking's `remember` once with that information in the user's words (who/what/when), even if they didn't ask you to remember: a changed schedule or routine, a preference or rule, a decision, a lesson or pitfall (what went wrong and the fix), a person's role or ID. Then give your complete answer in your final message; never end with only a note that you saved.
- Don't save secrets or credentials, chit-chat, one-off questions or calculations, or drafts you wrote.
- When the user gives you a document, file or link to keep, ingest it with OpenViking's `add_resource` (for a local file, follow the upload instruction it returns).
- If the `ov` CLI is installed, it does what the tools can't, such as export and backup (`ov export`). Check `ov <command> --help` before using a command.
```

## Available MCP Tools {#available-mcp-tools}

The open-source OpenViking server provides **18 built-in MCP tools**; check the connected server's `tools/list` response to confirm what your deployment offers. On commercial VikingDB, pass `search_as_item=true` in list mode to `find` or `search` for item roots (see [Retrieval API](../reference/api/retrieval.md)); `add_resource` accepts `as_item` and `item_attrs`.

<div v-pre>

| Tool | Description | Key Parameters |
|---|---|---|
| `find_mcp_tools` | Semantically discover registered upstream MCP tools; returns ranked `uri`, `score`, and full MCP `tool` definition (`inputSchema`, annotations) ready for `invoke_mcp_tool` | `query`, `limit` (default 10) |
| `invoke_mcp_tool` | Execute an upstream tool chosen via `find_mcp_tools`; preserves `content`, `structuredContent`, and `isError` without retries | `tool_uri`, `arguments`, `timeout_seconds` (default 60) |
| `find` | Fast semantic search without session context. `context_type="skill"` alone returns one package-level hit pointing to `SKILL.md` across user and account (`viking://agent/skills`) skills | `query`, `target_uri`, `limit`, `min_score`, `level`, `context_type`, `tags` (`k=v`), `read_content`, `events_time_decay_protection` |
| `search` | Deep semantic search. `mode="context"` assembles injection-ready context (replaces `recall`); `list` mode also merges skill packages after `limit` | `query`, `mode` (`list`/`context`), `target_uri` (list), `session_id`, `limit`, `min_score`, `level` (list), `context_type`, `tags`, `events_time_decay_protection`, plus context-mode `quotas`, `purpose`, `max_tokens`, `detail` / `detail_by_category`, `dedup_turns`, `exclude_uris`, `peer_scope`, `other_peer_penalty` / `other_peer_penalties`, `rewrite` (`off`/`auto`) |
| `read` | Read one or more `viking://` URIs. Returns native MCP image blocks (PNG/JPEG/GIF/WebP) and audio blocks (WAV/MP3/FLAC/OGG/M4A); videos and other known binary file types (such as PDFs, Office documents, or archives) are rejected with a hint to use `download` or `ov get` | `uri` or `uris`, `offset`, `limit` (lines), `raw`, `max_tokens`, `cursor` (opt-in bounded text pages) |
| `download` | Return a short-lived single-use `curl` URL for the original bytes of a single file (any type; directories unsupported) | `uri` |
| `list` | List directory entries with available summaries (up to 256 chars) | `uri`, `recursive`, `offset`, `limit`, `sort_by`, `sort_order`, `tags`, `include_tags` |
| `tree` | Indented recursive directory tree (use `list` for one level, `glob` for patterns) | `uri`, `level_limit` (3), `node_limit` (1000), `offset`, `limit`, `include_abstract`, `tags`, `include_tags` |
| `remember` | Submit messages to a one-shot session for background long-term memory extraction; returns `task_id` immediately | `messages` (`[{role, content}]`) |
| `write` | Create, overwrite, or append text under `viking://resources`, `viking://user`, or `viking://agent` (use `add_skill` for skills; `skills/` under user is refused) | `uri`, `content`, `mode` (`replace`/`append`/`create`), `wait`, `acl` |
| `edit` | Replace an exact string in an existing `viking://` file (fails without modifying if missing or ambiguous) | `uri`, `old_string`, `new_string`, `replace_all`, `wait` |
| `add_resource` | Ingest a remote URL directly or return a one-shot upload URL for a local file | `path`, `temp_file_id`, `description`, `watch_interval` (minutes), `processing_mode` (`semantic_and_vectors` or `vectors_only`), `to`, `parent`, `tags` / `tag_mode`, `args` (e.g. `parse_mode`, Feishu tokens), `acl` |
| `add_skill` | Create, install, or replace a skill from `SKILL.md` text, Git/GitHub tree URL, or local file/directory/zip | `data` or `path`, `skills`, `target_uri` (`viking://agent/skills` shares with account), `list_only` |
| `grep` | Regex search across `viking://` files | `uri`, `pattern` (string or array), `case_insensitive`, `node_limit`, `tags`, `include_tags` |
| `glob` | Match files by glob pattern | `pattern`, `uri`, `node_limit` |
| `session_history` | Read-only lookup into saved session archives, live tail, and full tool outputs | `action` (`search`/`read`/`overview`), `session`, `query`, `role`, `from_id`/`to_id`, `id`, `before`/`after`, `offset`, `limit` |
| `rm` | Delete immediately with the same scope and permission checks as legacy `forget`. To uninstall a skill and clean its privacy config, use `ov skills remove` or `DELETE /api/v1/skills/{name}` | `uri`, `recursive` (default `false`) |
| `mv` | Move or rename an ordinary resource or memory. Pass the full destination URI including the final name; merges directories and overwrites matching files like `ov mv` | `from_uri`, `to_uri` |

</div>

**URI & ingestion notes:**
- Use the home alias `viking://~` (expands to `viking://user/<current-user>`). Legacy uid-less paths like `viking://user/memories/...` are rejected; see [Viking URI](../concepts/viking-uri.md).
- `processing_mode="vectors_only"` skips VLM semantic generation (`.abstract.md` / `.overview.md`) and only vectorizes current files.
- `add_resource` still creates a Watch when `watch_interval > 0`; manage existing watches via `ov task watch` or [Resources & Watches API](../reference/api/resources.md).
- Feishu/Lark imports without `args.feishu_access_token` keep the app/tenant-token behavior and support watches. One-time user-token imports pass only `args.feishu_access_token`; user-token watches must also pass `args.feishu_refresh_token` and use server-side application credentials (or request-level `feishu_app_id`/`feishu_app_secret` matching the issuing app).

## Key Tool Workflows

### Bounded stored-text reads

`read(uri="viking://resources/large.md", max_tokens=2000)` opts into lossless
single-file text pages. Ordinary reads keep their existing return format. Enable
this mode with a dedicated random key in the server configuration:

```json
{"server": {"read_cursor_signing_key": "${OV_READ_CURSOR_KEY}"}}
```

Provision a random key of at least 32 UTF-8 bytes through your deployment's secret
management; do not reuse an API key. Every worker and replica must use the same
key. The server does not generate a process-local fallback. Restarting with the
same key preserves cursors; changing it invalidates them. The cursor itself is
portable between workers with the same key, caller scope, and visible data. This
does not change backend process/sharing limits; full multi-instance shared-storage
integration has not been verified. Cursors have no time-based expiry and confer no permission: each page repeats the normal authorized visible read.

To rotate the key, coordinate the cutover for the entire MCP endpoint. Drain or
pause traffic while replacing the key, then resume only when all serving workers
and replicas use the new key, or switch traffic atomically to a set already
using it. Do not serve old- and new-key replicas concurrently behind the same
endpoint: a cursor issued by one may be rejected by the other. Only one key is
active on each server; there is no old-key grace period.

A cursor signed with the previous key returns `INVALID_ARGUMENT`. If a cursor
is rejected after rotation, discard the pages already collected for that read
and restart with the original URI and budget but without `cursor`. Do not retry
the rejected cursor or append pages from the new read to the old ones.

The result is one JSON text block containing `uri`, `content`, `version`,
`has_more`, and `next_cursor`, without a duplicate structured result. Continue
with the same `uri`, `max_tokens`, and returned `cursor`. Concatenate the decoded
`content` fields without trimming to recover the exact visible text, including
CRLF and portions of oversized lines. EOF returns `has_more=false` and a null cursor.

The budget uses OpenViking's text-token estimator on the complete serialized JSON,
including escaping and metadata, not a model-specific tokenizer or JSON-RPC
framing. Each page is also limited to 1 MiB of UTF-8 JSON. An insufficient budget
fails rather than returning a non-advancing page. Version checks hash the same
visible string used to form the page; changed text returns `FAILED_PRECONDITION`
and requires restarting without a cursor. This detects content changes, not a
historical storage revision; each page still reads and hashes the full visible file
under existing read limits. It does not promise lower storage I/O or an atomic
filesystem snapshot. Missing files and revoked access retain their normal errors.

Page mode rejects batch `uris`, non-default `offset`/`limit`, `raw=true`, media, Live Context,
and delegated or ACL-bypass reads. A cursor is bound to the canonical URI, caller
scope and budget; switching any of these requires a new read.

### Before Deleting and Moving (`rm`, `mv`)

- `rm` deletes immediately. Show the user the exact URI and scope and wait for approval before calling it; set `recursive=true` only with explicit approval to delete the entire directory and its contents. If the result is unclear, inspect with `list` instead of retrying blindly.
- `mv` accepts only paths below resource and memory roots; moving a resource into memories does not transfer its Watch subscriptions.

### Migrating MCP Calls After an Upgrade

After upgrading the open-source server, refresh your client's tool list (OpenViking Context API caches the server catalog for 5 minutes and keeps per-session tool lists; start a new session after refresh):

- **`forget` → `rm` / `mv`**: Open-source `/mcp` replaces `forget` with `rm` (same `uri`/`recursive` params) and adds `mv` (older or commercial deployments may still offer `forget`). In gateway profiles, legacy `disabled_tools: ["forget"]` automatically disables both `rm` and `mv` after upgrade; disabling `rm` also blocks `forget` on older servers.
- **11 tools dropped from open-source `/mcp`**:
  - `list_watches` / `cancel_watch` → `ov task watch ls` / `ov task watch rm <task-or-uri>`
  - `health` → `ov health` or `GET /health`
  - `list_users` / `list_groups` → [Admin API](../reference/api/admin.md) (`include_credentials=false` to omit keys; listing groups requires `ROOT`/`ADMIN`)
  - `rule_search` → Python SDK `client.rule_search(task_context=...)` or [`POST /api/v1/rules/search`](../reference/api/rules.md) (neither `find` nor `search` performs rule checks)
  - `get_acl` / `set_acl` → `ov acl get <uri>` / `ov acl set`, or [ACL API](../reference/api/acl.md)
  - `privacy_tree` / `privacy_resolve` / `privacy_upsert` → `ov privacy tree --references`, `ov privacy resolve` (prefer `ov privacy run --env` to keep plaintext out of chat), `ov privacy upsert --field`, or [Privacy API](../reference/api/privacy.md) (`GET /api/v1/privacy-configs/tree?category=auto` & `PATCH /api/v1/privacy-configs/credential/<target>`)

### Resource Permissions on Write

`write` and `add_resource` still accept an optional `acl` object (requires `manage` on an existing target or inherited from the parent for a new target; omitting `acl` preserves existing permissions or inherits on creation). Failed calls return MCP `isError=true` with business codes such as `PERMISSION_DENIED`.

### Local File Upload, Download, and `OPENVIKING_PUBLIC_BASE_URL`

- **Single-step upload (`add_resource` / `add_skill`)**: Remote URLs (`http(s)://`, `git@`, `ssh://`, `git://`) ingest directly. Local file paths return a plain-prose upload instruction containing a `temp_upload` URL with a one-shot token (10-minute default TTL, no API key required). POST the file as `multipart/form-data` (`file` field) to that URL; ingestion starts automatically without calling `add_resource` again. Because the one-shot token is stored in-process, route the upload POST to the same worker in multi-worker setups.
- **Original file download (`download`)**: `read` returns text or native image/audio blocks for small media files, and rejects other known binary files (such as PDFs, Office documents, archives, or videos) with a download hint. To fetch the original bytes of any file, call `download`: it returns a `curl -fL -o <local path> <url>` command targeting `GET /api/v1/content/download` with a one-shot, identity- and file-bound token (access and role are re-checked on fetch). Ensure reverse proxies forward `/api/v1/*`, not just `/mcp`.
- **Public base URL resolution**: Server resolves upload/download base URLs in order: (1) `OPENVIKING_PUBLIC_BASE_URL`, (2) `server.public_base_url` in `ov.conf`, (3) `X-Forwarded-Host` / `X-Forwarded-Proto`, (4) `Host` header, (5) listen address `http://{host}:{port}`. Always set `OPENVIKING_PUBLIC_BASE_URL` behind a reverse proxy, load balancer, or `0.0.0.0` bind:

```yaml
services:
  openviking:
    # Prefer ghcr.io; mirror: openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest
    image: ghcr.io/volcengine/openviking:latest
    environment:
      OPENVIKING_PUBLIC_BASE_URL: "https://ov.your-domain.com"
```

## Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| Connection refused | Confirm `openviking-server` is running and reachable: `curl http://localhost:1933/health` (expect `{"status": "ok"}`). |
| 401 / 403 authentication errors | Supply a valid User or Admin key for the target account (`root` keys cannot access `/mcp` data endpoints). See [Authentication](../operate/security/authentication.md). |
| Local upload or download URL points to `0.0.0.0` or internal host | Set `OPENVIKING_PUBLIC_BASE_URL` (or `server.public_base_url` in [Server Configuration](../reference/config/server.md)) and forward `/api/v1/*` at your proxy. |
