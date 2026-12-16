# SDK, HTTP and CLI conventions

This page covers how to connect to OpenViking and the conventions shared across all API endpoints.

## Connection Modes

OpenViking clients connect to an OpenViking Server over HTTP.

| Mode | Use Case | Description |
|------|----------|-------------|
| **HTTP** | Connect to OpenViking Server | Connects to a remote server via HTTP API |
| **CLI** | Shell scripting, agent tool-use | Connects to server via CLI commands |

### Client-Server Mode

Client-Server mode connects to an OpenViking server via HTTP API, supporting multi-tenancy, remote access, and other features. See the deployment documentation for how to start the OpenViking server.

#### Python SDK Client

Install the standalone SDK in the Python environment that runs your code:

```bash
python -m pip install --upgrade openviking-sdk
```

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(
    url="http://localhost:1933",
    api_key="your-key",
    timeout=120.0,
)
client.initialize()
```

#### Go SDK Client

The Go SDK is an HTTP-only client for Client-Server mode. It is published from
the main repository as the `sdk/go` module.

```bash
go get github.com/volcengine/OpenViking/sdk/go
```

```go
client, err := openviking.NewClient(openviking.Config{
    BaseURL: "http://localhost:1933",
    APIKey:  "your-key",
})
if err != nil {
    return err
}
defer client.CloseIdleConnections()
```

The Go SDK sends the same identity headers as the Python HTTP client:

| Config field | HTTP header |
|--------------|-------------|
| `APIKey` | `X-API-Key` |
| `Account` | `X-OpenViking-Account` |
| `User` | `X-OpenViking-User` |
| `ActorPeerID` | `X-OpenViking-Actor-Peer` |

For normal `api_key` deployments, `APIKey` is enough because the server derives
tenant identity from the key. Set `Account` and `User` only for trusted
deployments or gateways that explicitly forward tenant identity.

It does not implement legacy `agent_id` compatibility.
See [`sdk/go/README.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/go/README.md) for package-level examples.

#### JavaScript/TypeScript SDK Client

The JavaScript/TypeScript SDK is an HTTP-only client for Node.js 18+. It ships
ESM, CommonJS and TypeScript declarations.

```bash
npm install @openviking/sdk
```

```ts
import { OpenVikingClient } from "@openviking/sdk";

const client = new OpenVikingClient({
  baseUrl: "http://localhost:1933",
  apiKey: "your-key",
});

const results = await client.search("deployment guide", {
  targetUri: "viking://resources",
});
```

It uses the same identity headers and response envelope as the Python and Go
HTTP clients. See [`sdk/typescript/README.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/typescript/README.md)
for package-level examples.

#### Request Correlation

All three SDKs can derive a request-scoped client view from a shared base
client:

```text
Python:     client.with_options(request_id=business_request_id)
Go:         client.WithOptions(openviking.ClientOptions{RequestID: businessRequestID})
TypeScript: client.withOptions({ requestId: businessRequestId })
```

Calls through the view send `X-Request-ID` without mutating the base client.
The view shares the base transport and connection pool, so applications can use
different IDs concurrently without creating a new network client for every
business request. An omitted, empty, or whitespace-only request ID adds no
request-level override and retains the base client's headers.

The Python HTTP client reads connection information from `ovcli.conf`; explicit constructor values override the corresponding settings. `ovcli.conf` is a configuration file shared between the HTTP client and CLI. Default path: `~/.openviking/ovcli.conf`. You can also specify the path via environment variable:

```bash
export OPENVIKING_CLI_CONFIG_FILE=/path/to/ovcli.conf
```

Configuration file example using a user/admin key:

```json
{
  "url": "http://localhost:1933",
  "api_key": "your-user-or-admin-key"
}
```

Configuration field description:

| Field | Description | Default |
|-------|-------------|---------|
| `url` | Server address | (required) |
| `api_key` | API Key | `null` (no auth) |
| `account` | Account header; used in trusted and dev modes, ignored in api_key mode | `null` |
| `user` | User header; used in trusted and dev modes, ignored in api_key mode | `null` |
| `timeout` | HTTP request timeout in seconds | `60.0` |
| `output` | Default output format: `"table"` or `"json"` | `"table"` |

See the [Configuration Guide](../guides/01-configuration.md#ovcli-conf) for details.

#### Using Python SDK Client Without Configuration File

`SyncHTTPClient` and `AsyncHTTPClient` work without an `ovcli.conf` file. Install the standalone SDK in the Python environment that runs your code:

```bash
python -m pip install --upgrade openviking-sdk
```

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(
    url="http://localhost:1933",
    api_key="your-key",
    timeout=30.0,
    extra_headers={},
)
client.initialize()
```

The SDK still reads an existing `ovcli.conf` when you pass explicit parameters. Explicit values override the corresponding settings; other settings may come from environment variables or the file. Invalid configuration can therefore fail client construction. The default timeout is 60 seconds. See [client configuration](../configuration/02-client.md) for the file location.

#### HTTP Call Examples

- CLI, `SyncHTTPClient`, and `AsyncHTTPClient` automatically upload local files or directories before calling the server API.
- Python HTTP clients can opt into shared temporary uploads through `ovcli.conf` (`upload.mode = "shared"`). The Rust `ov` CLI does not read that field; set `OPENVIKING_UPLOAD_MODE=shared` for `ov` instead.
- Raw HTTP calls don't get this convenience layer. When using `curl` or other HTTP clients, you need to first call `POST /api/v1/resources/temp_upload`, then pass the returned `temp_file_id` to the target API.
- `temp_upload` defaults to `upload_mode=local`. Use `upload_mode=shared` only when you explicitly want distributed shared temporary uploads.
- For raw HTTP imports of local directories, you need to first zip them into a `.zip` file and upload using the above method; the server does not accept direct host directory paths.
- `POST /api/v1/resources` can directly accept remote URLs, but does not accept host local paths like `./doc.md` or `/tmp/doc.md`.

Direct HTTP (curl) call example:

```bash
curl http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-key"
```

#### CLI Mode

The OpenViking CLI command is `ov` (installed with `npm install -g @openviking/cli`). It connects to an OpenViking server and provides shell commands for common operations. The CLI also reads connection information from `ovcli.conf` (shared with the HTTP client).

Basic usage:

```bash
ov [global options] <command> [arguments] [command options]
```

Global options (must be placed before the command name):

| Option | Description |
|--------|-------------|
| `--output`, `-o` | Output format: `table` (default), `json` |
| `--version` | Show CLI version |

Example:

```bash
ov -o json ls viking://resources/
```

## Lifecycle

### Client-Server Mode

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933")
client.initialize()

# ... use client ...

client.close()
```

The CLI is called directly via the command line, requiring the `ovcli.conf` file to be configured first, with no additional client initialization needed:

```
ov -o json ls viking://resources/
```

## Authentication

See the [Authentication Guide](../guides/04-authentication.md) for full details.

- **Authorization Bearer** header: `Authorization: Bearer your-key` (recommended)
- **X-API-Key** header: `X-API-Key: your-key`
- Authentication is skipped only in dev mode, which is selected automatically when `server.root_api_key` is unset and `auth_mode` is not set. Other modes (api_key, trusted, OIDC, LDAP) resolve identity according to their configuration.
- The `/health` and `/ready` endpoints never require authentication.

## Response Format

Regular JSON API responses use the following envelope. File downloads, SSE, Metrics, and WebDAV use the formats documented for those endpoints:

### Success Response

```json
{
  "status": "ok",
  "result": { ... }
}
```

The top-level `status` describes whether the HTTP API request succeeded. Some successful operations return domain-level status fields inside `result`, such as `"status": "success"`, `"status": "accepted"`, or task states. Those fields are not API transport errors.

### Error Response

```json
{
  "status": "error",
  "error": {
    "code": "NOT_FOUND",
    "message": "Resource not found: viking://resources/nonexistent/"
  }
}
```

HTTP errors always use the top-level error envelope. Synchronous processing failures, such as resource parsing or synchronous reindex failures, are returned as non-2xx responses with `status="error"` and an `error` object. Clients should not look for `result.status="error"` to detect request failure.

Request validation failures, including malformed JSON, missing required fields, and invalid parameter values, return HTTP `400` with `error.code="INVALID_ARGUMENT"`. The response never uses FastAPI's raw `{"detail": ...}` error format; when field-level validation information is available, it is exposed under `error.details.validation_errors`.

Python HTTP SDKs (`SyncHTTPClient` and `AsyncHTTPClient`) raise the corresponding `OpenVikingError` subclass for this envelope. For example, `PROCESSING_ERROR` is raised as `ProcessingError`.

## CLI Output Format

### Table Mode (Default)

List data is rendered as tables; non-list data falls back to formatted JSON:

```bash
ov ls viking://resources/
# name          size  mode  isDir  uri
# .abstract.md  100   420   False  viking://resources/.abstract.md
```

### JSON Mode (`--output json`)

By default, `-o json` uses compact output with an `{ok, result}` wrapper:

```bash
ov -o json ls viking://resources/
# {"ok":true,"result":[{"name":"...","size":100,...},...]}
```

Use `--compact=false` to return the unwrapped result as formatted JSON:

```bash
ov -o json --compact=false ls viking://resources/
```

The default output format can be set in `ovcli.conf`:

```json
{
  "url": "http://localhost:1933",
  "output": "json"
}
```

### Compact Mode (`--compact`, `-c`, enabled by default)

- When `--output=json`: Compact JSON format + `{ok, result}` wrapper, suitable for scripts
- When `--output=table`: Simplified representation for table output (e.g., removing empty columns)

JSON output - success:

```json
{"ok": true, "result": ...}
```

JSON output - error:

```json
{"ok": false, "error": {"code": "NOT_FOUND", "message": "Resource not found", "details": {}}}
```

### Special Cases

- In table mode, `read`, `abstract`, and `overview` print text directly. `mkdir`, `rm`, and `mv` print a confirmation message.
- In JSON mode, these commands use the JSON output format described above.

### Exit Codes

**Note**: Exit codes are return codes from the CLI (command line tool), not HTTP API status codes.

| Code | Meaning | Trigger |
|------|---------|---------|
| 0 | Success | Command completed successfully |
| 1 | Runtime error | Command execution failed, including API or connection errors |
| 2 | Arguments or configuration error | Invalid command-line arguments, configuration loading failed, missing required credentials, or `--sudo` used with an unsupported command |

The current Rust CLI reports connection failures with exit code `1`; it does not use a separate connection-error exit code `3`.

## Error Codes

| Code | HTTP Status | Description |
|------|-------------|-------------|
| `OK` | 200 | Success |
| `INVALID_ARGUMENT` | 400 | Invalid parameter |
| `INVALID_URI` | 400 | Invalid Viking URI format |
| `NOT_FOUND` | 404 | Resource not found |
| `ALREADY_EXISTS` | 409 | Resource already exists |
| `UNAUTHENTICATED` | 401 | Missing or invalid API key |
| `PERMISSION_DENIED` | 403 | Insufficient permissions |
| `RESOURCE_EXHAUSTED` | 429 | Rate limit exceeded |
| `FAILED_PRECONDITION` | 412 | Precondition failed |
| `CONFLICT` | 409 | Operation conflicts with an in-progress task or existing state |
| `DEADLINE_EXCEEDED` | 504 | Operation timed out |
| `UNAVAILABLE` | 503 | Service unavailable |
| `PROCESSING_ERROR` | 500 | Resource or semantic processing failed |
| `INTERNAL` | 500 | Internal server error |
| `UNIMPLEMENTED` | 501 | Feature not implemented |
| `EMBEDDING_FAILED` | 500 | Embedding generation failed |
| `VLM_FAILED` | 500 | VLM call failed |
| `SESSION_EXPIRED` | 410 | Session no longer exists |
| `NOT_INITIALIZED` | - | Service or component not initialized (need to call initialize() first) |

File/directory type misuse, copying or removing a directory without `recursive=true`, and a definitively nonexistent HTTP source hostname return `INVALID_ARGUMENT` (400). Path-lock contention, including encrypted writes, returns `CONFLICT` (409); corrupt lock tokens, lock I/O failures, and stored-data decryption failures return `INTERNAL` (500). An unavailable HTTP source or temporary network failure returns `UNAVAILABLE` (503), while a fetch timeout returns `DEADLINE_EXCEEDED` (504).

---

## API Endpoints

This catalog follows the routes actually mounted by the server. Each group heading links to its detailed reference. Detail pages show an HTTP, Python SDK, TypeScript SDK, Go SDK, or CLI tab only when that surface is genuinely available; a raw HTTP workaround is not presented as an SDK.

### [System Status](07-system.md)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Basic health check (no authentication) |
| GET | `/ready` | AGFS, VectorDB, API key manager, and embedding readiness (no authentication) |
| GET | `/api/v1/system/status` | System status |
| POST | `/api/v1/system/wait` | Wait for background processing |
| POST | `/api/v1/system/consistency` | Check filesystem and vector-index consistency |

### [Resources](02-resources.md) and [Filesystem](03-filesystem.md)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/resources/temp_upload` | Upload a temporary file for a later import |
| POST | `/api/v1/resources` | Add a resource from a URL or temporary upload |
| POST | `/api/v1/resources/cp` | Copy a shared resource within the resources subtree |
| POST | `/api/v1/resources/mv` | Move or rename a shared resource within the resources subtree |
| DELETE | `/api/v1/resources` | Delete a shared resource |
| GET | `/api/v1/fs/ls` | List a directory |
| GET | `/api/v1/fs/tree` | Get a directory tree |
| GET | `/api/v1/fs/stat` | Get resource status |
| GET | `/api/v1/fs/attrs` | Get logical extended attributes |
| POST | `/api/v1/fs/attrs/set_tags` | Set retrieval tags (compatibility alias) |
| POST | `/api/v1/fs/mkdir` | Create a directory |
| DELETE | `/api/v1/fs` | Delete a resource |
| POST | `/api/v1/fs/cp` | Copy a file or directory together with its vector records |
| POST | `/api/v1/fs/mv` | Move or rename a resource |

### [ACL](12-acl.md)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/acl` | Get direct, inherited, and effective ACLs |
| PUT | `/api/v1/acl` | Replace a resource's direct ACL |
| DELETE | `/api/v1/acl` | Clear a resource's direct ACL |
| POST | `/api/v1/acl/grant` | Set one principal's direct level |
| POST | `/api/v1/acl/revoke` | Remove one principal's direct grant |

### [Content](12-content.md)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/content/read` | Read full content (L2) |
| GET | `/api/v1/content/abstract` | Read an abstract (L0) |
| GET | `/api/v1/content/overview` | Read an overview (L1) |
| GET | `/api/v1/content/download` | Download original file bytes |
| POST | `/api/v1/content/write` | Write content and refresh semantic indexes |
| POST | `/api/v1/content/batch-write` | Write multiple files and refresh their indexes |
| POST | `/api/v1/content/set_tags` | Set retrieval tags |
| POST | `/api/v1/content/batch_set_tags` | Set retrieval tags for 1-50 URIs |
| POST | `/api/v1/content/ensure_directory_index` | Ensure indexes for one existing directory, seeding L0 only when both summaries are absent |
| POST | `/api/v1/content/reindex` | Rebuild semantic or vector indexes |

### [Skills](04-skills.md)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/skills` | List skills |
| POST | `/api/v1/skills` | Add a skill |
| POST | `/api/v1/skills/find` | Search skills |
| POST | `/api/v1/skills/validate` | Validate skill data |
| GET | `/api/v1/skills/{skill_name}` | Get a skill |
| GET | `/api/v1/skills/{skill_name}/audit` | Get skill ownership and change history |
| PUT | `/api/v1/skills/{skill_name}` | Update a skill |
| DELETE | `/api/v1/skills/{skill_name}` | Delete a skill |

### [MCP and Live Context](26-mcp-live-context.md)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/mcps/validate` | Validate an MCP server and discover tools without saving |
| POST | `/api/v1/mcps` | Register an MCP server and publish its tool catalog |
| GET | `/api/v1/mcps` | List registered MCP servers |
| GET | `/api/v1/mcps/{name}` | Read an MCP server and its current tool definitions |
| GET | `/api/v1/mcps/status` | Check whether an MCP server is reachable |
| POST | `/api/v1/mcps/{name}/sync` | Synchronize tools and report affected live context mounts |
| DELETE | `/api/v1/mcps/{name}` | Remove an MCP server and its tool catalog |
| POST | `/api/v1/mcps/find` | Search MCP tools semantically |
| POST | `/api/v1/mcps/invoke` | Invoke an MCP tool |
| POST | `/api/v1/mcps/mount` | Create or replace one MCP-backed live context node |
| POST | `/api/v1/mcps/batch-mount` | Create or replace live context nodes in a batch |
| DELETE | `/api/v1/mcps/mount` | Remove one mount and its node |
| POST | `/api/v1/mcps/batch-unmount` | Remove mounts and nodes in a batch |
| GET | `/api/v1/mcps/mounts` | List mounts for an MCP server or tool |

### [Sessions](05-sessions.md), [Memory](16-memory.md), and [Agent Evolution](19-agent-evolution.md)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/sessions` | Create a session |
| GET | `/api/v1/sessions` | List sessions |
| GET | `/api/v1/sessions/{session_id}` | Get a session |
| PATCH | `/api/v1/sessions/{session_id}/config` | Update mutable session configuration |
| GET | `/api/v1/sessions/{session_id}/tool-results` | List tool results |
| GET | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | Read a tool result |
| GET | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search` | Search within a tool result |
| GET | `/api/v1/sessions/{session_id}/context` | Get assembled context |
| GET | `/api/v1/sessions/{session_id}/archives/{archive_id}` | Get a session archive |
| POST | `/api/v1/sessions/history` | Search, read or overview the saved history (model-facing text) |
| DELETE | `/api/v1/sessions/{session_id}` | Delete a session |
| POST | `/api/v1/sessions/{session_id}/commit` | Archive a session and extract memory |
| POST | `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | Retry a failed or ownerless session archive |
| POST | `/api/v1/sessions/{session_id}/messages` | Add one message |
| POST | `/api/v1/sessions/{session_id}/messages/batch` | Add messages in a batch |
| POST | `/api/v1/search/recall` | Deprecated: thin preset over the search endpoint with `mode="context"` |
| POST | `/api/v1/rules/compile` | Compile user rules asynchronously |
| POST | `/api/v1/rules/search` | Retrieve complete rules applicable to a task |
| GET | `/api/v1/agent-evolution/experiences/trajectories` | List trajectories that consumed an Experience |
| GET | `/api/v1/agent-evolution/experiences/outcomes` | Aggregate outcomes of trajectories that consumed an Experience |

### [Rules (Beta)](26-rules.md)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/rules/compile` | Submit a background rule compilation task |
| POST | `/api/v1/rules/search` | Retrieve applicable active rules for task context |

### [Retrieval](06-retrieval.md)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/search/find` | Semantic search |
| POST | `/api/v1/search/search` | Context-aware search; `mode="context"` returns assembled, injection-ready context |
| POST | `/api/v1/search/grep` | Content pattern search |
| POST | `/api/v1/search/glob` | File pattern matching |

### [Watches](15-watches.md), [Snapshots](11-snapshot.md), and [OVPack](14-ovpack.md)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/watches` | List watches or query by `to_uri` |
| GET | `/api/v1/watches/{task_id}` | Get a watch by task ID |
| PATCH | `/api/v1/watches` | Update a watch by `to_uri` |
| PATCH | `/api/v1/watches/{task_id}` | Update a watch by task ID |
| DELETE | `/api/v1/watches` | Delete a watch by `to_uri` |
| DELETE | `/api/v1/watches/{task_id}` | Delete a watch by task ID |
| POST | `/api/v1/watches/trigger` | Trigger a watch by `to_uri` |
| POST | `/api/v1/watches/{task_id}/trigger` | Trigger a watch by task ID |
| POST | `/api/v1/snapshot/commit` | Create a snapshot |
| GET | `/api/v1/snapshot/log` | Read snapshot history |
| GET | `/api/v1/snapshot/versions` | List native snapshot history of a file |
| POST | `/api/v1/snapshot/restore` | Restore a historical snapshot |
| GET | `/api/v1/snapshot/show` | Inspect a snapshot or one of its files |
| GET | `/api/v1/snapshot/diff` | Compare snapshots |
| GET | `/api/v1/snapshot/diff-paths` | Page changed source files |
| GET | `/api/v1/snapshot/ignore` | Read snapshot ignore rules |
| PUT | `/api/v1/snapshot/ignore` | Replace snapshot ignore rules |
| DELETE | `/api/v1/snapshot/ignore` | Clear snapshot ignore rules |
| POST | `/api/v1/pack/export` | Export an `.ovpack` |
| POST | `/api/v1/pack/import` | Import an `.ovpack` |
| POST | `/api/v1/pack/backup` | Back up public scopes; `full=true` submits a ROOT backup of all accounts |
| POST | `/api/v1/pack/restore` | Restore a backup package; full mode uses the same manifest and part upload IDs |
| POST | `/api/v1/pack/backup-full` | Compatibility: submit a backup task for all accounts (ROOT only) |
| GET | `/api/v1/pack/download-full/{task_id}` | Compatibility: list files of a completed full backup (ROOT only) |
| GET | `/api/v1/pack/download-full/{task_id}/{position}` | Compatibility: download one full backup file (ROOT only) |
| POST | `/api/v1/pack/upload-full` | Compatibility: upload a full restore input file (ROOT only) |
| POST | `/api/v1/pack/restore-full` | Compatibility: submit a restore task using uploaded files (ROOT only) |
| GET | `/api/v1/pack/download/{task_id}` | Download a single `.ovpack`, or list files of a multipart or full backup |
| GET | `/api/v1/pack/download/{task_id}/manifest` | Download `manifest.json` or `full-dump.json` |
| GET | `/api/v1/pack/download/{task_id}/parts/{part_index}` | Download one part archive from a multi-part export or backup |

### [Background Tasks](17-tasks.md), [Runtime Observer](18-observer.md), and [Metrics](09-metrics.md)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/compile/create` | Create saved configuration and tag its output |
| POST | `/api/v1/compile` | Create an OV-owned Compile task |
| GET | `/api/v1/compile/capabilities` | Check Compile availability |
| GET | `/api/v1/compile/submissions/{key}` | Find a task by submission key |
| GET | `/api/v1/tasks/{task_id}` | Get a background task |
| POST | `/api/v1/tasks/{task_id}/cancel` | Cancel a background task |
| GET | `/api/v1/tasks` | List background tasks |
| GET | `/api/v1/observer/queue` | Queue status |
| GET | `/api/v1/observer/vikingdb` | VikingDB status |
| GET | `/api/v1/observer/models` | Model status |
| GET | `/api/v1/observer/lock` | Lock status |
| GET | `/api/v1/observer/retrieval` | Retrieval status |
| GET | `/api/v1/observer/filesystem` | Filesystem status |
| GET | `/api/v1/observer/system` | Aggregate runtime status |
| GET | `/metrics` | Prometheus metrics |

### [Administration](08-admin.md) and [Privacy Configuration](10-privacy.md)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/admin/metric-inventory` | Stream a ROOT-only metadata inventory for offline reporting |
| GET | `/api/v1/admin/configuration` | Get explicit Cluster runtime configuration |
| PATCH | `/api/v1/admin/configuration` | Update Cluster runtime configuration |
| POST | `/api/v1/admin/configuration/test-model` | Test a draft model or embedding connection without saving it |
| POST | `/api/v1/admin/restart` | Request a graceful restart of a supported server process (ROOT only) |
| GET | `/api/v1/admin/accounts/{account_id}/configuration` | Get Account settings and the effective Agent Evolution switch |
| PATCH | `/api/v1/admin/accounts/{account_id}/configuration` | Update Account runtime configuration |
| GET | `/api/v1/admin/agent-evolution` | Get Agent Evolution status (deprecated) |
| PUT | `/api/v1/admin/agent-evolution` | Update Agent Evolution status (deprecated) |
| GET | `/api/v1/admin/accounts/{account_id}/settings` | Get legacy account settings (deprecated) |
| PATCH | `/api/v1/admin/accounts/{account_id}/settings` | Update legacy account settings (deprecated) |
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates` | List editable memory templates, defaults and effective values |
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | Read one memory template |
| PUT | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | Complete and publish one memory template |
| DELETE | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | Remove a memory template override and restore deployment defaults |
| POST | `/api/v1/admin/accounts` | Create an account and its first administrator |
| GET | `/api/v1/admin/accounts` | List accounts |
| POST | `/api/v1/admin/migrate` | Reserved migration endpoint; ROOT-only, currently returns 400 INVALID_ARGUMENT |
| GET | `/api/v1/admin/accounts/{account_id}` | Get credential-free metadata for one account |
| DELETE | `/api/v1/admin/accounts/{account_id}` | Delete an account |
| POST | `/api/v1/admin/accounts/{account_id}/users` | Register a user |
| GET | `/api/v1/admin/accounts/{account_id}/users` | List users |
| GET | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | Get one user's credential-free membership info (user_id, role) |
| GET | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | Get User add locations, memory policy, and TTL |
| PATCH | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | Update User add locations, memory policy, and TTL |
| GET | `/api/v1/user-settings/add-locations` | Get current-user add locations (deprecated) |
| PATCH | `/api/v1/user-settings/add-locations` | Update current-user add locations (deprecated) |
| DELETE | `/api/v1/user-settings/add-locations` | Clear current-user add-location overrides (deprecated) |
| DELETE | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | Remove a user |
| GET | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | Get membership in the account frozen file list; required query `path` |
| PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | Freeze or unfreeze a USER file |
| PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/role` | Change a user's role between USER and ADMIN |
| POST | `/api/v1/admin/accounts/{account_id}/users/{user_id}/key` | Regenerate a user key |
| POST | `/api/v1/admin/accounts/{account_id}/groups` | Create a group |
| GET | `/api/v1/admin/accounts/{account_id}/groups` | List groups |
| DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | Delete a group |
| GET | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | List group members |
| PUT | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | Add group members |
| DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | Remove group members |
| GET | `/api/v1/privacy-configs` | List privacy configuration categories |
| GET | `/api/v1/privacy-configs/tree` | List current targets and field metadata as a tree without values |
| POST | `/api/v1/privacy-configs/scan` | Scan or repair registered values in content |
| POST | `/api/v1/privacy-configs/seal` | Replace registered values in texts with references, optionally enrolling new tokens |
| GET | `/api/v1/privacy-configs/{category}` | List category targets |
| GET | `/api/v1/privacy-configs/{category}/{target_key}` | Get the active configuration |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/fields` | List safe active-field metadata without values |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/field` | Get a field reference or explicitly reveal its value |
| POST | `/api/v1/privacy-configs/resolve` | Explicitly reveal a field by reference or URI |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions` | List configuration versions |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | Get one version |
| POST | `/api/v1/privacy-configs/{category}/{target_key}` | Write and activate a new version |
| PATCH | `/api/v1/privacy-configs/{category}/{target_key}` | Atomically merge fields; create if missing |
| POST | `/api/v1/privacy-configs/{category}/{target_key}/activate` | Activate a version |
| DELETE | `/api/v1/privacy-configs/{category}/{target_key}` | Delete a target and every version |
| DELETE | `/api/v1/privacy-configs/{category}/{target_key}/field` | Remove the active field |
| DELETE | `/api/v1/privacy-configs/selector` | Delete a target or field by URI/reference |

### [OpenViking Gateway Management](25-gateway.md)

When the gateway runs inside the server, use the server's port; when it runs standalone, use the gateway's own port. The OpenViking API key decides which account the caller can reach. If the deployer set a gateway management key, changing upstreams and context profiles also requires it. Every user can issue gateway keys for themselves. The access matrix and error reasons are in the [Gateway Management API](25-gateway.md).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/gateway/admin/access` | Read the caller's permissions and deployment warnings |
| GET | `/gateway/admin/guides` | Read the gateway address clients use |
| GET | `/gateway/admin/tools` | List the OpenViking tools available to the caller |
| GET | `/gateway/admin/upstreams/{identifier}` | Read one upstream |
| GET | `/gateway/admin/policies/{identifier}` | Read one context profile |
| GET | `/gateway/admin/keys/{identifier}` | Read one gateway key (without the secret) |
| GET | `/gateway/admin/overview` | Read the usage overview within the caller's scope |
| GET | `/gateway/admin/logs` | Read the request logs the caller can see |
| GET | `/gateway/admin/upstreams` | List the account's upstreams |
| PUT / DELETE | `/gateway/admin/upstreams/{identifier}` | Create/replace or delete an upstream |
| POST | `/gateway/admin/upstreams/{identifier}/test` | Test an upstream connection or model |
| POST | `/gateway/admin/upstreams/{identifier}/models` | Fetch model IDs using saved upstream settings |
| POST | `/gateway/admin/upstreams/import-vlm` | Import the server's VLM settings as upstreams (embedded only) |
| GET | `/gateway/admin/policies` | List the account's context profiles |
| PUT / DELETE | `/gateway/admin/policies/{identifier}` | Create/replace or delete a context profile |
| GET / POST | `/gateway/admin/keys` | List the gateway keys the caller can see, or issue a new one |
| DELETE | `/gateway/admin/keys/{identifier}` | Revoke a gateway key |
| POST | `/gateway/admin/keys/{identifier}/capture/reset` | Start saving a conversation again |
| DELETE | `/gateway/admin/users/{user_id}/data` | Admin or root: delete a user's gateway data |
| DELETE | `/gateway/admin/account/data` | Root: delete an account's gateway data |

### [OpenViking Assets](22-openviking-assets.md), [WebDAV](20-webdav.md), [Agent Runtime API](23-agent-runtime.md), and [VikingBot API](24-vikingbot.md)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/openviking-assets/resolve` | Parse and validate a Catalog and Manifest, returning a normalized asset plan |
| POST | `/api/v1/openviking-assets/preflight` | Read-only access check for a Git repository and ref |
| OPTIONS | `/webdav/resources`, `/webdav/resources/{resource_path}` | Query WebDAV capabilities |
| PROPFIND | `/webdav/resources`, `/webdav/resources/{resource_path}` | Query resource properties |
| GET / HEAD | `/webdav/resources`, `/webdav/resources/{resource_path}` | Read a file or directory |
| PUT | `/webdav/resources`, `/webdav/resources/{resource_path}` | Write a UTF-8 text file |
| DELETE | `/webdav/resources`, `/webdav/resources/{resource_path}` | Delete a file or directory |
| MKCOL | `/webdav/resources`, `/webdav/resources/{resource_path}` | Create a directory |
| MOVE | `/webdav/resources`, `/webdav/resources/{resource_path}` | Move or rename a resource |
| POST | `/api/v1/compile/create` | Create saved configuration and tag its output |
| POST | `/api/v1/compile` | Create an asynchronous Compile task |
| GET | `/api/v1/compile/config` | Read configuration by compile_name |
| POST | `/api/v1/compile/config/update` | Update configuration by compile_name |
| GET | `/api/v1/compile/configs` | List visible configurations |
| GET | `/api/v1/compile/runs` | List runs by compile_name |
| GET | `/api/v1/compile/runs/{task_id}` | Read a run by compile_name and task_id |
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
| POST | `/bot/v1/compile` | Retired; returns migration guidance for the new endpoint |
| GET | `/bot/v1/compile/{task_id}` | Retired; returns Task API migration guidance |
| POST | `/bot/v1/compile/{task_id}/cancel` | Retired; returns Task cancellation API migration guidance |

---

## Find an API by Task

Choose a reference page by operation type:

| Group | What to look for |
|-------|------------------|
| Core Data | Resources, content, filesystem, skills, sessions, and memory |
| Retrieval | Semantic retrieval and code retrieval |
| Data Lifecycle | Watches, snapshots, and OVPack |
| Operations & Observability | System, tasks, Observer, and Metrics |
| Identity & Governance | Administration, ACL, and privacy configuration |
| Protocols & Extensions | MCP and live context, OpenViking Assets, WebDAV, Agent Runtime API, and VikingBot API |
