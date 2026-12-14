# Sessions

Sessions store conversation messages, track context usage, and archive history for asynchronous long-term memory extraction. They use tiered storage—L0 (`.abstract.md`), L1 (`.overview.md`), and L2 (`messages.jsonl`)—under the authenticated user's canonical URI `viking://user/{user_id}/sessions/{session_id}` (URI-based APIs also accept the `viking://~/sessions/{session_id}` home alias).

For authentication, SDK initialization, response envelopes, and error codes, see [API Overview](01-overview.md).

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/v1/sessions` | `USER / ADMIN` | Create a session |
| `GET` | `/api/v1/sessions` | `USER / ADMIN` | List sessions for the current user |
| `GET` | `/api/v1/sessions/{session_id}` | `USER / ADMIN` | Get session metadata and usage stats |
| `PATCH` | `/api/v1/sessions/{session_id}/config` | `USER / ADMIN` | Partially update mutable session config |
| `DELETE` | `/api/v1/sessions/{session_id}` | `USER / ADMIN` | Delete a session and its archives |
| `POST` | `/api/v1/sessions/{session_id}/messages` | `USER / ADMIN` | Append one message |
| `POST` | `/api/v1/sessions/{session_id}/messages/batch` | `USER / ADMIN` | Append 1–100 messages in one request |
| `POST` | `/api/v1/sessions/{session_id}/commit` | `USER / ADMIN` | Archive messages and queue Phase 2 extraction |
| `GET` | `/api/v1/sessions/{session_id}/context` | `USER / ADMIN` | Assemble budgeted LLM context |
| `GET` | `/api/v1/sessions/{session_id}/archives/{archive_id}` | `USER / ADMIN` | Read one archive and its SHA-256 hash |
| `POST` | `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | `USER / ADMIN` | Retry failed or ownerless Phase 2 processing |
| `POST` | `/api/v1/sessions/history` | `USER / ADMIN` | Search, read, or overview saved session history |
| `GET` | `/api/v1/sessions/{session_id}/tool-results` | `USER / ADMIN` | List externalized tool results |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | `USER / ADMIN` | Read one tool result by Unicode range |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={query}` | `USER / ADMIN` | Search within one externalized tool result |

## Session Lifecycle

### Create Session

`POST /api/v1/sessions` · Auth: `USER / ADMIN`

Creates a session with an auto-generated or caller-supplied ID and optional memory, extraction, and auto-commit policies.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Body | string | No | Auto-generated | Custom session ID |
| `memory_policy` | Body | object | No | `null` | Optional `self`/`peer` write switches, `working_memory.enabled` (default `false`; set `true` for archive/checkpoint summaries), and top-level `memory_types` (`null` allows all enabled schemas; `experiences` activates `cases` and `trajectories`, otherwise explicit `cases`/`trajectories` are ignored). Use JSON booleans (legacy boolean-like values such as `"false"` emit a deprecation warning); invalid shapes or unknown types fail with `InvalidArgumentError` |
| `auto_commit_policy` | Body | object | No | Inherited | Optional overrides merged onto defaults, clamped to bounds, and persisted to metadata: `pending_token_threshold` (default `150000`, `0`–`1000000`, strictly greater triggers post-write commit), `message_count_threshold` (`100`, `0`–`1000`, strictly greater triggers post-write commit), `idle_timeout_seconds` (`86400`, `0` off or `300`–`604800`; requires server `memory.session_auto_commit.enabled`, archives full backlog ignoring `keep_recent_count`; legacy stored `< 300` remains readable), `keep_recent_count` (`0`, `0`–`500`, retained on threshold commits), `min_commit_interval_seconds` (`0`, `0`–`604800`, throttle). Omitted inherits `server.user_config_defaults.auto_commit_policy`, then `memory.session_auto_commit.enabled`. Unknown keys fail with `InvalidArgumentError` |
| `memory_extraction_config` | Body | object | No | `null` | Default extraction settings, e.g. `{"events": {"tags": ["team=search"]}}` (`key=value` strings) |
| `telemetry` | Body | bool \| object | No | `false` | Pass `true` or `{"summary": true}` to include operation telemetry |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"session_id": "a1b2c3d4", "auto_commit_policy": {"pending_token_threshold": 8000, "message_count_threshold": 40, "idle_timeout_seconds": 600, "keep_recent_count": 10}}'
```
**Response**
```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": {"pending_token_threshold": 8000, "message_count_threshold": 40, "idle_timeout_seconds": 600, "keep_recent_count": 10, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": []}}
  }
}
```

**Response fields**: `session_id`, canonical `uri`, `user`, effective `auto_commit_policy` (`null` when disabled), and `memory_extraction_config`. Errors: `400 INVALID_ARGUMENT` (invalid `memory_policy`, unknown `auto_commit_policy` key, or `idle_timeout_seconds` in `1..299`).

**SDK**: Python `client.create_session(session_id=..., options={"memory_policy": ..., "auto_commit_policy": ..., "memory_extraction_config": ..., "telemetry": ...})` · TypeScript `client.createSession({ sessionId, memoryPolicy, autoCommitPolicy, memoryExtractionConfig, telemetry })` · Go `client.CreateSession(ctx, &CreateSessionOptions{SessionID, MemoryPolicy, AutoCommitPolicy, DisableAutoCommit, MemoryExtractionConfig, Telemetry})`

### List Sessions

`GET /api/v1/sessions` · Auth: `USER / ADMIN`

Lists all sessions belonging to the authenticated user.

**Request**
```bash
curl -X GET http://localhost:1933/api/v1/sessions -H "X-API-Key: your-key"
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

**Response fields**: Array of `{session_id, uri, is_dir}` objects.

**SDK**: Python `client.list_sessions()` · TypeScript `client.listSessions()` · Go `client.ListSessions(ctx)`

### Get Session

`GET /api/v1/sessions/{session_id}` · Auth: `USER / ADMIN`

Returns session metadata, message counts, commit history, token usage, and effective policies, with optional auto-creation.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `auto_create` | Query | bool | No | `false` | Create the session if it does not exist |

**Request**
```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4?auto_create=false" -H "X-API-Key: your-key"
```
**Response**
```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4", "uri": "viking://user/alice/sessions/a1b2c3d4",
    "created_at": "2026-03-23T10:00:00+08:00", "updated_at": "2026-03-23T11:30:00+08:00",
    "message_count": 5, "total_message_count": 20, "commit_count": 3, "pending_tokens": 450,
    "memories_extracted": {"profile": 1, "preferences": 2, "entities": 3, "events": 1, "identity": 1, "soul": 1, "cases": 2, "trajectories": 1, "experiences": 2, "tools": 0, "skills": 0, "total": 14},
    "last_commit_at": "2026-03-23T11:00:00+08:00",
    "llm_token_usage": {"prompt_tokens": 5200, "completion_tokens": 1800, "total_tokens": 7000, "cached_tokens": 1200, "reasoning_tokens": 800},
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 100, "idle_timeout_seconds": 86400, "keep_recent_count": 0, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": []}}
  }
}
```

**Response fields**: `message_count` (current live unarchived messages), `total_message_count` (archived + live; older sessions may omit), `commit_count`, `memories_extracted`, `last_commit_at`, `llm_token_usage`, `pending_tokens`, effective `auto_commit_policy` (`null` when disabled), and `memory_extraction_config`. Errors: `404 NOT_FOUND` when missing and `auto_create=false`.

**SDK**: Python `client.get_session(session_id=..., auto_create=False)` · TypeScript `client.getSession(sessionId, autoCreate)` · Go `client.GetSession(ctx, sessionID, &GetSessionOptions{AutoCreate})`

### Update Session Config

`PATCH /api/v1/sessions/{session_id}/config` · Auth: `USER / ADMIN`

Partially updates mutable settings of an existing session (only `/config` accepts `PATCH`, not `/api/v1/sessions/{session_id}`). Saving an `auto_commit_policy` immediately checks the uncommitted backlog and triggers a background commit if already over threshold; an empty `{}` body is a valid no-op.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `memory_extraction_config` | Body | object | No | Omitted | Supports `events.tags` (`key=value` array, trimmed and deduplicated by exact key). Omit to preserve; pass `[]` to clear |
| `auto_commit_policy` | Body | object \| null | No | Omitted | Merges supplied fields onto current policy using Create Session bounds; pass `null` to disable auto-commit; omit to leave unchanged. Individual policy fields cannot be `null` |
| `telemetry` | Body | bool \| object | No | `false` | Pass `true` or `{"summary": true}` to include operation telemetry |

**Request**
```bash
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"memory_extraction_config": {"events": {"tags": ["team=search", "channel=app"]}}, "auto_commit_policy": {"message_count_threshold": 25}, "telemetry": true}'
```
**Response**
```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 25, "idle_timeout_seconds": 86400, "keep_recent_count": 0, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": ["team=search", "channel=app"]}}
  },
  "telemetry": {"id": "tm_xxx", "summary": {"operation": "session.update_config", "status": "ok", "duration_ms": 4.2}}
}
```

**Response fields**: `session_id`, effective `auto_commit_policy` (with defaults filled in, or `null` when disabled), `memory_extraction_config`, and optional `telemetry`. Errors: `400 INVALID_ARGUMENT` (unknown request fields, `null` policy sub-field, invalid tags), `404 NOT_FOUND`.

**SDK**: Python `client.update_session_config(session_id=..., options={"memory_extraction_config": ..., "auto_commit_policy": ..., "telemetry": ...})` · TypeScript `client.updateSessionConfig(sessionId, { memoryExtractionConfig, autoCommitPolicy, telemetry })` · Go `client.UpdateSessionConfig(ctx, sessionID, &UpdateSessionConfigOptions{MemoryExtractionConfig, AutoCommitPolicy, Telemetry})`

### Delete Session

`DELETE /api/v1/sessions/{session_id}` · Auth: `USER / ADMIN`

Permanently deletes the session directory, including live messages, archives, and session audit records (no undo). Long-term memories already extracted into user or Peer memory directories and the corresponding Privacy config (`category=session`, `target_key=session_id`) are retained.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID to delete |

**Request**
```bash
curl -X DELETE http://localhost:1933/api/v1/sessions/a1b2c3d4 -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": {"session_id": "a1b2c3d4"}}
```

**Response fields**: `session_id` of the deleted session. Errors: `404 NOT_FOUND`.

**SDK**: Python `client.delete_session(session_id=...)` · TypeScript `client.deleteSession(sessionId)` · Go `client.DeleteSession(ctx, sessionID)`

## Messages & Commits

### Add Message

`POST /api/v1/sessions/{session_id}/messages` · Auth: `USER / ADMIN`

Appends one message to a session (auto-creating the session if missing) in simple text mode (`content`) or structured Parts mode (`parts`, which takes precedence if both are supplied). Supported part objects: `{"type": "text", "text": "..."}`, `{"type": "image_url", "image_url": {"url": "...", "detail": "auto"}}` (described by VLM during extraction), `{"type": "context", "uri": "...", "context_type": "resource|memory|skill", "abstract": "..."}`, and `{"type": "tool", "tool_id": "...", "tool_name": "...", "skill_uri": "...", "tool_input": {...}, "tool_status": "pending|running|completed|error", "tool_output": "..."}`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `role` | Body | string | Yes | — | `"user"` or `"assistant"` |
| `content` | Body | string | Conditional | `null` | Plain text message (simple mode; required unless `parts` is set) |
| `parts` | Body | array | Conditional | `null` | List of part dicts (Python SDK also accepts `TextPart`, `ImagePart`, `ContextPart`, `ToolPart`); takes precedence over `content` |
| `peer_id` | Body | string | No | `null` | Optional stable interaction peer identity |
| `created_at` | Body | string | No | `null` | Optional ISO 8601 message timestamp |
| `turn_id` | Body | string | No | `null` | Logical turn identifier |
| `message_kind` | Body | string | No | `null` | `"user_query"`, `"assistant_step"`, `"tool_transport"`, or `"checkpoint"` |
| `source_message_ids` | Body | string[] | No | `null` | Source message IDs for derived messages |
| `interrupted` | Body | bool | No | `false` | Marks an assistant reply that stopped before completion; partial content and flag are preserved on history reads |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"role": "assistant", "parts": [{"type": "text", "text": "Based on the auth guide..."}, {"type": "context", "uri": "viking://resources/docs/auth/", "context_type": "resource", "abstract": "Auth guide"}]}'
```
**Response**
```json
{"status": "ok", "result": {"session_id": "a1b2c3d4", "message_count": 2, "pending_tokens": 180}}
```

**Response fields**: `session_id`, current live `message_count`, and post-write `pending_tokens`. Errors: `400 INVALID_ARGUMENT` (neither `content` nor `parts`, or invalid part/URI).

**SDK**: Python `client.add_message(session_id=..., role=..., content=..., parts=..., peer_id=..., options={"created_at": ..., "turn_id": ..., "message_kind": ..., "source_message_ids": ..., "telemetry": ...})` · TypeScript `client.addMessage(sessionId, { role, content, parts, peerId, createdAt, turnId, messageKind, sourceMessageIds, telemetry })` · Go `client.AddMessage(ctx, sessionID, role, AddMessageOptions{Content, Parts, PeerID, CreatedAt, TurnID, MessageKind, SourceMessageIDs, Telemetry})`

### Batch Add Messages

`POST /api/v1/sessions/{session_id}/messages/batch` · Auth: `USER / ADMIN`

Appends 1 to 100 messages in a single request (auto-creating the session if missing), reducing round trips and I/O compared with repeated single writes. Each item accepts the exact same fields as [Add Message](#add-message), including `parts` and `interrupted: true`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `messages` | Body | array | Yes | — | Message objects (max 100 per request; call in batches for larger imports) |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages/batch \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"messages": [{"role": "user", "content": "How do I authenticate?"}, {"role": "assistant", "content": "Use OAuth 2.0."}]}'
```
**Response**
```json
{"status": "ok", "result": {"session_id": "a1b2c3d4", "message_count": 5, "added": 2, "pending_tokens": 310}}
```

**Response fields**: `session_id`, current live `message_count`, `added` count, and post-write `pending_tokens`. Errors: `400 INVALID_ARGUMENT` (`> 100` messages or invalid message item).

**SDK**: Python `client.batch_add_messages(session_id=..., messages=[...], options={"telemetry": ...})` · TypeScript `client.batchAddMessages(sessionId, messages, { telemetry })` · Go `client.BatchAddMessages(ctx, sessionID, messages, &BatchAddMessagesOptions{Telemetry})`

### Commit Session

`POST /api/v1/sessions/{session_id}/commit` · Auth: `USER / ADMIN`

Runs a two-phase commit (replacing the removed standalone `extract` endpoint): Phase 1 synchronously splits messages by retention policy, writes the archive and recovery records, enqueues Phase 2, and keeps retained messages live; Phase 2 asynchronously extracts long-term memories (preserving `viking://resources/...` references as Markdown links and `MEMORY_FIELDS.resource_refs`) and generates Working Memory summaries only when the effective WM policy is enabled (default `false`). Effective policy resolves in order: Session `.meta.json` -> `settings/user_config.json` -> kernel default, and is frozen into the queued task. Phase 2 executes serially per archive (`archive_{N+1}` waits for `archive_N/.done`); an unresolved failed archive blocks subsequent commits with `FAILED_PRECONDITION`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID to commit |
| `keep_recent_count` | Body | int | No | `0` | Recent live messages retained unarchived (`0`–`10000`; `0` archives all) |
| `enable_working_memory` | Body | bool \| null | No | `null` | Strict JSON boolean overriding only WM generation for this commit (`null`/omitted inherits policy; strings/numbers rejected); echoed as `effective_enable_working_memory` |
| `reset_context` | Body | bool | No | `false` | HTTP-only: archive all live messages, then append a boundary archive containing only `.done` (`context_reset`), clearing injected context while keeping session ID, raw history, and long-term memories. Requires `keep_recent_count=0` and no `retention_mode`; idempotent if newest archive is already a reset boundary |
| `retention_mode` | Body | string | No | `null` | Set `"turn_budget"` to opt into logical turn retention (`keep_recent_turn_count`, `retained_message_token_budget`, `min_raw_tail_steps`) |
| `keep_recent_turn_count` | Body | int | No | `null` | Max newest logical user turns retained (`0`–`10000`; requires `retention_mode="turn_budget"`) |
| `retained_message_token_budget` | Body | int | No | `null` | Token budget for retained messages and checkpoint (`>= 1`; requires `retention_mode="turn_budget"`) |
| `min_raw_tail_steps` | Body | int | No | `null` | Minimum latest atomic assistant steps kept raw (`0`–`10000`; requires `retention_mode="turn_budget"`) |
| `session_window_context` | Body | int | No | `null` | Model context window used to derive WM budgets (`>= 1`); optional ratios `summary_token_ratio`, `retained_token_ratio`, and `reasoning_effort` |
| `extraction_metadata` | Body | object | No | `null` | Per-commit overrides, e.g. `{"event": {"tags": ["team=search"]}}` (`[]` suppresses session default tags for this commit) |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry (covers Phase 1 submission only) |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"keep_recent_count": 0, "enable_working_memory": true}'
```
**Response**
```json
{
  "status": "ok",
  "result": {"session_id": "a1b2c3d4", "status": "accepted", "task_id": "uuid-xxx", "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001", "archived": true, "effective_enable_working_memory": true}
}
```

**Response fields**: Archived commits return `status: "accepted"`, `task_id` (poll `GET /api/v1/tasks/{task_id}`; `accepted` does not mean extraction finished), `archive_uri`, `archived: true`, and `effective_enable_working_memory`. Empty sessions or commits where all messages stay within `keep_recent_count` complete synchronously as no-ops with `status: "skipped"`, `task_id: null`, `archive_uri: null`, `archived: false`, and `reason` (e.g. `"no_messages"`). Errors: `400 INVALID_ARGUMENT`, `404 NOT_FOUND`, `412 FAILED_PRECONDITION` (prior failed archive).

**SDK**: Python `client.commit_session(session_id=..., keep_recent_count=0, options={"enable_working_memory": ..., "retention_mode": ..., "keep_recent_turn_count": ..., "retained_message_token_budget": ..., "min_raw_tail_steps": ..., "event_tags": ..., "telemetry": ...})` · TypeScript `client.commitSession(sessionId, { keepRecentCount, enableWorkingMemory, retentionMode, keepRecentTurnCount, retainedMessageTokenBudget, minRawTailSteps, eventTags, telemetry })` · Go `client.CommitSession(ctx, sessionID, &CommitSessionOptions{KeepRecentCount, RetentionMode, KeepRecentTurnCount, RetainedMessageTokenBudget, MinRawTailSteps, EventTags, Telemetry})`

## Context, Archives & History

### Get Session Context

`GET /api/v1/sessions/{session_id}/context` · Auth: `USER / ADMIN`

Assembles LLM context within `token_budget`: incomplete-archive and live `messages` are budgeted first (dropping or truncating as needed), and the remaining budget prioritizes `latest_archive_overview`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `token_budget` | Query | int | No | `128000` | Non-negative total token budget (`>= 0`) |

**Request**
```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4/context?token_budget=128000" -H "X-API-Key: your-key"
```
**Response**
```json
{
  "status": "ok",
  "result": {
    "latest_archive_overview": "# Session Summary\n\n**Overview**: User discussed deployment and auth setup.",
    "pre_archive_abstracts": [],
    "messages": [{"id": "msg_live_1", "role": "user", "parts": [{"type": "text", "text": "Current live message"}], "created_at": "2026-03-24T09:10:20Z"}],
    "estimatedTokens": 29,
    "stats": {"totalArchives": 2, "includedArchives": 0, "droppedArchives": 2, "failedArchives": 0, "activeTokens": 10, "archiveTokens": 19}
  }
}
```

**Response fields**: `latest_archive_overview` (latest completed archive overview if within budget), `pre_archive_abstracts` (always `[]`, kept for compatibility), `messages`, `estimatedTokens`, and `stats` (`includedArchives` counts `pre_archive_abstracts`, so inspect `latest_archive_overview` directly). Errors: `400 INVALID_ARGUMENT` (`token_budget < 0`), `404 NOT_FOUND`.

**SDK**: Python `client.get_session_context(session_id=..., token_budget=128000)` · TypeScript `client.getSessionContext(sessionId, tokenBudget)` · Go `client.GetSessionContext(ctx, sessionID, tokenBudget)`

### Get Session Archive

`GET /api/v1/sessions/{session_id}/archives/{archive_id}` · Auth: `USER / ADMIN`

Reads the full contents of a single archive independently of the bounded `/context` view. WM-disabled completed archives return raw `messages` with empty `abstract` and `overview` (no summary is generated on read); `failed` and `pending` archives also return raw `messages` plus optional `failure` for inspection before [Retry Session Archive](#retry-session-archive).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `archive_id` | Path | string | Yes | — | Archive ID, e.g. `archive_002` |

**Request**
```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002" -H "X-API-Key: your-key"
```
**Response**
```json
{
  "status": "ok",
  "result": {
    "archive_id": "archive_002", "status": "completed",
    "abstract": "User discussed deployment and authentication setup.",
    "overview": "# Session Summary\n\n**Overview**: User discussed deployment and auth setup.",
    "messages_sha256": "3f9a1b2c4d5e6f70819293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4",
    "messages": [{"id": "msg_archive_1", "role": "user", "parts": [{"type": "text", "text": "How should I deploy this service?"}], "created_at": "2026-03-24T08:55:01Z"}]
  }
}
```

**Response fields**: `archive_id`, `status` (`"completed"`, `"failed"`, or `"pending"`), `abstract`, `overview`, `messages_sha256` (SHA-256 of raw `messages.jsonl`; pass unchanged as `expected_messages_sha256` to retry), `messages`, and optional `failure`. Errors: `404 NOT_FOUND` (missing, corrupt, wrong session, or completed archive missing its required overview).

**SDK**: Python `client.get_session_archive(session_id=..., archive_id=...)` · TypeScript `client.getSessionArchive(sessionId, archiveId)` · Go `client.GetSessionArchive(ctx, sessionID, archiveID)`

### Retry Session Archive

`POST /api/v1/sessions/{session_id}/archives/{archive_id}/retry` · Auth: `USER / ADMIN`

Manually re-enqueues Phase 2 for a failed archive or an ownerless Phase 1-ready archive, authorized by the raw `messages.jsonl` SHA-256 from [Get Session Archive](#get-session-archive). Known trade-offs: Working Memory for later completed archives is not regenerated, and long-term extraction runs older messages against current memory state (review `memory_diff.json` afterward); steps already recorded in `completed_memory_steps` are not applied twice.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `archive_id` | Path | string | Yes | — | Archive ID matching `archive_NNN` |
| `expected_messages_sha256` | Body | string | Yes | — | 64-char lowercase hex `messages_sha256` from `get_session_archive()` |
| `allow_ownerless_ready` | Body | bool | No | `false` | Permit retrying a Phase 1-ready archive with no active owner |
| `allow_cancelled_failure` | Body | bool | No | `false` | Permit retrying an archive whose recorded failure is cancellation |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_003/retry \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"expected_messages_sha256": "3f9a1b2c4d5e6f70819293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4"}'
```
**Response**
```json
{
  "status": "ok",
  "result": {"status": "accepted", "task_id": "0b6c4e12-8a1f-4c9a-9e3a-1b2c3d4e5f6a", "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_003", "previous_task_id": "9f1e2d3c-4b5a-6789-abcd-ef0123456789", "recovery_kind": "failed", "completed_memory_steps": {}}
}
```

**Response fields**: `status: "accepted"` with `task_id` (track via [Background Tasks](17-tasks.md)), `archive_uri`, `previous_task_id`, `recovery_kind`, and `completed_memory_steps`; or `status: "skipped"` with `reason` (`"already_covered"`, `"archive_owned"`, or `"session_busy"`). Errors: `412 FAILED_PRECONDITION` (completed archive, hash mismatch, cancelled failure without opt-in, or `memory_diff.json` without durable long-term progress), `404 NOT_FOUND`.

**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

### Session History Lookup

`POST /api/v1/sessions/history` · Auth: `USER / ADMIN`

Read-only, unindexed linear lookup over all saved archives with `messages.jsonl` plus the live tail (deduplicated by message ID, expanding externalized tool outputs) returning model-facing text; backs the MCP tool `session_history` and never creates a session. All text passes through read-time privacy masking (values registered after storage appear as <code v-pre>{{ov_privacy:…}}</code> and are never resolved; messages too large to check render as unreadable, and over-limit tool outputs fall back to stored previews).

- **Item IDs**: `<6-hex-sha256-of-session_id>#<1-based-index>` (e.g. `7dcf40#870`; input accepts `#870` or `870` for the first session; `retention_mode="turn_budget"` prefixes live-tail IDs with `~`).
- **Actions**: `search` performs literal case-insensitive substring matching oldest-first over rendered text (tool names included; `*session_history` tool calls skipped; `@offset` addresses exact `read` offsets; lines `> 400` chars print `±200`-char windows; max 5 lines/item; multi-word phrases fall back to items containing all words; ~32 MB scan cap). `read` returns `[offset, offset+limit)` of one item with `| `-prefixed lines and up to 20 `before`/`after` neighbors (~400 tokens each). `overview` lists each archive range, live-tail range, and `<session_id>__subagent-...` sessions.
- **Bounds & errors**: Responses cap at ~4,000 tokens and report cut points inline. Max lengths: `query` 500, `id`/`from_id`/`to_id` 140, `session` 2,000 (string or comma-joined list; unknown keys ignored). Problems return HTTP 200 with diagnostics in `result.text`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `action` | Body | string | Yes | — | `"search"`, `"read"`, or `"overview"` |
| `session` | Body | string \| string[] | Yes | — | Session IDs, comma-separated, newest first (at most 10 used) |
| `query` | Body | string | Conditional | `""` | `search`: literal case-insensitive text (required for `search`) |
| `role` | Body | string | No | `""` | `search`: `"user"`, `"assistant"`, or `"tool"` (tool-result-only user messages count as `"tool"`) |
| `from_id` / `to_id` | Body | string | No | `""` | `search`: inclusive item ID bounds |
| `id` | Body | string | Conditional | `""` | `read`: target item ID |
| `before` / `after` | Body | int | No | `0` | `read`: neighboring items before/after (`0`–`20`) |
| `offset` | Body | int | No | `0` | `read`: exact character offset (e.g. `@offset` from `search`) |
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
    "text": "Session a1b2c3d4 = 7dcf40: 3 items (7dcf40#1 to 7dcf40#3).\nSearch \"ECONNREFUSED\": 2 matching lines, oldest first.\n[7dcf40#1 @0] user · 2026-11-01T10:00:00Z\n| Please fix the ECONNREFUSED error in deploy.sh\n[7dcf40#2 @150] assistant · 2026-11-01T10:00:10Z\n| Error: connect ECONNREFUSED 10.0.3.7:5432",
    "ids": ["7dcf40#1", "7dcf40#2"],
    "has_more": false
  }
}
```

**Response fields**: `text` (formatted model-facing history or diagnostics), `ids` (shown item IDs), and `has_more`.

**SDK**: HTTP / MCP (`session_history`) only (no Python, TypeScript, or Go wrapper)

## Tool Results

Externalized tool result endpoints are used by the Server and Web Studio (HTTP only).

### List Tool Results

`GET /api/v1/sessions/{session_id}/tool-results` · Auth: `USER / ADMIN`

Lists large tool outputs externalized from a session.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `tool_name` | Query | string | No | `null` | Filter by tool name |
| `limit` | Query | int | No | `50` | Maximum results (`>= 1`) |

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
    "tool_results": [{"tool_result_id": "tr_search_a1b2c3", "tool_name": "search", "original_chars": 48210, "preview_chars": 2000, "mime_type": "text/plain", "synopsis_kind": "text", "storage_uri": "viking://user/alice/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3", "offset_unit": "unicode_code_point"}]
  }
}
```

**Response fields**: `tool_results[]` entries with `tool_result_id`, `tool_name`, `original_chars`, `preview_chars`, `mime_type`, `synopsis_kind`, `storage_uri`, and `offset_unit`. Errors: `404 NOT_FOUND`. **SDK**: HTTP only

### Read Tool Result

`GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}` · Auth: `USER / ADMIN`

Reads a slice of an externalized tool result by Unicode code-point range. Returned content may contain privacy placeholders; restore sensitive values by reading the underlying file via the [Content API](12-content.md).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `tool_result_id` | Path | string | Yes | — | Externalized tool result ID |
| `offset` | Query | int | No | `0` | Starting Unicode code-point offset (`>= 0`) |
| `limit` | Query | int | No | `20000` | Maximum characters (`>= 0`, or `-1` to read to the end) |
| `include_metadata` | Query | bool | No | `true` | Include `metadata` in response |

**Request**
```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3 \
  -H "X-API-Key: your-key" --data-urlencode "offset=0" --data-urlencode "limit=20000"
```
**Response**
```json
{
  "status": "ok",
  "result": {"tool_result_id": "tr_search_a1b2c3", "content": "A chunk of the tool output...", "offset": 0, "limit": 20000, "offset_unit": "unicode_code_point", "total_chars": 48210, "has_more": true, "metadata": {"tool_name": "search", "mime_type": "text/plain", "sha256": "e3b0c44298fc1c149afbf4c8996fb924"}}
}
```

**Response fields**: `content`, `offset`, `limit`, `offset_unit`, `total_chars`, `has_more`, and optional `metadata` (omitted when `include_metadata=false`). Continue reading with `offset = previous_offset + len(content)`. Errors: `400 INVALID_ARGUMENT` (`limit < -1`), `404 NOT_FOUND`. **SDK**: HTTP only

### Search Tool Result

`GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={query}` · Auth: `USER / ADMIN`

Searches within one externalized tool result and returns matching Unicode offsets with surrounding context.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `session_id` | Path | string | Yes | — | Session ID |
| `tool_result_id` | Path | string | Yes | — | Externalized tool result ID |
| `q` | Query | string | Yes | — | Non-empty search text (`min_length=1`) |
| `limit` | Query | int | No | `20` | Maximum matches (`>= 1`) |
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
  "result": {"tool_result_id": "tr_search_a1b2c3", "matches": [{"offset": 1284, "offset_unit": "unicode_code_point", "snippet": "...authentication failed because..."}]}
}
```

**Response fields**: `tool_result_id` and `matches[]` (`offset`, `offset_unit`, `snippet`). Errors: `400 INVALID_ARGUMENT` (empty `q`), `404 NOT_FOUND`. **SDK**: HTTP only

<a id="get_task"></a><a id="list_tasks"></a><a id="built-in-memory-types"></a>

## Storage Layout & `memory_diff.json`

Each session under `viking://user/{user_id}/sessions/{session_id}/` stores `.abstract.md` (L0), `.overview.md` (L1), `.meta.json`, live `messages.jsonl`, `tools/{tool_id}/tool.json`, and `history/archive_NNN/` containing `messages.jsonl` (Phase 1), `.abstract.md`/`.overview.md` (Phase 2 when WM enabled), `.meta.json`, `memory_diff.json`, `.done`, or `.failed.json`. When Phase 2 long-term memory extraction runs, it writes `memory_diff.json` (all counts zero if no operations were applied or skipped):

```json
{
  "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [{"uri": "viking://user/alice/memories/profile.md", "memory_type": "profile", "after": "New content"}],
    "updates": [{"uri": "viking://user/alice/memories/preferences/project.md", "memory_type": "preferences", "before": "Old", "after": "New"}],
    "deletes": [{"uri": "viking://user/alice/memories/preferences/old.md", "memory_type": "preferences", "deleted_content": "Removed"}]
  },
  "skipped_operations": [{"memory_type": "events", "page_id": 101, "reason_code": "invalid_ranges", "reason": "No valid event range could be resolved"}],
  "summary": {"total_adds": 1, "total_updates": 1, "total_deletes": 1, "total_skipped": 1}
}
```

## Related Documentation

- [API Overview](01-overview.md) · [Session Management](../concepts/08-session.md) · [Context Types](../concepts/02-context-types.md)
- [Memory](16-memory.md) · [Retrieval](06-retrieval.md) · [Content](12-content.md) · [Background Tasks](17-tasks.md)
