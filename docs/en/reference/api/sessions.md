---
description: HTTP API and SDK reference for session lifecycle, messages, context usage, two-phase commits, archives, history lookup, and tool results.
---

# Sessions API

Sessions manage conversation messages, track context usage, and archive conversations for background long-term memory extraction. All session endpoints are scoped to the authenticated user under canonical URI `viking://user/{user_id}/sessions/{session_id}` (URI-based APIs also accept the `viking://~/sessions/{session_id}` home alias).

For authentication, SDK client setup, standard response envelopes, and error codes, see [HTTP API & SDK Conventions](overview.md). For workflow walkthroughs and Working Memory guidance, see [Memory and Sessions](../../guides/features/memory-and-sessions.md).

## Endpoints

| Method | Path | SDK Method (Py / TS / Go) | Description |
| --- | --- | --- | --- |
| `POST` | `/api/v1/sessions` | `create_session` / `createSession` / `CreateSession` | Create a session |
| `GET` | `/api/v1/sessions` | `list_sessions` / `listSessions` / `ListSessions` | List sessions |
| `GET` | `/api/v1/sessions/{session_id}` | `get_session` / `getSession` / `GetSession` | Get session metadata & usage stats |
| `PATCH` | `/api/v1/sessions/{session_id}/config` | `update_session_config` / `updateSessionConfig` / `UpdateSessionConfig` | Update mutable session config |
| `DELETE` | `/api/v1/sessions/{session_id}` | `delete_session` / `deleteSession` / `DeleteSession` | Delete session and archives |
| `POST` | `/api/v1/sessions/{session_id}/messages` | `add_message` / `addMessage` / `AddMessage` | Append one message |
| `POST` | `/api/v1/sessions/{session_id}/messages/batch` | `batch_add_messages` / `batchAddMessages` / `BatchAddMessages` | Append 1–100 messages |
| `POST` | `/api/v1/sessions/{session_id}/commit` | `commit_session` / `commitSession` / `CommitSession` | Archive and queue extraction |
| `GET` | `/api/v1/sessions/{session_id}/context` | `get_session_context` / `getSessionContext` / `GetSessionContext` | Assemble budgeted LLM context |
| `GET` | `/api/v1/sessions/{session_id}/archives/{archive_id}` | `get_session_archive` / `getSessionArchive` / `GetSessionArchive` | Read archive and SHA-256 hash |
| `POST` | `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | HTTP only | Retry failed/ownerless Phase 2 |
| `POST` | `/api/v1/sessions/history` | HTTP & MCP `session_history` | Search/read/overview saved history |
| `GET` | `/api/v1/sessions/{session_id}/tool-results` | HTTP only | List externalized tool results |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | HTTP only | Read tool result by char range |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={q}` | HTTP only | Search within one tool result |

## Session Lifecycle

### Create Session

`POST /api/v1/sessions`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `session_id` | string | Auto-generated | Custom session ID |
| `memory_policy` | object | `null` | `self`/`peer` switches, `working_memory.enabled` (default `false`), and `memory_types` (`null` allows all enabled schemas; `experiences` activates `cases` and `trajectories`, otherwise explicit `cases`/`trajectories` are ignored). Use JSON booleans; unknown types return `INVALID_ARGUMENT`. |
| `auto_commit_policy` | object | Inherited | Overrides merged onto defaults and clamped to bounds. Omitted inherits `server.user_config_defaults.auto_commit_policy`, then `memory.session_auto_commit.enabled`. |
| `memory_extraction_config` | object | `null` | Mutable defaults, e.g. `{"events": {"tags": ["team=search"]}}` (strict `key=value` strings) |
| `telemetry` | bool \| object | `false` | Return operation telemetry summary (`true` or `{"summary": true}`) |

`auto_commit_policy` fields (all optional; unknown keys return `INVALID_ARGUMENT`):

| Field | Default | Bounds | Description |
| --- | --- | --- | --- |
| `pending_token_threshold` | `150000` | `0`–`1000000` | Trigger auto-commit after a write when pending tokens strictly exceed this value |
| `message_count_threshold` | `100` | `0`–`1000` | Trigger auto-commit after a write when live messages strictly exceed this value |
| `idle_timeout_seconds` | `86400` | `0` (off) or `300`–`604800` | Idle seconds before server scheduler commits full backlog (ignores `keep_recent_count`; also requires server `memory.session_auto_commit.enabled`) |
| `keep_recent_count` | `0` | `0`–`500` | Recent live messages retained on threshold-triggered auto-commit |
| `min_commit_interval_seconds` | `0` | `0`–`604800` | Minimum seconds between consecutive auto-commits |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"session_id": "a1b2c3d4", "auto_commit_policy": {"message_count_threshold": 40, "keep_recent_count": 10}}'
```

**Python SDK**

```python
session = client.create_session(
    session_id="a1b2c3d4",
    options={"auto_commit_policy": {"message_count_threshold": 40, "keep_recent_count": 10}},
)
```

**TypeScript SDK**

```typescript
const session = await client.createSession({ sessionId: "a1b2c3d4" });
```

**Go SDK**

```go
session, err := client.CreateSession(ctx, &openviking.CreateSessionOptions{SessionID: "a1b2c3d4"})
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 40, "idle_timeout_seconds": 86400, "keep_recent_count": 10, "min_commit_interval_seconds": 0}
  }
}
```

### List, Get, Update Config & Delete Session

- `GET /api/v1/sessions` — lists sessions (`session_id`, `uri`, `is_dir`).
- `GET /api/v1/sessions/{session_id}` — returns metadata, context usage (`pending_tokens`, `llm_token_usage`), message counts (`message_count` live; `total_message_count` cumulative), `commit_count`, `memories_extracted`, `last_commit_at`, and effective `auto_commit_policy` (`null` if disabled). Query `auto_create` (bool, default `false`) creates missing sessions; otherwise returns `404 NOT_FOUND`.
- `PATCH /api/v1/sessions/{session_id}/config` — partially updates `memory_extraction_config` (`events.tags`: strict `key=value`, trimmed/lowercased/deduplicated; `[]` clears), `auto_commit_policy` (object merges supplied fields with create bounds; `null` disables; individual fields cannot be `null`), and `telemetry` (`false`). Saving `auto_commit_policy` immediately evaluates pending backlog in the background. Only `/config` accepts `PATCH`; `{}` is a valid no-op; unknown fields are rejected.
- `DELETE /api/v1/sessions/{session_id}` — deletes the session directory, messages, archives, and session audit records with no undo. Extracted long-term memories and session Privacy config (`category=session`, `target_key=session_id`) remain.

**HTTP API**

```bash
curl http://localhost:1933/api/v1/sessions -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/sessions/a1b2c3d4?auto_create=false" -H "X-API-Key: your-key"
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"memory_extraction_config": {"events": {"tags": ["team=search"]}}, "auto_commit_policy": {"message_count_threshold": 25}}'
curl -X DELETE http://localhost:1933/api/v1/sessions/a1b2c3d4 -H "X-API-Key: your-key"
```

**Response** (`GET /api/v1/sessions/{session_id}`)

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "message_count": 5,
    "total_message_count": 20,
    "commit_count": 3,
    "pending_tokens": 450,
    "memories_extracted": {"profile": 1, "preferences": 2, "events": 1, "total": 4},
    "last_commit_at": "2026-03-23T11:00:00+08:00",
    "llm_token_usage": {"prompt_tokens": 5200, "completion_tokens": 1800, "total_tokens": 7000, "cached_tokens": 1200, "reasoning_tokens": 800},
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": null
  }
}
```

## Messages

### Add Message & Batch Add Messages

- Single: `POST /api/v1/sessions/{session_id}/messages` (auto-creates missing sessions)
- Batch (1–100 items): `POST /api/v1/sessions/{session_id}/messages/batch` with `{"messages": [...], "telemetry": false}`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `role` | string | Yes | `"user"` or `"assistant"` |
| `content` | string | Conditional | Simple text message; ignored if `parts` is also supplied |
| `parts` | array | Conditional | Structured part dicts (Python SDK also accepts `TextPart`, `ImagePart`, `ContextPart`, `ToolPart`) |
| `peer_id` | string | No | Stable interaction peer identity |
| `interrupted` | bool | No | Mark an assistant reply stopped mid-turn (default `false`; preserved on history reads) |
| `created_at` | string | No | Optional ISO 8601 timestamp |
| `turn_id` / `message_kind` / `source_message_ids` | string / array | No | Turn metadata (`message_kind`: `user_query`, `assistant_step`, `tool_transport`, `checkpoint`) |
| `telemetry` | bool \| object | No | Include operation telemetry summary (default `false`) |

Supported `parts` types: `text` (`text`), `image_url` (`image_url: {"url", "detail"}`, described by VLM during extraction), `context` (`uri`, `context_type`: `resource`\|`memory`\|`skill`, `abstract`), and `tool` (`tool_id`, `tool_name`, `skill_uri`, `tool_input`, `tool_status`: `pending`\|`running`\|`completed`\|`error`, `tool_output`).

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"role": "assistant", "parts": [{"type": "text", "text": "Use OAuth 2.0."}, {"type": "context", "uri": "viking://resources/docs/auth/", "context_type": "resource", "abstract": "Auth guide"}]}'

curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages/batch \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"messages": [{"role": "user", "content": "How do I authenticate?"}, {"role": "assistant", "content": "Use X-API-Key or Bearer tokens."}]}'
```

**Python SDK**

```python
client.add_message(session_id="a1b2c3d4", role="user", content="How do I authenticate?")
client.batch_add_messages(session_id="a1b2c3d4", messages=[{"role": "user", "content": "Next"}, {"role": "assistant", "content": "Answer"}])
```

**TypeScript SDK**

```typescript
await client.addMessage("a1b2c3d4", { role: "user", content: "How do I authenticate?" });
await client.batchAddMessages("a1b2c3d4", [{ role: "user", content: "Next" }, { role: "assistant", content: "Answer" }]);
```

**Go SDK**

```go
_, err := client.AddMessage(ctx, "a1b2c3d4", "user", openviking.AddMessageOptions{Content: openviking.String("How do I authenticate?")})
_, err = client.BatchAddMessages(ctx, "a1b2c3d4", []openviking.Message{{Role: "user", Content: openviking.String("Next")}}, nil)
```

**Response**

```json
{"status": "ok", "result": {"session_id": "a1b2c3d4", "message_count": 5, "added": 2}}
```

Single `add_message` omits `added`.

## Commit, Context & Archives

### Commit Session

`POST /api/v1/sessions/{session_id}/commit` runs two phases:
1. **Phase 1 (synchronous)**: Archives messages per retention policy and returns `status: "accepted"` with `task_id` and `archive_uri` (or `status: "skipped"`, `task_id: null`, `archived: false` on empty/retained no-op).
2. **Phase 2 (asynchronous)**: Extracts long-term memories (writing `memory_diff.json`; see [Memory API](memory.md)) and generates Working Memory summaries only when WM is enabled (default `false`). Phase 2 is serialized by archive order (`archive_N+1` waits for `archive_N/.done`).

The former standalone `extract` endpoint is removed; use `commit` and poll `GET /api/v1/tasks/{task_id}` ([Tasks API](system-and-ops.md)). An earlier failed archive without `.done` blocks subsequent commits with `FAILED_PRECONDITION` until resolved.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `keep_recent_count` | int | `0` | Live messages retained unarchived (`0`–`10000`; `0` archives all) |
| `enable_working_memory` | bool \| `null` | `null` | Per-commit WM override only; `null` resolves `.meta.json` → `settings/user_config.json` → kernel default (strings/numbers rejected; response includes `effective_enable_working_memory`) |
| `reset_context` | bool | `false` | HTTP only: archives all live messages and appends an empty `.done` boundary (`context_reset`) so future summaries stop inheriting pre-reset overviews. Requires `keep_recent_count=0` and no `retention_mode`. |
| `retention_mode` | `"turn_budget"` | `null` | Opt in to logical turn retention; required when setting `keep_recent_turn_count`, `retained_message_token_budget`, or `min_raw_tail_steps` |
| `extraction_metadata` | object | `null` | `{"event": {"tags": ["key=value"]}}` overrides session default event tags (`[]` disables default-tag injection) |
| `telemetry` | bool \| object | `false` | Include operation telemetry summary |

Optional WM tuning fields: `session_window_context`, `summary_token_ratio`, `retained_token_ratio`, `reasoning_effort`. Mentions of `viking://resources/...` in extracted memories are preserved as Markdown links and recorded in `MEMORY_FIELDS.resource_refs`.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"keep_recent_count": 0}'
curl http://localhost:1933/api/v1/tasks/{task_id} -H "X-API-Key: your-key"
```

**Python SDK**

```python
commit = client.commit_session(session_id="a1b2c3d4")
task = client.get_task(task_id=commit["task_id"]) if commit.get("task_id") else None
```

**TypeScript SDK**

```typescript
const commit = await client.commitSession("a1b2c3d4");
```

**Go SDK**

```go
commit, err := client.CommitSession(ctx, "a1b2c3d4", &openviking.CommitSessionOptions{KeepRecentCount: openviking.Int(0)})
```

**Response**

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

### Get Context, Read Archive & Retry Archive

- `GET /api/v1/sessions/{session_id}/context` — assembles prompt context within `token_budget` (query int, default `128000`, `>= 0`). Messages (incomplete-archive + live) are budgeted first; remainder goes to `latest_archive_overview`. `pre_archive_abstracts` stays `[]` for compatibility (check `latest_archive_overview` directly instead of `stats.includedArchives`). Returns `latest_archive_overview`, `pre_archive_abstracts`, `messages`, `estimatedTokens`, and `stats`.
- `GET /api/v1/sessions/{session_id}/archives/{archive_id}` — returns `archive_id`, `status` (`completed` \| `failed` \| `pending`), `abstract`, `overview`, `messages_sha256`, and `messages` (plus `failure` if failed). WM-disabled completed archives return empty `abstract`/`overview` without generating summaries on read. Returns `404 NOT_FOUND` if missing, corrupt, or missing a required overview.
- `POST /api/v1/sessions/{session_id}/archives/{archive_id}/retry` (HTTP only) — re-enqueues Phase 2 for a failed or ownerless Phase 1 archive. Body: `expected_messages_sha256` (required 64-hex SHA-256 copied verbatim from get-archive), `allow_ownerless_ready` (`false`), `allow_cancelled_failure` (`false`). Caveats: does not rebuild WM for later archives; extracts against current memory state (review `memory_diff.json`); returns `FAILED_PRECONDITION` on completed/hash-mismatch/cancelled-without-flag; returns `status: "skipped"` (`reason`: `already_covered`, `archive_owned`, `session_busy`) while owned; recorded `completed_memory_steps` are not re-applied.

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/sessions/a1b2c3d4/context?token_budget=128000" -H "X-API-Key: your-key"
curl http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002 -H "X-API-Key: your-key"
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002/retry \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"expected_messages_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}'
```

**Response** (`retry`)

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

## Session History

`POST /api/v1/sessions/history` performs a read-only linear scan across all archives with `messages.jsonl` plus the deduplicated live tail, expanding externalized tool outputs (same backend as MCP `session_history`). Never creates a session; caps scans at ~32 MB and responses at ~4,000 tokens; applies read-time privacy masking (<code v-pre>{{ov_privacy:…}}</code> placeholders are never resolved). Problems return HTTP `200` inside `result.text`.

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `action` | string | Yes | - | `"search"`, `"read"`, or `"overview"` |
| `session` | string | Yes | - | Comma-separated session IDs, newest first (max 10 used; max 2,000 chars) |
| `query` | string | For `search` | `""` | Case-insensitive literal substring (max 500 chars); multi-word fallback matches items containing all words |
| `role` | string | No | `""` | `search` filter: `"user"`, `"assistant"`, or `"tool"` (tool-result-only user messages count as `"tool"`) |
| `from_id` / `to_id` | string | No | `""` | `search` inclusive item ID bounds (max 140 chars each) |
| `id` | string | For `read` | `""` | Item ID `<sha256_6>#<pos>` (also accepts `#<pos>` or `<pos>`; live tail under `turn_budget` uses `~` prefix) |
| `before` / `after` | int | No | `0` | `read`: neighboring items (`0`–`20`, each capped at ~400 tokens) |
| `offset` | int | No | `0` | `read`: exact character offset in rendered text (such as `@offset` from `search`) |
| `limit` | int | No | Per action | `search`: max lines (`20`, max `50`); `read`: max chars (`4000`, max `16000`); `overview`: max archive rows (`10`, max `30`) |

**HTTP API**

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

## Externalized Tool Results

HTTP-only endpoints (no public SDK or CLI wrapper) for inspecting large tool outputs externalized from session messages:

| Endpoint | Query Parameters | Returns / Notes |
| --- | --- | --- |
| `GET /api/v1/sessions/{session_id}/tool-results` | `tool_name` (opt), `limit` (`50`) | `tool_results[]` with `tool_result_id`, `original_chars`, `storage_uri`, `offset_unit` |
| `GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | `offset` (`0`), `limit` (`20000`, `-1` to end), `include_metadata` (`true`) | Unicode code-point chunk (`content`, `total_chars`, `has_more`, `metadata`); restore placeholders via [Content API](content.md) |
| `GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={q}` | `q` (**required**), `limit` (`20`), `context_chars` (`300`) | `matches[]` with `offset`, `offset_unit`, and `snippet` |

**HTTP API**

```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results \
  -H "X-API-Key: your-key" --data-urlencode "tool_name=search" --data-urlencode "limit=50"
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3 \
  -H "X-API-Key: your-key" --data-urlencode "offset=0" --data-urlencode "limit=20000"
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3/search \
  -H "X-API-Key: your-key" --data-urlencode "q=authentication" --data-urlencode "limit=20"
```

**Response** (`search`)

```json
{
  "status": "ok",
  "result": {"tool_result_id": "tr_search_a1b2c3", "matches": [{"offset": 1284, "offset_unit": "unicode_code_point", "snippet": "...authentication failed..."}]}
}
```

## Related Documentation

- [Memory & Agent Evolution API](memory.md)
- [HTTP API & SDK Conventions](overview.md)
- [Background Tasks API](system-and-ops.md)
- [Resources & Content API](content.md)
- [Memory and Sessions Guide](../../guides/features/memory-and-sessions.md)
- [CLI Command Reference](../cli/ov.md)
