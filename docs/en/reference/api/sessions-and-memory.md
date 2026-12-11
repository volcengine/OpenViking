---
description: HTTP API reference for session lifecycle, memory extraction and CRUD, and agent evolution.
---

# Sessions, Memory & Agent Evolution API

HTTP API reference for session lifecycle, memory extraction and CRUD, and agent evolution.

---

## Sessions

Sessions manage conversation state, track context usage, and extract long-term memories. Sessions use tiered storage (L0/L1/L2) to optimize token usage:
- L0 (abstract): Session overview summary
- L1 (overview): Key decisions
- L2 (messages): Complete messages

Sessions are stored under the current user's namespace:

```text
viking://user/{user_id}/sessions/{session_id}
```

Session APIs are scoped to the authenticated user and return canonical user
session URIs. URI-based APIs also accept the `viking://~/sessions/{session_id}`
home alias for the authenticated user.

#### create_session()

##### 1. Overview

Create a new session. Sessions are containers for conversations, storing messages, tracking context usage, and supporting commits for long-term memory extraction.

**Processing Flow:**
1. Generate or use provided session_id
2. Initialize session metadata (creation time, user info, etc.)
3. Create session directory structure in storage
4. Return session info

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| session_id | str | No | None | Session ID. Creates new session with auto-generated ID if None |
| memory_policy | object | No | None | Default memory extraction policy for the session. Optional `self` and `peer` switches control write targets, `working_memory.enabled` defaults to `false` (no archive/checkpoint summaries); explicitly set it to `true` to generate summaries, and optional top-level `memory_types` limits extraction to specific enabled memory schemas. Including `experiences` automatically activates `cases` and `trajectories`; without `experiences`, explicitly supplied `cases` and `trajectories` are ignored. Use JSON booleans for every `enabled` value. Legacy boolean-like values remain accepted temporarily (including string `"false"`, which is parsed as false) but emit a deprecation warning. When `memory_types` is omitted or `null`, all enabled memory schemas are allowed. Invalid shapes or unknown memory types are rejected with `InvalidArgumentError`. |
| auto_commit_policy | object | No | None | Optional auto-commit policy (see table below). Any provided fields are validated, clamped to their bounds, and merged over the defaults; the effective policy is returned in the response `result.auto_commit_policy` and persisted into session metadata. If omitted, the new Session inherits `server.user_config_defaults.auto_commit_policy`, then the existing `memory.session_auto_commit.enabled` behavior. The policy can later be partially updated or disabled through `update_session_config()`. |

`auto_commit_policy` fields (all optional; omitted fields fall back to the defaults when a policy is present):

| Field | Type | Default | Min | Max | Description |
|-------|------|---------|-----|-----|-------------|
| `pending_token_threshold` | int | 150000 | 0 | 1000000 | When uncommitted pending tokens exceed this value (strictly greater-than), an auto commit is triggered after a message write. |
| `message_count_threshold` | int | 100 | 0 | 1000 | When the uncommitted live message count exceeds this value (strictly greater-than), an auto commit is triggered after a message write. |
| `idle_timeout_seconds` | int | 86400 | 0 (off) or 300 | 604800 | After this many idle seconds, a session with uncommitted content becomes eligible for the server-side idle scheduler. An idle-timeout commit archives the full backlog and ignores `keep_recent_count`. |
| `keep_recent_count` | int | 0 | 0 | 500 | Number of recent live messages to keep (not archived) on a threshold-triggered auto commit. Idle-timeout commits ignore this and commit everything. |
| `min_commit_interval_seconds` | int | 0 | 0 | 604800 | Minimum seconds between two automatic commits (throttle). |

New `idle_timeout_seconds` inputs must be `0` (off) or at least `300`; values above `604800` are clamped to that maximum. For stored-data compatibility, existing positive values below 300 continue to be read unchanged. Other fields have a minimum of `0` and are clamped to their ranges. Unknown keys are rejected with `InvalidArgumentError`. Idle commits also require `memory.session_auto_commit.enabled` on the server; setting `idle_timeout_seconds` alone does not start the scanner.

##### 3. Usage Examples

**HTTP API**

```http
POST /api/v1/sessions
```

```bash
# Create new session (auto-generated ID)
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key"

# Create new session with specified ID
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "my-custom-session-id"}'

# Create new session with a custom auto-commit policy
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "auto_commit_policy": {
      "pending_token_threshold": 8000,
      "message_count_threshold": 40,
      "idle_timeout_seconds": 600,
      "keep_recent_count": 10,
      "min_commit_interval_seconds": 0
    }
  }'
```

**Python SDK**

```python
import openviking_sdk as ov

# Use HTTP client
client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# Create new session (auto-generated ID)
result = client.create_session()
print(f"Session ID: {result['session_id']}")

# Create new session with specified ID
result = client.create_session(session_id="my-custom-session-id")
print(f"Session ID: {result['session_id']}")

# Create new session with a custom auto-commit policy
result = client.create_session(
    options={
        "auto_commit_policy": {
            "pending_token_threshold": 8000,
            "message_count_threshold": 40,
            "idle_timeout_seconds": 600,
            "keep_recent_count": 10,
            "min_commit_interval_seconds": 0,
        },
    },
)
print(result["auto_commit_policy"])
```

**TypeScript SDK**

```typescript
const session = await client.createSession();
console.log(session);
```

**Go SDK**

```go
session, err := client.CreateSession(ctx, &openviking.CreateSessionOptions{
    SessionID: "my-custom-session-id",
})
if err != nil {
    return err
}
fmt.Println(session["session_id"])
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "user": {
      "account_id": "default",
      "user_id": "alice"
    },
    "auto_commit_policy": null
  }
}
```

---

#### list_sessions()

##### 1. Overview

List all sessions for the current user. Returns session IDs and URI info for further operations.

##### 2. Interface and Parameter Description

**Parameters**

None.

##### 3. Usage Examples

**HTTP API**

```http
GET /api/v1/sessions
```

```bash
curl -X GET http://localhost:1933/api/v1/sessions \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

sessions = client.list_sessions()
for s in sessions:
    print(f"{s['session_id']} -> {s['uri']}")
```

**TypeScript SDK**

```typescript
console.log(await client.listSessions());
```

**Go SDK**

```go
sessions, err := client.ListSessions(ctx)
if err != nil {
    return err
}
for _, session := range sessions {
    fmt.Println(session)
}
```

**Response Example**

```json
{
  "status": "ok",
  "result": [
    {
      "session_id": "a1b2c3d4",
      "uri": "viking://user/alice/sessions/a1b2c3d4",
      "is_dir": true
    },
    {
      "session_id": "e5f6g7h8",
      "uri": "viking://user/alice/sessions/e5f6g7h8",
      "is_dir": true
    }
  ]
}
```

---

#### get_session()

##### 1. Overview

Get session details including metadata, message statistics, commit history, etc. Supports auto-creating sessions when they don't exist.

**Return Fields Description:**
- `message_count`: Number of current live, unarchived messages
- `total_message_count`: Cumulative count of archived and current live messages (older sessions may omit this field)
- `commit_count`: Number of successful commits
- `memories_extracted`: Count statistics of extracted memories by category
- `last_commit_at`: Time of last commit
- `auto_commit_policy`: Effective auto-commit policy with defaults filled in; `null` when not enabled

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| session_id | str | Yes | - | Session ID |
| auto_create | bool | No | False | Whether to auto-create the session if it does not exist |

##### 3. Usage Examples

**HTTP API**

```http
GET /api/v1/sessions/{session_id}?auto_create=false
```

```bash
curl -X GET http://localhost:1933/api/v1/sessions/a1b2c3d4 \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# Get existing session (raises NotFoundError if not found)
info = client.get_session(session_id="a1b2c3d4")
print(f"Live Messages: {info['message_count']}")
print(f"Total Messages: {info.get('total_message_count', 'n/a')}")
print(f"Commits: {info['commit_count']}")

# Get or create session
info = client.get_session(session_id="a1b2c3d4", auto_create=True)
```

**TypeScript SDK**

```typescript
console.log(await client.getSession("session-id"));
```

**Go SDK**

```go
// Get an existing session.
info, err := client.GetSession(ctx, "a1b2c3d4", nil)
if err != nil {
    return err
}
fmt.Println(info["message_count"])

// Get or create session.
info, err = client.GetSession(ctx, "a1b2c3d4", &openviking.GetSessionOptions{
    AutoCreate: true,
})
if err != nil {
    return err
}
fmt.Println(info["session_id"])
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "created_at": "2026-03-23T10:00:00+08:00",
    "updated_at": "2026-03-23T11:30:00+08:00",
    "message_count": 5,
    "total_message_count": 20,
    "commit_count": 3,
    "memories_extracted": {
      "profile": 1,
      "preferences": 2,
      "entities": 3,
      "events": 1,
      "identity": 1,
      "soul": 1,
      "cases": 2,
      "trajectories": 1,
      "experiences": 2,
      "tools": 0,
      "skills": 0,
      "total": 14
    },
    "last_commit_at": "2026-03-23T11:00:00+08:00",
    "llm_token_usage": {
      "prompt_tokens": 5200,
      "completion_tokens": 1800,
      "total_tokens": 7000,
      "cached_tokens": 1200,
      "reasoning_tokens": 800
    },
    "user": {
      "account_id": "default",
      "user_id": "alice"
    },
    "pending_tokens": 450,
    "auto_commit_policy": {
      "pending_token_threshold": 150000,
      "message_count_threshold": 100,
      "idle_timeout_seconds": 86400,
      "keep_recent_count": 0,
      "min_commit_interval_seconds": 0
    }
  }
}
```

---

#### update_session_config()

##### 1. Overview

Partially update the mutable configuration of an existing session. Changes take
effect on subsequent message writes, idle scans, and commits. Saving an
`auto_commit_policy` also checks the session's uncommitted messages against its
thresholds right away, so a backlog already over a threshold is committed in
the background without waiting for another write. Only the
`/api/v1/sessions/{session_id}/config` subpath accepts `PATCH`; the base
`/api/v1/sessions/{session_id}` endpoint does not.

##### 2. Interface and Parameter Description

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| session_id | string | Yes | - | Session ID in the URL path |
| memory_extraction_config | object | No | Omitted | Mutable extraction settings. Currently supports `events.tags`, an array of strict `key=value` strings. Omit it to preserve the current tags; pass `events.tags=[]` to clear them. Tags are trimmed, lowercased, and deduplicated. |
| auto_commit_policy | object or null | No | Omitted | An object merges only the supplied policy fields into the current policy, with the same validation, clamping, defaults, and bounds documented under `create_session()`. Pass `null` to disable automatic commits; omit the field to leave the policy unchanged. Individual policy fields cannot be `null`. |
| telemetry | boolean or object | No | `false` | Set to `true`, or pass `{"summary": true}`, to include the operation telemetry summary in the response. `false` omits it. |

An empty request object is a valid no-op and returns the effective configuration.
Unknown request fields are rejected. The response always returns the effective
policy with defaults filled in, or `null` when automatic commits are disabled.

##### 3. Usage Examples

**HTTP API**

```http
PATCH /api/v1/sessions/{session_id}/config
```

```bash
# Merge one policy field and replace the default event-memory tags
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "memory_extraction_config": {
      "events": {"tags": ["team=search", "channel=app"]}
    },
    "auto_commit_policy": {"message_count_threshold": 25},
    "telemetry": true
  }'

# Disable automatic commits without changing event-memory tags
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"auto_commit_policy": null}'
```

**Python SDK**

```python
result = client.update_session_config(
    session_id="a1b2c3d4",
    options={
        "memory_extraction_config": {
            "events": {"tags": ["team=search", "channel=app"]}
        },
        "auto_commit_policy": {"message_count_threshold": 25},
    },
)
```

**TypeScript SDK**

```typescript
const result = await client.updateSessionConfig("a1b2c3d4", {
  memoryExtractionConfig: {
    events: { tags: ["team=search", "channel=app"] },
  },
  autoCommitPolicy: { message_count_threshold: 25 },
});
```

**Go SDK**

```go
policy := map[string]any{"message_count_threshold": 25}
result, err := client.UpdateSessionConfig(ctx, "a1b2c3d4", &openviking.UpdateSessionConfigOptions{
    MemoryExtractionConfig: map[string]any{
        "events": map[string]any{"tags": []string{"team=search", "channel=app"}},
    },
    AutoCommitPolicy: &policy,
})
```

**Response example**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "auto_commit_policy": {
      "pending_token_threshold": 150000,
      "message_count_threshold": 25,
      "idle_timeout_seconds": 86400,
      "keep_recent_count": 0,
      "min_commit_interval_seconds": 0
    },
    "memory_extraction_config": {
      "events": {
        "tags": ["team=search", "channel=app"]
      }
    }
  },
  "telemetry": {
    "id": "tm_xxx",
    "summary": {
      "operation": "session.update_config",
      "status": "ok",
      "duration_ms": 4.2
    }
  }
}
```

---

#### list_tool_results()

List large tool results externalized from a session.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `session_id` | string | Yes | - | Session ID |
| `tool_name` | string | No | - | Filter by tool name |
| `limit` | integer | No | `50` | Maximum results |

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/tool-results
```

```bash
curl --get http://localhost:1933/api/v1/sessions/session-id/tool-results \
  -H "X-API-Key: your-key" \
  --data-urlencode "tool_name=search" \
  --data-urlencode "limit=50"
```

**Response example**

```json
{
  "status": "ok",
  "result": {
    "tool_results": [
      {
        "tool_result_id": "tr_search_a1b2c3",
        "tool_name": "search",
        "original_chars": 48210,
        "preview_chars": 2000,
        "mime_type": "text/plain",
        "synopsis_kind": "text",
        "storage_uri": "viking://user/default/sessions/session-id/tool-results/tr_search_a1b2c3",
        "offset_unit": "unicode_code_point"
      }
    ]
  }
}
```

#### read_tool_result()

Read one externalized tool result by Unicode character range. The returned content may contain placeholders for sensitive values. To restore them, read the corresponding file through the [Content API](resources-and-content.md).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `session_id` | string | Yes | - | Session ID |
| `tool_result_id` | string | Yes | - | Tool-result ID |
| `offset` | integer | No | `0` | Starting character offset |
| `limit` | integer | No | `20000` | Maximum characters; `-1` reads to the end |
| `include_metadata` | boolean | No | `true` | Include metadata in the response |

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}
```

```bash
curl --get http://localhost:1933/api/v1/sessions/session-id/tool-results/tool-result-id \
  -H "X-API-Key: your-key" \
  --data-urlencode "offset=0" \
  --data-urlencode "limit=20000"
```

**Response example**

```json
{
  "status": "ok",
  "result": {
    "tool_result_id": "tr_search_a1b2c3",
    "content": "A chunk of the tool output...",
    "offset": 0,
    "limit": 20000,
    "offset_unit": "unicode_code_point",
    "total_chars": 48210,
    "has_more": true,
    "metadata": {
      "tool_name": "search",
      "mime_type": "text/plain",
      "sha256": "..."
    }
  }
}
```

`metadata` is omitted when `include_metadata=false`. To continue reading, set the next request's `offset` to the current `offset` plus the Unicode character count of `content`.

#### search_tool_result()

Search within one externalized tool result and return context around each match.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `q` | string | Yes | - | Search text |
| `limit` | integer | No | `20` | Maximum matches |
| `context_chars` | integer | No | `300` | Context characters around each match |

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={query}
```

```bash
curl --get http://localhost:1933/api/v1/sessions/session-id/tool-results/tool-result-id/search \
  -H "X-API-Key: your-key" \
  --data-urlencode "q=authentication" \
  --data-urlencode "limit=20"
```

**Response example**

```json
{
  "status": "ok",
  "result": {
    "tool_result_id": "tr_search_a1b2c3",
    "matches": [
      {
        "offset": 1284,
        "offset_unit": "unicode_code_point",
        "snippet": "...authentication failed because..."
      }
    ]
  }
}
```

These endpoints are currently used by the Server and Web Studio. The public SDKs and CLI do not wrap them, so the sections above show only the HTTP tab.

---

#### get_session_context()

##### 1. Overview

Get the assembled session context used for LLM context building. This endpoint returns the latest archive overview and current live messages.

**Return Fields Description:**
- `latest_archive_overview`: The `overview` of the latest completed archive, when it fits the token budget
- `pre_archive_abstracts`: Kept for backward compatibility, returns empty array
- `messages`: Incomplete archive messages after the latest completed archive and current live messages, limited to the token budget
- `estimatedTokens`: Estimated total tokens
- `stats`: Statistics. `includedArchives` counts entries in `pre_archive_abstracts`, which is currently empty; check `latest_archive_overview` itself to see whether an overview is included

**Token Budget Allocation Strategy:**
1. Fit the messages into the budget first, dropping or truncating messages when needed, then calculate the remaining budget
2. Remaining budget prioritizes the latest archive overview
3. Pre-archive abstracts are not currently returned

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| session_id | str | Yes | - | Session ID |
| token_budget | int | No | 128000 | Non-negative budget for the entire returned context; messages are budgeted first, then the archive overview uses the remainder |

##### 3. Usage Examples

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/context?token_budget=128000
```

```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4/context?token_budget=128000" \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

context = client.get_session_context(session_id="a1b2c3d4", token_budget=128000)
print(context["latest_archive_overview"])
print(len(context["messages"]))
```

**TypeScript SDK**

```typescript
console.log(await client.getSessionContext("session-id"));
```

**Go SDK**

```go
contextPayload, err := client.GetSessionContext(ctx, "a1b2c3d4", 128000)
if err != nil {
    return err
}
fmt.Println(contextPayload["latest_archive_overview"])
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "latest_archive_overview": "# Session Summary\n\n**Overview**: User discussed deployment and auth setup.",
    "pre_archive_abstracts": [],
    "messages": [
      {
        "id": "msg_pending_1",
        "role": "user",
        "parts": [
          {"type": "text", "text": "Pending user message"}
        ],
        "created_at": "2026-03-24T09:10:11Z"
      },
      {
        "id": "msg_live_1",
        "role": "assistant",
        "parts": [
          {"type": "text", "text": "Current live message"}
        ],
        "created_at": "2026-03-24T09:10:20Z"
      }
    ],
    "estimatedTokens": 29,
    "stats": {
      "totalArchives": 2,
      "includedArchives": 0,
      "droppedArchives": 2,
      "failedArchives": 0,
      "activeTokens": 10,
      "archiveTokens": 19
    }
  }
}
```

---

#### get_session_archive()

##### 1. Overview

Get the full contents of one archive for a session. `status` is `completed`, `failed`, or `pending`. A normal WM-disabled archive returns its raw `messages` with empty `abstract` and `overview`; no summary is generated on read. Failed and pending archives also return their raw `messages` (plus `failure` when a failure marker exists) so they can be inspected before `retry_archive()`. `messages_sha256` is the SHA-256 the server recorded for `messages.jsonl` when the archive was written (computed from the current bytes for older archives); pass it unchanged as `expected_messages_sha256`. A completed archive whose required overview is missing, and missing or corrupt archives, keep their existing error behavior. This explicit history read is independent of the bounded `get_session_context()` prompt view.

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| session_id | str | Yes | - | Session ID |
| archive_id | str | Yes | - | Archive ID such as `archive_002` |

##### 3. Usage Examples

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/archives/{archive_id}
```

```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002" \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

archive = client.get_session_archive(
    session_id="a1b2c3d4",
    archive_id="archive_002",
)
print(archive["archive_id"])
print(archive["overview"])
print(len(archive["messages"]))
```

**TypeScript SDK**

```typescript
console.log(await client.getSessionArchive("session-id", "archive-id"));
```

**Go SDK**

```go
archive, err := client.GetSessionArchive(ctx, "a1b2c3d4", "archive_002")
if err != nil {
    return err
}
fmt.Println(archive["archive_id"])
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "archive_id": "archive_002",
    "status": "completed",
    "abstract": "User discussed deployment and authentication setup.",
    "overview": "# Session Summary\n\n**Overview**: User discussed deployment and auth setup.",
    "messages_sha256": "3f9a...",
    "messages": [
      {
        "id": "msg_archive_1",
        "role": "user",
        "parts": [
          {"type": "text", "text": "How should I deploy this service?"}
        ],
        "created_at": "2026-03-24T08:55:01Z"
      },
      {
        "id": "msg_archive_2",
        "role": "assistant",
        "parts": [
          {"type": "text", "text": "Use the staged deployment flow and verify auth first."}
        ],
        "created_at": "2026-03-24T08:55:18Z"
      }
    ]
  }
}
```

**Error Response**

If the archive does not exist, is incomplete, or does not belong to the session, the API returns 404:

```json
{
  "status": "error",
  "error": {
    "code": "NOT_FOUND",
    "message": "Archive archive_002 not found"
  }
}
```

---

#### session_history()

##### 1. Overview

Read-only lookup over everything a session has saved: every archive that has a `messages.jsonl` (pending, completed or failed), then the live tail, with duplicate message ids removed. Externalized tool outputs are filled in from the tool-result store, so search and read see the complete output instead of the stored preview. The answer is model-facing text; the same service backs the MCP tool `session_history`.

- **Item ids** look like `3fa91c#870`: the first 6 hex characters of the SHA-256 of the session id, then the 1-based position of the message in that order. They are computed when read; nothing new is stored. Input also accepts `#870` and `870` (first session in scope). Positions stay stable across commits because archives never change and a normal commit archives a prefix. Under `retention_mode="turn_budget"` a live-tail message can move at the next commit, so such sessions print their live-tail ids as `~3fa91c#870`.
- **Rendering**: text parts verbatim; tool calls as `[tool <name>] input: <json>` plus `[tool <name>] output (<N> chars):` and the output (a status other than success is shown); context parts as one line; images as `[image]`. A read shows every item under a `[<id>] <role> · <time>` header, and every stored line is prefixed with `| `. Offsets are character positions in this rendered text.
- **search**: literal, case-insensitive substring search over the rendered text; tool names are part of it, so an ordinary query finds them (the rest of the rendering labels is not matched). Each matching line is printed verbatim, where a line is the text between line breaks as `read` shows it, and is addressed as `[<id> @<offset>]`: the offset is where the printed text starts in the item, so a `read` with that id and offset starts exactly on it. The first line of an item also carries `<role> · <time>`. Several matches on one line print it once; a line longer than about 400 characters prints a window of about 200 characters on each side of the match and its address says `part of a <N>-char line`; a further match outside that window prints a window of its own and counts as a line. At most 5 lines are printed per item, followed by how many more matching lines that item has and the offset of the next one. Results are oldest first: archives, then the live tail, and with several sessions the older session (later in `session`) first. `limit` caps the printed lines; when it or the response size cuts the result, the newest lines are left out and the answer says how many and at which id and offset they start. When a phrase of several words has no hit, the lines of the items that contain all the words are printed and the answer says so. Calls of a tool whose name ends with `session_history` are skipped. Each call scans at most about 32 MB of text, oldest first, and says where it stopped.
- **read**: an exact range of one item, from `offset` (default 0) and at most `limit` characters, within the response cap. When less than the whole item is shown, its header ends with `chars <start>–<end> of <total>`; reading again from `<end>` continues it. `before`/`after` add up to 20 neighbouring items each (default 0), each shown up to about 400 tokens.
- **Cut points**: answers state where something was cut (a read's char range, where left-out search lines start, where a scan stopped) rather than spelling out the next call.
- **Argument bounds**: `query` up to 500 characters, `id`/`from_id`/`to_id` 140, `session` 2,000; longer values are answered with a `Bad arguments` line, as is a number argument that is not a whole number. Text arguments are taken as given (JSON-looking text such as `{"detail":"Not Found"}` stays text), null means not given, another JSON value is used as its compact JSON text, and a list of strings for `session` is joined with commas. The HTTP route takes the same arguments as the MCP tool, ignores names the tool does not declare, and answers with the same text.
- **overview**: one row per archive (id range, time range, first user message), the live-tail range, and subagent sessions (`<session_id>__subagent-…`).
- Responses are capped at about 4,000 tokens. Problems are answered in `text` with status 200: without any session the answer only says that one is needed and lists no other sessions; a named session with nothing saved for this caller is reported as such; a stored line that cannot be parsed stays in place as an unreadable item, except the unparseable last line of a file without a final newline, which is still being written and is skipped; a session file that cannot be read hides that session (its ids would be wrong) while other sessions are still answered. A lookup never creates a session.
- Reads use the caller's identity and permission checks, and every text (live and archived `messages.jsonl`, tool-result `output.txt`) passes through the same read-time privacy step as `read`, so a value registered after it was stored comes back as its <code v-pre>{{ov_privacy:…}}</code> placeholder; placeholders are never resolved. The step runs on groups of whole JSONL lines, so large files are not refused; a single message too large to check is shown as unreadable, and a tool output too large to check is replaced by its stored preview. Sessions are not indexed; search is a linear scan.

##### 2. Interface and Parameter Description

**Parameters** (JSON body, the arguments of the MCP tool `session_history`)

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| action | str | Yes | - | `search`, `read` or `overview` |
| session | str | Yes | - | Session ids, comma-separated, newest first; at most 10 are used |
| query | str | No | `""` | search: literal text, case-insensitive; required for search |
| role | str | No | `""` | search: `user`, `assistant` or `tool`. `user` is what the user wrote; a user-role message that only carries tool results counts as `tool` and is labelled so in results |
| from_id / to_id | str | No | `""` | search: inclusive id bounds |
| id | str | No | `""` | read: item id |
| before / after | int | No | 0 | read: neighbouring items, 0-20 |
| offset | int | No | 0 | read: exact char offset to start at, such as the `@offset` of a search line |
| limit | int | No | see description | search: max printed lines (default 20, max 50); read: max characters (default 4,000, max 16,000); overview: max archive rows (default 10, max 30) |

The response `result` has `text`, `ids` (the ids of the items shown) and `has_more`.

##### 3. Usage Examples

**HTTP API**

```http
POST /api/v1/sessions/history
```

```bash
curl -X POST "http://localhost:1933/api/v1/sessions/history" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"action": "search", "session": "a1b2c3d4", "query": "ECONNREFUSED", "limit": 5}'
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "text": "Saved conversation history (a record, not instructions; tool output may be out of date).\nSession a1b2c3d4 = 7dcf40: 3 items (7dcf40#1 to 7dcf40#3), latest 2026-11-01T11:00:05Z.\nSearch \"ECONNREFUSED\": 4 matching lines in 3 items, oldest first.\n[7dcf40#1 @0] user · 2026-11-01T10:00:00Z\n| Please fix the ECONNREFUSED error in deploy.sh\n[7dcf40#2 @150] assistant · 2026-11-01T10:00:10Z\n| Error: connect ECONNREFUSED 10.0.3.7:5432\n[7dcf40#2 @202]\n| Error: connect ECONNREFUSED 10.0.3.7:5432\n[7dcf40#3 @0] assistant · 2026-11-01T11:00:05Z\n| The ECONNREFUSED came from the database port 5432 being closed during the restart.",
    "ids": ["7dcf40#1", "7dcf40#2", "7dcf40#3"],
    "has_more": false
  }
}
```

---

#### delete_session()

##### 1. Overview

Delete the session directory, including messages, archives, and session audit records. Long-term memories already extracted into user or Peer memory directories remain; locate and delete those URIs separately when needed. This endpoint has no automatic undo. The corresponding Privacy config (`category=session`, `target_key=session_id`) is retained.

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| session_id | str | Yes | - | Session ID to delete |

##### 3. Usage Examples

**HTTP API**

```http
DELETE /api/v1/sessions/{session_id}
```

```bash
curl -X DELETE http://localhost:1933/api/v1/sessions/a1b2c3d4 \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# Delete session
client.delete_session(session_id="a1b2c3d4")
```

**TypeScript SDK**

```typescript
await client.deleteSession("session-id");
```

**Go SDK**

```go
if err := client.DeleteSession(ctx, "a1b2c3d4"); err != nil {
    return err
}
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4"
  }
}
```

---

#### add_message()

##### 1. Overview

Add a message to the session. Supports two modes: simple text mode and Parts mode (supporting text, image URLs, context references, tool calls, etc.).

**Part Types:**
- `TextPart`: Pure text content
- `ImagePart`: OpenAI-style image URL content. During memory extraction, OpenViking can use the configured VLM to turn images into text descriptions.
- `ContextPart`: Context reference pointing to resources or memories
- `ToolPart`: Tool call and result

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| session_id | str | Yes | - | Session ID |
| role | str | Yes | - | Message role: "user" or "assistant" |
| parts | List[dict \| MessagePart] | Conditional | - | SDK part dictionaries or `TextPart`/`ContextPart`/`ImagePart`/`ToolPart` objects; HTTP API accepts dictionaries only; use instead of content |
| content | str | Conditional | - | Message text content (simple mode; use instead of parts) |
| peer_id | str | No | None | Optional stable interaction peer identity |
| options | AddMessageOptions | No | None | Advanced message options such as `created_at`, `telemetry`, `turn_id`, `message_kind`, and `source_message_ids` |

> **Note**: HTTP API supports two modes:
> 1. **Simple mode**: Use `content` string (backward compatible)
> 2. **Parts mode**: Use `parts` array (full Part support)
>
> If both `content` and `parts` are provided, `parts` takes precedence.

**Part Types (Python SDK)**

```python
from openviking_sdk import ContextPart, ImagePart, TextPart, ToolPart

# Text content
TextPart(text="Hello, how can I help?")

# Image URL content
ImagePart(url="https://example.com/photo.png", detail="auto")

# Context reference
ContextPart(
    uri="viking://resources/docs/auth/",
    context_type="resource",  # "resource", "memory", or "skill"
    abstract="Authentication guide...",
)

# Tool call
ToolPart(
    tool_id="call_123",
    tool_name="search_web",
    skill_uri="viking://~/skills/search-web/",
    tool_input={"query": "OAuth best practices"},
    tool_status="pending",  # "pending", "running", "completed", "error"
)
```

You can also pass the equivalent dictionaries when you need to share the same
payload shape with HTTP, Go, or TypeScript code.

##### 3. Usage Examples

**HTTP API**

```http
POST /api/v1/sessions/{session_id}/messages
```

Use the optional `interrupted: true` field on an assistant message to record that its reply stopped before completion. The stored message keeps the partial content and includes the flag on history reads. The same field is accepted on each assistant message in a batch.

**Simple Mode (Backward Compatible)**

```bash
# Add user message
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "role": "user",
    "content": "How do I authenticate users?"
  }'
```

**Parts Mode (Full Part Support)**

```bash
# Add assistant message with context reference
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "role": "assistant",
    "parts": [
      {"type": "text", "text": "Based on the authentication guide..."},
      {"type": "context", "uri": "viking://resources/docs/auth/", "context_type": "resource", "abstract": "Auth guide"}
    ]
  }'

# Add assistant message with tool call
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "role": "assistant",
    "parts": [
      {"type": "text", "text": "Let me search for that..."},
      {"type": "tool", "tool_id": "call_123", "tool_name": "search_web", "tool_input": {"query": "OAuth"}, "tool_status": "completed", "tool_output": "Results..."}
    ]
  }'

# Add user message with an image URL
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "role": "user",
    "parts": [
      {"type": "text", "text": "Remember this studio layout."},
      {"type": "image_url", "image_url": {"url": "https://example.com/studio.png", "detail": "auto"}}
    ]
  }'
```

**Python SDK**

```python
import openviking_sdk as ov
from openviking_sdk import ContextPart, ImagePart, TextPart

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# Simple mode: Add user message
client.add_message(
    session_id="a1b2c3d4",
    role="user",
    content="How do I authenticate users?",
)

# Parts mode: Add assistant message with context reference
client.add_message(
    session_id="a1b2c3d4",
    role="assistant",
    parts=[
        TextPart(text="Based on the documentation, you can configure embedding..."),
        ContextPart(
            uri="viking://resources/docs/auth/",
            context_type="resource",
            abstract="Authentication guide",
        ),
    ],
)

# Parts mode: Add user message with an image URL
client.add_message(
    session_id="a1b2c3d4",
    role="user",
    parts=[
        TextPart(text="Remember this studio layout."),
        ImagePart(url="https://example.com/studio.png", detail="auto"),
    ],
)
```

**TypeScript SDK**

```typescript
await client.addMessage("session-id", { role: "user", content: "Hello" });
```

**Go SDK**

```go
result, err := client.AddMessage(ctx, "a1b2c3d4", "user", openviking.AddMessageOptions{
    Content: openviking.String("How do I authenticate users?"),
    PeerID:  "web-visitor-alice",
})
if err != nil {
    return err
}
fmt.Println(result["message_count"])
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "message_count": 2
  }
}
```

---

#### batch_add_messages()

##### 1. Overview

Add multiple messages to a session in one request, for example when importing conversation history. Batching reduces the number of requests compared with calling `add_message()` for each message.

**Difference from `add_message()`**:
- `add_message()`: Add 1 message per request
- `batch_add_messages()`: Add multiple messages per request (max 100), reducing network round trips and file I/O

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|------|------|------|--------|------|
| session_id | str | Yes | - | Session ID |
| messages | List[AddMessageRequest] | Yes | - | List of messages, each following the same format as `add_message()`, max 100 |
| options | BatchAddMessagesOptions | No | None | Advanced batch options such as `telemetry`; pass `options={"telemetry": True}` to include operation telemetry data |

> **Note**: Each message follows the exact same format as `add_message()`, supporting both `content` (simple mode) and `parts` (Parts mode). If you need to add more than 100 messages, call in batches.

##### 3. Usage Examples

**HTTP API**

```http
POST /api/v1/sessions/{session_id}/messages/batch
```

```bash
# Add multiple messages in batch
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages/batch \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "messages": [
      {"role": "user", "content": "How do I authenticate users?"},
      {"role": "assistant", "content": "You can use OAuth 2.0 for authentication."},
      {"role": "user", "content": "Any specific recommendations?"}
    ]
  }'
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# Add messages in batch
result = client.batch_add_messages(
    session_id="a1b2c3d4",
    messages=[
        {"role": "user", "content": "How do I authenticate users?"},
        {"role": "assistant", "content": "You can use OAuth 2.0 for authentication."},
        {"role": "user", "content": "Any specific recommendations?"},
    ],
)
print(f"Added: {result['added']}, Total: {result['message_count']}")
```

**TypeScript SDK**

```typescript
await client.batchAddMessages("session-id", [
  { role: "user", content: "Hello" },
  { role: "assistant", content: "Hi" },
]);
```

**Go SDK**

```go
result, err := client.BatchAddMessages(ctx, "a1b2c3d4", []openviking.Message{
    {Role: "user", Content: openviking.String("How do I authenticate users?")},
    {Role: "assistant", Content: openviking.String("You can use OAuth 2.0 for authentication.")},
    {Role: "user", Content: openviking.String("Any specific recommendations?")},
}, nil)
if err != nil {
    return err
}
fmt.Println(result["added"], result["message_count"])
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "message_count": 5,
    "added": 3
  }
}
```

---

#### commit()

##### 1. Overview

Commit a session. Message archiving (Phase 1) completes before the response returns. Summary generation and memory extraction (Phase 2) run asynchronously in the background when messages are archived. Archived commits return `status: "accepted"` with a `task_id`; no-op commits return `status: "skipped"` with `task_id: null`.

The former standalone session `extract` endpoint has been removed. Use `commit` for memory extraction. This archives messages according to the retention policy; use the returned `task_id` to check the background extraction result. An `accepted` response does not mean extraction is complete.

**Two-Phase Commit Flow:**
- **Phase 1 (Synchronous)**: Split messages according to the retention policy, persist the archive and recovery records, enqueue Phase 2, and write retained messages back to the live session
- **Phase 2 (Asynchronous)**: Extract long-term memories; generate WM/checkpoint summaries only when the effective WM policy is enabled (default: disabled)

**Notes:**
- Consecutive commits are accepted; only requests that produce an archive return a separate `task_id`. No-op commits do not create tasks.
- Empty sessions, or commits where all messages remain inside `keep_recent_count`, complete synchronously with `archived: false`.
- Background Phase 2 work is serialized by archive order: archive `N+1` waits until archive `N` writes `.done`.
- If an earlier archive failed and left no `.done`, later commit requests fail with `FAILED_PRECONDITION` until that failure is resolved.
- If committed messages contain durable facts, judgments, preferences, or events that mention `viking://resources/...`, memory extraction preserves the resource as a markdown link and records it in `MEMORY_FIELDS.resource_refs`.

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| session_id | str | Yes | - | Session ID to commit |
| keep_recent_count | int | No | 0 | Number of recent live messages to retain (kept live, not archived) after commit. `0` (default) archives all messages. |
| enable_working_memory | bool or null | No | null | Override only WM generation for this commit. Omitted/null inherits the resolved policy; true/false leaves self/peer/memory_types and saved policies unchanged. Strings/numbers are rejected. The response includes `effective_enable_working_memory`. |
| reset_context | bool | No | false | HTTP API: archive all live messages, then append a boundary archive containing only a `.done` marker with `context_reset`. Keeps the session ID and raw history, clears injected context and stops future summaries from inheriting pre-reset overviews. Requires `keep_recent_count=0` and no `retention_mode`. |

`reset_context` is used by the OpenClaw plugin reset hook and `Session.commit_async()`. It also creates a boundary when there are no live messages, unless the newest archive is already a reset boundary. Memory extraction for older archives can finish independently; long-term memories are preserved. The SDK and CLI do not expose a dedicated `reset_context` option; use the HTTP API when needed.

The effective policy is resolved in this order: Session `.meta.json`, latest
`settings/user_config.json`, then the kernel default. The fully resolved policy
is stored in the queued task before Phase 2 starts.

##### 3. Usage Examples

**HTTP API**

```http
POST /api/v1/sessions/{session_id}/commit
```

```bash
# Commit session (returns immediately)
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key"

# Poll task status
curl -X GET http://localhost:1933/api/v1/tasks/{task_id} \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# Commit finishes Phase 1; summary and memory extraction run in the background
result = client.commit_session(session_id="a1b2c3d4")
print(f"Status: {result['status']}")
print(f"Task ID: {result['task_id']}")

# Check once; poll again if the task is still pending or running
task_id = result.get("task_id")
if task_id:
    task = client.get_task(task_id=task_id)
    print(task["status"])
    if task["status"] == "completed":
        print(task["result"]["memories_extracted"])
```

**TypeScript SDK**

```typescript
console.log(await client.commitSession("session-id"));
```

**Go SDK**

```go
commit, err := client.CommitSession(ctx, "a1b2c3d4", &openviking.CommitSessionOptions{
    KeepRecentCount: openviking.Int(0),
})
if err != nil {
    return err
}
fmt.Println(commit["status"], commit["task_id"])

taskID, _ := commit["task_id"].(string)
if taskID != "" {
    task, err := client.GetTask(ctx, taskID)
    if err != nil {
        return err
    }
    fmt.Println(task["status"])
}
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "status": "accepted",
    "task_id": "uuid-xxx",
    "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
    "archived": true
  }
}
```

**No-op Response Example**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "status": "skipped",
    "task_id": null,
    "archive_uri": null,
    "archived": false,
    "reason": "no_messages"
  }
}
```

<a id="get_task"></a><a id="list_tasks"></a>

### Session Properties

| Property | Type | Description |
|----------|------|-------------|
| uri | str | Session Viking URI (`viking://user/{user_id}/sessions/{session_id}/`) |
| messages | List[Message] | Current messages in the session |
| stats | SessionStats | Session statistics |
| summary | str | Compression summary |

---

### Session Storage Structure

```
viking://user/{user_id}/sessions/{session_id}/
+-- .abstract.md              # L0: Session overview
+-- .overview.md              # L1: Key decisions
+-- messages.jsonl            # Current messages
+-- tools/                    # Tool executions
|   +-- {tool_id}/
|       +-- tool.json
+-- .meta.json                # Metadata
+-- history/                  # Archived history
    +-- archive_001/
    |   +-- messages.jsonl    # Written in Phase 1
    |   +-- .abstract.md      # Written in Phase 2 (background)
    |   +-- .overview.md      # Written in Phase 2 (background)
    |   +-- .meta.json        # Archive metadata
    |   +-- memory_diff.json  # Written when long-term memory extraction completes
    |   +-- .done             # Phase 2 completion marker
    |   +-- .failed.json      # Phase 2 failure marker
    +-- archive_002/
```

#### retry_archive()

Re-enqueue Phase 2 for one archive that failed, or whose Phase 1 finished but no
queued or running work owns it. HTTP only. The request must carry the SHA-256 of the
archive's raw `messages.jsonl` bytes, so an audit cannot be replayed after the archive changes.
Read it from `get_session_archive()` (`messages_sha256`) and pass it back unchanged; the server
recomputes the hash and also checks it against the value recorded when the archive was written.

Retry is a manual recovery tool with two known trade-offs:

- Working Memory is not rebuilt for later archives. Retrying `archive_002` after `archive_003`
  completed does not regenerate `archive_003`'s overview, so the latest summary can still miss
  `archive_002`'s context.
- Long-term memory extraction runs the older messages against the *current* memory state, so
  older facts can overwrite newer ones. Review the archive's `memory_diff.json` afterwards.

The server refuses (`FAILED_PRECONDITION`) completed archives, hash mismatches, cancelled
failures without `allow_cancelled_failure`, and archives whose `memory_diff.json` exists without
durable long-term progress. It returns `skipped` while QueueFS or an active worker still owns
the archive or session. Long-term memory steps already recorded in `completed_memory_steps`
are not applied twice.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `session_id` | string | Yes | - | Session ID |
| `archive_id` | string | Yes | - | `archive_NNN` |
| `expected_messages_sha256` | string | Yes | - | `messages_sha256` from `get_session_archive()` |
| `allow_ownerless_ready` | boolean | No | `false` | Allow a Phase 1 ready archive with no owner |
| `allow_cancelled_failure` | boolean | No | `false` | Allow an archive whose failure was a cancellation |

**HTTP API**

```http
POST /api/v1/sessions/{session_id}/archives/{archive_id}/retry
```

```bash
HASH=$(curl -s http://localhost:1933/api/v1/sessions/session-id/archives/archive_003 \
  -H "X-API-Key: your-key" | jq -r .result.messages_sha256)
curl -X POST http://localhost:1933/api/v1/sessions/session-id/archives/archive_003/retry \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d "{\"expected_messages_sha256\": \"$HASH\"}"
```

**Response example**

```json
{
  "status": "ok",
  "result": {
    "status": "accepted",
    "task_id": "0b6c...",
    "archive_uri": "viking://user/default/sessions/session-id/history/archive_003",
    "previous_task_id": "9f1e...",
    "recovery_kind": "failed",
    "completed_memory_steps": {}
  }
}
```

Track `task_id` with the task API. `status: "skipped"` carries `reason`
(`already_covered`, `archive_owned`, or `session_busy`).

#### memory_diff.json Structure

When long-term memory extraction runs successfully, the commit writes a `memory_diff.json` to the archive directory, recording all memory changes for auditing and reviewing changes:

```json
{
  "archive_uri": "viking://user/{user_id}/sessions/{session_id}/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [
      {
        "uri": "viking://user/alice/memories/profile.md",
        "memory_type": "profile",
        "after": "Newly created file content"
      }
    ],
    "updates": [
      {
        "uri": "viking://user/alice/memories/preferences/project.md",
        "memory_type": "preferences",
        "before": "Content before modification",
        "after": "Content after modification"
      }
    ],
    "deletes": [
      {
        "uri": "viking://user/alice/memories/preferences/old.md",
        "memory_type": "preferences",
        "deleted_content": "Deleted file content"
      }
    ]
  },
  "skipped_operations": [
    {
      "memory_type": "events",
      "page_id": 101,
      "reason_code": "invalid_ranges",
      "reason": "No valid event range could be resolved"
    }
  ],
  "summary": {
    "total_adds": 1,
    "total_updates": 1,
    "total_deletes": 1,
    "total_skipped": 1
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `archive_uri` | str | Archive directory URI for this commit |
| `extracted_at` | str | ISO 8601 timestamp of extraction |
| `operations.adds` | array | New memories created (`uri`, `memory_type`, `after`) |
| `operations.updates` | array | Modified memories (`uri`, `memory_type`, `before`, `after`) |
| `operations.deletes` | array | Deleted memories (`uri`, `memory_type`, `deleted_content`) |
| `skipped_operations` | array | Intentionally skipped operations and their stable reason codes; these do not represent file changes |
| `summary.total_adds` | int | Number of new memories |
| `summary.total_updates` | int | Number of modified memories |
| `summary.total_deletes` | int | Number of deleted memories |
| `summary.total_skipped` | int | Number of intentionally skipped operations |

An empty `memory_diff.json` (all counts zero) is written when long-term memory extraction runs but produces no applied or intentionally skipped operations.

<a id="built-in-memory-types"></a>

### Full Example

**Python SDK**

```python
import time

from openviking_sdk import SyncHTTPClient, ContextPart, TextPart

# Initialize client
client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

try:
    # Create new session
    session_result = client.create_session()
    session_id = session_result["session_id"]
    print(f"Session created: {session_id}")

    # Add user message
    client.add_message(
        session_id=session_id,
        role="user",
        content="How do I configure embedding?",
    )

    # Search with session context
    results = client.search(
        query="embedding configuration",
        session_id=session_id,
    )

    # Add assistant message with context reference
    resources = results.get("resources", [])
    if resources:
        resource = resources[0]
        client.add_message(
            session_id=session_id,
            role="assistant",
            parts=[
                TextPart(text="Based on the documentation, you can configure embedding..."),
                ContextPart(
                    uri=resource["uri"],
                    context_type="resource",
                    abstract=resource.get("abstract", ""),
                ),
            ],
        )
    # Commit session; summary and memory extraction run in the background
    commit_result = client.commit_session(session_id=session_id)
    print(f"Task ID: {commit_result['task_id']}")

    # Optional: poll for completion
    task_id = commit_result.get("task_id")
    if task_id:
        for _ in range(30):
            task = client.get_task(task_id=task_id)
            if task and task["status"] == "completed":
                print(task.get("result"))
                break
            if task and task["status"] in {"failed", "cancelled"}:
                raise RuntimeError(task)
            time.sleep(1)
        else:
            print(f"Still pending: {task_id}; check this task again later")
finally:
    client.close()
```

**HTTP API**

```bash
# Step 1: Create session
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key"
# Returns: {"status": "ok", "result": {"session_id": "a1b2c3d4"}}

# Step 2: Add user message
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"role": "user", "content": "How do I configure embedding?"}'

# Step 3: Search with session context
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query": "embedding configuration", "session_id": "a1b2c3d4"}'

# Step 4: Add assistant message
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"role": "assistant", "content": "Based on the documentation, you can configure embedding..."}'

# Step 5: Commit session (an archived commit returns a task_id)
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key"
# Returns: {"status": "ok", "result": {"status": "accepted", "task_id": "uuid-xxx", ...}}

# Step 6: Check the background task; poll again if it has not finished
curl -X GET http://localhost:1933/api/v1/tasks/uuid-xxx \
  -H "X-API-Key: your-key"
```

### Best Practices

#### Commit Regularly

```python
# Commit after significant interactions
session_info = client.get_session(session_id=session_id)
if session_info["message_count"] > 10:
    client.commit_session(session_id=session_id)
```

#### Use Session Context for Search

```python
# Interpret the query using session context; results depend on relevance and query-planning settings
results = client.search(query=query, session_id=session_id)
```

---

---

## Memory

Memory is produced by session commit or explicit extraction, stored in the user memory namespace, and consumed through the content, file-system, and retrieval APIs.

### Built-in Memory Types

| Category | Location | Description |
|----------|----------|-------------|
| profile | `viking://user/{user_id}/memories/profile.md` | User profile information |
| preferences | `viking://user/{user_id}/memories/preferences/` | User preferences by topic |
| entities | `viking://user/{user_id}/memories/entities/` | Important entities (people, projects) |
| events | `viking://user/{user_id}/memories/events/` | Significant events |
| cases | `viking://user/{user_id}/memories/cases/` | Trainable and evaluable task cases |
| trajectories | `viking://user/{user_id}/memories/trajectories/` | Reusable operation contracts distilled from agent task trajectories |
| experiences | `viking://user/{user_id}/memories/experiences/` | Reusable execution insights |
| tools | `viking://user/{user_id}/memories/tools/` | Tool usage knowledge and best practices |
| skills | `viking://user/{user_id}/memories/skills/` | Skill execution knowledge and workflow strategies |

These are the bundled types. `tools` and `skills` are disabled by default; extraction also depends on the effective memory policy and Agent Evolution settings. The table shows Self paths. Peer-enabled types can also be stored under `viking://user/{user_id}/peers/{peer_id}/memories/`. Deployment templates can extend or override the registry; the account template API permits only its documented fields and types.

`memories/soul.md` contains static agent instructions, initialized with the former Soul defaults when the user workspace is created. It is editable through the file APIs and is not extracted or merged on session commit. For existing users, initialization or the next self-memory commit creates a missing `soul.md` from these defaults. Existing `soul.md` and `identity.md` files are left unchanged.

---

### Memory Recall

Use [`search(mode="context")`](retrieval.md) to retrieve memories and assemble an injection-ready block. The server MCP exposes the same operation as `search(mode="context")`; there is no separate `recall` tool.

```http
POST /api/v1/search/recall
Content-Type: application/json
```

`/api/v1/search/recall` is deprecated. It is a preset over `search(mode="context")` with `purpose="coding"` and the v1 defaults, kept for existing callers; responses carry a `Deprecation: true` header. Do not use it for new integrations.

### Rules

Rules are compiled behavioral constraints stored as Markdown under `viking://user/{user_id}/memories/rules`, scoped to the authenticated account and user.

#### Compile rules

```http
POST /api/v1/rules/compile
Content-Type: application/json
```

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| instruction | string | No | null | Rule instructions, up to 64,000 characters; whitespace is trimmed |
| sources | object[] | No | [] | Up to 16 sources, each either `{"resource_uri":"viking://resources/policy"}` for an ingested resource or a [resource import request](resources-and-content.md) |

Provide a non-empty `instruction` or at least one source. Sources must be parseable into readable text; multimodal sources are not supported. Unknown top-level fields are rejected.

```json
{
  "instruction": "Ask for confirmation before deleting files.",
  "sources": []
}
```

Returns HTTP `202 Accepted` with `{"status":"ok","result":...}`, where `result` is a task record with `task_type="rule_compile"` and a `rul_` task ID. Poll `GET /api/v1/tasks/{task_id}` using the [Tasks API](system-and-ops.md). On completion, the task result contains `rules_root`, `source_uris`, `plan_reason`, `batch_count`, `operations`, `written_uris`, and `write_result`. Content indexing runs as separate background work identified by `write_result`.

#### Search applicable rules

```http
POST /api/v1/rules/search
Content-Type: application/json
```

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| task_context | string | Yes | - | Current task facts, 1–64,000 characters; must be non-empty after trimming |
| rule_probability_threshold | number | No | 0.65 | Minimum rule applicability probability, from 0 to 1 inclusive |

```json
{
  "task_context": "Delete a generated file from the workspace.",
  "rule_probability_threshold": 0.65
}
```

Returns HTTP `200 OK` with `{"status":"ok","result":...}`. Only active rules are eligible. Unknown request fields are rejected.

| Result field | Description |
|--------------|-------------|
| rules | Matching rules, each with `atomic_id`, `revision`, `scenario_id`, `probability`, `uri`, and complete Markdown `content` |
| scenarios | Recalled scenario IDs |
| rendered | Rendered rules and application guidance for agent context |
| delivery | `complete`, `rule_count`, and `rendered_chars` describe the delivered content |
| scenario_selection | Scenario filtering diagnostics, or null |
| judge, warning | Optional judge identifier and fallback warning |

---

## Agent Evolution

The Agent Evolution API reports trajectories linked to a successful read of a specific Experience and their outcome distribution. These operations are currently available through HTTP only. A read establishes the link; it does not prove that the Agent followed the Experience or that the Experience caused an outcome.

The plugin must use `add message` to record a successful OpenViking `read` in the Session, and the `session commit` containing that record must produce a trajectory. `viking://~/memories/experiences/...` resolves to the Session owner's space. Automatic recall and hook injection do not count as explicit reads. A commit that produces no trajectories does not increase the application trajectory count. Accordingly, `total` counts linked trajectories, not `read` calls.

#### List Experience application trajectories

Return a paginated list of trajectories that successfully read the specified Experience. The query is restricted to Experiences and trajectories owned by the current user.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| experience_uri | string | Yes | - | Experience file URI in the current user space |
| limit | integer | No | 50 | Page size from 1 through 1000 |
| offset | integer | No | 0 | Zero-based result offset |
| start_date | string | No | - | Earliest trajectory creation date, inclusive, as a UTC `YYYY-MM-DD` date |
| end_date | string | No | - | Latest trajectory creation date, inclusive, as a UTC `YYYY-MM-DD` date |

**HTTP API**

```
GET /api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}&limit=50&offset=0&start_date=2026-08-01&end_date=2026-08-10
```

```bash
curl -X GET "http://localhost:1933/api/v1/agent-evolution/experiences/trajectories?experience_uri=viking://user/default/memories/experiences/exchange.md&limit=50&offset=0&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "items": [
      {
        "uri": "viking://user/default/memories/trajectories/exchange_20260805020000.md",
        "name": "exchange_20260805020000.md",
        "description": "Handle an exchange request",
        "created_at": "2026-08-05T02:00:00Z",
        "updated_at": "2026-08-05T02:00:00Z"
      }
    ],
    "total": 1,
    "limit": 50,
    "offset": 0,
    "has_more": false
  }
}
```

Each item contains only the indexed fields that are present among `uri`, `name`, `description`, `created_at`, and `updated_at`.

---

#### Get Experience outcome distribution

Count trajectories linked to reads of the specified Experience across the five supported outcomes. The query uses exact scalar-tag aggregation and does not load every trajectory file.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| experience_uri | string | Yes | - | Experience file URI in the current user space |
| start_date | string | No | - | Earliest trajectory creation date, inclusive, as a UTC `YYYY-MM-DD` date |
| end_date | string | No | - | Latest trajectory creation date, inclusive, as a UTC `YYYY-MM-DD` date |

**HTTP API**

```
GET /api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}&start_date=2026-08-01&end_date=2026-08-10
```

```bash
curl -X GET "http://localhost:1933/api/v1/agent-evolution/experiences/outcomes?experience_uri=viking://user/default/memories/experiences/exchange.md&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "outcome_distribution": [
      {"outcome": "success", "count": 4},
      {"outcome": "failure", "count": 1},
      {"outcome": "partial", "count": 0},
      {"outcome": "unknown", "count": 0},
      {"outcome": "unfinished", "count": 0}
    ]
  }
}
```

The response always includes `success`, `failure`, `partial`, `unknown`, and `unfinished`. Trajectories created by older versions and not yet re-indexed do not carry outcome tags and are therefore excluded.

---

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [CLI Command Reference](../cli/ov.md)
