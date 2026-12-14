# SDK, HTTP and CLI conventions

All OpenViking clients connect to `openviking-server` over HTTP (default base URL: `http://localhost:1933`). This page covers authentication, SDK/CLI setup, response envelopes, error codes, async task polling, and the complete route catalog.

## Base URL & Authentication

See the [Authentication Guide](../guides/04-authentication.md) for deployment auth modes (`dev`, `api_key`, `trusted`, `oidc`, `ldap`).

| Header | Purpose |
|---|---|
| `Authorization: Bearer <key>` | Recommended API key credential |
| `X-API-Key: <key>` | Alternative API key header |
| `X-OpenViking-Account` | Account ID; used in `trusted`/`dev` modes or forwarding gateways (ignored in `api_key` mode) |
| `X-OpenViking-User` | User ID; used in `trusted`/`dev` modes or forwarding gateways (ignored in `api_key` mode) |
| `X-OpenViking-Actor-Peer` | Optional delegated actor peer ID (replaces retired legacy `X-OpenViking-Agent` / `agent_id`) |
| `X-Request-ID` | Client-supplied request correlation ID |

- Authentication is skipped only in `dev` mode (when both `auth_mode` and `server.root_api_key` are unset). `/health` and `/ready` never require authentication.
- Raw HTTP clients importing local files must first call `POST /api/v1/resources/temp_upload` (pack local directories as `.zip`; `upload_mode=local` by default, set `upload_mode=shared` only for distributed shared uploads) and pass `temp_file_id`. `POST /api/v1/resources` accepts remote URLs directly, never host local paths. Python SDK (`upload.mode = "shared"` in `ovcli.conf`), Go SDK (`Config{UploadMode: "shared"}`), TypeScript SDK, and `ov` CLI (`OPENVIKING_UPLOAD_MODE=shared`) upload local files automatically.

## SDKs & CLI

| Client | Install | Reference |
|---|---|---|
| Python SDK (`SyncHTTPClient` / `AsyncHTTPClient`) | `python -m pip install --upgrade openviking-sdk` | [`sdk/python/README.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/python/README.md) |
| TypeScript SDK (Node.js 18+, ESM/CJS/TS) | `npm install @openviking/sdk` | [`sdk/typescript/README.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/typescript/README.md) |
| Go SDK (`sdk/go`, no legacy `agent_id`) | `go get github.com/volcengine/OpenViking/sdk/go` | [`sdk/go/README.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/go/README.md) |
| CLI (`ov`) | `npm install -g @openviking/cli` | [Client Configuration](../configuration/02-client.md) |

<a id="using-python-sdk-client-without-configuration-file"></a>

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key", timeout=120.0)
client.initialize()  # call client.close() when done
```

**TypeScript SDK**

```ts
import { OpenVikingClient } from "@openviking/sdk";

const client = new OpenVikingClient({ baseUrl: "http://localhost:1933", apiKey: "your-key" });
const results = await client.search("deployment guide", { targetUri: "viking://resources" });
```

**Go SDK**

```go
client, err := openviking.NewClient(openviking.Config{BaseURL: "http://localhost:1933", APIKey: "your-key"})
if err != nil {
    return err
}
defer client.CloseIdleConnections()
```

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/fs/ls?uri=viking://" -H "Authorization: Bearer your-key"
```

- **Request correlation**: Derive a lightweight request-scoped view sharing the base transport and connection pool without mutating the base client: Python `client.with_options(request_id=id)`, TypeScript `client.withOptions({ requestId: id })`, Go `client.WithOptions(openviking.ClientOptions{RequestID: id})`. Omitted, empty, or whitespace-only IDs keep the base headers.
- **Shared client config (`ovcli.conf`)**: Python HTTP clients (work with or without `ovcli.conf`; explicit constructor args override file/env values; default timeout `60.0`s; invalid existing files still fail construction) and `ov` CLI read `~/.openviking/ovcli.conf` (`OPENVIKING_CLI_CONFIG_FILE`). Fields: `url` (required), `api_key` (`null`), `account` (`null`, `trusted`/`dev` only), `user` (`null`, `trusted`/`dev` only), `timeout` (`60.0`), `output` (`"table"` | `"json"`). See [Server Configuration](../configuration/01-server.md) and [Client Configuration](../configuration/02-client.md).

```json
{
  "url": "http://localhost:1933",
  "api_key": "your-user-or-admin-key",
  "output": "table"
}
```

<a id="cli-output-format"></a>

- **CLI output & exit codes**: Usage `ov [global options] <command> [args]` (global options before `<command>`: `--output`/`-o` `table` or `json`, `--compact`/`-c` enabled by default, `--compact=false` for unwrapped pretty JSON, `--version`). In table mode, `read`/`abstract`/`overview` print text directly and `mkdir`/`rm`/`mv` print confirmation. JSON mode wraps responses as `{"ok": true, "result": {}}` or `{"ok": false, "error": {"code": "NOT_FOUND", "message": "Resource not found", "details": {}}}`. Exit codes: `0` success, `1` runtime/API/connection error (no separate code `3`), `2` invalid arguments, config/credential failure, or unsupported `--sudo`.

## Response Format

Regular JSON endpoints return the standard envelope below (file downloads, SSE, Metrics, and WebDAV use endpoint-specific formats):

```json
{"status": "ok", "result": {"uri": "viking://resources/docs/"}}
```

```json
{"status": "error", "error": {"code": "NOT_FOUND", "message": "Resource not found: viking://resources/nonexistent/"}}
```

- Top-level `status` indicates HTTP API transport success; domain fields inside `result` (such as `"success"`, `"accepted"`, or task states) are not transport errors. Synchronous processing failures return non-2xx responses with `status="error"`; Python HTTP SDKs raise the matching `OpenVikingError` subclass (e.g. `ProcessingError`).
- Validation failures (malformed JSON, missing or invalid fields) return HTTP `400` with `error.code="INVALID_ARGUMENT"` and optional `error.details.validation_errors` (never FastAPI's raw `{"detail": ...}`).

### Error Codes

| Code | HTTP | Meaning | Code | HTTP | Meaning |
|---|---|---|---|---|---|
| `OK` | 200 | Success | `DEADLINE_EXCEEDED` | 504 | Operation or source fetch timed out |
| `INVALID_ARGUMENT` | 400 | Invalid param, missing `recursive=true`, nonexistent host | `UNAVAILABLE` | 503 | Service or upstream source unavailable |
| `INVALID_URI` | 400 | Invalid Viking URI format | `PROCESSING_ERROR` | 500 | Resource or semantic processing failed |
| `UNAUTHENTICATED` | 401 | Missing or invalid API key | `INTERNAL` | 500 | Server error, corrupt lock, or decryption failure |
| `PERMISSION_DENIED` | 403 | Insufficient permissions | `UNIMPLEMENTED` | 501 | Feature not implemented |
| `NOT_FOUND` | 404 | Resource not found | `EMBEDDING_FAILED` | 500 | Embedding generation failed |
| `ALREADY_EXISTS` | 409 | Resource already exists | `VLM_FAILED` | 500 | VLM call failed |
| `CONFLICT` | 409 | In-progress task or path-lock contention | `SESSION_EXPIRED` | 410 | Session no longer exists |
| `FAILED_PRECONDITION` | 412 | Precondition failed | `NOT_INITIALIZED` | — | Component/client not initialized (`initialize()`) |
| `RESOURCE_EXHAUSTED` | 429 | Rate limit exceeded | | | |

## Async Task Polling

Background operations (resource import, session commit, rule compile, reindex, async OVPack export/backup) return a `task_id`. Poll `GET /api/v1/tasks/{task_id}` (see [Background Tasks](17-tasks.md)) until `result.status` reaches `"completed"`, and handle `"failed"` or `"cancelled"` explicitly:

```json
{"status": "ok", "result": {"task_id": "tsk_01j9x", "status": "completed", "result": {}}}
```

## API Endpoints

Complete catalog of all routes mounted by `openviking-server`. Each row links to its detailed reference page (detail pages show SDK/CLI surfaces only where genuinely supported). Embedded gateways share the server port; standalone gateways use their own port.

| Method | Path | Page | Description |
|---|---|---|---|
| GET | `/health`, `/ready`, `/api/v1/system/status` | [System](07-system.md) | Health/readiness checks (no auth) and system status |
| POST | `/api/v1/system/wait`, `/api/v1/system/consistency` | [System](07-system.md) | Wait for background processing; check FS/vector consistency |
| POST / DELETE | `/api/v1/resources` | [Resources](02-resources.md) | Import a resource (URL/`temp_file_id`) or delete a shared resource |
| POST | `/api/v1/resources/temp_upload`, `/api/v1/resources/cp`, `/api/v1/resources/mv` | [Resources](02-resources.md) | Stage temp upload; copy or move a shared resource |
| GET | `/api/v1/fs/ls`, `/api/v1/fs/tree`, `/api/v1/fs/stat`, `/api/v1/fs/attrs` | [Filesystem](03-filesystem.md) | List directory, tree, resource stat, and logical extended attrs |
| POST | `/api/v1/fs/mkdir`, `/api/v1/fs/cp`, `/api/v1/fs/mv`, `/api/v1/fs/attrs/set_tags` | [Filesystem](03-filesystem.md) | Create dir, copy/move with vectors, set tags (compat alias) |
| DELETE | `/api/v1/fs` | [Filesystem](03-filesystem.md) | Delete a file or directory |
| GET | `/api/v1/acl` | [ACL](12-acl.md) | Get direct, inherited, and effective ACLs |
| PUT / DELETE | `/api/v1/acl` | [ACL](12-acl.md) | Replace or clear a resource's direct ACL |
| POST | `/api/v1/acl/grant`, `/api/v1/acl/revoke` | [ACL](12-acl.md) | Grant or revoke one principal's direct ACL level |
| GET | `/api/v1/content/read`, `/api/v1/content/abstract`, `/api/v1/content/overview`, `/api/v1/content/download` | [Content](12-content.md) | Read L2/L0/L1 content or download raw bytes |
| POST | `/api/v1/content/write`, `/api/v1/content/batch-write` | [Content](12-content.md) | Write one or multiple files and refresh indexes |
| POST | `/api/v1/content/ensure_directory_index`, `/api/v1/content/reindex` | [Content](12-content.md) | Ensure directory index; rebuild semantic/vector indexes |
| POST | `/api/v1/content/set_tags`, `/api/v1/content/batch_set_tags` | [Content](12-content.md) | Set retrieval tags for one URI or 1–50 URIs |
| GET / POST | `/api/v1/skills` | [Skills](04-skills.md) | List skills or add a skill |
| POST | `/api/v1/skills/find`, `/api/v1/skills/validate` | [Skills](04-skills.md) | Search or validate skills |
| GET | `/api/v1/skills/{skill_name}`, `/api/v1/skills/{skill_name}/audit` | [Skills](04-skills.md) | Get a skill or its ownership/change audit history |
| PUT / DELETE | `/api/v1/skills/{skill_name}` | [Skills](04-skills.md) | Update or delete a skill |
| GET / POST | `/api/v1/mcps` | [MCP & Live Context](26-mcp-live-context.md) | List or register MCP servers |
| GET / DELETE | `/api/v1/mcps/{name}` | [MCP & Live Context](26-mcp-live-context.md) | Read or remove an MCP server and its tool catalog |
| GET | `/api/v1/mcps/status`, `/api/v1/mcps/mounts` | [MCP & Live Context](26-mcp-live-context.md) | Check MCP reachability; list live context mounts |
| POST | `/api/v1/mcps/validate`, `/api/v1/mcps/{name}/sync`, `/api/v1/mcps/find`, `/api/v1/mcps/invoke` | [MCP & Live Context](26-mcp-live-context.md) | Validate server, sync tools, search tools, invoke tool |
| POST / DELETE | `/api/v1/mcps/mount` | [MCP & Live Context](26-mcp-live-context.md) | Create/replace or remove one MCP live context node |
| POST | `/api/v1/mcps/batch-mount`, `/api/v1/mcps/batch-unmount` | [MCP & Live Context](26-mcp-live-context.md) | Batch mount or unmount MCP live context nodes |
| GET / POST | `/api/v1/sessions` | [Sessions](05-sessions.md) | List or create sessions |
| GET / DELETE | `/api/v1/sessions/{session_id}` | [Sessions](05-sessions.md) | Get or delete a session |
| PATCH | `/api/v1/sessions/{session_id}/config` | [Sessions](05-sessions.md) | Update mutable session configuration |
| GET | `/api/v1/sessions/{session_id}/context`, `/api/v1/sessions/{session_id}/archives/{archive_id}` | [Sessions](05-sessions.md) | Read assembled session context or a session archive |
| GET | `/api/v1/sessions/{session_id}/tool-results`, `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}`, `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search` | [Sessions](05-sessions.md) | List, read, or search stored tool results |
| POST | `/api/v1/sessions/{session_id}/messages`, `/api/v1/sessions/{session_id}/messages/batch`, `/api/v1/sessions/history` | [Sessions](05-sessions.md) | Append one or batch messages; search/read saved history |
| POST | `/api/v1/sessions/{session_id}/commit`, `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | [Sessions](05-sessions.md) | Archive session & extract memory; retry failed archive |
| POST | `/api/v1/search/recall` | [Memory](16-memory.md) | Deprecated preset over `/api/v1/search/search` (`mode="context"`) |
| POST | `/api/v1/rules/compile`, `/api/v1/rules/search` | [Rules (Beta)](26-rules.md) | Compile user rules asynchronously; search active rules |
| GET | `/api/v1/agent-evolution/experiences/trajectories`, `/api/v1/agent-evolution/experiences/outcomes` | [Agent Evolution](19-agent-evolution.md) | List experience trajectories; aggregate trajectory outcomes |
| POST | `/api/v1/search/find`, `/api/v1/search/search`, `/api/v1/search/grep`, `/api/v1/search/glob` | [Retrieval](06-retrieval.md) | Semantic search, context-aware search, content grep, file glob |
| GET | `/api/v1/watches`, `/api/v1/watches/{task_id}` | [Watches](15-watches.md) | List watches, query by `to_uri`, or get by task ID |
| PATCH | `/api/v1/watches`, `/api/v1/watches/{task_id}` | [Watches](15-watches.md) | Update, pause, or resume a watch by `to_uri` or task ID |
| DELETE | `/api/v1/watches`, `/api/v1/watches/{task_id}` | [Watches](15-watches.md) | Delete a watch by `to_uri` or task ID |
| POST | `/api/v1/watches/trigger`, `/api/v1/watches/{task_id}/trigger` | [Watches](15-watches.md) | Trigger an immediate watch run by `to_uri` or task ID |
| POST | `/api/v1/snapshot/commit`, `/api/v1/snapshot/restore` | [Snapshots](11-snapshot.md) | Create or restore a snapshot |
| GET | `/api/v1/snapshot/log`, `/api/v1/snapshot/versions`, `/api/v1/snapshot/show` | [Snapshots](11-snapshot.md) | Read snapshot history, file versions, or snapshot contents |
| GET | `/api/v1/snapshot/diff`, `/api/v1/snapshot/diff-paths`, `/api/v1/snapshot/ignore` | [Snapshots](11-snapshot.md) | Compare snapshots, page changed paths, read ignore rules |
| PUT / DELETE | `/api/v1/snapshot/ignore` | [Snapshots](11-snapshot.md) | Replace or clear snapshot ignore rules |
| POST | `/api/v1/pack/export`, `/api/v1/pack/import`, `/api/v1/pack/backup`, `/api/v1/pack/restore` | [OVPack](14-ovpack.md) | Export/import `.ovpack` packages; backup/restore public scopes |
| GET | `/api/v1/pack/download/{task_id}`, `/api/v1/pack/download/{task_id}/manifest`, `/api/v1/pack/download/{task_id}/parts/{part_index}` | [OVPack](14-ovpack.md) | Download single or multi-part `.ovpack` export/backup artifacts |
| GET | `/api/v1/tasks`, `/api/v1/tasks/{task_id}` | [Tasks](17-tasks.md) | List or inspect background tasks |
| POST | `/api/v1/tasks/{task_id}/cancel` | [Tasks](17-tasks.md) | Cancel a background task |
| GET | `/api/v1/observer/queue`, `/api/v1/observer/vikingdb`, `/api/v1/observer/models`, `/api/v1/observer/lock` | [Observer](18-observer.md) | Queue, VikingDB, model, and lock runtime status |
| GET | `/api/v1/observer/retrieval`, `/api/v1/observer/filesystem`, `/api/v1/observer/system` | [Observer](18-observer.md) | Retrieval, filesystem, and aggregate runtime status |
| GET | `/metrics` | [Metrics](09-metrics.md) | Prometheus metrics exposition |
| GET / PATCH | `/api/v1/admin/configuration`, `/api/v1/admin/accounts/{account_id}/configuration` | [Admin](08-admin.md) | Read or update cluster and account runtime configuration |
| GET / PATCH | `/api/v1/admin/accounts/{account_id}/settings`, `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | [Admin](08-admin.md) | Read/update legacy account settings (deprecated) or user settings |
| POST | `/api/v1/admin/configuration/test-model`, `/api/v1/admin/restart`, `/api/v1/admin/migrate` | [Admin](08-admin.md) | Test draft model/embedding; graceful restart (ROOT); reserved migrate (ROOT) |
| GET | `/api/v1/admin/metric-inventory` | [Admin](08-admin.md) | Stream ROOT-only metadata inventory for offline reporting |
| GET / PUT | `/api/v1/admin/agent-evolution` | [Admin](08-admin.md) | Get or update Agent Evolution status (deprecated) |
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates`, `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | [Admin](08-admin.md) | List or read account memory templates |
| PUT / DELETE | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | [Admin](08-admin.md) | Publish or clear one memory template override |
| GET / POST | `/api/v1/admin/accounts`, `/api/v1/admin/accounts/{account_id}/users`, `/api/v1/admin/accounts/{account_id}/groups` | [Admin](08-admin.md) | List or create accounts, users, and groups |
| GET / DELETE | `/api/v1/admin/accounts/{account_id}`, `/api/v1/admin/accounts/{account_id}/users/{user_id}` | [Admin](08-admin.md) | Get metadata or delete one account or user |
| DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | [Admin](08-admin.md) | Delete a group |
| GET | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | [Admin](08-admin.md) | List group members |
| PUT / DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | [Admin](08-admin.md) | Add or remove group members |
| GET / PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | [Admin](08-admin.md) | Query (`path`) or freeze/unfreeze a USER file |
| PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/role` | [Admin](08-admin.md) | Change user role between `USER` and `ADMIN` |
| POST | `/api/v1/admin/accounts/{account_id}/users/{user_id}/key` | [Admin](08-admin.md) | Regenerate a user API key |
| GET / PATCH | `/api/v1/user-settings/add-locations` | [Admin](08-admin.md) | Read or update current-user add locations (deprecated) |
| DELETE | `/api/v1/user-settings/add-locations` | [Admin](08-admin.md) | Clear current-user add-location overrides (deprecated) |
| GET | `/api/v1/privacy-configs`, `/api/v1/privacy-configs/tree`, `/api/v1/privacy-configs/{category}` | [Privacy](10-privacy.md) | List privacy categories, metadata tree, or category targets |
| GET | `/api/v1/privacy-configs/{category}/{target_key}`, `/api/v1/privacy-configs/{category}/{target_key}/fields`, `/api/v1/privacy-configs/{category}/{target_key}/field` | [Privacy](10-privacy.md) | Read active config, safe field metadata, or one field reference/value |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions`, `/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | [Privacy](10-privacy.md) | List or read configuration versions |
| POST | `/api/v1/privacy-configs/scan`, `/api/v1/privacy-configs/seal`, `/api/v1/privacy-configs/resolve`, `/api/v1/privacy-configs/{category}/{target_key}/activate` | [Privacy](10-privacy.md) | Scan/repair, seal secrets, resolve value, or activate a version |
| POST / PATCH | `/api/v1/privacy-configs/{category}/{target_key}` | [Privacy](10-privacy.md) | Write/activate a new version or atomically merge fields |
| DELETE | `/api/v1/privacy-configs/{category}/{target_key}`, `/api/v1/privacy-configs/{category}/{target_key}/field`, `/api/v1/privacy-configs/selector` | [Privacy](10-privacy.md) | Delete a target, active field, or URI/reference selector |
| GET | `/gateway/admin/access`, `/gateway/admin/guides`, `/gateway/admin/tools`, `/gateway/admin/overview`, `/gateway/admin/logs` | [Gateway](25-gateway.md) | Caller permissions, gateway URL, tools, usage overview, logs |
| GET | `/gateway/admin/upstreams`, `/gateway/admin/upstreams/{identifier}`, `/gateway/admin/policies`, `/gateway/admin/policies/{identifier}`, `/gateway/admin/keys/{identifier}` | [Gateway](25-gateway.md) | List or read upstreams, context profiles, and gateway keys |
| PUT / DELETE | `/gateway/admin/upstreams/{identifier}`, `/gateway/admin/policies/{identifier}` | [Gateway](25-gateway.md) | Create/replace or delete an upstream or context profile |
| POST | `/gateway/admin/upstreams/{identifier}/test`, `/gateway/admin/upstreams/{identifier}/models`, `/gateway/admin/upstreams/import-vlm` | [Gateway](25-gateway.md) | Test upstream, fetch model IDs, or import server VLM (embedded) |
| GET / POST | `/gateway/admin/keys` | [Gateway](25-gateway.md) | List visible gateway keys or issue a new key |
| DELETE | `/gateway/admin/keys/{identifier}`, `/gateway/admin/users/{user_id}/data`, `/gateway/admin/account/data` | [Gateway](25-gateway.md) | Revoke gateway key; delete user (admin/root) or account (root) data |
| POST | `/gateway/admin/keys/{identifier}/capture/reset` | [Gateway](25-gateway.md) | Start saving a conversation to a new session |
| POST | `/api/v1/openviking-assets/resolve`, `/api/v1/openviking-assets/preflight` | [Assets](22-openviking-assets.md) | Resolve/validate asset plan; read-only Git preflight check |
| OPTIONS | `/webdav/resources`, `/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | Query WebDAV capabilities |
| PROPFIND | `/webdav/resources`, `/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | Query resource properties |
| GET / HEAD | `/webdav/resources`, `/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | Read a file or directory |
| PUT | `/webdav/resources`, `/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | Write a UTF-8 text file |
| DELETE | `/webdav/resources`, `/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | Delete a file or directory |
| MKCOL | `/webdav/resources`, `/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | Create a directory |
| MOVE | `/webdav/resources`, `/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | Move or rename a resource |
| POST | `/api/v1/compile/create`, `/api/v1/compile`, `/api/v1/compile/config/update`, `/api/v1/compile/embeddings` | [Agent Runtime](23-agent-runtime.md) | Create/update Compile config, submit task, embed routing texts |
| GET | `/api/v1/compile/config`, `/api/v1/compile/configs`, `/api/v1/compile/capabilities`, `/api/v1/compile/submissions/{key}` | [Agent Runtime](23-agent-runtime.md) | Read/list Compile configs, capabilities, and submissions |
| GET | `/api/v1/compile/runs`, `/api/v1/compile/runs/{task_id}`, `/api/v1/compile/runs/{task_id}/outputs` | [Agent Runtime](23-agent-runtime.md) | List Compile runs, inspect one run, or derive run outputs |
| GET | `/bot/v1/health`, `/bot/v1/compile/{task_id}` | [VikingBot](24-vikingbot.md) | VikingBot health check; retired compile status guidance |
| POST | `/bot/v1/chat`, `/bot/v1/chat/stream`, `/bot/v1/feedback` | [VikingBot](24-vikingbot.md) | Non-streaming/streaming VikingBot chat and answer feedback |
| POST | `/bot/v1/sessions/{session_id}/interrupt`, `/bot/v1/sessions/{session_id}/steer`, `/bot/v1/compile`, `/bot/v1/compile/{task_id}/cancel` | [VikingBot](24-vikingbot.md) | Interrupt/steer VikingBot session; retired compile endpoints |

## Related Documentation

- [Server Configuration](../configuration/01-server.md) · [Client Configuration](../configuration/02-client.md) · [Authentication Guide](../guides/04-authentication.md)
