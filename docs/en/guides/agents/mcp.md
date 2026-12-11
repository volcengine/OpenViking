---
description: Connect Streamable HTTP or OAuth 2.1 MCP clients to OpenViking's /mcp endpoint and use all built-in retrieval, memory, resource, privacy, and ACL tools.
---

# MCP Integration

OpenViking Server includes a built-in [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) Streamable HTTP endpoint at `http://<server>:1933/mcp`, sharing the same process and port as the REST API. Clients that only support stdio can use the proxy in the [Agent Plugins 1.0 package](./plugin-development.md#agent-plugins).

The endpoint supports MCP `2026-07-28` and the legacy `2024-11-05`, `2025-03-26`, `2025-06-18`, and `2025-11-25` revisions through Python SDK v2. Legacy clients keep using the initialization handshake; `2026-07-28` requests are stateless and do not require it.

> **Connecting an external MCP server into OpenViking?** See [Live Context](../features/live-context.md) for `ov mcps`, the Tool Catalog, and Context as Code.

## Prerequisites and Authentication

You need a running OpenViking server (see [Quickstart](../../getting-started/quickstart.md)). In API Key mode, authenticate with a **User** or **Admin** key (root keys are reserved for administration) using either header:

- `Authorization: Bearer <your-key>`
- `X-Api-Key: <your-key>`

Only `dev` mode disables authentication; binding to `localhost` alone does not. Remote connectors such as Claude.ai, Claude Desktop, and ChatGPT can use OpenViking's native OAuth 2.1 flow. See [Authentication](../../operate/security/authentication.md).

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

> For automatic pre-prompt recall and turn capture without manual tool calls, use the [Claude Code plugin](./coding-agents.md#claude-code) instead. For Codex, use the [Codex plugin](./coding-agents.md#codex) so its stdio proxy stays aligned with lifecycle hooks.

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

See [OAuth 2.1](../../operate/security/oauth.md) and [Encryption & Public Access](../../operate/security/encryption-and-proxy.md) for HTTPS reverse-proxy templates and the full flow.

## Instructions for the Model (Direct MCP Without a Plugin)

Direct MCP connections do not recall or save automatically. Only add the snippet below to your client's system prompt, custom instructions, or rules file (`AGENTS.md`, `CLAUDE.md`, Cursor rules) when **no OpenViking plugin is installed** (otherwise the model saves twice). Requires OpenViking server >= 0.4.16 for `search(mode="context")` and `viking://~`. Clients using the [Agent Plugins 1.0 package](./plugin-development.md#agent-plugins) already get these rules from its `openviking-memory` skill.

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

The connected server's `tools/list` response is authoritative. On commercial VikingDB, pass `search_as_item=true` in list mode to `find` or `search` for item roots (see [Retrieval API](../../reference/api/retrieval.md)); `add_resource` accepts `as_item` and `item_attrs`.

<div v-pre>

| Tool | Description | Key Parameters |
|---|---|---|
| `find_mcp_tools` | Semantically discover registered upstream MCP tools; returns ranked `uri`, `score`, and full MCP `tool` definition (`inputSchema`, annotations) ready for `invoke_mcp_tool` | `query`, `limit` (default 10) |
| `invoke_mcp_tool` | Execute an upstream tool chosen via `find_mcp_tools`; preserves `content`, `structuredContent`, and `isError` without retries | `tool_uri`, `arguments`, `timeout_seconds` (default 60) |
| `find` | Fast semantic search without session context. `context_type="skill"` alone returns one package-level hit pointing to `SKILL.md` across user and account (`viking://agent/skills`) skills | `query`, `target_uri`, `limit`, `min_score`, `level`, `context_type`, `tags` (`k=v`), `read_content`, `events_time_decay_protection` |
| `search` | Deep semantic search. `mode="context"` assembles injection-ready context (replaces `recall`); `list` mode also merges skill packages after `limit` | `query`, `mode` (`list`/`context`), `target_uri` (list), `session_id`, `limit`, `min_score`, `level` (list), `context_type`, `tags`, `events_time_decay_protection`, plus context-mode `quotas`, `purpose`, `max_tokens`, `detail` / `detail_by_category`, `dedup_turns`, `exclude_uris`, `peer_scope`, `other_peer_penalty` / `other_peer_penalties`, `rewrite` (`off`/`auto`) |
| `rule_search` | Retrieve active Rules for a concrete task context (caller still evaluates `applies_when` and `exception`) | `task_context`, `rule_probability_threshold` (default `0.65`) |
| `read` | Read one or more `viking://` URIs. Returns native MCP image blocks (PNG/JPEG/GIF/WebP) and audio blocks (WAV/MP3/FLAC/OGG/M4A); videos and other known binary file types (such as PDFs, Office documents, or archives) are rejected with a hint to use `download` or `ov get` | `uri` or `uris`, `offset`, `limit` (lines), `raw` |
| `download` | Return a short-lived single-use `curl` URL for the original bytes of a single file (any type; directories unsupported) | `uri` |
| `list` | List directory entries with available summaries (up to 256 chars) | `uri`, `recursive`, `offset`, `limit`, `sort_by`, `sort_order`, `tags`, `include_tags` |
| `tree` | Indented recursive directory tree (use `list` for one level, `glob` for patterns) | `uri`, `level_limit` (3), `node_limit` (1000), `offset`, `limit`, `include_abstract`, `tags`, `include_tags` |
| `remember` | Submit messages to a one-shot session for background long-term memory extraction; returns `task_id` immediately | `messages` (`[{role, content}]`) |
| `write` | Create, overwrite, or append text under `viking://resources`, `viking://user`, or `viking://agent` (use `add_skill` for skills; `skills/` under user is refused) | `uri`, `content`, `mode` (`replace`/`append`/`create`), `wait`, `acl` |
| `edit` | Replace an exact string in an existing `viking://` file (fails without modifying if missing or ambiguous) | `uri`, `old_string`, `new_string`, `replace_all`, `wait` |
| `add_resource` | Ingest a remote URL directly or return a one-shot upload URL for a local file | `path`, `temp_file_id`, `description`, `watch_interval` (minutes), `processing_mode` (`semantic_and_vectors` or `vectors_only`), `to`, `parent`, `tags` / `tag_mode`, `args` (e.g. `parse_mode`, Feishu tokens), `acl` |
| `add_skill` | Create, install, or replace a skill from `SKILL.md` text, Git/GitHub tree URL, or local file/directory/zip | `data` or `path`, `skills`, `target_uri` (`viking://agent/skills` shares with account), `list_only` |
| `list_watches` | List auto-refresh watch tasks visible to the caller | none |
| `cancel_watch` | Delete a watch task by target URI (use REST `/api/v1/watches/*` or `ov task watch` for pause/resume/update) | `to_uri` |
| `grep` | Regex search across `viking://` files | `uri`, `pattern` (string or array), `case_insensitive`, `node_limit`, `tags`, `include_tags` |
| `glob` | Match files by glob pattern | `pattern`, `uri`, `node_limit` |
| `session_history` | Read-only lookup into saved session archives, live tail, and full tool outputs | `action` (`search`/`read`/`overview`), `session`, `query`, `role`, `from_id`/`to_id`, `id`, `before`/`after`, `offset`, `limit` |
| `forget` | Delete any `viking://` URI (non-recursive unless `recursive=true`; remove skills with `ov skills remove` or `DELETE /api/v1/skills/{name}` to also clean privacy config) | `uri`, `recursive` |
| `health` | Check OpenViking server health | none |
| `privacy_tree` | List saved credential metadata and references without plaintext values | `category` |
| `privacy_resolve` | Resolve one complete <code v-pre>{{ov_privacy:...}}</code> placeholder (or field-level Privacy URI) to its active plaintext value | `reference` |
| `privacy_upsert` | Atomically create or merge user-supplied credential fields; returns metadata and references only | `category`, `target_key`, `values` |
| `list_users` | List user IDs in the caller's account (credentials excluded unless `include_credentials=true`, subject to role rules) | `query`, `limit` (100), `page` (1), `include_credentials` (`false`) |
| `list_groups` | List group IDs in the caller's account without membership | none |
| `get_acl` | Read direct, inherited, and effective ACL (requires resource `manage` or account `ADMIN`) | `uri` |
| `set_acl` | Update shared resource ACL (`inherit` or `restricted`) | `uri`, `acl` |

</div>

**URI & ingestion notes:**
- Use the home alias `viking://~` (expands to `viking://user/<current-user>`). Legacy uid-less paths like `viking://user/memories/...` are rejected; see [Viking URI](../../concepts/viking-uri.md).
- `processing_mode="vectors_only"` skips VLM semantic generation (`.abstract.md` / `.overview.md`) and only vectorizes current files.
- Feishu/Lark imports without `args.feishu_access_token` keep the app/tenant-token behavior and support watches. One-time user-token imports pass only `args.feishu_access_token`; user-token watches must also pass `args.feishu_refresh_token` and use server-side application credentials (the configured app must match the issuer of the user token).

## Key Tool Workflows

### Saved Credentials (`privacy_*`)

When a skill or document contains a placeholder such as <code v-pre>{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}</code>, call `privacy_resolve` with the complete placeholder (excluding surrounding text like `Bearer`):

```json
{
  "name": "privacy_resolve",
  "arguments": {
    "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}"
  }
}
```

Resolution uses the active version and rejects another owner's reference (even for administrators). Save user-supplied tokens with `privacy_upsert(category="credential", target_key="github", values={"pat": "..."})`. Never echo resolved plaintext back into chat or stored memories—keep references instead.

### Permissions and Sharing (`list_users`, `get_acl`, `set_acl`)

`list_users` and `list_groups` are scoped to the caller's account. With `include_credentials=true`, `ROOT` sees available plaintext keys, `ADMIN` sees its own key plus masked `key_prefix` values, `USER` (personal API key) sees only its own key/prefix, and OAuth or trusted-mode callers receive no credentials.

`get_acl` and `set_acl` require resource `manage` permission (or account `ADMIN`). `write` and `add_resource` also accept an optional `acl` object:

```json
{
  "uri": "viking://resources/project-a",
  "acl": {
    "acl_mode": "restricted",
    "entries": [
      {
        "principal": "user:bob",
        "level": "read"
      }
    ]
  }
}
```

Reset inheritance with `{"acl_mode": "inherit", "entries": []}`. Failed calls return MCP `isError=true` with business codes such as `PERMISSION_DENIED`.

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
| 401 / 403 authentication errors | Supply a valid User or Admin key for the target account (`root` keys cannot access `/mcp` data endpoints). See [Authentication](../../operate/security/authentication.md). |
| Local upload or download URL points to `0.0.0.0` or internal host | Set `OPENVIKING_PUBLIC_BASE_URL` (or `server.public_base_url` in [Server Configuration](../../reference/config/server.md)) and forward `/api/v1/*` at your proxy. |
