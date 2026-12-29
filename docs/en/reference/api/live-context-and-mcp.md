---
description: API reference for registering, syncing, mounting, and invoking MCP servers and live context.
---

# MCP & Live Context

HTTP and SDK contract for OpenViking-registered Streamable HTTP MCP servers, semantic tool discovery, proxied invocation, and live context mounts. All routes start with `/api/v1/mcps` and use the [standard response envelope](overview.md). Does not cover the OpenViking MCP interface exposed to external clients or VikingBot `bot.tools.mcp_servers`.

## Endpoints

| Method | Path | Summary |
|---|---|---|
| `POST` | `/api/v1/mcps/validate` | Test connectivity, negotiate protocol, and discover tools without saving |
| `POST` | `/api/v1/mcps` | Register a server, extract credentials, and publish its tool catalog |
| `GET` | `/api/v1/mcps` | List registered servers across personal and/or shared spaces |
| `GET` | `/api/v1/mcps/{name}` | Inspect server metadata and current tool definitions |
| `GET` | `/api/v1/mcps/status?name={name}` | Probe upstream reachability and negotiated protocol |
| `POST` | `/api/v1/mcps/{name}/sync` | Refresh upstream tool catalog and report affected mounts |
| `DELETE` | `/api/v1/mcps/{name}` | Remove server registration and tool catalog |
| `POST` | `/api/v1/mcps/find` | Semantically search registered tools |
| `POST` | `/api/v1/mcps/invoke` | Invoke a tool with caller credential injection |
| `POST` | `/api/v1/mcps/mount` | Create or replace one Markdown live context node |
| `POST` | `/api/v1/mcps/batch-mount` | Batch create or replace live context nodes |
| `GET` | `/api/v1/mcps/mounts` | List mounts and locally computed compatibility statuses |
| `DELETE` | `/api/v1/mcps/mount?node_uri={node_uri}` | Unmount and delete one live context node |
| `POST` | `/api/v1/mcps/batch-unmount` | Batch unmount and delete live context nodes |

**Shared MCP & live context rules:**
- **Management permissions**: Any user may register a shared MCP. Only its creator or an account administrator (`ADMIN` / `ROOT`) may sync or remove it; other users may discover and invoke it. Unauthorized management returns `PERMISSION_DENIED` regardless of the resource ACL setting.
- **Network access**: Server `ov.conf` setting `live_context.mcp_allow_private_networks` defaults to `true`, allowing self-hosted MCP servers on private and loopback addresses without an allowlist. Cloud deployments must enforce `"live_context": {"mcp_allow_private_networks": false}` in administrator-controlled server configuration, inaccessible to tenants; untrusted multi-user self-hosted deployments should also set it to `false`. This restricts all outbound MCP requests, including existing registrations, to public destinations. Link-local, unspecified, multicast, reserved (except permitted loopback) and known metadata addresses remain blocked in both modes. MCP does not inherit `allow_private_networks` or code hosting allowlists; redirects and environment proxies are disabled. Use the final endpoint URL. Transport/protocol failures return the server/tool identifier and exception types without upstream response bodies or credential values. Headers controlling routing or HTTP framing (such as `Host`, `Content-Length`, and `Transfer-Encoding`) cannot be supplied.
- **Protocol**: Streamable HTTP (`http://` / `https://`). Auto-discovers MCP `2026-07-28` and falls back to the legacy initialization handshake on older servers; `protocol_version` reports the negotiated revision (`server_info: null` in validation when omitted).
- **Spaces & naming**: Server names allow `[A-Za-z0-9_-]` (≤ 64 chars); tool names must be valid filenames. For tool operations, `target_uri` accepts `viking://~/tools` (personal, default) or `viking://agent/tools` (account-shared). Name-based ops (`GET /api/v1/mcps/{name}`, `GET /api/v1/mcps/status?name={name}`, `POST /api/v1/mcps/{name}/sync`, and `DELETE /api/v1/mcps/{name}`) look up personal first and fall back to shared only when absent (never on permission/credential/connection errors); explicit `target_uri` disables fallback. `GET /api/v1/mcps/mounts` always queries both spaces and uses `target_uri` to filter live context node paths. Never mutate tools roots with ordinary filesystem APIs.
- **Credential isolation**: On registration, secret headers (`Authorization`, `X-API-Key`, `Cookie`, secret-detected values) and secret URL query params (`key`, `*api_key*`, `*token*`, `*secret*`, `*password*`, secret-detected values) are extracted into the caller's Privacy (`credential/mcp.{user|agent}.<name>.<id>` and `.query`), storing only relative references and stripping query strings from stored `url` (returned in `query_params`). Public MCP callers must configure their own Privacy entries using the references returned by `show` (`NOT_FOUND` if missing, no sharing); do not infer paths from the server name. Rotating Privacy applies on the next connection without `sync`; removing a server also deletes the caller's corresponding Privacy entries and their history, leaving other users' data unchanged. Existing mounts block removal with `CONFLICT` unless `unmount=true` also deletes their nodes and mount records.
- **Legacy compatibility and re-registration**: Legacy MCP servers without an `id` continue reading their existing `credential/mcp.{user|agent}.<name>` and `.query` entries without reconfiguration. Every new registration generates an `id`, even when the name and endpoint are unchanged, and never falls back to legacy credential paths. Other callers must configure credentials using the new references. Sync and credential rotation preserve the current `id` and do not add one to legacy registrations. Malformed IDs return `PERMISSION_DENIED` rather than enabling legacy behavior.
- **Credential reference restrictions**: Registration requires actual values in headers and URL query parameters. Privacy references, including references to the current MCP, are rejected with `INVALID_ARGUMENT`. Connections only accept references generated by the server for the current MCP scope, name, registration ID, and corresponding header/query parameter field. Historical custom references that do not match this rule return `PERMISSION_DENIED`; remove the server and register it again with actual credentials. Multiple MCP servers can use the same credential value, but maintain separate Privacy configurations.
- **Live reads & timeouts**: Reading a mounted `.md` node via [Content API](content.md) executes read-only tools (missing annotations default to read-only) and appends `## Live Result`. `read?raw=true` and paginated reads skip execution; `annotations.readOnlyHint: false`, `destructiveHint: true`, upstream `isError: true`, or image/audio-only output returns `PROCESSING_ERROR` (use `POST /api/v1/mcps/invoke` for write tools). `wait` controls background indexing; `timeout_seconds` bounds each upstream tool call.

## MCP Server Lifecycle

### Validate MCP Server

`POST /api/v1/mcps/validate` · Auth: `USER / ADMIN`

Tests raw connection details, negotiates MCP protocol version, and discovers tools without reading or writing Privacy, the registry, or the tool catalog.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Body | `string` | Yes | — | Server name (`[A-Za-z0-9_-]`, ≤ 64 chars) |
| `url` | Body | `string` | Yes | — | Streamable HTTP endpoint (`http://` or `https://`) |
| `headers` | Body | `object` | No | `{}` | Native HTTP headers sent directly for discovery |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/validate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"}}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "valid": true,
    "protocol_version": "2026-07-28",
    "server_info": {"name": "weather-mcp", "version": "1.2.0"},
    "tool_count": 2
  }
}
```

**Response fields**: `name`, `valid`, `protocol_version`, `server_info` (`null` if omitted by upstream), `tool_count`. Errors: `400 INVALID_ARGUMENT` (invalid name/URL or unknown fields), `503 UNAVAILABLE` (connection or handshake failure).
**SDK**: Python `client.validate_mcp(name, url, headers=...)` · TypeScript `client.validateMCP(name, url, headers)` · Go `client.ValidateMCP(ctx, name, serverURL, headers)`

### Register MCP Server

`POST /api/v1/mcps` · Auth: `USER / ADMIN`

Registers an MCP server, extracts secret headers and URL query parameters into the caller's Privacy, validates connectivity, and publishes its tool catalog under `<target_uri>/<name>/`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Body | `string` | Yes | — | Server name (`[A-Za-z0-9_-]`, ≤ 64 chars) |
| `url` | Body | `string` | Yes | — | Streamable HTTP URL (secret query params extracted on register) |
| `headers` | Body | `object` | No | `{}` | Native HTTP headers with actual values; Privacy references are not accepted |
| `target_uri` | Body | `string` | No | `"viking://~/tools"` | `"viking://~/tools"` (personal) or `"viking://agent/tools"` (shared) |
| `wait` | Body | `boolean` | No | `false` | Wait for catalog background indexing to finish |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/mcps \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"},"target_uri":"viking://agent/tools","wait":true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "url": "https://mcp.example.com/mcp",
    "id": "0123456789abcdef0123456789abcdef",
    "headers": {
      "Authorization": "{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather.0123456789abcdef0123456789abcdef#/values/Authorization}}"
    },
    "query_params": {},
    "created_by": "alice",
    "created_at": "2026-10-21T08:00:00+00:00",
    "updated_at": "2026-10-21T08:00:00+00:00",
    "header_names": ["Authorization"],
    "tool_count": 2,
    "protocol_version": "2026-07-28"
  }
}
```

**Response fields**: Safe server metadata (`id` identifies this registration, `url` stripped of query strings, `headers`/`query_params` containing ordinary values or relative Privacy references, `header_names`, `root_uri`, `tool_count`, `protocol_version`, plus optional `processing` when `wait=true`). Errors: `409 ALREADY_EXISTS` (duplicate name in space), `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `503 UNAVAILABLE`.
**SDK**: Python `client.add_mcp(name, url, headers=..., target_uri=..., wait=...)` · TypeScript `client.addMCP(name, url, headers, options)` · Go `client.AddMCP(ctx, name, serverURL, headers, opts...)`

### List MCP Servers

`GET /api/v1/mcps` · Auth: `USER / ADMIN`

Lists registered MCP servers. Without `target_uri`, merges personal and shared spaces while keeping same-named servers distinct by `root_uri`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `target_uri` | Query | `string` | No | Both spaces | Restrict to `"viking://~/tools"` or `"viking://agent/tools"` |

**Request**

```bash
curl "http://localhost:1933/api/v1/mcps" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "servers": [
      {
        "name": "weather",
        "id": "0123456789abcdef0123456789abcdef",
        "root_uri": "viking://agent/tools",
        "url": "https://mcp.example.com/mcp",
        "headers": {
          "Authorization": "{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather.0123456789abcdef0123456789abcdef#/values/Authorization}}"
        },
        "query_params": {},
        "created_by": "alice",
        "created_at": "2026-10-21T08:00:00+00:00",
        "updated_at": "2026-10-21T08:00:00+00:00",
        "header_names": ["Authorization"],
        "tool_count": 2
      }
    ],
    "total": 1,
    "root_uris": ["viking://user/alice/tools", "viking://agent/tools"]
  }
}
```

**Response fields**: `servers[]`, `total`, plus `root_uri` (when `target_uri` is set) or `root_uris` (when merged). Errors: `400 INVALID_ARGUMENT` (unsupported `target_uri`).
**SDK**: Python `client.list_mcps(target_uri=...)` · TypeScript `client.listMCPs(targetUri)` · Go `client.ListMCPs(ctx, targetURI...)`

### Get MCP Server

`GET /api/v1/mcps/{name}` · Auth: `USER / ADMIN`

Returns registered server metadata (safe header/query references) and all locally published tool definitions.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | `string` | Yes | — | Registered server name |
| `target_uri` | Query | `string` | No | Personal → shared | Restrict lookup to one tools root without fallback |

**Request**

```bash
curl "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "url": "https://mcp.example.com/mcp",
    "id": "0123456789abcdef0123456789abcdef",
    "headers": {
      "Authorization": "{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather.0123456789abcdef0123456789abcdef#/values/Authorization}}"
    },
    "query_params": {},
    "created_by": "alice",
    "created_at": "2026-10-21T08:00:00+00:00",
    "updated_at": "2026-10-21T08:00:00+00:00",
    "header_names": ["Authorization"],
    "tool_count": 1,
    "tools": [
      {
        "uri": "viking://agent/tools/weather/current.json",
        "server": "weather",
        "address": "https://mcp.example.com/mcp",
        "revision": "sha256-revision",
        "input_revision": "sha256-input-revision",
        "tool": {
          "name": "current",
          "description": "Get current weather",
          "inputSchema": {
            "type": "object",
            "properties": {"city": {"type": "string"}},
            "required": ["city"]
          }
        }
      }
    ]
  }
}
```

**Response fields**: Server fields plus `tools[]` (`uri`, `server`, `address`, `revision` tracking full definition, `input_revision` tracking name and `inputSchema`, and upstream MCP `tool`). Errors: `404 NOT_FOUND`, `403 PERMISSION_DENIED`.
**SDK**: Python `client.get_mcp(name, target_uri=...)` · TypeScript `client.getMCP(name, targetUri)` · Go `client.GetMCP(ctx, name, targetURI...)`

### Check MCP Server Status

`GET /api/v1/mcps/status?name={name}` · Auth: `USER / ADMIN`

Probes live upstream reachability and negotiates protocol version using the caller's resolved credentials. Returns HTTP `200` even on upstream connection failure (inspect `result.status`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Query | `string` | Yes | — | Registered server name |
| `target_uri` | Query | `string` | No | Personal → shared | Restrict lookup to one tools root without fallback |

**Request**

```bash
curl "http://localhost:1933/api/v1/mcps/status?name=weather&target_uri=viking%3A%2F%2Fagent%2Ftools" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "status": "running",
    "protocol_version": "2026-07-28",
    "tool_count": 2
  }
}
```

**Response fields**: `name`, `root_uri`, `status` (`"running"` or `"error"`), `protocol_version` (when running), `error` (message when `status="error"`), `tool_count`. Errors: `404 NOT_FOUND` (server or caller Privacy entry missing), `403 PERMISSION_DENIED`.
**SDK**: Python `client.get_mcp_status(name, target_uri=...)` · TypeScript `client.getMCPStatus(name, targetUri)` · Go `client.GetMCPStatus(ctx, name, targetURI...)`

### Sync MCP Tool Catalog

`POST /api/v1/mcps/{name}/sync` · Auth: `USER / ADMIN`

Re-discovers upstream tools, publishes added/modified definitions, and deletes removed ones without altering existing live context nodes. Reports any affected mounts.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | `string` | Yes | — | Registered server name |
| `target_uri` | Body | `string` | No | Personal → shared | Restrict sync to one tools root without fallback |
| `wait` | Body | `boolean` | No | `false` | Wait for catalog indexing (entire JSON body may be omitted) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/weather/sync \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"target_uri":"viking://agent/tools","wait":true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "synced": true,
    "protocol_version": "2026-07-28",
    "tool_count": 1,
    "changes": {
      "added": [],
      "changed": ["current"],
      "unchanged": [],
      "removed": ["forecast"]
    },
    "affected_mounts": [
      {
        "node_uri": "viking://resources/live/weather-beijing.md",
        "tool_uri": "viking://agent/tools/weather/current.json",
        "tool": "current",
        "mounted_input_revision": "old-input-revision",
        "current_input_revision": "new-input-revision",
        "status": "REVIEW",
        "reason": "Tool input revision changed; mounted arguments remain valid under the current input schema"
      }
    ]
  }
}
```

**Response fields**: `changes` (`added`, `changed`, `unchanged`, `removed`; `changed` tracks `input_revision` changes only) and `affected_mounts[]` with status `REVIEW` (preset arguments still satisfy new schema), `INVALID` (arguments fail new schema), or `REMOVED` (tool removed upstream). Errors: `404 NOT_FOUND`, `403 PERMISSION_DENIED`, `503 UNAVAILABLE`.
**SDK**: Python `client.sync_mcp(name, target_uri=..., wait=...)` · TypeScript `client.syncMCP(name, options)` · Go `client.SyncMCP(ctx, name, opts...)`

### Remove MCP Server

`DELETE /api/v1/mcps/{name}` · Auth: `USER / ADMIN`

Removes the server registration and its tool catalog from the selected space, then deletes the caller's `credential/mcp.{user|agent}.<name>` and `.query` Privacy entries, including their history. Other users' Privacy and unrelated credentials are retained, even when an administrator performs the deletion. Without `target_uri`, it selects the private server first and removes the shared server only when the private name is absent. An explicit target restricts deletion to that space.

`unmount` defaults to `false`: existing mounts prevent removal with `CONFLICT`. Set `unmount=true` (CLI: `--unmount`) to remove all associated live context Markdown nodes and mount records before removing the server. Same-named MCPs in other spaces are unaffected.

Deletion permissions for the server and all associated nodes are checked before any deletion. Insufficient permissions prevent removal without changing data. If an individual unmount fails, other nodes are still attempted and the server is retained. The error details report `succeeded`, `failed`, and `not_attempted`; successfully removed nodes are not restored, and retrying processes the remaining mounts. If restoring a mount record fails, processing stops immediately and reports `reconciliation_required`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | `string` | Yes | — | Registered server name |
| `target_uri` | Query | `string` | No | Personal → shared | Restrict deletion to one tools root without fallback |
| `unmount` | Query | `boolean` | No | `false` | Remove all associated live context nodes and mount records before removing the server |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools&unmount=true" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "removed": true,
    "unmounted": 2
  }
}
```

**Response fields**: `name`, `root_uri`, `removed`; `unmounted` is included when `unmount=true`. Errors: `404 NOT_FOUND`, `403 PERMISSION_DENIED`, `409 CONFLICT`.
**SDK**: Python `client.remove_mcp(name, target_uri=..., unmount=True)` · TypeScript `client.removeMCP(name, targetUri, { unmount: true })` · Go `client.RemoveMCP(ctx, name, &RemoveMCPOptions{TargetURI: targetURI, Unmount: true})`

## Tool Discovery & Invocation

### Search MCP Tools

`POST /api/v1/mcps/find` · Auth: `USER / ADMIN`

Semantically searches registered tool definitions across personal and/or shared spaces and returns complete upstream MCP tool schemas.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `query` | Body | `string` | Yes | — | Non-empty natural-language query |
| `limit` | Body | `integer` | No | `10` | Max tools returned (`1`–`100`) |
| `target_uri` | Body | `string` | No | Both spaces | Restrict search to `"viking://~/tools"` or `"viking://agent/tools"` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/find \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query":"current weather for a city","limit":5}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "tools": [
      {
        "uri": "viking://agent/tools/weather/current.json",
        "server": "weather",
        "name": "current",
        "description": "Get current weather",
        "revision": "sha256-revision",
        "input_revision": "sha256-input-revision",
        "score": 0.87,
        "tool": {
          "name": "current",
          "description": "Get current weather",
          "inputSchema": {
            "type": "object",
            "properties": {"city": {"type": "string"}},
            "required": ["city"]
          }
        }
      }
    ],
    "total": 1,
    "root_uris": ["viking://user/alice/tools", "viking://agent/tools"]
  }
}
```

**Response fields**: `tools[]` (each includes `uri`, `server`, `name`, `description`, `revision`, `input_revision`, `score`, and complete upstream `tool` with `inputSchema`), `total`, plus `root_uri` or `root_uris`. Errors: `400 INVALID_ARGUMENT` (blank query or out-of-range `limit`).
**SDK**: Python `client.find_mcp_tools(query, limit=..., target_uri=...)` · TypeScript `client.findMCPTools(query, limit, targetUri)` · Go `client.FindMCPTools(ctx, query, limit, targetURI...)`

### Invoke MCP Tool

`POST /api/v1/mcps/invoke` · Auth: `USER / ADMIN`

Validates arguments against the registered `inputSchema`, injects the caller's resolved credentials, and calls the upstream MCP tool directly without automatic retries.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | `string` | Yes | — | Registered tool URI (`viking://.../tools/<server>/<tool>.json`) |
| `arguments` | Body | `object` | No | `{}` | Tool arguments satisfying the tool's `inputSchema` |
| `timeout_seconds` | Body | `number` | No | `60` | Finite positive timeout (`> 0`) for the upstream tool call |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/invoke \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://agent/tools/weather/current.json","arguments":{"city":"Beijing"},"timeout_seconds":120}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "content": [{"type": "text", "text": "Beijing: 18 C, clear"}],
    "isError": false
  }
}
```

**Response fields**: Preserves the upstream MCP `CallToolResult` (`content`, optional `structuredContent`, `isError`). Always inspect `result.isError` on HTTP `200`. Calls are never auto-retried; after `503 UNAVAILABLE` or timeout, do not assume side effects did not execute. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `503 UNAVAILABLE`.
**SDK**: Python `client.invoke_mcp_tool(uri, arguments=..., timeout_seconds=...)` · TypeScript `client.invokeMCPTool(uri, arguments, timeoutSeconds)` · Go `client.InvokeMCPTool(ctx, toolURI, arguments, timeoutSeconds...)`

## Live Context Mounts

### Mount Live Context Node

`POST /api/v1/mcps/mount` · Auth: `USER / ADMIN`

Creates or replaces a `.md` live context node bound to a registered MCP tool and automatically applies the retrieval tag `node_type=live_context`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `tool_uri` | Body | `string` | Yes | — | Registered tool URI |
| `node_uri` | Body | `string` | Yes | — | Target Viking URI ending in `.md` |
| `title` | Body | `string` | Yes | — | Non-empty node title |
| `description` | Body | `string \| null` | No | `null` | Optional node description |
| `timeout_seconds` | Body | `integer` | No | `60` | Positive per-call timeout (`> 0`) for live reads |
| `arguments` | Body | `object` | No | `{}` | Preset arguments validated against `inputSchema` |
| `tags` | Body | `string[] \| null` | No | `null` | Retrieval tags (`k=v`); omitting or `[]` preserves existing tags; `node_type=live_context` is always added |
| `wait` | Body | `boolean` | No | `false` | Wait for node indexing to finish |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/mount \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"Beijing live weather","description":"Query current weather in Beijing","arguments":{"city":"Beijing"},"tags":["source=mcp"],"wait":true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "node_uri": "viking://resources/live/weather-beijing.md",
    "mcp": "weather",
    "tool": "current",
    "tool_uri": "viking://agent/tools/weather/current.json",
    "input_revision": "sha256-input-revision",
    "title": "Beijing live weather",
    "description": "Query current weather in Beijing",
    "timeout_seconds": 60,
    "arguments": {"city": "Beijing"},
    "created_at": "2026-10-21T08:30:00+00:00",
    "mounted": true
  }
}
```

**Response fields**: Mount record fields plus `mounted: true` (`tags` are omitted here because vector indexing may be async; query `GET /api/v1/mcps/mounts` to read indexed tags). Errors: `400 INVALID_ARGUMENT` (non-`.md` URI, schema-invalid arguments), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.mount_mcp_tool(tool_uri, node_uri, title, ...)` · TypeScript `client.mountMCPTool(toolUri, nodeUri, title, options)` · Go `client.MountMCPTool(ctx, toolURI, nodeURI, title, opts)`

### Batch Mount Live Context Nodes

`POST /api/v1/mcps/batch-mount` · Auth: `USER / ADMIN`

Validates and creates or replaces multiple `.md` live context nodes in request order, skipping per-item validation/permission errors while preserving successful mounts.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `mounts` | Body | `object[]` | Yes | — | Non-empty array of unique-`node_uri` mount items (same fields as `POST /api/v1/mcps/mount` without `wait`) |
| `wait` | Body | `boolean` | No | `false` | Wait for node indexing on mounted items |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/batch-mount \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"mounts":[{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"Beijing live weather","arguments":{"city":"Beijing"}}],"wait":true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "mounts": [
      {
        "node_uri": "viking://resources/live/weather-beijing.md",
        "mcp": "weather",
        "tool": "current",
        "tool_uri": "viking://agent/tools/weather/current.json",
        "input_revision": "sha256-input-revision",
        "title": "Beijing live weather",
        "description": null,
        "timeout_seconds": 60,
        "arguments": {"city": "Beijing"},
        "created_at": "2026-10-21T08:30:00+00:00",
        "mounted": true
      }
    ],
    "total": 1,
    "succeeded": ["viking://resources/live/weather-beijing.md"],
    "failed": [],
    "not_attempted": []
  }
}
```

**Response fields**: `mounts[]`, `total`, `succeeded[]`, `failed[]` (`node_uri`, `code`, `message`, `applied`), `not_attempted[]`. Always inspect `failed` on HTTP `200`. Empty batches or duplicate `node_uri` fail upfront with `400 INVALID_ARGUMENT`; an unrecoverable mount-record persistence error aborts the batch with `500 PROCESSING_ERROR` (`reconciliation_required: true`).
**SDK**: Python `client.batch_mount_mcp_tools(mounts, wait=...)` · TypeScript `client.batchMountMCPTools(mounts, options)` · Go `client.BatchMountMCPTools(ctx, mounts, opts...)`

### List Live Context Mounts

`GET /api/v1/mcps/mounts` · Auth: `USER / ADMIN`

Lists readable live context mounts and computes compatibility status locally from synced tool definitions without contacting upstream MCP servers.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `mcp` | Query | `string` | No | All servers | Filter by server name across both personal and shared spaces |
| `tool` | Query | `string` | No | All tools | Filter by tool name (usable independently of `mcp`) |
| `target_uri` | Query | `string` | No | All nodes | Filter by live context node URI or directory; matches the path itself and descendants, with or without a trailing slash |
| `status` | Query | `string` | No | All statuses | Comma-separated statuses (case-insensitive): `VALID`, `REVIEW`, `INVALID`, `REMOVED`, `UNKNOWN` |
| `offset` | Query | `integer` | No | 0 | Records to skip before checking visibility and status |
| `limit` | Query | `integer` | No | 100 | Maximum mounts to return (1–1000) |

**Request**

```bash
curl "http://localhost:1933/api/v1/mcps/mounts?mcp=weather&target_uri=viking://resources/live/&status=VALID,REVIEW" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "mounts": [
      {
        "node_uri": "viking://resources/live/weather-beijing.md",
        "mcp": "weather",
        "tool": "current",
        "tool_uri": "viking://agent/tools/weather/current.json",
        "input_revision": "sha256-input-revision",
        "arguments": {"city": "Beijing"},
        "title": "Beijing live weather",
        "description": "Query current weather in Beijing",
        "timeout_seconds": 60,
        "tags": ["source=mcp", "node_type=live_context"],
        "created_at": "2026-10-21T08:30:00+00:00",
        "status": "VALID",
        "reason": "Tool input revision matches the mounted definition"
      }
    ],
    "total": 1,
    "matched_total": 1,
    "next_offset": null,
    "counts": {"VALID": 1, "REVIEW": 0, "INVALID": 0, "REMOVED": 0, "UNKNOWN": 0},
    "root_uris": ["viking://user/alice/tools", "viking://agent/tools"]
  }
}
```

**Response fields**: `mounts[]` (with locally computed `status`/`reason` and vector-backed `tags`), `total` (returned count), `matched_total` (readable matches on this page before the `status` filter), `counts` (per-status counts on this page), `next_offset` (offset to request next, or null at end; a filtered page can be empty), and `root_uris` (the queried tools roots). Unmatched filters return an empty list, including when the named MCP is no longer registered. Errors: `400 INVALID_ARGUMENT` (unknown status or invalid server/tool name or URI).
**SDK pagination**: Python `client.list_mcp_mounts(mcp, tool, target_uri, offset=offset, limit=limit)` · TypeScript `client.listMCPMounts(mcp, tool, targetUri, { offset, limit })` · Go `client.ListMCPMounts(ctx, mcp, tool, &openviking.ListMCPMountsOptions{TargetURI: targetURI, Offset: offset, Limit: limit})`. Pass the returned `next_offset` as the next request’s offset until it is null, even if a page contains no mounts.

### Unmount Live Context Node

`DELETE /api/v1/mcps/mount?node_uri={node_uri}` · Auth: `USER / ADMIN`

Removes one live context mount record and deletes its Markdown node.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `node_uri` | Query | `string` | Yes | — | Mounted `.md` node Viking URI (URL-encoded) |
| `wait` | Query | `boolean` | No | `false` | Wait for index removal to finish |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/mcps/mount?node_uri=viking%3A%2F%2Fresources%2Flive%2Fweather-beijing.md&wait=true" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "node_uri": "viking://resources/live/weather-beijing.md",
    "mcp": "weather",
    "tool": "current",
    "tool_uri": "viking://agent/tools/weather/current.json",
    "unmounted": true
  }
}
```

**Response fields**: `node_uri`, `mcp`, `tool`, `tool_uri`, `unmounted: true`. Errors: `404 NOT_FOUND`, `403 PERMISSION_DENIED`, `500 PROCESSING_ERROR` (rollback failure with `reconciliation_required: true`).
**SDK**: Python `client.unmount_mcp_tool(node_uri, wait=...)` · TypeScript `client.unmountMCPTool(nodeUri, options)` · Go `client.UnmountMCPTool(ctx, nodeURI, opts...)`

### Batch Unmount Live Context Nodes

`POST /api/v1/mcps/batch-unmount` · Auth: `USER / ADMIN`

Removes multiple live context mount records and their Markdown nodes in request order, reporting missing mounts or permission errors per item while continuing on remaining items.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `node_uris` | Body | `string[]` | Yes | — | Non-empty list of unique mounted `.md` node URIs |
| `wait` | Body | `boolean` | No | `false` | Wait for index removal on unmounted items |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/batch-unmount \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"node_uris":["viking://resources/live/weather-beijing.md"],"wait":true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "unmounts": [
      {
        "node_uri": "viking://resources/live/weather-beijing.md",
        "mcp": "weather",
        "tool": "current",
        "tool_uri": "viking://agent/tools/weather/current.json",
        "unmounted": true
      }
    ],
    "total": 1,
    "succeeded": ["viking://resources/live/weather-beijing.md"],
    "failed": [],
    "not_attempted": []
  }
}
```

**Response fields**: `unmounts[]`, `total`, `succeeded[]`, `failed[]` (`node_uri`, `code`, `message`, `applied`), `not_attempted[]`. Empty lists or duplicate `node_uris` fail upfront with `400 INVALID_ARGUMENT`; unrecoverable persistence errors stop the batch with `500 PROCESSING_ERROR` (`reconciliation_required: true`).
**SDK**: Python `client.batch_unmount_mcp_tools(node_uris, wait=...)` · TypeScript `client.batchUnmountMCPTools(nodeUris, options)` · Go `client.BatchUnmountMCPTools(ctx, nodeURIs, opts...)`

## Common Errors

| Error Code | Typical Cause |
|---|---|
| `INVALID_ARGUMENT` | Invalid name/URL/URI, non-`.md` node, schema-invalid arguments, empty or duplicate batch URIs |
| `ALREADY_EXISTS` / `CONFLICT` | Duplicate server name in space, or existing mounts block server removal |
| `NOT_FOUND` | Server, tool, mount, or caller Privacy credential target/field does not exist |
| `PERMISSION_DENIED` | Directory/tool ACL denied, or credential reference does not match the current MCP scope, name, registration ID, and field |
| `UNAVAILABLE` | Upstream connection, protocol negotiation, or tool call failed/timed out (not auto-retried) |
| `PROCESSING_ERROR` | Non-read-only live read, upstream `isError=true` on read, or unrecoverable mount-record persistence failure |

## Related Documentation

- [Live Context Guide](../../features/live-context.md)
- [MCP Clients](../../agents/mcp.md)
- [Privacy API](privacy.md)
- [Resources & Content API](content.md)
- [HTTP API & SDK Conventions](overview.md)
