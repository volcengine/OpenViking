---
description: Connection, authentication, SDK quick start, response envelope, error codes, async task polling, and full endpoint index for OpenViking HTTP API.
---

# HTTP API & SDK Conventions

All OpenViking clients connect to `openviking-server` over HTTP (default base URL: `http://localhost:1933`).

## Base URL & Authentication

See [Authentication](../../operate/security/authentication.md) for deployment auth modes (`dev`, `api_key`, `trusted`, `oidc`, `ldap`).

| Header | Purpose |
|---|---|
| `Authorization: Bearer <key>` | Recommended API key credential (alternative: `X-API-Key: <key>`) |
| `X-OpenViking-Account` | Account ID; used in `trusted`/`dev` modes or forwarding gateways (ignored in `api_key` mode) |
| `X-OpenViking-User` | User ID; used in `trusted`/`dev` modes or forwarding gateways (ignored in `api_key` mode) |
| `X-OpenViking-Actor-Peer` | Optional delegated actor peer ID |
| `X-OpenViking-View` | Optional view name; see the [Views API](views.md) |
| `X-Request-ID` | Client-supplied request correlation ID |

- Authentication is skipped only in `dev` mode (when both `auth_mode` and `server.root_api_key` are unset). `/health` and `/ready` never require authentication.
- Raw HTTP clients importing local files must call `POST /api/v1/resources/temp_upload` first (zip local directories; `upload_mode=local` by default, set `shared` only for distributed shared uploads) and pass `temp_file_id`. `POST /api/v1/resources` accepts remote URLs directly, never host local paths. Python SDK (`upload.mode = "shared"` in `ovcli.conf`) and `ov` CLI (`OPENVIKING_UPLOAD_MODE=shared`) upload local files automatically.

## SDKs & CLI

| SDK | Install | Package Reference |
|---|---|---|
| Python | `pip install openviking-sdk` | [`sdk/python/README.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/python/README.md) |
| TypeScript (Node.js 18+) | `npm install @openviking/sdk` | [`sdk/typescript/README.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/typescript/README.md) |
| Go (no legacy `agent_id`) | `go get github.com/volcengine/OpenViking/sdk/go` | [`sdk/go/README.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/go/README.md) |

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
if err != nil { return err }
defer client.CloseIdleConnections()
```

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/fs/ls?uri=viking://" -H "Authorization: Bearer your-key"
```

- **Request correlation**: Derive a lightweight view sharing the base connection pool without mutating it: Python `client.with_options(request_id=id)`, TypeScript `client.withOptions({ requestId: id })`, Go `client.WithOptions(openviking.ClientOptions{RequestID: id})`. Empty or whitespace-only IDs leave base headers unchanged.
- **Client config & CLI**: Python `SyncHTTPClient`/`AsyncHTTPClient` (explicit constructor args override file values; default timeout `60s`) and the `ov` CLI share `~/.openviking/ovcli.conf` (`OPENVIKING_CLI_CONFIG_FILE`). See [Client Configuration](../config/client.md), [CLI Reference](../cli/ov.md), and [CLI Configuration](../cli/cli-config.md).

## Response Envelope & Error Codes

Standard JSON endpoints return the envelope below (file downloads, SSE, Metrics, and WebDAV use endpoint-specific formats):

```json
{"status": "ok", "result": {"uri": "viking://resources/docs/"}}
```

```json
{"status": "error", "error": {"code": "NOT_FOUND", "message": "Resource not found: viking://resources/nonexistent/"}}
```

- Top-level `status` reflects transport/API success (domain fields inside `result`, such as `"accepted"` or task states, are not transport errors). Synchronous processing failures return non-2xx responses with `status="error"`; Python HTTP SDKs raise the matching `OpenVikingError` subclass (e.g. `ProcessingError`).
- Validation failures (malformed JSON, missing or invalid fields) return HTTP `400` with `error.code="INVALID_ARGUMENT"` and optional `error.details.validation_errors` (never raw FastAPI `{"detail": ...}`).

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
| `FAILED_PRECONDITION` | 412 | Precondition failed | `NOT_INITIALIZED` | — | Client/component not initialized (`initialize()`) |
| `RESOURCE_EXHAUSTED` | 429 | Rate limit exceeded | | | |

## Async Task Polling

Background operations (resource import, session commit, rule compile, reindex, async pack export/backup) return a `task_id` (often HTTP `202`). Poll `GET /api/v1/tasks/{task_id}` until `result.status` reaches `"completed"`, and handle `"failed"` or `"cancelled"` errors explicitly rather than relying on `wait=true` or global `POST /api/v1/system/wait`:

```json
{"status": "ok", "result": {"task_id": "tsk_01j9x", "status": "completed", "result": {}}}
```

## API Endpoints

Catalog of all routes mounted by `openviking-server`. Each heading links to its detailed reference page (detail pages show SDK/CLI tabs only for genuinely supported surfaces).

### [Resources & Watches](resources.md)

| Method | Path | Description |
|---|---|---|
| POST | `/api/v1/resources/temp_upload` | Upload a temporary file for a later import |
| POST / DELETE | `/api/v1/resources` | Add a resource from URL/temp upload, or delete a shared resource |
| POST | `/api/v1/resources/cp` | Copy a shared resource within the resources subtree |
| POST | `/api/v1/resources/mv` | Move or rename a shared resource within the resources subtree |
| GET | `/api/v1/watches`, `/api/v1/watches/{task_id}` | List watches, query by `to_uri`, or get a watch by task ID |
| PATCH | `/api/v1/watches`, `/api/v1/watches/{task_id}` | Update a watch by `to_uri` or task ID |
| DELETE | `/api/v1/watches`, `/api/v1/watches/{task_id}` | Delete a watch by `to_uri` or task ID |
| POST | `/api/v1/watches/trigger`, `/api/v1/watches/{task_id}/trigger` | Trigger a watch by `to_uri` or task ID |

### [Content](content.md)

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/content/read` | Read full content (L2) |
| GET | `/api/v1/content/abstract` | Read an abstract (L0) |
| GET | `/api/v1/content/overview` | Read an overview (L1) |
| GET | `/api/v1/content/download` | Download original file bytes |
| POST | `/api/v1/content/write` | Write content and refresh semantic indexes |
| POST | `/api/v1/content/batch-write` | Write multiple files and refresh their indexes |
| POST | `/api/v1/content/set_tags` | Set retrieval tags |
| POST | `/api/v1/content/batch_set_tags` | Set retrieval tags for 1–50 URIs |
| POST | `/api/v1/content/reindex` | Rebuild semantic or vector indexes |

### [Filesystem & WebDAV](filesystem.md)

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/fs/ls` | List a directory |
| GET | `/api/v1/fs/tree` | Get a directory tree |
| GET | `/api/v1/fs/stat` | Get resource status |
| GET | `/api/v1/fs/attrs` | Get logical extended attributes |
| PATCH | `/api/v1/fs/attrs/metadata` | Update non-indexed external metadata (single or batch) |
| POST | `/api/v1/fs/attrs/set_tags` | Set retrieval tags (compatibility alias) |
| POST | `/api/v1/fs/mkdir` | Create a directory |
| DELETE | `/api/v1/fs` | Delete a resource |
| POST | `/api/v1/fs/cp` | Copy a file or directory together with its vector records |
| POST | `/api/v1/fs/mv` | Move or rename a resource |
| OPTIONS | `/webdav/resources`, `/webdav/resources/{resource_path}` | Query WebDAV capabilities |
| PROPFIND | `/webdav/resources`, `/webdav/resources/{resource_path}` | Query resource properties |
| GET / HEAD | `/webdav/resources`, `/webdav/resources/{resource_path}` | Read a file or directory |
| PUT | `/webdav/resources`, `/webdav/resources/{resource_path}` | Write a UTF-8 text file |
| DELETE | `/webdav/resources`, `/webdav/resources/{resource_path}` | Delete a file or directory |
| MKCOL | `/webdav/resources`, `/webdav/resources/{resource_path}` | Create a directory |
| MOVE | `/webdav/resources`, `/webdav/resources/{resource_path}` | Move or rename a resource |

### [Retrieval](retrieval.md)

| Method | Path | Description |
|---|---|---|
| POST | `/api/v1/search/find` | Semantic search |
| POST | `/api/v1/search/search` | Context-aware search (`mode="context"` returns assembled, injection-ready context) |
| POST | `/api/v1/search/grep` | Content pattern search |
| POST | `/api/v1/search/glob` | File pattern matching |

### [Sessions](sessions.md)

| Method | Path | Description |
|---|---|---|
| POST / GET | `/api/v1/sessions` | Create or list sessions |
| GET / DELETE | `/api/v1/sessions/{session_id}` | Get or delete a session |
| PATCH | `/api/v1/sessions/{session_id}/config` | Update mutable session configuration |
| GET | `/api/v1/sessions/{session_id}/tool-results` | List externalized tool results |
| GET | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | Read a tool result |
| GET | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search` | Search within a tool result |
| GET | `/api/v1/sessions/{session_id}/context` | Get assembled context |
| GET | `/api/v1/sessions/{session_id}/archives/{archive_id}` | Get a session archive |
| POST | `/api/v1/sessions/history` | Search, read, or overview saved history (model-facing text) |
| POST | `/api/v1/sessions/{session_id}/commit` | Archive a session and extract memory |
| POST | `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | Retry a failed or ownerless session archive |
| POST | `/api/v1/sessions/{session_id}/messages` | Add one message |
| POST | `/api/v1/sessions/{session_id}/messages/batch` | Add messages in a batch |

### [Memory & Agent Evolution](memory.md)

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/agent-evolution/experiences/trajectories` | List trajectories that consumed an Experience |
| GET | `/api/v1/agent-evolution/experiences/outcomes` | Aggregate outcomes of trajectories that consumed an Experience |

### [Skills](skills.md)

| Method | Path | Description |
|---|---|---|
| GET / POST | `/api/v1/skills` | List skills or add a skill |
| POST | `/api/v1/skills/find` | Search skills |
| POST | `/api/v1/skills/validate` | Validate skill data |
| GET | `/api/v1/skills/{skill_name}` | Get a skill |
| GET | `/api/v1/skills/{skill_name}/audit` | Get skill ownership and change history |
| PUT / DELETE | `/api/v1/skills/{skill_name}` | Update or delete a skill |

### [MCP & Live Context](live-context-and-mcp.md)

| Method | Path | Description |
|---|---|---|
| POST | `/api/v1/mcps/validate` | Validate an MCP server and discover tools without saving |
| POST / GET | `/api/v1/mcps` | Register an MCP server or list registered servers |
| GET / DELETE | `/api/v1/mcps/{name}` | Read or remove an MCP server and its tool catalog |
| GET | `/api/v1/mcps/status` | Check whether an MCP server is reachable |
| POST | `/api/v1/mcps/{name}/sync` | Sync tools and report affected live context mounts |
| POST | `/api/v1/mcps/find` | Search MCP tools semantically |
| POST | `/api/v1/mcps/invoke` | Invoke an MCP tool |
| POST / DELETE | `/api/v1/mcps/mount` | Create/replace or remove one MCP-backed live context node |
| POST | `/api/v1/mcps/batch-mount` | Create or replace live context nodes in a batch |
| POST | `/api/v1/mcps/batch-unmount` | Remove mounts and nodes in a batch |
| GET | `/api/v1/mcps/mounts` | List mounts for an MCP server or tool |

### [Rules (Beta)](rules.md)

| Method | Path | Description |
|---|---|---|
| POST | `/api/v1/rules/search` | Retrieve applicable active rules for task context |

### [Snapshots](snapshots.md)

| Method | Path | Description |
|---|---|---|
| POST | `/api/v1/snapshot/commit` | Create a snapshot |
| GET | `/api/v1/snapshot/log` | Read snapshot history |
| GET | `/api/v1/snapshot/versions` | List native snapshot history of a file |
| POST | `/api/v1/snapshot/restore` | Restore a historical snapshot |
| GET | `/api/v1/snapshot/show` | Inspect a snapshot or one of its files |
| GET | `/api/v1/snapshot/diff` | Compare snapshots |
| GET | `/api/v1/snapshot/diff-paths` | Page changed source files |
| GET | `/api/v1/snapshot/ignore` | Read snapshot ignore rules |
| PUT / DELETE | `/api/v1/snapshot/ignore` | Replace or clear snapshot ignore rules |

### [OVPack & Assets](ovpack.md)

| Method | Path | Description |
|---|---|---|
| POST | `/api/v1/pack/export` | Export an `.ovpack` |
| POST | `/api/v1/pack/import` | Import an `.ovpack` |
| POST | `/api/v1/pack/backup` | Back up public scopes |
| POST | `/api/v1/pack/restore` | Restore an account backup package |
| POST | `/api/v1/admin/full-backup` | ROOT only: asynchronously back up all accounts |
| POST | `/api/v1/admin/full-restore` | ROOT only: asynchronously restore all accounts from shared manifest and part upload IDs |
| POST | `/api/v1/admin/full-restore/upload` | ROOT only: upload full-restore input files to the admin staging area under `viking://upload` |
| GET | `/api/v1/pack/download/{task_id}` | Download a single `.ovpack`, or list files of a multipart or full backup |
| GET | `/api/v1/pack/download/{task_id}/manifest` | Download `manifest.json` or `full-dump.json` |
| GET | `/api/v1/pack/download/{task_id}/parts/{part_index}` | Download one part archive from a multi-part export or backup |
| POST | `/api/v1/openviking-assets/resolve` | Parse and validate a Catalog and Manifest into a normalized asset plan |
| POST | `/api/v1/openviking-assets/preflight` | Read-only access check for a Git repository and ref |

### [Administration](admin.md)

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/admin/metric-inventory` | Stream a ROOT-only metadata inventory for offline reporting |
| GET / PATCH | `/api/v1/admin/configuration` | Get or update explicit Cluster runtime configuration |
| POST | `/api/v1/admin/configuration/test-model` | Test a draft model or embedding connection without saving |
| POST | `/api/v1/admin/restart` | Request a graceful restart of a supported server process (ROOT only) |
| GET / PATCH | `/api/v1/admin/accounts/{account_id}/configuration` | Get or update Account runtime configuration and Agent Evolution switch |
| GET / PUT | `/api/v1/admin/agent-evolution` | Get or update Agent Evolution status (deprecated) |
| GET / PATCH | `/api/v1/admin/accounts/{account_id}/settings` | Get or update legacy account settings (deprecated) |
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates` | List editable memory templates, defaults, and effective values |
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | Read one memory template |
| PUT / DELETE | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | Publish a memory template override or restore deployment defaults |
| POST / GET | `/api/v1/admin/accounts` | Create an account (with first admin) or list accounts |
| POST | `/api/v1/admin/migrate` | Reserved migration endpoint (ROOT only; currently returns 400) |
| GET / DELETE | `/api/v1/admin/accounts/{account_id}` | Get credential-free account metadata or delete an account |
| POST / GET | `/api/v1/admin/accounts/{account_id}/users` | Register a user or list users |
| GET / DELETE | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | Get user membership metadata or remove a user |
| GET / PATCH | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | Get or update user add locations, memory policy, and privacy |
| GET | `/api/v1/user-settings/add-locations` | Get current-user add locations (deprecated) |
| PATCH / DELETE | `/api/v1/user-settings/add-locations` | Update or clear current-user add locations (deprecated) |
| GET / PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | Query (`path`) or freeze/unfreeze a USER file |
| PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/role` | Change a user's role between USER and ADMIN |
| POST | `/api/v1/admin/accounts/{account_id}/users/{user_id}/key` | Regenerate a user key |
| POST / GET | `/api/v1/admin/accounts/{account_id}/groups` | Create or list groups |
| DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | Delete a group |
| GET | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | List group members |
| PUT / DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | Add or remove group members |

### [ACL](acl.md)

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/acl` | Get direct, inherited, and effective ACLs |
| PUT / DELETE | `/api/v1/acl` | Replace or clear a resource's direct ACL |
| POST | `/api/v1/acl/grant` | Set one principal's direct level |
| POST | `/api/v1/acl/revoke` | Remove one principal's direct grant |

### [Views](views.md)

| Method | Path | Description |
|---|---|---|
| GET / POST | `/api/v1/views` | List the current user's views, or create or replace a view |
| GET / DELETE | `/api/v1/views/{name}` | Get or delete a view definition |

### [Privacy Configuration](privacy.md)

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/privacy-configs` | List privacy configuration categories |
| GET | `/api/v1/privacy-configs/tree` | List targets and field metadata as a tree without values |
| POST | `/api/v1/privacy-configs/scan` | Scan or repair registered values in content |
| POST | `/api/v1/privacy-configs/seal` | Replace registered values with references (optionally enroll new tokens) |
| GET | `/api/v1/privacy-configs/{category}` | List category targets |
| GET / POST | `/api/v1/privacy-configs/{category}/{target_key}` | Get active config, or write and activate a new version |
| PATCH / DELETE | `/api/v1/privacy-configs/{category}/{target_key}` | Atomically merge fields (create if missing), or delete target & versions |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/fields` | List safe active-field metadata without values |
| GET / DELETE | `/api/v1/privacy-configs/{category}/{target_key}/field` | Get/reveal a field, or remove the active field |
| POST | `/api/v1/privacy-configs/resolve` | Explicitly reveal a field by reference or URI |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions` | List configuration versions |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | Get one version |
| POST | `/api/v1/privacy-configs/{category}/{target_key}/activate` | Activate a version |
| DELETE | `/api/v1/privacy-configs/selector` | Delete a target or field by URI/reference |

### [System, Tasks, Observer & Metrics](system-and-ops.md)

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Basic health check (no authentication) |
| GET | `/ready` | AGFS, VectorDB, API key manager, and embedding readiness (no authentication) |
| GET | `/api/v1/system/status` | System status |
| POST | `/api/v1/system/wait` | Wait for background processing |
| POST | `/api/v1/system/consistency` | Check filesystem and vector-index consistency |
| POST | `/api/v1/tasks/emit` | Emit a task (currently `directory_expire`) |
| GET | `/api/v1/tasks/{task_id}` | Get a background task |
| POST | `/api/v1/tasks/{task_id}/cancel` | Cancel a background task |
| GET | `/api/v1/tasks` | List background tasks |
| GET | `/api/v1/tasks/summary` | Summarize the last 24 hours of task attempts |
| GET | `/api/v1/observer/queue` | Queue status |
| GET | `/api/v1/observer/vikingdb` | VikingDB status |
| GET | `/api/v1/observer/models` | Model status |
| GET | `/api/v1/observer/lock` | Lock status |
| GET | `/api/v1/observer/retrieval` | Retrieval status |
| GET | `/api/v1/observer/filesystem` | Filesystem status |
| GET | `/api/v1/observer/system` | Aggregate runtime status |
| GET | `/metrics` | Prometheus metrics |

### [Gateway Management](gateway.md)

Embedded gateways share the server port; standalone gateways use their own port. OpenViking API keys scope account access; changing upstreams/profiles requires the gateway management key, except in keyless local dev mode.

| Method | Path | Description |
|---|---|---|
| GET | `/context/admin/access` | Read caller permissions and deployment warnings |
| GET | `/context/admin/guides` | Read the gateway address clients use |
| GET | `/context/admin/tools` | List OpenViking tools available to the caller |
| GET | `/context/admin/upstreams/{identifier}` | Read one upstream |
| GET | `/context/admin/policies/{identifier}` | Read one context profile |
| GET | `/context/admin/keys/{identifier}` | Read one gateway key (without the secret) |
| GET | `/context/admin/overview` | Read usage overview within caller scope |
| GET | `/context/admin/logs` | Read request logs visible to the caller |
| GET | `/context/admin/upstreams` | List account upstreams |
| PUT / DELETE | `/context/admin/upstreams/{identifier}` | Create/replace or delete an upstream |
| POST | `/context/admin/upstreams/{identifier}/test` | Test an upstream connection or model |
| POST | `/context/admin/upstreams/{identifier}/models` | Fetch model IDs using saved upstream settings |
| POST | `/context/admin/upstreams/import-vlm` | Import server VLM settings as upstreams (embedded only) |
| GET | `/context/admin/policies` | List account context profiles |
| PUT / DELETE | `/context/admin/policies/{identifier}` | Create/replace or delete a context profile |
| GET / POST | `/context/admin/keys` | List visible gateway keys or issue a new key |
| DELETE | `/context/admin/keys/{identifier}` | Revoke a gateway key |
| POST | `/context/admin/keys/{identifier}/capture/reset` | Start saving a conversation to a new session |
| DELETE | `/context/admin/users/{user_id}/data` | Admin/root: delete a user's gateway data |
| DELETE | `/context/admin/account/data` | Root: delete an account's gateway data |
| POST | `/context/host/upstreams/test` | Test an unsaved upstream for the fronting service (`host_routing` only, no credential) |
| POST | `/context/host/upstreams/models` | Fetch model IDs from an unsaved upstream (`host_routing` only, no credential) |

### [Agent Runtime, Compile & VikingBot](agents-and-bot.md)

| Method | Path | Description |
|---|---|---|
| POST | `/api/v1/compile/create` | Create saved Compile configuration and tag its output |
| POST | `/api/v1/compile` | Create an asynchronous Compile task |
| GET | `/api/v1/compile/config` | Read configuration by `compile_name` |
| POST | `/api/v1/compile/config/update` | Update configuration by `compile_name` |
| GET | `/api/v1/compile/configs` | List visible configurations |
| GET | `/api/v1/compile/runs` | List runs by `compile_name` |
| GET | `/api/v1/compile/runs/{task_id}` | Read a run by `compile_name` and `task_id` |
| GET | `/api/v1/compile/runs/{task_id}/outputs` | Derive run outputs from snapshots |
| POST | `/api/v1/compile/embeddings` | Embed transient Compile routing texts |
| GET | `/api/v1/compile/capabilities` | Check Compile availability |
| GET | `/api/v1/compile/submissions/{key}` | Find a task by submission key |
| GET | `/bot/v1/health` | VikingBot health check |
| POST | `/bot/v1/chat` | Non-streaming VikingBot chat |
| POST | `/bot/v1/chat/stream` | Streaming VikingBot chat |
| POST | `/bot/v1/feedback` | Submit feedback for a VikingBot answer |
| POST | `/bot/v1/sessions/{session_id}/interrupt` | Interrupt an active or queued VikingBot session |
| POST | `/bot/v1/sessions/{session_id}/steer` | Send additional input to an active streaming session |
| POST | `/bot/v1/compile` | Retired; returns migration guidance for the new Compile endpoint |
| GET | `/bot/v1/compile/{task_id}` | Retired; returns Task API migration guidance |
| POST | `/bot/v1/compile/{task_id}/cancel` | Retired; returns Task cancellation migration guidance |

For `POST /api/v1/compile` without `compile_name`, `to` and `skill` select the compilation mode.

| Target directory (`to`) | `skill` | Mode |
|---|---|---|
| `viking://~/memories/rules` | Omit | [Rule compilation](rules.md) |
| `viking://~/memories` or a memory type directory under it | `memory` | [Memory consolidation](../../features/memory-consolidation.md) |
| A supported resource, memory type, or skills directory | Skill URI | [Skill compilation](agents-and-bot.md) |

Rule compilation requires the current user's rules root. Other modes cannot write to this directory or its subdirectories.

## Related Pages

- [Client Config (ovcli.conf)](../config/client.md)
- [Server Config (ov.conf)](../config/server.md)
- [CLI Reference (`ov`)](../cli/ov.md)
- [Authentication](../../operate/security/authentication.md)
