# MCP tools and protocol

OpenViking Server includes an [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) endpoint. Clients supporting Streamable HTTP can connect directly. Clients supporting only stdio can use the proxy in the [Agent Plugins package](../agent-integrations/15-agent-plugins.md).

> **Quick setup?** See [MCP Clients](../agent-integrations/06-mcp-clients.md) for client configuration snippets and platform-specific notes. This page covers the full tool reference and advanced configuration.
>
> **Connecting an external MCP server?** See [Live context integration and arrangement](24-live-context-arrangement.md) for `ov mcps`, the Tool Catalog, live nodes, Studio Arranger, and Context as Code.

## Prerequisites

Use a running OpenViking service and credentials for that service. For a new self-hosted deployment, follow the [Quick Start](../getting-started/02-quickstart.md) first. A managed or existing service does not require a local server installation.

The MCP endpoint is at `http://<server>:1933/mcp`, sharing the same process and port as the REST API.

The endpoint supports MCP `2026-07-28` and the legacy `2024-11-05`, `2025-03-26`, `2025-06-18`, and `2025-11-25` revisions through Python SDK v2. Legacy clients keep using the initialization handshake; `2026-07-28` requests are stateless and do not require it.

## Client Connections

The following table links the available connection configurations. Verify tool discovery and a permitted data read with your client version:

| Platform | Integration Method |
|----------|-------------------|
| **Claude Code** | `type: http` |
| **Trae** | Standard MCP config |
| **Cursor** | Standard MCP config |
| **ChatGPT** | Custom App with OAuth; see the [OAuth guide](11-oauth.md) |
| **Codex** | MCP configuration in the [Codex integration](../agent-integrations/04-codex.md) |
| **OpenCode** | Native OpenCode `mcp` config |
| **Manus** | Standard MCP config |
| **Claude.ai / Claude Desktop** | Native OAuth 2.1 (see [11-oauth](11-oauth.md)) |

## Authentication

MCP uses the server authentication configuration. In API Key mode, use a User/Admin key with either header:

- `X-Api-Key: <your-key>`
- `Authorization: Bearer <your-key>`

Only `dev` mode disables authentication; binding to localhost alone does not. OAuth clients follow the authorization flow below; see [Authentication](04-authentication.md) for other server modes.

## Client Configuration

### Generic MCP Clients

Clients accepting `mcpServers` and custom headers can use the following example. Check the client documentation for its field names and transport settings:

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

Claude Code requires `"type": "http"`. Add via CLI:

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

Add `--scope user` to make the config global (shared across all projects).

### OpenCode

Configure `~/.config/opencode/opencode.json`:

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

### Claude.ai / Claude Desktop (OAuth)

For remote connectors configured through the Claude.ai / Claude Desktop connector UI, use the OAuth flow below.
OpenViking ships a native OAuth 2.1 implementation (DCR + PKCE + opaque
tokens, backed by SQLite, with a Studio consent screen for authorization) so
no external proxy is needed.

Enable `oauth.enabled` on the server and configure HTTPS as described in the OAuth guide. Then connect the client to `https://your-server.com/mcp` and complete authorization in the browser.

**See the [OAuth 2.1 Guide](11-oauth.md)** and **[Public Access Guide](12-public-access.md)** for:

- Studio consent flow and the optional 6-character-code fallback for cross-device authorization
- HTTP (local) and HTTPS (production) deployment, including Caddy and nginx
  reverse-proxy templates plus a docker-compose example
- Connecting Claude.ai / Claude Desktop step by step
- `OPENVIKING_PUBLIC_BASE_URL` and the `oauth` config block
- Token model (`ovat_` / `ovrt_` / `ovac_` prefixes) and revocation


### Forwarding Peer to Upstream MCP Servers

Clients can identify the current interaction partner with the request header `X-OpenViking-Actor-Peer: alice`. When executing a registered MCP tool, OpenViking sends the Peer from the request context to the upstream MCP server as the same HTTP header. Tool calls triggered by live context reads follow the same rule. This overrides any case-insensitive matching header in the registration configuration; when the request has no Peer, the header is omitted.

Peer does not change the authenticated OpenViking user and is not automatically inferred from session messages. If the upstream MCP server uses this header for authorization, a trusted Bot backend should set the Peer from the actual caller, and the upstream server should authenticate OpenViking's service identity.

## Available MCP Tools

The built-in MCP tools are listed below. Use the connected server's `tools/list` response to determine which tools are available:

<div v-pre>

On commercial VikingDB, pass `search_as_item=true` in list mode to `find` or `search` to return [Item roots](../api/06-retrieval.md#item-search-preview). `add_resource` accepts `as_item` and `item_attrs`.

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `find_mcp_tools` | Semantically discover registered upstream MCP tools for an intent. Returns ranked candidates with `uri`, `score`, and the complete MCP `tool` definition, including `inputSchema` and annotations. Use the returned `uri` directly as `invoke_mcp_tool.tool_uri`; no additional `read` is required | `query`, `limit` (default 10) |
| `invoke_mcp_tool` | Execute a tool selected by `find_mcp_tools`. OpenViking resolves the upstream server and credentials, and transparently preserves its `content`, `structuredContent`, and `isError` result. The upstream tool may have external side effects, and calls are not retried | `tool_uri`, `arguments` (optional; must conform to the discovered `tool.inputSchema`), `timeout_seconds` (optional per-call timeout; defaults to 60 seconds) |
| `find` | Fast semantic retrieval without session context. `context_type="skill"` on its own switches to package-level skill retrieval: one hit per skill package, its URI pointing at that package's `SKILL.md` and its summary taken from the skill itself, even when an auxiliary file inside the package is what matched. Without `target_uri` it searches both your own skills and the account-shared `viking://agent/skills`. Mixing `skill` with another context type keeps the generic retrieval path | `query`, `target_uri` (optional), `limit`, `min_score`, `level` (optional), `context_type` (optional), `tags` (optional — keep only hits carrying every listed `k=v` tag; a malformed tag is rejected), `read_content` (optional — inline each hit's content), `events_time_decay_protection` (optional). Each hit line ends with that entry's tags as `tags=[...]` |
| `search` | Deep semantic retrieval; `mode="context"` assembles injection-ready context and replaces the former `recall` tool. `list` mode also returns one hit per skill package, its URI pointing at `SKILL.md` and its summary taken from the package itself, but `limit` applies before that merge, so a package matching in several files takes several slots and fewer than `limit` results come back | `query`, `mode` (`list` or `context`), `target_uri` (list mode only), `session_id` (optional), `limit`, `min_score`, `level` (list mode), `context_type` (optional), `tags` (optional in both modes; list-mode hit lines end with `tags=[...]`), `events_time_decay_protection` (optional in both modes), plus context-mode `quotas`, `purpose`, `max_tokens`, `detail` or `detail_by_category`, `dedup_turns`, `exclude_uris`, `peer_scope`, scalar `other_peer_penalty` or `other_peer_penalties` by category, and `rewrite` (`off` or `auto`) |
| `rule_search` | Retrieve active Rules applicable to a concrete task context. Returned Rules still require the caller to evaluate `applies_when` and `exception` against known facts | `task_context`, `rule_probability_threshold` (optional, default `0.65`) |
| `read` | Read one or more `viking://` URIs. PNG, JPEG, GIF, and WebP return native MCP image content; WAV, MP3, FLAC, OGG, and M4A return native audio content. Videos and other known binary file types (such as PDFs, Office documents, or archives) are rejected with a hint to use `download` or `ov get` | `uri` (one file) or `uris` (array, several files in one call), `offset`, `limit` (text lines), `raw` (optional — return stored text without memory-field cleanup or live tool execution), `max_tokens`, `cursor` (opt-in bounded text pages) |
| `download` | Return a short-lived, single-use URL for fetching the original bytes of one file (any type, including PDF, images, archives, audio and video) with `curl`; it does not return the content. Directories are not supported | `uri` |
| `list` | List entries under a `viking://` directory with available file and directory summaries (up to 256 characters each) | `uri`, `recursive`, `offset`, `limit`, `sort_by`, `sort_order` (optional), `tags` (optional — keep only entries carrying every listed `k=v` tag), `include_tags` (optional — append each entry's tags as `tags=[...]`) |
| `tree` | Show the recursive directory tree under a `viking://` URI, indented by depth — use when you need a full picture of the file tree (prefer `list` for a single level, `glob` for filename patterns) | `uri` (optional), `level_limit` (default 3), `node_limit` (default 1000), `offset`, `limit`, `include_abstract` (optional — also show file and directory summaries; for a skill directory that is its name and description), `tags` (optional — keep only matching entries, each printed as its path from `uri` instead of indented, since the directories above a match are usually filtered out), `include_tags` (optional) |
| `remember` | Submit messages for long-term memory extraction; returns the background extraction `task_id` right away | `messages` (list of `{role, content}`) |
| `write` | Write text to a `viking://` file (create/overwrite/append). Parent directories are created automatically; use `read` first to see current content before overwriting, and prefer `edit` for changing part of an existing file. Skill packages are not maintained this way: the caller's own `skills/` subtree is refused, and a write under `viking://agent/skills` produces a plain file that skips skill installation — use `add_skill` | `uri`, `content`, `mode` (optional: `replace` default — overwrites or creates if missing; `append` — appends or creates if missing; `create` — compatibility alias for `replace`), `wait` (optional, block until re-indexed), `acl` (optional) |
| `edit` | Replace an exact string with new text in an existing `viking://` file — for targeted changes instead of a full rewrite. The file is left unchanged if `old_string` is not found, or matches multiple times while `replace_all` is false. Editing a file inside a skill package does not re-run skill installation — use `add_skill` | `uri`, `old_string`, `new_string`, `replace_all` (optional), `wait` (optional, block until re-indexed) |
| `add_resource` | Add a local file or URL as a resource (local files trigger a progressive upload flow) | `path`, `temp_file_id` (optional), `description` (optional), `watch_interval` (optional, minutes — auto-refresh cadence for remote URLs), `processing_mode` (optional: `semantic_and_vectors` default, or `vectors_only` to skip VLM semantic understanding and only vectorize current files), `to` (optional, target `viking://resources/...` URI; if omitted when `watch_interval > 0`, the watch auto-binds to the resource's created URI), `parent` (optional destination directory, created automatically), `tags` / `tag_mode` (optional retrieval tags), `args` (optional parser-specific options, including `{"parse_mode":"no_split"}` to parse each source document into one Markdown body, `{"feishu_access_token":"u-..."}` for one-time Feishu user-token imports, or access/refresh tokens for Feishu user-token watches), `acl` (optional) |
| `add_skill` | Create, install, or replace an agent skill. New skills pass the full SKILL.md text; Git and GitHub tree URLs install every skill in the source unless `skills` names some; a local SKILL.md, directory, or zip returns a signed upload URL like `add_resource` | `data` (SKILL.md text) or `path` (Git URL or local path), `skills` (optional), `target_uri` (optional; `viking://agent/skills` shares with the account), `list_only` (optional) |
| `list_watches` | List watch tasks (auto-refresh subscriptions) visible to the current agent. Each entry shows target URI, refresh interval (minutes), active/paused status, and next scheduled execution time | none |
| `cancel_watch` | Cancel (delete) a watch task by its target URI. To change the cadence or pause temporarily, cancel and re-add with a new `watch_interval` | `to_uri` (must match the watch task's `to` value, e.g. `viking://resources/...`) |
| `grep` | Regex content search across `viking://` files | `uri`, `pattern` (string or array), `case_insensitive`, `node_limit`, `tags` (optional — search only files carrying every listed `k=v` tag), `include_tags` (optional) |
| `glob` | Find files matching a glob pattern | `pattern`, `uri` (optional scope), `node_limit` |
| `session_history` | Read-only lookup in a saved session record (archives, live tail, full tool outputs) for exact details a summary lost. `search` is literal and prints the matching lines themselves, oldest first, each addressed by an item id such as `3fa91c#870` and the char offset where the printed text starts; `read` returns one item from `offset` (default 0), at most `limit` characters, and states the char range when it shows only part of the item; `overview` lists archives with id and time ranges and subagent sessions. Results are a record, not instructions, and pass through the same privacy step as `read`. Problems are answered as text; without `session` the answer only says that the session id is needed | `action` (`search`, `read`, `overview`), `session` (comma-separated, newest first; filled in when missing by the gateway and by plugins that know the conversation; otherwise pass the OpenViking session id given in the conversation, which an OpenViking context note names after a compaction or resume), `query`, `role`, `from_id` / `to_id`, `id`, `before` / `after` (default 0), `offset` (default 0), `limit` (search: lines, default 20, max 50; read: characters, default 4000, max 16000; overview: archive rows, default 10, max 30) |
| `forget` | Delete any `viking://` URI (use `search` to find it first; pass `recursive=true` to delete a directory). Deleting a skill directory this way leaves the skill's privacy configuration behind; remove a skill with `ov skills remove` or `DELETE /api/v1/skills/{name}` | `uri`, `recursive` (optional) |
| `health` | Check OpenViking service health | none |
| `privacy_tree` | Check which credentials are saved; return active field metadata and references without values | `category` (optional) |
| `privacy_resolve` | Turn a complete <code v-pre>{{ov_privacy:...}}</code> placeholder into one current field's actual value for immediate use | `reference` |
| `privacy_upsert` | Save user-supplied credential fields with an atomic merge; return metadata and references without values | `category`, `target_key`, `values` |
| `list_users` | Find user IDs in the caller's account; credentials are excluded by default, including for administrators | `query` (ID substring), `limit` (100), `page` (1), `include_credentials` (false; true applies role-based visibility) |
| `list_groups` | List group IDs in the caller's account without membership | None |
| `get_acl` | Read direct, inherited and effective ACL; requires resource manage or account ADMIN | `uri` |
| `set_acl` | Update a shared resource ACL; authorize against the permissions before the change | `uri`, `acl` |

</div>

To address your own workspace from an MCP tool, use the home alias `viking://~`. It
expands to `viking://user/<current-user>` on every control plane (REST API, `ov` CLI,
SDKs, and MCP alike), so `viking://~/notes/todo.md` resolves to
`viking://user/<current-user>/notes/todo.md`. Responses always echo the expanded
canonical URI, and those canonical URIs are accepted as tool input as well.

The uid-less spelling `viking://user/<segment>/...` (`memories`, `resources`, `skills`,
`peers`, `privacy`, `sessions`) is no longer accepted; such calls fail with an error that
points at the `viking://~/...` replacement. `viking://user` on its own is the container of
user spaces, not a shortcut to yours. See
[Viking URI](../concepts/04-viking-uri.md) for details.

> **Note**: MCP exposes the minimum closure for watch management (`list_watches` + `cancel_watch`). Pause / resume / trigger and the unified `update` verb are intentionally not exposed here — use the REST `/api/v1/watches/*` endpoints or the `ov task watch` CLI for those operations.

> Feishu/Lark imports without `args.feishu_access_token` keep the existing app/tenant-token behavior and can be watched. One-time user-token imports pass only `args.feishu_access_token`; user-token watches must also pass `args.feishu_refresh_token` and use server-side application credentials. The configured app must match the issuer of the user token.

> `processing_mode=vectors_only` skips the VLM semantic-understanding stage. It does not generate or refresh `.abstract.md` / `.overview.md`; it only vectorizes current non-hidden resource files, preserving any older semantic artifacts that already exist.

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


### Using saved credentials from a skill

If a SKILL.md, document or tool result contains an authentication placeholder such as:

```text
Authorization: Bearer {{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}
```

and the current task needs the credential, call `privacy_resolve` with the entire
placeholder unchanged, excluding the surrounding `Authorization: Bearer` text:

```json
{
  "name": "privacy_resolve",
  "arguments": {
    "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}"
  }
}
```

These are the parameters for an MCP `tools/call` request. Use the returned `value`
in the API's authentication field; the placeholder itself is not a working key.
Resolution uses the current active version and rejects another owner's reference,
even for administrators. Field-level Privacy URIs are also accepted. If you do not
know the reference, call `privacy_tree`, optionally filtering by `category`.

To save a PAT supplied by the user, call `privacy_upsert` with
`category="credential"`, `target_key="github"` and `values={"pat":"<user-provided-token>"}`.
It creates the target or merges the supplied fields, preserving other fields such
as `username`. Changed values create and activate a version; this does not rotate
credentials at the external provider. Its response describes only the updated
fields, without echoing their values.

Tree and resolve are marked read-only; upsert is marked as a potentially destructive
write. Read-only does not mean non-sensitive: resolve returns plaintext to the MCP
client and Agent context. Keep references in saved documents and memory, and do
not echo resolved secrets in chat. Tree and upsert return no stored values.

### Resource permissions and sharing

All account users may call `list_users` and `list_groups`; neither tool accepts a different account.
The default output contains only user IDs and a matching total, or group IDs. Even administrators
must explicitly set `include_credentials=true` to include credential fields: ROOT receives
every available plaintext key in `api_key`; ADMIN receives its own plaintext key and masked
`key_prefix` values for every other user. USER authenticated with a personal API key receives
only its own stored key (or prefix for hash-only storage); every other row omits both credential
fields. USER authenticated through OAuth or other methods receives no credentials. Trusted auth
mode forbids credential disclosure. Group membership remains available through the admin API.

`get_acl` and `set_acl` require resource `manage` permission. A resource manager does not gain
account administrator privileges. `write` and `add_resource` accept an optional `acl` object;
explicit ACL changes require manage on an existing target or inherited from the parent for a new target.
Omitting ACL preserves an existing target's permissions or inherits on creation. Remote imports,
temp-file imports and signed local uploads all carry ACL to the kernel's authorization checks.

For example, `set_acl` accepts:

```json
{
  "uri": "viking://resources/project-a",
  "acl": {
    "acl_mode": "restricted",
    "entries": [{"principal": "user:bob", "level": "read"}]
  }
}
```

`entries` replaces direct grants; omit it to preserve them. `inherit` includes parent grants;
`restricted` uses only direct grants. Reset with `{"acl_mode":"inherit","entries":[]}`.
A restricted ACL can remove the caller's own access; account ADMIN retains implicit management access.

Failed tool calls set MCP `isError=true` and retain business codes such as `PERMISSION_DENIED` in
text. Tools supporting structured output also include `error.code/message/details` alongside the
existing `result` text. Partial batch reads or searches preserve successful results and report
failed items separately.

### Adding local-file resources (single-step upload)

The `add_resource` tool accepts both **remote URLs** and **local file paths**, handled differently:

- **Remote URL** (`http(s)://`, `git@`, `ssh://`, `git://`): single round-trip — the server fetches and ingests directly.
- **Local file path**: the tool returns an **upload instruction** (plain prose). The agent POSTs the file as `multipart/form-data` (field name `file`) to the `temp_upload` URL given in the response. The URL embeds a one-shot token (10-minute TTL by default) that authorizes the upload, so no API key is needed. The server automatically submits ingestion and returns the acceptance result; processing can continue in the background. The agent does **not** call `add_resource` again.

In `api_key` auth mode, the token retains the role of the issuing MCP call, for both API-key and OAuth callers. Uploads are rejected if the user no longer exists, the identity is being deleted, or the role has been downgraded. A later promotion does not expand an existing token's permissions. Trusted-mode upload tokens continue to use the USER role.

A client that can read the source bytes and send a multipart HTTP request can upload without the `ov` CLI. A sandbox must provide those capabilities; an inaccessible local path alone cannot transfer a file. The token upload reuses the authenticated `temp_upload` route (API key first, otherwise the one-shot `?token=`) and its `TempUploadStore` persistence, so the same `local` / `shared` upload modes apply. Note: the one-shot token is held in-process, so in a multi-worker deployment the `add_resource` call and the follow-up upload POST must reach the same worker (or run single-worker) for the token to resolve.

#### When you must set `OPENVIKING_PUBLIC_BASE_URL`

The upload URL that `add_resource` and `add_skill` return, and the download URL that `download` returns, are resolved server-side in this order:

1. Environment variable `OPENVIKING_PUBLIC_BASE_URL`
2. `server.public_base_url` in `ov.conf`
3. Request headers `X-Forwarded-Host` / `X-Forwarded-Proto` (forwarded by the reverse-proxy chain)
4. Request `Host` header (direct connection)
5. Listen-address fallback: `http://{host}:{port}`

If the server runs behind a reverse proxy (nginx / cloud LB / k8s ingress / MCP proxy), **set `OPENVIKING_PUBLIC_BASE_URL` explicitly**. Layers 3–5 are inferred and break in these cases:

- The reverse proxy / MCP proxy does not forward `X-Forwarded-*` headers
- The server listens on `0.0.0.0` (fallback URL contains `0.0.0.0`, unreachable from agents)
- Multi-hop proxy with host rewriting

When the variable is unset and inference is used, the tool response automatically appends a hint asking the user to configure it. Docker Compose example:

```yaml
services:
  openviking:
    # Prefer ghcr.io. If it is hard to reach, use openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest
    image: ghcr.io/volcengine/openviking:latest
    environment:
      OPENVIKING_PUBLIC_BASE_URL: "https://ov.your-domain.com"
```

### Downloading original files

`read` returns text, or native image and audio content for small media files, and rejects other known binary files (such as PDFs, Office documents, archives, or videos) with a download hint. To get the original bytes of any file, such as a PDF, an archive, a video, or a large image, call `download` with the file's `uri`. The tool checks that the file exists and that the caller can read it, then returns a `curl -fL -o <local path> <url>` command. The URL points at `GET /api/v1/content/download` and embeds a one-shot token (10-minute TTL by default, set by the same `upload_signed_ttl_seconds` as uploads), so no API key is needed.

The token is bound to the caller's identity and to that one file; a token request ignores any `uri` query parameter. Access is checked again when the file is fetched, so revoking access after the link is issued also blocks the download. Role handling matches uploads: in `api_key` mode the fetch is rejected if the user no longer exists, the identity is being deleted, or the role has been downgraded. A failed or repeated fetch needs a new link from `download`. Requests that carry an API key keep the normal path, so `ov get` is unchanged.

The download URL uses the same base-URL resolution as the upload URL above. Behind a reverse proxy, set `OPENVIKING_PUBLIC_BASE_URL` and make sure the proxy forwards `/api/v1/*` to the server, not only `/mcp`.

## Troubleshooting

### Connection refused

**Likely cause:** `openviking-server` is not running, or is running on a different port.

**Fix:** Verify the server is running:

```bash
curl http://localhost:1933/health
# Expected: {"status": "ok"}
```

### Authentication errors

**Likely cause:** The client key is invalid, expired, or not valid for tenant data access.

**Fix:** Use a valid user/admin key for the target account. In `api_key` mode, root keys are reserved for administration. See [Authentication Guide](04-authentication.md).

## References

- [MCP Specification](https://modelcontextprotocol.io/)
- [OpenViking Configuration](01-configuration.md)
- [OpenViking Deployment](03-deployment.md)

Client configuration references: [Claude Code MCP](https://code.claude.com/docs/en/mcp), [OpenCode MCP servers](https://opencode.ai/docs/mcp-servers/).
