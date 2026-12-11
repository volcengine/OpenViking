---
description: API reference for registering, syncing, mounting, and invoking MCP servers and live context.
---

# MCP & Live Context API

HTTP and SDK contract for OpenViking-registered Streamable HTTP MCP servers, semantic tool search, proxied invocation, and live context mounts. All routes start with `/api/v1/mcps` and use the [standard response envelope](overview.md). Does not cover the OpenViking MCP interface for external clients or VikingBot `bot.tools.mcp_servers`.

## Core Constraints

- **Protocol**: Streamable HTTP (`http://` / `https://`). Auto-discovers MCP `2026-07-28` and falls back to the legacy handshake; `protocol_version` reports the negotiated revision (`server_info: null` if omitted).
- **Spaces & naming**: Server names allow `[A-Za-z0-9_-]` (≤ 64 chars); tool names must be valid filenames. `target_uri` accepts `viking://~/tools` (personal, default) or `viking://agent/tools` (account-shared). Name-based ops (`GET /{name}`, `GET /status`, `POST /{name}/sync`, `DELETE /{name}`, `GET /mounts?mcp=...`) search private first and fall back to shared only when absent (never on permission/credential/connection errors); explicit `target_uri` disables fallback. List and find merge both spaces (`root_uri` / `root_uris`). Never mutate tools roots with ordinary filesystem ops.
- **Credential isolation**: Secret headers (`Authorization`, `X-API-Key`, `Cookie`, secret-detected values) and secret URL query params (`key`, `*api_key*`, `*token*`, `*secret*`, `*password*`, secret-detected values) are extracted on registration into the caller's Privacy (`credential/mcp.{user|agent}.<name>` and `.query`), storing only relative references (e.g. <code v-pre>{{ov_privacy:viking://~/privacy/credential/mcp.agent.&lt;name&gt;#/values/Authorization}}</code>) and stripping query strings from stored `url` (returned in `query_params`). Public MCP callers must configure their own matching Privacy entries (`NOT_FOUND` if missing, no sharing). Rotating Privacy applies on the next connection without `sync`; removing an MCP retains Privacy and mounted nodes.
- **Timeouts**: `wait` controls background indexing; `timeout_seconds` bounds each upstream tool call.

## Endpoint Summary

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/v1/mcps/validate` | Test connectivity, negotiate version, and discover tools without saving |
| POST | `/api/v1/mcps` | Register a server, extract credentials, and publish its tool catalog |
| GET | `/api/v1/mcps` | List registered servers (`?target_uri=`) |
| GET | `/api/v1/mcps/{name}` | Inspect server metadata and current tool definitions (`?target_uri=`) |
| GET | `/api/v1/mcps/status?name={name}` | Probe upstream reachability and negotiated protocol (`&target_uri=`) |
| POST | `/api/v1/mcps/{name}/sync` | Refresh upstream tool catalog and report affected mounts |
| DELETE | `/api/v1/mcps/{name}` | Remove server registration and tool catalog (`?target_uri=`) |
| POST | `/api/v1/mcps/find` | Semantically search registered tools |
| POST | `/api/v1/mcps/invoke` | Invoke a tool via OpenViking with caller credential injection |
| POST | `/api/v1/mcps/mount` | Create or replace a Markdown live context node |
| POST | `/api/v1/mcps/batch-mount` | Batch create or replace live context nodes |
| DELETE | `/api/v1/mcps/mount?node_uri={node_uri}` | Unmount and delete one live context node (`&wait=`) |
| POST | `/api/v1/mcps/batch-unmount` | Batch unmount and delete live context nodes |
| GET | `/api/v1/mcps/mounts` | List mounts and locally computed compatibility statuses |

## MCP Server Lifecycle

### Validate, Register, Inspect, Sync & Remove

- **`POST /api/v1/mcps/validate`** tests raw `name`, `url`, and `headers` without touching Privacy or storage. **`POST /api/v1/mcps`** extracts/resolves Privacy credentials and publishes tools (`ALREADY_EXISTS` on duplicate name; unknown fields → `INVALID_ARGUMENT`).
- **`GET /api/v1/mcps`**, **`GET /api/v1/mcps/{name}`**, and **`GET /api/v1/mcps/status?name={name}`** accept optional `?target_uri=`. Inspect adds `tools[]` (`uri`, `server`, `address`, `revision`, `input_revision`, `tool`). Status returns HTTP `200` even on connection errors (`result.status: "running" | "error"`).
- **`POST /api/v1/mcps/{name}/sync`** (optional body `{"target_uri"?: string, "wait"?: bool}`) syncs tools (`changes.changed` uses `input_revision`) without mutating mounts, reporting `affected_mounts[]` as `REVIEW` (preset args still valid), `INVALID` (args fail new schema), or `REMOVED` (tool gone).
- **`DELETE /api/v1/mcps/{name}`** (optional `?target_uri=`) deletes the server and catalog while retaining mounted nodes (unmount them first).

**`POST /api/v1/mcps` request body** (`validate` accepts `name`, `url`, `headers` only)

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `name` | string | Yes | — | Server name (`[A-Za-z0-9_-]`, ≤ 64 chars) |
| `url` | string | Yes | — | Streamable HTTP URL (query secrets extracted on register) |
| `headers` | object | No | `{}` | Native HTTP headers (or explicit Privacy references) |
| `target_uri` | string | No | `viking://~/tools` | `viking://~/tools` or `viking://agent/tools` |
| `wait` | boolean | No | `false` | Wait for catalog indexing |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/validate \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"}}'

curl -X POST http://localhost:1933/api/v1/mcps \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"},"target_uri":"viking://agent/tools","wait":true}'

curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/status?name=weather&target_uri=viking%3A%2F%2Fagent%2Ftools"
curl -X POST http://localhost:1933/api/v1/mcps/weather/sync \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" -d '{"target_uri":"viking://agent/tools","wait":true}'
curl -X DELETE -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools"
```

**Python SDK**

```python
client.validate_mcp("weather", "https://mcp.example.com/mcp", headers=headers)
client.add_mcp("weather", "https://mcp.example.com/mcp", headers=headers, target_uri="viking://agent/tools", wait=True)
status = client.get_mcp_status("weather", target_uri="viking://agent/tools")
synced = client.sync_mcp("weather", target_uri="viking://agent/tools", wait=True)
client.remove_mcp("weather", target_uri="viking://agent/tools")
```

**TypeScript SDK**

```typescript
await client.validateMCP("weather", "https://mcp.example.com/mcp", headers);
await client.addMCP("weather", "https://mcp.example.com/mcp", headers, { wait: true, targetUri: "viking://agent/tools" });
const status = await client.getMCPStatus("weather", "viking://agent/tools");
const synced = await client.syncMCP("weather", { targetUri: "viking://agent/tools", wait: true });
```

**Go SDK**

```go
_, err := client.ValidateMCP(ctx, "weather", "https://mcp.example.com/mcp", headers)
res, err := client.AddMCP(ctx, "weather", "https://mcp.example.com/mcp", headers, &openviking.WaitOptions{Wait: true, TargetURI: "viking://agent/tools"})
```

```json
{
  "status": "ok",
  "result": {
    "name": "weather", "synced": true, "protocol_version": "2026-07-28", "tool_count": 1,
    "changes": {"added": [], "changed": ["current"], "unchanged": [], "removed": ["forecast"]},
    "affected_mounts": [{"node_uri": "viking://resources/weather/current.md", "tool": "current", "status": "REVIEW"}]
  }
}
```

## Tool Discovery & Invocation (`POST /api/v1/mcps/find`, `POST /api/v1/mcps/invoke`)

| Endpoint | Field | Type | Required | Default | Description |
|----------|-------|------|----------|---------|-------------|
| `POST /api/v1/mcps/find` | `query` / `limit` / `target_uri` | string / int / string | `query` only | `10` / both spaces | Semantic search (`limit` 1–100); returns complete upstream `tool` definitions (`inputSchema`) |
| `POST /api/v1/mcps/invoke` | `uri` / `arguments` / `timeout_seconds` | string / object / number | `uri` only | `{}` / `60` | Validates `arguments`, injects caller credentials, calls upstream directly (no auto-retry); returns MCP `CallToolResult` (`content`, `structuredContent`, `isError`—check `isError` on HTTP `200`) |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/find \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" -d '{"query":"current weather","limit":5}'
curl -X POST http://localhost:1933/api/v1/mcps/invoke \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"uri":"viking://agent/tools/weather/current.json","arguments":{"city":"Beijing"},"timeout_seconds":120}'
```

**Python SDK**

```python
found = client.find_mcp_tools("current weather", limit=5)
out = client.invoke_mcp_tool("viking://agent/tools/weather/current.json", {"city": "Beijing"}, timeout_seconds=120)
```

**TypeScript SDK**

```typescript
const found = await client.findMCPTools("current weather", 5);
const out = await client.invokeMCPTool("viking://agent/tools/weather/current.json", { city: "Beijing" }, 120);
```

```json
{"status": "ok", "result": {"content": [{"type": "text", "text": "Beijing: 18 C, clear"}], "isError": false}}
```

## Live Context Mounts

### Mount, List & Unmount

`POST /api/v1/mcps/mount` creates/replaces a `.md` live context node and auto-applies `node_type=live_context`. `POST /api/v1/mcps/batch-mount` takes `{"mounts": [<item without wait>], "wait": false}` (SDKs: `batch_mount_mcp_tools` / `batchMountMCPTools` / `BatchMountMCPTools`).

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `tool_uri` | string | Yes | — | Registered tool URI |
| `node_uri` | string | Yes | — | Target Viking URI ending in `.md` |
| `title` | string | Yes | — | Non-empty node title |
| `description` | string\|null | No | `null` | Node description |
| `timeout_seconds` | integer | No | `60` | Positive per-call timeout |
| `arguments` | object | No | `{}` | Preset arguments validated against `inputSchema` |
| `tags` | string[]\|null | No | `null` | Retrieval tags (omission/`[]` preserves existing tags; `node_type=live_context` always added) |
| `wait` | boolean | No | `false` | Wait for node indexing (outer field in batch body) |

- **`GET /api/v1/mcps/mounts`**: Optional `mcp`, `tool`, `target_uri`, and comma-separated `status` (`VALID`, `REVIEW`, `INVALID`, `REMOVED`, `UNKNOWN`). Computed locally from synced tool definitions without upstream calls; `tags` come from the vector index. Returns `mounts[]`, `total`, `matched_total`, `counts`.
- **`DELETE /api/v1/mcps/mount?node_uri={node_uri}`** (`&wait=true`) & **`POST /api/v1/mcps/batch-unmount`** (`{"node_uris": [...], "wait": false}`): Remove mount records and `.md` nodes.
- **Batch semantics**: Empty batches or duplicate URIs fail upfront (`INVALID_ARGUMENT`). Otherwise both batch endpoints return HTTP `200` with `mounts`/`unmounts`, `total`, `succeeded`, `failed` (`node_uri`, `code`, `message`, `applied`), and `not_attempted`. Two consecutive DB persistence failures stop the batch with `PROCESSING_ERROR` (`reconciliation_required: true`).
- **Live read contract**: Reading a mounted `.md` node executes read-only tools (missing annotations default to read-only) and appends `## Live Result`. `read?raw=true` and paginated reads skip execution. `annotations.readOnlyHint: false`, `destructiveHint: true`, upstream `isError: true`, or non-text/structured output returns `PROCESSING_ERROR` (use `/invoke` for write tools).

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/mount \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"Beijing live weather","arguments":{"city":"Beijing"},"wait":true}'

curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/mounts?mcp=weather&status=INVALID,REMOVED"
curl -X DELETE -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/mount?node_uri=viking%3A%2F%2Fresources%2Flive%2Fweather-beijing.md&wait=true"
```

**Python SDK**

```python
client.mount_mcp_tool("viking://agent/tools/weather/current.json", "viking://resources/live/weather-beijing.md", "Beijing live weather", arguments={"city": "Beijing"}, wait=True)
mounts = client.list_mcp_mounts("weather", tool="current")
client.unmount_mcp_tool("viking://resources/live/weather-beijing.md", wait=True)
```

**TypeScript SDK**

```typescript
await client.mountMCPTool("viking://agent/tools/weather/current.json", "viking://resources/live/weather-beijing.md", "Beijing live weather", { arguments: { city: "Beijing" }, wait: true });
const mounts = await client.listMCPMounts();
```

```json
{
  "status": "ok",
  "result": {"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "input_revision": "sha256-input-revision", "mounted": true}
}
```

## Common Errors

| Error Code | Typical Cause |
|------------|---------------|
| `INVALID_ARGUMENT` | Invalid name/URL/URI, non-`.md` node, schema-invalid arguments, empty or duplicate batch URIs |
| `ALREADY_EXISTS` / `CONFLICT` | Duplicate server name, or re-registration supplied a historical rotated credential value |
| `NOT_FOUND` | Server, tool, mount, or caller Privacy credential target/field does not exist |
| `PERMISSION_DENIED` | Directory/tool ACL denied, or Privacy reference owned by another user |
| `UNAVAILABLE` | Upstream connection, protocol negotiation, or tool call failed/timed out (not auto-retried) |
| `PROCESSING_ERROR` | Non-read-only live read, upstream `isError=true` on read, or unrecoverable batch DB persistence failure |

## Related Documentation

- [Live Context Guide](../../guides/features/live-context.md)
- [MCP Clients](../../guides/agents/mcp.md)
- [Admin, Privacy & ACL API](privacy.md)
- [Resources & Content API](content.md)
- [HTTP API & SDK Conventions](overview.md)
