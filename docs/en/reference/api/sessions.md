---
description: HTTP API and SDK reference for session lifecycle, messages, context usage, two-phase commits, archives, history lookup, and tool results.
---

# Sessions API

Sessions store conversation messages, track context usage, and archive conversations for background long-term memory extraction. All session endpoints are scoped to the authenticated user under canonical URI `viking://user/{user_id}/sessions/{session_id}` (URI-based APIs also accept the `viking://~/sessions/{session_id}` home alias).

For authentication, SDK setup, standard response envelopes, and error codes, see [HTTP API & SDK Conventions](overview.md). For workflow walkthroughs and Working Memory guidance, see [Memory and Sessions](../../features/memory-and-sessions.md).

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/api/v1/sessions` | `USER / ADMIN` | Create a session |
| `GET` | `/api/v1/sessions` | `USER / ADMIN` | List sessions for the current user |
| `GET` | `/api/v1/sessions/{session_id}` | `USER / ADMIN` | Get session metadata and usage stats |
| `PATCH` | `/api/v1/sessions/{session_id}/config` | `USER / ADMIN` | Partially update mutable session config |
| `DELETE` | `/api/v1/sessions/{session_id}` | `USER / ADMIN` | Delete a session and its archives |
| `POST` | `/api/v1/sessions/{session_id}/messages` | `USER / ADMIN` | Append one message |
| `POST` | `/api/v1/sessions/{session_id}/messages/batch` | `USER / ADMIN` | Append 1–100 messages in one request |
| `POST` | `/api/v1/sessions/{session_id}/commit` | `USER / ADMIN` | Archive messages and queue background extraction |
| `GET` | `/api/v1/sessions/{session_id}/context` | `USER / ADMIN` | Assemble budgeted LLM context |
| `GET` | `/api/v1/sessions/{session_id}/archives/{archive_id}` | `USER / ADMIN` | Read one archive and its SHA-256 hash |
| `POST` | `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | `USER / ADMIN` | Retry failed or ownerless Phase 2 processing |
| `POST` | `/api/v1/sessions/history` | `USER / ADMIN` | Search, read, or overview saved session history |
| `GET` | `/api/v1/sessions/{session_id}/tool-results` | `USER / ADMIN` | List externalized tool results |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | `USER / ADMIN` | Read one tool result by Unicode range |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={q}` | `USER / ADMIN` | Search within one externalized tool result |

## Session Lifecycle

### Create Session

`POST /api/v1/sessions` · Auth: `USER / ADMIN`

Creates a session with an auto-generated or caller-supplied ID and optional memory, extraction, and auto-commit policies.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Body | string | No | Auto-generated | Custom session ID |
| `memory_policy` | Body | object | No | `null` | `self`/`peer` switches, `working_memory.enabled` (`false`), and `memory_types` (`null` allows all enabled schemas; `experiences` activates `cases` and `trajectories`, otherwise explicit `cases`/`trajectories` are ignored). Use JSON booleans |
| `auto_commit_policy` | Body | object | No | Inherited | Overrides merged onto defaults and clamped to bounds: `pending_token_threshold` (`150000`, `0`–`1000000`), `message_count_threshold` (`100`, `0`–`1000`), `idle_timeout_seconds` (`86400`, `0` or `300`–`604800`; requires server `memory.session_auto_commit.enabled` and archives full backlog), `keep_recent_count` (`0`, `0`–`500`), `min_commit_interval_seconds` (`0`, `0`–`604800`). Omitted inherits server defaults |
| `memory_extraction_config` | Body | object | No | `null` | Default extraction settings, e.g. `{"events": {"tags": ["team=search"]}}` (strict `key=value` strings) |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry summary (`true` or `{"summary": true}`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"session_id": "a1b2c3d4", "auto_commit_policy": {"message_count_threshold": 40, "keep_recent_count": 10}}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 40, "idle_timeout_seconds": 86400, "keep_recent_count": 10, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": []}}
  }
}
```

**Response fields**: `session_id`, canonical `uri`, `user`, effective `auto_commit_policy` (`null` when disabled), effective `memory_extraction_config`, and optional top-level `telemetry`. Errors: `400 INVALID_ARGUMENT` (unknown policy keys, `idle_timeout_seconds` in `1`–`299`, unknown `memory_types`, or invalid tag syntax).
**SDK**: Python `client.create_session(session_id=..., options=...)` · TypeScript `client.createSession(options)` · Go `client.CreateSession(ctx, opts)`

### List Sessions

`GET /api/v1/sessions` · Auth: `USER / ADMIN`

Lists all sessions owned by the authenticated user.

**Parameters**: None.

**Request**

```bash
curl http://localhost:1933/api/v1/sessions -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": [
    {"session_id": "a1b2c3d4", "uri": "viking://user/alice/sessions/a1b2c3d4", "is_dir": true},
    {"session_id": "e5f6g7h8", "uri": "viking://user/alice/sessions/e5f6g7h8", "is_dir": true}
  ]
}
```

**Response fields**: `result[]` entries contain `session_id`, canonical `uri`, and `is_dir`.
**SDK**: Python `client.list_sessions()` · TypeScript `client.listSessions()` · Go `client.ListSessions(ctx)`

### Get Session

`GET /api/v1/sessions/{session_id}` · Auth: `USER / ADMIN`

Returns session metadata, live and cumulative message counters, token usage, extracted memory counts, and effective configuration.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `auto_create` | Query | bool | No | `false` | Auto-create the session when missing; otherwise returns `404 NOT_FOUND` |

**Request**

```bash
curl "http://localhost:1933/api/v1/sessions/a1b2c3d4?auto_create=false" -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "created_at": "2026-03-23T10:00:00+08:00",
    "updated_at": "2026-03-23T11:30:00+08:00",
    "message_count": 5,
    "total_message_count": 20,
    "commit_count": 3,
    "pending_tokens": 450,
    "memories_extracted": {"profile": 1, "preferences": 2, "events": 1, "total": 4},
    "last_commit_at": "2026-03-23T11:00:00+08:00",
    "llm_token_usage": {"prompt_tokens": 5200, "completion_tokens": 1800, "total_tokens": 7000, "cached_tokens": 1200, "reasoning_tokens": 800},
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": null,
    "memory_extraction_config": {"events": {"tags": []}}
  }
}
```

**Response fields**: `message_count` (current live unarchived messages), `total_message_count` (cumulative archived + live; may be omitted on legacy sessions), `commit_count`, `pending_tokens`, `memories_extracted`, `llm_token_usage`, `auto_commit_policy` (`null` when disabled), and `memory_extraction_config`. Errors: `404 NOT_FOUND` when missing and `auto_create=false`.
**SDK**: Python `client.get_session(session_id, auto_create=False)` · TypeScript `client.getSession(sessionId, autoCreate)` · Go `client.GetSession(ctx, sessionID, opts)`

### Update Session Config

`PATCH /api/v1/sessions/{session_id}/config` · Auth: `USER / ADMIN`

Partially updates mutable extraction defaults or `auto_commit_policy` (only `/config` accepts `PATCH`). Saving `auto_commit_policy` immediately evaluates pending backlog thresholds in the background.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `memory_extraction_config` | Body | object | No | Omitted | Supports `events.tags` (`key=value` preserving case, trimmed and deduplicated by exact key; `[]` clears; omit to keep current) |
| `auto_commit_policy` | Body | object \| `null` | No | Omitted | Object merges supplied fields with Create Session bounds (subfields cannot be `null`); `null` disables auto-commit; omit to keep current |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"memory_extraction_config": {"events": {"tags": ["team=search"]}}, "auto_commit_policy": {"message_count_threshold": 25}}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 25, "idle_timeout_seconds": 86400, "keep_recent_count": 0, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": ["team=search"]}}
  }
}
```

**Response fields**: `session_id`, effective `auto_commit_policy` (`null` when disabled), and effective `memory_extraction_config`. An empty `{}` body is a valid no-op. Errors: `404 NOT_FOUND`, `400 INVALID_ARGUMENT` (unknown keys or `null` policy subfields).
**SDK**: Python `client.update_session_config(session_id, options=...)` · TypeScript `client.updateSessionConfig(sessionId, options)` · Go `client.UpdateSessionConfig(ctx, sessionID, opts)`

### Delete Session

`DELETE /api/v1/sessions/{session_id}` · Auth: `USER / ADMIN`

Permanently deletes the session directory, live messages, archives, and session audit records with no undo. Already extracted long-term memories and session privacy configs (`category=session`, `target_key=session_id`) are retained.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID to delete |

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/sessions/a1b2c3d4 -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {"session_id": "a1b2c3d4"}
}
```

**Response fields**: `session_id` of the deleted session. Errors: `404 NOT_FOUND` if the session does not exist.
**SDK**: Python `client.delete_session(session_id)` · TypeScript `client.deleteSession(sessionId)` · Go `client.DeleteSession(ctx, sessionID)`

## Messages

### Add Message

`POST /api/v1/sessions/{session_id}/messages` · Auth: `USER / ADMIN`

Appends one message to a session (auto-creating the session when missing) and evaluates auto-commit thresholds after the write.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `role` | Body | string | Yes | — | `"user"` or `"assistant"` |
| `content` | Body | string | Conditional | `null` | Plain text message; provide `content` or `parts` (`parts` takes precedence if both are sent) |
| `parts` | Body | object[] | Conditional | `null` | Structured part dicts (Python SDK also accepts `TextPart`/`ImagePart`/`ContextPart`/`ToolPart`): `text` (`text`), `image_url` (`image_url: {"url", "detail"}`, described by VLM during extraction), `context` (`uri`, `context_type`: `resource`\|`memory`\|`skill`, `abstract`), `tool` (`tool_id`, `tool_name`, `skill_uri`, `tool_input`, `tool_status`: `pending`\|`running`\|`completed`\|`error`, `tool_output`) |
| `peer_id` | Body | string | No | `null` | Stable interaction peer identity |
| `interrupted` | Body | bool | No | `false` | Mark an assistant reply stopped mid-turn (preserved on history reads) |
| `created_at` | Body | string | No | `null` | Optional ISO 8601 timestamp |
| `turn_id` | Body | string | No | `null` | Logical turn identifier |
| `message_kind` | Body | string | No | `null` | `"user_query"`, `"assistant_step"`, `"tool_transport"`, or `"checkpoint"` |
| `source_message_ids` | Body | string[] | No | `null` | Source message IDs associated with this entry |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"role": "assistant", "parts": [{"type": "text", "text": "Use OAuth 2.0."}, {"type": "context", "uri": "viking://resources/docs/auth/", "context_type": "resource", "abstract": "Auth guide"}]}'
```

**Response**

```json
{
  "status": "ok",
  "result": {"session_id": "a1b2c3d4", "message_count": 2, "pending_tokens": 184}
}
```

**Response fields**: `session_id`, `message_count` (current live message count), and `pending_tokens` (post-write uncommitted tokens). Errors: `400 INVALID_ARGUMENT` (neither `content` nor `parts`, invalid part structure, or invalid URI).
**SDK**: Python `client.add_message(session_id, role, content=..., parts=..., peer_id=..., options=...)` · TypeScript `client.addMessage(sessionId, message)` · Go `client.AddMessage(ctx, sessionID, role, opts)`

### Batch Add Messages

`POST /api/v1/sessions/{session_id}/messages/batch` · Auth: `USER / ADMIN`

Appends 1–100 messages in a single request (auto-creating the session when missing) and evaluates auto-commit thresholds once after the batch.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `messages` | Body | object[] | Yes | — | 1–100 message objects using the same fields as Add Message (`role`, `content`/`parts`, `peer_id`, `interrupted`, `created_at`, `turn_id`, `message_kind`, `source_message_ids`) |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages/batch \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"messages": [{"role": "user", "content": "How do I authenticate?"}, {"role": "assistant", "content": "Use X-API-Key or Bearer tokens."}]}'
```

**Response**

```json
{
  "status": "ok",
  "result": {"session_id": "a1b2c3d4", "message_count": 5, "added": 2, "pending_tokens": 420}
}
```

**Response fields**: `session_id`, `message_count` (current live count), `added` (number of messages appended), and `pending_tokens`. Errors: `400 INVALID_ARGUMENT` (> 100 messages or invalid item).
**SDK**: Python `client.batch_add_messages(session_id, messages, options=...)` · TypeScript `client.batchAddMessages(sessionId, messages, options)` · Go `client.BatchAddMessages(ctx, sessionID, messages, opts)`

## Commit, Context & Archives

### Commit Session

`POST /api/v1/sessions/{session_id}/commit` · Auth: `USER / ADMIN`

Executes a two-phase commit: Phase 1 synchronously archives messages per retention policy and returns a `task_id`; Phase 2 asynchronously extracts long-term memories (writing `memory_diff.json`; see [Memory API](memory.md)) and generates Working Memory summaries only when enabled, serialized by archive order (`archive_N+1` waits for `archive_N/.done`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID to commit |
| `keep_recent_count` | Body | int | No | `0` | Recent live messages retained unarchived (`0`–`10000`; `0` archives all) |
| `enable_working_memory` | Body | bool \| `null` | No | `null` | Per-commit WM override; `null` resolves `.meta.json` → `settings/user_config.json` → kernel default (`false`). Non-booleans rejected |
| `reset_context` | Body | bool | No | `false` | HTTP only: archive all live messages and append a `.done` `context_reset` boundary so future summaries stop inheriting pre-reset overviews. Requires `keep_recent_count=0` and no `retention_mode` |
| `retention_mode` | Body | `"turn_budget"` | No | `null` | Opt in to logical turn retention; required when setting `keep_recent_turn_count`, `retained_message_token_budget`, or `min_raw_tail_steps` |
| `keep_recent_turn_count` | Body | int | No | `null` | Max newest logical user turns retained (`0`–`10000`) |
| `retained_message_token_budget` | Body | int | No | `null` | Token budget for retained raw messages and checkpoint (`>= 1`) |
| `min_raw_tail_steps` | Body | int | No | `null` | Minimum newest atomic assistant steps kept raw (`0`–`10000`) |
| `session_window_context` | Body | int | No | `null` | Model context window (`>= 1`) used to derive WM budgets |
| `summary_token_ratio` | Body | float | No | `null` | WM summary budget ratio (`> 0`) of `session_window_context` |
| `retained_token_ratio` | Body | float | No | `null` | Retained raw-message budget ratio (`> 0`) of `session_window_context` |
| `reasoning_effort` | Body | string | No | `null` | Per-call reasoning effort forwarded to WM generation |
| `extraction_metadata` | Body | object | No | `null` | `{"event": {"tags": ["key=value"]}}` overrides session default event tags (`[]` disables default-tag injection) |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"keep_recent_count": 0}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "status": "accepted",
    "task_id": "tsk_01j9x",
    "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
    "archived": true,
    "effective_enable_working_memory": false
  }
}
```

**Response fields**: Archived commits return `status: "accepted"`, `task_id`, `archive_uri`, `archived: true`, and `effective_enable_working_memory`; poll `GET /api/v1/tasks/{task_id}` ([Tasks API](system-and-ops.md)) until `completed` and handle `failed`/`cancelled`. No-op commits (empty or all messages retained) return `status: "skipped"`, `task_id: null`, `archive_uri: null`, `archived: false`, and `reason`. Mentions of `viking://resources/...` in extracted memories are preserved as Markdown links in `MEMORY_FIELDS.resource_refs`. The former standalone `extract` endpoint is removed. Errors: `412 FAILED_PRECONDITION` if an earlier failed archive lacks `.done`; `400 INVALID_ARGUMENT` on invalid retention/reset combinations.
**SDK**: Python `client.commit_session(session_id, keep_recent_count=..., options=...)` · TypeScript `client.commitSession(sessionId, options)` · Go `client.CommitSession(ctx, sessionID, opts)`

### Get Session Context

`GET /api/v1/sessions/{session_id}/context` · Auth: `USER / ADMIN`

By default, the latest completed overview gets space first if it uses less than the total budget. Incomplete-archive and live messages share the rest.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `token_budget` | Query | int | No | `128000` | Non-negative total token budget (`>= 0`) |
| `compact_overview` | Query | bool | No | `false` | Prioritize active messages and compact the overview if needed |

With `compact_overview=true`, incomplete-archive and live messages get the full budget first. The original overview is returned if it fits the remaining space. If some space remains but the overview is too long, the server sends the overview and the latest retained user query text to the account's configured VLM. This can add latency and model charges. Only the returned overview changes. Nothing is written back. If no query text is available, the model fails, the 10-second timeout expires or the result exceeds the remaining estimate, the overview is empty.

**Request**

```bash
curl "http://localhost:1933/api/v1/sessions/a1b2c3d4/context?token_budget=128000" -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "latest_archive_overview": "# Session Summary\n\nUser configured deployment and auth.",
    "pre_archive_abstracts": [],
    "messages": [
      {"id": "msg_live_1", "role": "user", "parts": [{"type": "text", "text": "Next step?"}], "created_at": "2026-03-24T09:10:11Z"}
    ],
    "estimatedTokens": 29,
    "stats": {"totalArchives": 2, "includedArchives": 0, "droppedArchives": 2, "failedArchives": 0, "activeTokens": 10, "archiveTokens": 19}
  }
}
```

**Response fields**: `latest_archive_overview` (full or compacted overview of the latest completed archive, or an empty string), `pre_archive_abstracts` (always `[]` for compatibility; check `latest_archive_overview` directly instead of `stats.includedArchives`), `messages` (incomplete-archive + live), `estimatedTokens`, and `stats`. Errors: `400 INVALID_ARGUMENT` (`token_budget < 0`), `404 NOT_FOUND`.
**SDK**: Python `client.get_session_context(session_id, token_budget=128000)` · TypeScript `client.getSessionContext(sessionId, tokenBudget)` · Go `client.GetSessionContext(ctx, sessionID, tokenBudget)`

### Get Session Archive

`GET /api/v1/sessions/{session_id}/archives/{archive_id}` · Auth: `USER / ADMIN`

Reads one archive's status, summaries, raw messages, and `messages_sha256` (including failed or pending archives for pre-retry inspection).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `archive_id` | Path | string | Yes | — | Archive ID, e.g. `archive_002` |

**Request**

```bash
curl http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002 -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "archive_id": "archive_002",
    "status": "completed",
    "abstract": "User discussed deployment and authentication setup.",
    "overview": "# Session Summary\n\nUser discussed deployment and auth setup.",
    "messages_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "messages": [
      {"id": "msg_archive_1", "role": "user", "parts": [{"type": "text", "text": "How should I deploy this service?"}], "created_at": "2026-03-24T08:55:01Z"}
    ]
  }
}
```

**Response fields**: `status` (`"completed"` \| `"failed"` \| `"pending"`), `abstract` and `overview` (empty strings on WM-disabled completed archives; never generated on read), `messages_sha256` (pass verbatim to Retry Session Archive), `messages[]`, and optional `failure` on failed archives. Errors: `404 NOT_FOUND` (missing, corrupt, or completed archive lacking a required overview).
**SDK**: Python `client.get_session_archive(session_id, archive_id)` · TypeScript `client.getSessionArchive(sessionId, archiveId)` · Go `client.GetSessionArchive(ctx, sessionID, archiveID)`

### Retry Session Archive

`POST /api/v1/sessions/{session_id}/archives/{archive_id}/retry` · Auth: `USER / ADMIN`

Re-enqueues Phase 2 processing for a failed or ownerless Phase 1 archive using a SHA-256 hash lock over `messages.jsonl`. Does not rebuild Working Memory for later archives, and extracts against the current memory state (review `memory_diff.json` afterwards).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `archive_id` | Path | string | Yes | — | Archive ID matching `^archive_[0-9]+$` |
| `expected_messages_sha256` | Body | string | Yes | — | 64-char lowercase hex SHA-256 copied verbatim from `messages_sha256` in Get Session Archive |
| `allow_ownerless_ready` | Body | bool | No | `false` | Permit recovering a Phase 1 ready archive with no queue or task owner |
| `allow_cancelled_failure` | Body | bool | No | `false` | Permit retrying a failed archive whose recorded failure is cancellation |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002/retry \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"expected_messages_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "status": "accepted",
    "task_id": "0b6c1234",
    "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_002",
    "previous_task_id": "9f1e5678",
    "recovery_kind": "failed",
    "completed_memory_steps": {}
  }
}
```

**Response fields**: Poll `GET /api/v1/tasks/{task_id}` until `completed`; recorded `completed_memory_steps` are skipped so durable memory updates are not applied twice. Returns `status: "skipped"` (`reason`: `already_covered`, `archive_owned`, `session_busy`) while still owned. Errors: `412 FAILED_PRECONDITION` (already completed, hash mismatch, cancelled without opt-in, or `memory_diff.json` without durable progress).
**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

## Session History

### Query Session History

`POST /api/v1/sessions/history` · Auth: `USER / ADMIN`

Performs a read-only linear scan across all archives with `messages.jsonl` plus the deduplicated live tail, expanding externalized tool outputs and applying read-time privacy masking (never creates a session; same backend as MCP `session_history`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `action` | Body | string | Yes | — | `"search"`, `"read"`, or `"overview"` |
| `session` | Body | string | Yes | — | Comma-separated session IDs, newest first (max 10 used; max 2,000 chars) |
| `query` | Body | string | Conditional | `""` | Required for `search`: case-insensitive literal substring (max 500 chars; multi-word fallback matches items containing all words) |
| `role` | Body | string | No | `""` | `search` filter: `"user"`, `"assistant"`, or `"tool"` (tool-result-only user messages count as `"tool"`) |
| `from_id` | Body | string | No | `""` | `search` inclusive lower item ID bound (max 140 chars) |
| `to_id` | Body | string | No | `""` | `search` inclusive upper item ID bound (max 140 chars) |
| `id` | Body | string | Conditional | `""` | Required for `read`: item ID `<sha256_6>#<pos>` (also accepts `#<pos>` or `<pos>`; live tail under `turn_budget` uses `~` prefix) |
| `before` | Body | int | No | `0` | `read`: preceding neighboring items (`0`–`20`, each capped at ~400 tokens) |
| `after` | Body | int | No | `0` | `read`: following neighboring items (`0`–`20`, each capped at ~400 tokens) |
| `offset` | Body | int | No | `0` | `read`: exact character offset in rendered text (such as `@offset` from `search`) |
| `limit` | Body | int | No | Per action | `search`: max lines (`20`, max `50`); `read`: max chars (`4000`, max `16000`); `overview`: max archive rows (`10`, max `30`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/history \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"action": "search", "session": "a1b2c3d4", "query": "ECONNREFUSED", "limit": 5}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "text": "Session a1b2c3d4 = 7dcf40: 3 items (7dcf40#1 to 7dcf40#3).\n[7dcf40#2 @150] assistant · 2026-11-01T10:00:10Z\n| Error: connect ECONNREFUSED 10.0.3.7:5432",
    "ids": ["7dcf40#2"],
    "has_more": false
  }
}
```

**Response fields**: `text` (model-facing rendered output, capped at ~4,000 tokens; scan cap ~32 MB; <code v-pre>{{ov_privacy:…}}</code> placeholders are never resolved), `ids[]`, and `has_more`. Missing sessions or bad arguments return HTTP `200` with diagnostic details inside `result.text`.
**SDK**: HTTP & MCP `session_history` (no Python, TypeScript, or Go wrapper)

## Externalized Tool Results

### List Tool Results

`GET /api/v1/sessions/{session_id}/tool-results` · Auth: `USER / ADMIN`

Lists large tool outputs externalized from a session's messages.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `tool_name` | Query | string | No | `null` | Filter results by tool name |
| `limit` | Query | int | No | `50` | Maximum results to return (`>= 1`) |

**Request**

```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results \
  -H "X-API-Key: your-key" --data-urlencode "tool_name=search" --data-urlencode "limit=50"
```

**Response**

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
        "storage_uri": "viking://user/alice/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3",
        "offset_unit": "unicode_code_point"
      }
    ]
  }
}
```

**Response fields**: `tool_results[]` entries provide `tool_result_id`, `tool_name`, `original_chars`, `preview_chars`, `mime_type`, `synopsis_kind`, `storage_uri`, and `offset_unit`. Errors: `404 NOT_FOUND` if the session does not exist.
**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

### Read Tool Result

`GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}` · Auth: `USER / ADMIN`

Reads a chunk of one externalized tool result by Unicode code-point range. Returned text may contain privacy placeholders; restore original values via the [Content API](content.md).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `tool_result_id` | Path | string | Yes | — | Externalized tool result ID |
| `offset` | Query | int | No | `0` | Starting Unicode code-point offset (`>= 0`) |
| `limit` | Query | int | No | `20000` | Maximum Unicode characters (`>= 0`, or `-1` to read to the end) |
| `include_metadata` | Query | bool | No | `true` | Include `metadata` object in the response |

**Request**

```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3 \
  -H "X-API-Key: your-key" --data-urlencode "offset=0" --data-urlencode "limit=20000"
```

**Response**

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
    "metadata": {"tool_name": "search", "mime_type": "text/plain", "sha256": "e3b0c44298fc1c149afbf4c8996fb924"}
  }
}
```

**Response fields**: `content`, `offset`, `limit`, `offset_unit` (`"unicode_code_point"`), `total_chars`, `has_more`, and optional `metadata` (omitted when `include_metadata=false`). Continue reading by adding the Unicode character length of `content` to `offset`. Errors: `400 INVALID_ARGUMENT` (`limit < -1`), `404 NOT_FOUND`.
**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

### Search Tool Result

`GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={q}` · Auth: `USER / ADMIN`

Searches within one externalized tool result and returns matching Unicode offsets with surrounding snippets.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | — | Session ID |
| `tool_result_id` | Path | string | Yes | — | Externalized tool result ID |
| `q` | Query | string | Yes | — | Non-empty search query (`min_length=1`) |
| `limit` | Query | int | No | `20` | Maximum matches returned (`>= 1`) |
| `context_chars` | Query | int | No | `300` | Context characters around each match (`>= 0`) |

**Request**

```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3/search \
  -H "X-API-Key: your-key" --data-urlencode "q=authentication" --data-urlencode "limit=20"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "tool_result_id": "tr_search_a1b2c3",
    "matches": [
      {"offset": 1284, "offset_unit": "unicode_code_point", "snippet": "...authentication failed..."}
    ]
  }
}
```

**Response fields**: `tool_result_id` and `matches[]` (`offset`, `offset_unit`, `snippet`); pass `offset` directly to Read Tool Result to inspect more context. Errors: `400 INVALID_ARGUMENT` (empty `q`), `404 NOT_FOUND`.
**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

## Related Documentation

- [Memory & Agent Evolution API](memory.md)
- [HTTP API & SDK Conventions](overview.md)
- [System, Tasks & Observability API](system-and-ops.md)
- [Content API](content.md)
- [Memory and Sessions Guide](../../features/memory-and-sessions.md)
- [CLI Command Reference](../cli/ov.md)
