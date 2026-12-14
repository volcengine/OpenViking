# MCP and Live Context API

Register Streamable HTTP MCP servers, synchronize and semantically search their tool catalogs, invoke tools through OpenViking, and mount tools as live context nodes. Read-only mounted tools execute transparently on `read`; tools marked non-read-only or destructive require explicit invocation. All endpoints use the [standard response envelope](01-overview.md#response-format).

> **Scope**: Covers **OpenViking-registered MCP Servers** (tool discovery, proxied invocation, and Live Context mounts). Does not cover the **OpenViking MCP Interface** exposed to external MCP clients, nor **VikingBot-connected MCP Servers** configured under `bot.tools.mcp_servers`.

## Prerequisites & Space Rules

- **Transport & protocol**: Streamable HTTP (`http://` / `https://`). The proxy auto-discovers MCP `2026-07-28` and falls back to the legacy initialization handshake; `protocol_version` reports the negotiated revision and `server_info` is `null` if omitted upstream.
- **Naming & URIs**: Server names match `[A-Za-z0-9_-]` (`<= 64` chars); tool names must be valid OpenViking filenames; live context `node_uri` must be an account-accessible Viking URI ending in `.md`.
- **Managed tools roots (`target_uri`)**: Accepts only `viking://~/tools` (personal, default for registration) or `viking://agent/tools` (account-shared). Never mutate tools roots with `mkdir`, `rm`, `cp`, or `mv`.
  - Name-based lookups (`GET /{name}`, `GET /status`, `POST /{name}/sync`, `DELETE /{name}`, and `GET /mounts` with `mcp`) search personal first and fall back to shared only when absent (never on permission, credential, or connection errors). Explicit `target_uri` disables fallback.
  - `GET /mcps`, `POST /mcps/find`, and `GET /mcps/mounts` (without `mcp`) merge both spaces by default and retain same-named servers; responses identify spaces via `root_uri` (single) or `root_uris` (both).
- **Timeouts**: `wait` controls whether catalog/node writes wait for background indexing; `timeout_seconds` bounds each upstream tool call.

## Endpoint Overview

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/mcps/validate` | Validate connectivity and discover tools without saving |
| `POST` | `/api/v1/mcps` | Register a server and publish its tool catalog |
| `GET` | `/api/v1/mcps` | List registered servers |
| `GET` | `/api/v1/mcps/{name}` | Get a server and its current tool definitions |
| `GET` | `/api/v1/mcps/status?name={name}` | Check whether a server is reachable |
| `POST` | `/api/v1/mcps/{name}/sync` | Synchronize tools and report affected mounts |
| `DELETE` | `/api/v1/mcps/{name}` | Remove a server and its tool catalog |
| `POST` | `/api/v1/mcps/find` | Search tools semantically |
| `POST` | `/api/v1/mcps/invoke` | Invoke a registered tool |
| `POST` | `/api/v1/mcps/mount` | Create or replace one live context node |
| `POST` | `/api/v1/mcps/batch-mount` | Create or replace live context nodes in a batch |
| `GET` | `/api/v1/mcps/mounts` | List live context mounts with computed statuses |
| `DELETE` | `/api/v1/mcps/mount?node_uri={node_uri}` | Remove one mount and its node |
| `POST` | `/api/v1/mcps/batch-unmount` | Remove mounts and nodes in a batch |

## Automatic Credential Extraction and Public MCPs

Secret HTTP headers (`Authorization`, `X-API-Key`, `Cookie`, and values matching Skills secret rules) and secret URL query parameters (non-empty `key`, names containing `api_key`/`token`/`secret`/`password`, or secret-detected values) submitted on `POST /api/v1/mcps` are extracted into the caller's [Privacy](10-privacy.md) store. Ordinary headers/params stay in the registry; secret values are stored as relative references (e.g. <code v-pre>{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather#/values/Authorization}}</code>) and resolved per caller at connection time.

- **Privacy targets**: Personal MCPs (`viking://~/tools`) use `credential/mcp.user.<name>` (headers) and `credential/mcp.user.<name>.query` (query params); public MCPs (`viking://agent/tools`) use `credential/mcp.agent.<name>` and `credential/mcp.agent.<name>.query`, with field names matching header/parameter names. Stored `url` strips query strings; `query_params` is response-only and rebuilt at connection time.
- **Explicit references**: Headers/query params may pass <code v-pre>{{ov_privacy:&lt;current-user&gt;:viking://~/privacy/&lt;category&gt;/&lt;target&gt;#/values/&lt;field&gt;}}</code> (optionally prefixed with `Bearer `); registration verifies caller ownership and stores a relative reference.
- **Public MCP per-caller isolation**: Other users configure their own Privacy entries without re-registering (e.g. `ov privacy upsert credential mcp.agent.weather --field "Authorization=Bearer $WEATHER_MCP_TOKEN"` or `mcp.agent.weather.query --field "key=$WEATHER_MCP_TOKEN"`). Missing targets/fields return `NOT_FOUND` with no credential sharing. Legacy plaintext public MCPs must be removed and re-registered.
- **Rotation & revocation**: Follows Skills Privacy rules (preserves unrelated fields, deduplicates equal values, rejects rotated historical values with `CONFLICT`). Privacy updates apply on the next connection without `sync`; deleting Privacy fails subsequent calls. Removing an MCP retains Privacy entries and live context nodes. Invocation validates arguments locally and calls upstream directly without an extra `list_tools` precheck; directory/tool ACLs and upstream auth still apply.

## MCP Server Lifecycle

### Validate MCP Server

`POST /api/v1/mcps/validate` · Auth: `USER / ADMIN / ROOT` — Tests connectivity, negotiates protocol version, and discovers tools using native connection details without touching Privacy, the registry, or the catalog.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Body | `string` | Yes | - | Server name (`[A-Za-z0-9_-]`, `<= 64` chars) |
| `url` | Body | `string` | Yes | - | Streamable HTTP endpoint (`http://` or `https://`) |
| `headers` | Body | `object` | No | `{}` | Native HTTP headers sent directly for discovery |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/validate -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"}}'
```
**Response**
```json
{"status": "ok", "result": {"name": "weather", "valid": true, "protocol_version": "2026-07-28", "server_info": {"name": "weather-server", "version": "1.0.0"}, "tool_count": 1}}
```
**Response fields**: `name`, `valid`, `protocol_version`, `server_info` (`null` if omitted upstream), `tool_count`. Errors: `400 INVALID_ARGUMENT` (invalid name/URL or unknown fields), `503 UNAVAILABLE`.
**SDK**: Python `client.validate_mcp(name, url, headers=...)` · TypeScript `client.validateMCP(name, url, headers)` · Go `client.ValidateMCP(ctx, name, serverURL, headers)`

### Register MCP Server

`POST /api/v1/mcps` · Auth: `USER / ADMIN / ROOT` — Extracts or resolves Privacy credentials, validates connectivity, registers the server, and publishes its tool catalog under `<target_uri>/<name>/`. Fails if `name` already exists in the selected space.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Body | `string` | Yes | - | Server name (`[A-Za-z0-9_-]`, `<= 64` chars) |
| `url` | Body | `string` | Yes | - | Streamable HTTP endpoint (secret query params extracted to Privacy) |
| `headers` | Body | `object` | No | `{}` | Native headers or explicit Privacy references |
| `target_uri` | Body | `string` | No | `"viking://~/tools"` | `"viking://~/tools"` (personal) or `"viking://agent/tools"` (shared) |
| `wait` | Body | `boolean` | No | `false` | Wait for catalog background processing |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/mcps -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"},"target_uri":"viking://agent/tools","wait":true}'
```
**Response**
```json
{"status": "ok", "result": {"name": "weather", "root_uri": "viking://agent/tools", "url": "https://mcp.example.com/mcp", "created_at": "2026-10-21T08:00:00+00:00", "updated_at": "2026-10-21T08:00:00+00:00", "header_names": ["Authorization"], "tool_count": 1, "protocol_version": "2026-07-28"}}
```
**Response fields**: `name`, `root_uri`, `url` (query stripped), `query_params`, `headers` (safe values/references), `created_at`, `updated_at`, `header_names`, `tool_count`, `protocol_version`, plus `processing` when `wait=false`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `409 ALREADY_EXISTS`, `409 CONFLICT`, `503 UNAVAILABLE`.
**SDK**: Python `client.add_mcp(name, url, headers=..., target_uri=..., wait=...)` · TypeScript `client.addMCP(name, url, headers, { targetUri, wait })` · Go `client.AddMCP(ctx, name, serverURL, headers, &WaitOptions{TargetURI, Wait})`

### List MCP Servers

`GET /api/v1/mcps` · Auth: `USER / ADMIN / ROOT` — Lists registered MCP servers. Without `target_uri`, merges personal and shared spaces and identifies each entry via `root_uri`.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `target_uri` | Query | `string` | No | Both spaces | Restrict to `"viking://~/tools"` or `"viking://agent/tools"` |

**Request**
```bash
curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps"
```
**Response**
```json
{"status": "ok", "result": {"servers": [{"name": "weather", "root_uri": "viking://agent/tools", "url": "https://mcp.example.com/mcp", "created_at": "2026-10-21T08:00:00+00:00", "updated_at": "2026-10-21T08:00:00+00:00", "header_names": ["Authorization"], "tool_count": 1}], "total": 1}}
```
**Response fields**: `servers[]` (server metadata with `root_uri`, `url`, `header_names`, `tool_count`), `total`.
**SDK**: Python `client.list_mcps(target_uri=...)` · TypeScript `client.listMCPs(targetUri)` · Go `client.ListMCPs(ctx, targetURI...)`

### Get MCP Server

`GET /api/v1/mcps/{name}` · Auth: `USER / ADMIN / ROOT` — Returns one registered server (safe `headers`/`query_params` with Privacy references) and its current `tools` catalog. Looks up personal first, falling back to shared only when absent.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | `string` | Yes | - | Registered server name |
| `target_uri` | Query | `string` | No | Personal then shared | Restrict lookup to one tools root |

**Request**
```bash
curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools"
```
**Response**
```json
{"status": "ok", "result": {"name": "weather", "root_uri": "viking://agent/tools", "url": "https://mcp.example.com/mcp", "headers": {"Authorization": "{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather#/values/Authorization}}"}, "query_params": {}, "header_names": ["Authorization"], "tool_count": 1, "tools": [{"uri": "viking://agent/tools/weather/current.json", "server": "weather", "address": "https://mcp.example.com/mcp", "revision": "sha256-rev", "input_revision": "sha256-input-rev", "tool": {"name": "current", "description": "Get current weather"}}]}}
```
**Response fields**: Server metadata plus `tools[]` (`uri`, `server`, `address`, `revision` for complete definition, `input_revision` for tool name + `inputSchema`, upstream `tool`). Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.get_mcp(name, target_uri=...)` · TypeScript `client.getMCP(name, targetUri)` · Go `client.GetMCP(ctx, name, targetURI...)`

### Check MCP Server Status

`GET /api/v1/mcps/status?name={name}` · Auth: `USER / ADMIN / ROOT` — Probes reachability using the caller's resolved credentials. Connection failures still return HTTP 200 with `result.status="error"`, so inspect both envelope and domain status.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Query | `string` | Yes | - | Registered server name |
| `target_uri` | Query | `string` | No | Personal then shared | Restrict lookup to one tools root |

**Request**
```bash
curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/status?name=weather&target_uri=viking%3A%2F%2Fagent%2Ftools"
```
**Response**
```json
{"status": "ok", "result": {"name": "weather", "root_uri": "viking://agent/tools", "status": "running", "protocol_version": "2026-07-28", "tool_count": 1}}
```
**Response fields**: `name`, `root_uri`, `status` (`"running"` or `"error"`), `protocol_version`, `tool_count`, and `error` when `status="error"`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND` (server or caller Privacy missing).
**SDK**: Python `client.get_mcp_status(name, target_uri=...)` · TypeScript `client.getMCPStatus(name, targetUri)` · Go `client.GetMCPStatus(ctx, name, targetURI...)`

### Synchronize MCP Tool Catalog

`POST /api/v1/mcps/{name}/sync` · Auth: `USER / ADMIN / ROOT` (write ACL on target directory) — Re-discovers upstream tools, rewrites only added or `revision`-changed tools, and removes disappeared tools without altering existing live context nodes. `changed`/`unchanged` tracks `input_revision` (description/annotation/output-schema-only updates refresh the catalog while remaining `unchanged`).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | `string` | Yes | - | Registered server name |
| `target_uri` | Body | `string` | No | Personal then shared | Restrict sync to one tools root (whole body optional) |
| `wait` | Body | `boolean` | No | `false` | Wait for catalog background processing |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/weather/sync -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"target_uri":"viking://agent/tools","wait":true}'
```
**Response**
```json
{"status": "ok", "result": {"name": "weather", "synced": true, "protocol_version": "2026-07-28", "tool_count": 1, "changes": {"added": [], "changed": ["current"], "unchanged": [], "removed": ["forecast"]}, "affected_mounts": [{"node_uri": "viking://resources/weather/current.md", "tool_uri": "viking://agent/tools/weather/current.json", "tool": "current", "mounted_input_revision": "old-rev", "current_input_revision": "new-rev", "status": "REVIEW", "reason": "Tool input revision changed; mounted arguments remain valid under the current input schema"}]}}
```
**Response fields**: `name`, `synced`, `protocol_version`, `tool_count`, `changes` (`added`, `changed`, `unchanged`, `removed`), `affected_mounts[]` with `status`: `REVIEW` (`input_revision` changed, preset args still valid), `INVALID` (preset args invalid under new schema), or `REMOVED` (tool removed upstream). Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `503 UNAVAILABLE`.
**SDK**: Python `client.sync_mcp(name, target_uri=..., wait=...)` · TypeScript `client.syncMCP(name, { targetUri, wait })` · Go `client.SyncMCP(ctx, name, &WaitOptions{TargetURI, Wait})`

### Remove MCP Server

`DELETE /api/v1/mcps/{name}` · Auth: `USER / ADMIN / ROOT` (write ACL on target directory) — Removes the registry entry and tool catalog from the selected space. Retains Privacy credentials and mounted live context nodes (unmount affected nodes first).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | `string` | Yes | - | Registered server name |
| `target_uri` | Query | `string` | No | Personal then shared | Restrict deletion to one tools root |

**Request**
```bash
curl -X DELETE -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools"
```
**Response**
```json
{"status": "ok", "result": {"name": "weather", "removed": true}}
```
**Response fields**: `name`, `removed`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.remove_mcp(name, target_uri=...)` · TypeScript `client.removeMCP(name, targetUri)` · Go `client.RemoveMCP(ctx, name, targetURI...)`

## Tool Discovery & Invocation

### Search MCP Tools

`POST /api/v1/mcps/find` · Auth: `USER / ADMIN / ROOT` — Semantically searches registered tool catalogs across both personal and shared spaces (unless `target_uri` restricts to one) and returns complete `tool` definitions including `inputSchema`.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `query` | Body | `string` | Yes | - | Non-empty natural-language query |
| `limit` | Body | `integer` | No | `10` | Maximum results (`1`–`100`) |
| `target_uri` | Body | `string` | No | Both spaces | Restrict search to `"viking://~/tools"` or `"viking://agent/tools"` |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/find -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"query":"current weather for a city","limit":5}'
```
**Response**
```json
{"status": "ok", "result": {"tools": [{"uri": "viking://agent/tools/weather/current.json", "server": "weather", "name": "current", "description": "Get current weather", "revision": "sha256-rev", "input_revision": "sha256-input-rev", "score": 0.87, "tool": {"name": "current", "description": "Get current weather", "inputSchema": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}], "total": 1}}
```
**Response fields**: `tools[]` (`uri`, `server`, `name`, `description`, `revision`, `input_revision`, `score`, `tool`), `total`. Errors: `400 INVALID_ARGUMENT`.
**SDK**: Python `client.find_mcp_tools(query, limit=..., target_uri=...)` · TypeScript `client.findMCPTools(query, limit, targetUri)` · Go `client.FindMCPTools(ctx, queryText, limit, targetURI...)`

### Invoke MCP Tool

`POST /api/v1/mcps/invoke` · Auth: `USER / ADMIN / ROOT` (enforces tool ACL) — Validates `arguments` against `inputSchema`, injects the caller's resolved credentials without exposing them, and calls upstream directly (no automatic retries; disconnects/timeouts leave side-effect outcome unknown).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | `string` | Yes | - | Tool URI (`viking://~/tools/...` or `viking://agent/tools/<server>/<tool>.json`) |
| `arguments` | Body | `object` | No | `{}` | Tool arguments satisfying `inputSchema` |
| `timeout_seconds` | Body | `number` | No | `60` | Finite positive per-call timeout, independent of HTTP client timeout |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/invoke -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"uri":"viking://agent/tools/weather/current.json","arguments":{"city":"Beijing"},"timeout_seconds":120}'
```
**Response**
```json
{"status": "ok", "result": {"content": [{"type": "text", "text": "Beijing: 18 C, clear"}], "isError": false}}
```
**Response fields**: Native MCP `CallToolResult` (`content`, optional `structuredContent`, `isError`). Upstream `isError=true` still returns HTTP 200; inspect `result.isError`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `503 UNAVAILABLE`.
**SDK**: Python `client.invoke_mcp_tool(tool_uri, arguments=..., timeout_seconds=...)` · TypeScript `client.invokeMCPTool(toolUri, toolArguments, timeoutSeconds)` · Go `client.InvokeMCPTool(ctx, toolURI, arguments, timeoutSeconds...)`

## Live Context Mounts

### Create or Replace Mount

`POST /api/v1/mcps/mount` · Auth: `USER / ADMIN / ROOT` — Creates or replaces one Markdown live context node backed by a registered tool. Automatically adds retrieval tag `node_type=live_context` (overrides caller value; filter via `--tags node_type=live_context`). Any tool can be mounted; missing annotations default to read-only.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `tool_uri` | Body | `string` | Yes | - | Registered tool URI |
| `node_uri` | Body | `string` | Yes | - | Target Viking URI ending in `.md` |
| `title` | Body | `string` | Yes | - | Non-empty node title |
| `description` | Body | `string` | No | `null` | Node description |
| `timeout_seconds` | Body | `integer` | No | `60` | Positive per-call timeout |
| `arguments` | Body | `object` | No | `{}` | Preset arguments validated against `inputSchema` |
| `tags` | Body | `string[]` | No | `null` | Retrieval tags; omission or `[]` preserves existing tags (use `set_tags` clear mode to remove; CLI `mount` has no `--tags`) |
| `wait` | Body | `boolean` | No | `false` | Wait for node background processing |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/mount -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"Beijing live weather","description":"Query current weather in Beijing","arguments":{"city":"Beijing"},"tags":["source=mcp"],"wait":true}'
```
**Response**
```json
{"status": "ok", "result": {"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "tool_uri": "viking://agent/tools/weather/current.json", "input_revision": "sha256-input-rev", "title": "Beijing live weather", "description": "Query current weather in Beijing", "timeout_seconds": 60, "arguments": {"city": "Beijing"}, "created_at": "2026-10-21T08:30:00+00:00", "mounted": true}}
```
**Response fields**: `node_uri`, `mcp`, `tool`, `tool_uri`, `input_revision`, `title`, `description`, `timeout_seconds`, `arguments`, `created_at`, `mounted`. `tags` is omitted (async indexing); read tags via `GET /api/v1/mcps/mounts`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.mount_mcp_tool(tool_uri, node_uri, title, description=..., timeout_seconds=..., arguments=..., tags=..., wait=...)` · TypeScript `client.mountMCPTool(toolUri, nodeUri, title, { description, timeoutSeconds, arguments, tags, wait })` · Go `client.MountMCPTool(ctx, toolURI, nodeURI, title, &MountMCPToolOptions{Description, TimeoutSeconds, Arguments, Tags, Wait})`

### Batch Mount

`POST /api/v1/mcps/batch-mount` · Auth: `USER / ADMIN / ROOT` — Creates or replaces multiple live context nodes in order, persisting each mount record immediately. Empty batches or duplicate `node_uri` values reject the whole request (`INVALID_ARGUMENT`) before mutating files; per-item validation/permission errors are skipped while valid nodes proceed (HTTP 200).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `mounts` | Body | `object[]` | Yes | - | Non-empty array of single-mount objects (without `wait`); unique `node_uri` values |
| `wait` | Body | `boolean` | No | `false` | Wait for background processing across the batch |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/batch-mount -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"mounts":[{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"Beijing live weather","arguments":{"city":"Beijing"}}],"wait":false}'
```
**Response**
```json
{"status": "ok", "result": {"mounts": [{"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "mounted": true}], "total": 1, "succeeded": ["viking://resources/live/weather-beijing.md"], "failed": [], "not_attempted": []}}
```
**Response fields**: `mounts[]` (full single-mount items for applied mutations), `total`, `succeeded[]`, `failed[]` (`node_uri`, `code`, `message`, `applied` — `true` if file+record persisted before downstream failure), `not_attempted[]`. Repeated mount-record save failure stops the batch with `PROCESSING_ERROR` (`node_uri`, `reconciliation_required=true`, `succeeded`, `failed`, `not_attempted`).
**SDK**: Python `client.batch_mount_mcp_tools(mounts, wait=...)` · TypeScript `client.batchMountMCPTools(mounts, { wait })` · Go `client.BatchMountMCPTools(ctx, mounts, &WaitOptions{Wait})`

### List Mounts

`GET /api/v1/mcps/mounts` · Auth: `USER / ADMIN / ROOT` — Lists readable mounts, reads vector-backed `tags`, and computes status locally without contacting upstream MCP servers. Without `mcp`, merges both spaces (including nodes kept after server removal); with `mcp`, applies personal-first lookup unless `target_uri` is explicit (which requires the server to remain registered).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `mcp` | Query | `string` | No | `null` | Filter by server name |
| `tool` | Query | `string` | No | `null` | Filter by tool name (can be used independently) |
| `target_uri` | Query | `string` | No | Both / personal-first | Restrict to `"viking://~/tools"` or `"viking://agent/tools"` |
| `status` | Query | `string` | No | All statuses | Comma-separated, case-insensitive filter: `VALID`, `REVIEW`, `INVALID`, `REMOVED`, `UNKNOWN` |

**Request**
```bash
curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/mounts?mcp=weather&tool=current&status=VALID,REVIEW"
```
**Response**
```json
{"status": "ok", "result": {"mounts": [{"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "tool_uri": "viking://agent/tools/weather/current.json", "input_revision": "sha256-input-rev", "arguments": {"city": "Beijing"}, "title": "Beijing live weather", "description": "Query current weather in Beijing", "timeout_seconds": 60, "status": "VALID", "reason": "Tool input revision matches the mounted definition", "tags": ["node_type=live_context", "source=mcp"], "created_at": "2026-10-21T08:30:00+00:00"}], "total": 1, "matched_total": 1, "counts": {"VALID": 1, "REVIEW": 0, "INVALID": 0, "REMOVED": 0, "UNKNOWN": 0}}}
```
**Response fields**: `mounts[]` (computed `status`: `VALID`, `REVIEW`, `INVALID`, `REMOVED`, or `UNKNOWN` for unreadable/corrupt local definition, plus `reason` and vector-backed `tags`), `total` (returned count), `matched_total` (pre-`status` count), `counts` (totals unaffected by `status` filter), plus `root_uri` (single) or `root_uris` (both).
**SDK**: Python `client.list_mcp_mounts(mcp=..., tool=..., target_uri=...)` · TypeScript `client.listMCPMounts(mcp, tool, targetUri)` · Go `client.ListMCPMounts(ctx, mcp, tool, targetURI...)` (`status` filter is HTTP/CLI-only)

### Remove Mount

`DELETE /api/v1/mcps/mount?node_uri={node_uri}` · Auth: `USER / ADMIN / ROOT` — Removes one mount record and its Markdown live context node.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `node_uri` | Query | `string` | Yes | - | Mounted live context node URI |
| `wait` | Query | `boolean` | No | `false` | Wait for background cleanup |

**Request**
```bash
curl -X DELETE -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/mount?node_uri=viking%3A%2F%2Fresources%2Flive%2Fweather-beijing.md&wait=true"
```
**Response**
```json
{"status": "ok", "result": {"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "tool_uri": "viking://agent/tools/weather/current.json", "unmounted": true}}
```
**Response fields**: `node_uri`, `mcp`, `tool`, `tool_uri`, `unmounted`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.unmount_mcp_tool(node_uri, wait=...)` · TypeScript `client.unmountMCPTool(nodeUri, { wait })` · Go `client.UnmountMCPTool(ctx, nodeURI, &WaitOptions{Wait})`

### Batch Remove Mounts

`POST /api/v1/mcps/batch-unmount` · Auth: `USER / ADMIN / ROOT` — Removes multiple mount records and Markdown nodes in order, persisting each removal immediately without recreating deleted content on partial failure. Shares the `batch-mount` HTTP 200 partial-failure and `PROCESSING_ERROR` reconciliation contract.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `node_uris` | Body | `string[]` | Yes | - | Non-empty array of unique mounted node URIs |
| `wait` | Body | `boolean` | No | `false` | Wait for background cleanup |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/batch-unmount -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"node_uris":["viking://resources/live/weather-beijing.md"],"wait":true}'
```
**Response**
```json
{"status": "ok", "result": {"unmounts": [{"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "tool_uri": "viking://agent/tools/weather/current.json", "unmounted": true}], "total": 1, "succeeded": ["viking://resources/live/weather-beijing.md"], "failed": [], "not_attempted": []}}
```
**Response fields**: `unmounts[]` (single-unmount items), `total`, `succeeded[]`, `failed[]`, `not_attempted[]`. Errors: `400 INVALID_ARGUMENT` (empty/duplicate URIs), `500 PROCESSING_ERROR` (`reconciliation_required=true` on repeated record save failure).
**SDK**: Python `client.batch_unmount_mcp_tools(node_uris, wait=...)` · TypeScript `client.batchUnmountMCPTools(nodeUris, { wait })` · Go `client.BatchUnmountMCPTools(ctx, nodeURIs, &WaitOptions{Wait})`

### Reading Live Context Nodes

Read mounted nodes via the [Content API](12-content.md) (`GET /api/v1/content/read?uri={node_uri}`) or `ov read <node_uri>`. OpenViking detects `OpenViking Live Context` metadata, invokes read-only tools with stored `tool_uri`/`arguments`/`timeout_seconds`, keeps the stored Markdown definition (YAML frontmatter, arguments, guidance), and appends `## Live Result` (joining text blocks with newlines, or formatting JSON for structured-only results). `read?raw=true` and paginated reads skip execution. Upstream `isError=true`, image/audio-only content, or tools marked `annotations.readOnlyHint: false` or `destructiveHint: true` return `PROCESSING_ERROR` (with `tool_uri` and stored arguments for explicit `/invoke`).

## Common Errors

| Error code | Common causes |
|---|---|
| `INVALID_ARGUMENT` | Invalid server name/URL, empty query, malformed or non-`.md` URI, schema-invalid arguments, unknown fields, empty or duplicate batch URIs |
| `ALREADY_EXISTS` | Server name already registered in the selected space |
| `CONFLICT` | Re-registration submitted a historical value of a rotated Privacy credential field |
| `NOT_FOUND` | Server, tool, mount, or caller Privacy target/field not found |
| `PERMISSION_DENIED` | Directory or tool ACL denies access, Privacy reference owned by another user, or credential lacks upstream permission |
| `PROCESSING_ERROR` | Live read on non-read-only/destructive tool, upstream `isError=true`, non-text-only output, or repeated batch mount-record save failure |
| `UNAVAILABLE` | Upstream MCP connection, protocol negotiation, or tool invocation failed or timed out (never retried automatically; do not assume side effects did not run) |

## Related Documentation

- [Live Context Integration and Arrangement](../guides/24-live-context-arrangement.md)
- [MCP Integration](../guides/06-mcp-integration.md)
- [Privacy API](10-privacy.md)
- [Content API](12-content.md)
- [API Overview](01-overview.md)
