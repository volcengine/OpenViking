---
description: HTTP API reference for long-term memory storage, extraction diff schema, legacy recall, rules entry points, and Agent Evolution endpoints.
---

# Memory & Agent Evolution API

Long-term memories are produced by [session commits](sessions.md), stored under canonical URI `viking://user/{user_id}/memories/` (URI-based APIs also accept the `viking://~/memories/` home alias; peer-enabled categories also store under `viking://user/{user_id}/peers/{peer_id}/memories/`), and read, edited, deleted, or searched via the [Content](content.md), [Filesystem](filesystem.md), and [Retrieval](retrieval.md) APIs.

For authentication, standard response envelopes, and error codes, see [HTTP API & SDK Conventions](overview.md). For workflow guides and architecture details, see [Memory and Sessions](../../features/memory-and-sessions.md) and [Context Extraction](../../concepts/extraction.md).

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/api/v1/search/recall` | `USER / ADMIN` | Deprecated preset over `POST /api/v1/search/search` (`mode="context"`) |
| `POST` | `/api/v1/compile` | `USER / ADMIN` | Submit a background rule compilation task ([Rules API](rules.md)) |
| `POST` | `/api/v1/rules/search` | `USER / ADMIN` | Retrieve active rules applicable to task context ([Rules API](rules.md)) |
| `GET` | `/api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}` | `USER / ADMIN` | List trajectories linked to explicit reads of an Experience |
| `GET` | `/api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}` | `USER / ADMIN` | Count outcome distribution for linked trajectories |
| `GET` | `/api/v1/agent-evolution/experiences/usage?experience_uri={experience_uri}` | `USER / ADMIN` | Count automatic recall and hook injection events for an Experience |

## Memory Storage & Extraction Diff

Built-in Self memory categories (actual extraction depends on `memory_policy`, Agent Evolution settings, and deployment templates; account template endpoints are in the [Admin API](admin.md)):

| Category | Canonical Self Path | Description |
|---|---|---|
| `profile` | `viking://user/{user_id}/memories/profile.md` | User profile information |
| `preferences` | `viking://user/{user_id}/memories/preferences/` | User preferences grouped by topic |
| `entities` | `viking://user/{user_id}/memories/entities/` | Important entities (people, projects) |
| `events` | `viking://user/{user_id}/memories/events/` | Significant events |
| `cases` | `viking://user/{user_id}/memories/cases/` | Trainable and evaluable task cases |
| `trajectories` | `viking://user/{user_id}/memories/trajectories/` | Reusable operation contracts distilled from task trajectories |
| `experiences` | `viking://user/{user_id}/memories/experiences/` | Reusable execution insights |
| `tools` | `viking://user/{user_id}/memories/tools/` | Tool usage knowledge (disabled by default) |
| `skills` | `viking://user/{user_id}/memories/skills/` | Skill workflow knowledge (disabled by default) |

- `memories/soul.md` holds static agent instructions initialized from defaults on workspace creation (or backfilled on the next self-memory commit if missing). Edit it via the [Content API](content.md); it is never auto-extracted or merged on commit, and existing `soul.md`/`identity.md` files stay untouched.
- When Phase 2 long-term memory extraction completes on `POST /api/v1/sessions/{session_id}/commit`, OpenViking writes `<archive_uri>/memory_diff.json` (even when all counts are zero). Read it via the [Content API](content.md):

```json
{
  "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [{"uri": "viking://user/alice/memories/profile.md", "memory_type": "profile", "after": "Backend engineer using Go."}],
    "updates": [{"uri": "viking://user/alice/memories/preferences/style.md", "memory_type": "preferences", "before": "Concise", "after": "Concise bullet points"}],
    "deletes": [{"uri": "viking://user/alice/memories/preferences/old.md", "memory_type": "preferences", "deleted_content": "Legacy note"}]
  },
  "skipped_operations": [{"memory_type": "events", "page_id": 101, "reason_code": "invalid_ranges", "reason": "No valid event range could be resolved"}],
  "summary": {"total_adds": 1, "total_updates": 1, "total_deletes": 1, "total_skipped": 1}
}
```

## Memory Recall

### Recall Context (Deprecated)

`POST /api/v1/search/recall` · Auth: `USER / ADMIN`

Deprecated compatibility preset over `POST /api/v1/search/search` (`mode="context"`) with `purpose="coding"` and v1 defaults. Responses carry `Deprecation: true` and `Link: </api/v1/search/search>; rel="successor-version"`; new integrations should call the [Retrieval API](retrieval.md) directly (server MCP exposes `search(mode="context")` with no separate `recall` tool).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `query` | Body | string | Yes | — | Recall query text |
| `quotas` | Body | object \| `null` | No | v1 defaults | Per-bucket caps overlaid onto v1 defaults; explicit `null` opts into `purpose` preset |
| `max_chars` | Body | int | No | `6500` | Legacy v1 alias folded to `max_tokens` (`max(64, round(max_chars / 4))`) when `max_tokens` is omitted |
| `min_score` | Body | float | No | `0.1` | Legacy v1 alias folded to `score_threshold` when `score_threshold` is omitted |
| `render` | Body | bool \| `"full"` \| `"compact"` | No | `true` | Legacy v1 alias: `false` omits rendered text; `"compact"` maps to `detail="abstract"` |
| `session_id` | Body | string | No | `null` | Session ID for query expansion and turn deduplication |
| `query_expansion` | Body | `"off"` \| `"auto"` | No | `"auto"` | Bounded session query expansion |
| `max_tokens` | Body | int | No | `1600` | Token budget (`64`–`32000`; overrides `max_chars`) |
| `purpose` | Body | `"chat"` \| `"coding"` | No | `"coding"` | Bucket preset used when `quotas` is `null` |
| `detail` | Body | string \| object | No | `null` | Global or per-category tier cap (`abstract`, `overview`, `full`) |
| `score_threshold` | Body | float | No | `0.1` | Minimum relevance score (overrides `min_score`) |
| `dedup_turns` | Body | int | No | `5` (with session) / `0` | Skip served URIs for next N recalls (`0`–`100`) |
| `exclude_uris` | Body | string[] | No | `[]` | Stateless URI exclusions (max 200) |
| `peer_scope` | Body | `"actor"` \| `"all"` | No | `"all"` | Peer visibility scope |
| `other_peer_penalty` | Body | float \| object | No | `null` | Score penalty for other-peer hits |
| `rewrite` | Body | bool \| `"auto"` | No | `false` | Server digest rewrite |
| `rewrite_max_bullets` | Body | int | No | `6` | Digest bullet ceiling (`1`–`20`) |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/recall \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query": "deployment auth conventions", "session_id": "a1b2c3d4", "max_tokens": 1600}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "entries": [
      {"uri": "viking://user/alice/memories/preferences/auth.md", "category": "preferences", "score": 0.78, "detail": "abstract", "text": "Prefer Bearer API keys.", "origin": "self"}
    ],
    "rendered": "<memory uri=\"viking://user/alice/memories/preferences/auth.md\" type=\"preferences\" score=\"0.78\" detail=\"abstract\">\nPrefer Bearer API keys.\n</memory>",
    "digest": "",
    "stats": {
      "candidates": 6,
      "returned": 1,
      "max_tokens": 1600,
      "used_tokens": 48,
      "deprecated": {"endpoint": "/api/v1/search/recall", "successor": "/api/v1/search/search", "successor_body": {"mode": "context"}, "aliases_used": []}
    }
  }
}
```

**Response fields**: Same context-assembly envelope as `POST /api/v1/search/search` (`mode="context"`), plus `stats.deprecated` (`endpoint`, `successor`, `successor_body`, `aliases_used`). Errors: `400 INVALID_ARGUMENT` (unknown top-level fields or unknown `quotas`/`detail` keys).
**SDK**: HTTP only (deprecated; migrate to `search` with `mode="context"`)

## Rules (Beta)

Compiled behavioral constraints live under `viking://user/{user_id}/memories/rules/`. See [Rules API (Beta)](rules.md) for lifecycle operations (`NEW`/`UPDATE`/`REPLACE`/`PAUSE`/`RESTORE`/`ARCHIVE`) and judge fallback details.

### Compile Rules

`POST /api/v1/compile` · Auth: `USER / ADMIN`

Submits rule instructions or text-parseable sources for background compilation into Markdown rules. Ordinary session commits do not trigger compilation.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `to` | Body | string | Yes | — | Current user's rules root, `viking://~/memories/rules` |
| `instruction` | Body | string | Conditional | `null` | Rule text or explicit lifecycle instruction (≤ 64,000 chars; non-empty after trimming when `from` is empty) |
| `from` | Body | array | Conditional | `[]` | Up to 16 text-parseable sources (`"viking://resources/standards"`, `{"resource_uri": ...}`, `{"path": ...}`, or `{"temp_file_id": ..., "source_name": ...}`); provide `instruction` or `from` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/compile \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"to":"viking://~/memories/rules","instruction": "Ask for confirmation before deleting files.", "from": []}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "rul_01j9x",
    "task_type": "rule_compile",
    "status": "pending",
    "resource_id": "viking://user/alice/memories/rules",
    "result": null,
    "error": null
  }
}
```

**Response fields**: Returns HTTP `202 Accepted` with a `rul_` task record. Poll `GET /api/v1/tasks/{task_id}` ([Tasks API](system-and-ops.md)) until `completed` (handling `failed`/`cancelled`), then wait for `result.write_result.task_id` (if present) before searching. Errors: `400 INVALID_ARGUMENT` on schema/length violations or unknown fields; background errors appear in `task.error` (`RULE_COMPILE_FAILED`).
**SDK**: Python `client.rule_compile(instruction=..., options=...)` · TypeScript — · Go —

### Search Rules

`POST /api/v1/rules/search` · Auth: `USER / ADMIN`

Semantically recalls Scenarios, filters unrelated situations, and returns matching active Rules with full stored Markdown text.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_context` | Body | string | Yes | — | Non-empty task goal, objects, planned actions, and known facts (1–64,000 chars) |
| `rule_probability_threshold` | Body | float | No | `0.65` | Inclusive `[0, 1]` applicability probability cutoff |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/rules/search \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"task_context": "Delete a generated file from the workspace.", "rule_probability_threshold": 0.65}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "rules": [
      {"atomic_id": "confirm-delete", "revision": 1, "scenario_id": "file-deletion", "probability": 0.92, "uri": "viking://user/alice/memories/rules/file-deletion/confirm-delete.md", "content": "# Confirm before deleting files\n\nAsk for confirmation before deleting files."}
    ],
    "scenarios": ["file-deletion"],
    "rendered": "# Applicable OpenViking Rules\n...",
    "delivery": {"complete": true, "rule_count": 1, "rendered_chars": 214},
    "scenario_selection": null
  }
}
```

**Response fields**: `rules[]` (`atomic_id`, `revision`, `scenario_id`, `probability`, `uri`, full `content`), `scenarios[]`, `rendered`, `delivery` (`complete`, `rule_count`, `rendered_chars`), `scenario_selection`, and optional `judge`/`warning`. Errors: `400 INVALID_ARGUMENT` on blank/overlong `task_context`, out-of-range threshold, or unknown fields.
**SDK**: Python `client.rule_search(task_context, options=...)` · TypeScript — · Go —

## Agent Evolution

Queries are restricted to Experiences and trajectories owned by the authenticated user. Linkage requires recording a successful OpenViking `read` via `POST /api/v1/sessions/{session_id}/messages` in a session commit that produces a trajectory (automatic recall and hook injection do not count; a read establishes linkage, not proof of causation).

### List Experience Trajectories

`GET /api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}` · Auth: `USER / ADMIN`

Returns a paginated list of trajectories produced by session commits that explicitly read the specified Experience.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `experience_uri` | Query | string | Yes | — | Experience file URI in the current user namespace (accepts `viking://~/memories/experiences/...`) |
| `limit` | Query | int | No | `50` | Page size (`1`–`1000`) |
| `offset` | Query | int | No | `0` | Zero-based result offset (`>= 0`) |
| `start_date` | Query | string | No | `null` | Earliest trajectory creation date, inclusive (UTC `YYYY-MM-DD`) |
| `end_date` | Query | string | No | `null` | Latest trajectory creation date, inclusive (UTC `YYYY-MM-DD`) |

**Request**

```bash
curl "http://localhost:1933/api/v1/agent-evolution/experiences/trajectories?experience_uri=viking://user/default/memories/experiences/exchange.md&limit=50&offset=0&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**Response**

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

**Response fields**: `items[]` includes only indexed fields present among `uri`, `name`, `description`, `created_at`, and `updated_at`; `total` counts linked trajectories (not raw `read` calls); `has_more` indicates additional pages. Errors: `400 INVALID_URI` / `INVALID_ARGUMENT`, `403 PERMISSION_DENIED`.
**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

### Get Experience Outcome Distribution

`GET /api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}` · Auth: `USER / ADMIN`

Counts trajectories linked to explicit reads of an Experience across all five outcome buckets via exact scalar-tag aggregation without loading each trajectory file.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `experience_uri` | Query | string | Yes | — | Experience file URI in the current user namespace |
| `start_date` | Query | string | No | `null` | Earliest trajectory creation date, inclusive (UTC `YYYY-MM-DD`) |
| `end_date` | Query | string | No | `null` | Latest trajectory creation date, inclusive (UTC `YYYY-MM-DD`) |

**Request**

```bash
curl "http://localhost:1933/api/v1/agent-evolution/experiences/outcomes?experience_uri=viking://user/default/memories/experiences/exchange.md&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**Response**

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

**Response fields**: `outcome_distribution[]` always returns all five buckets (`success`, `failure`, `partial`, `unknown`, `unfinished`). Legacy trajectories created before outcome tagging and not yet re-indexed are excluded. Errors: `400 INVALID_URI` / `INVALID_ARGUMENT`, `403 PERMISSION_DENIED`.
**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

### Get Experience Usage Counts

`GET /api/v1/agent-evolution/experiences/usage?experience_uri={experience_uri}` · Auth: `USER / ADMIN`

Counts automatic recall and hook injection events for the specified Experience. These usage counts include Experiences served without an explicit `read` and are separate from the linked trajectory counts above.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `experience_uri` | Query | string | Yes | — | Experience file URI in the current user namespace |
| `start_date` | Query | string | No | `null` | Earliest usage event date, inclusive (UTC `YYYY-MM-DD`) |
| `end_date` | Query | string | No | `null` | Latest usage event date, inclusive (UTC `YYYY-MM-DD`) |

**Request**

```bash
curl "http://localhost:1933/api/v1/agent-evolution/experiences/usage?experience_uri=viking://user/default/memories/experiences/exchange.md&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "available": true,
    "recall_count": 7,
    "inject_count": 2
  }
}
```

**Response fields**: When no Usage/Audit store is configured, `available` is `false` and both `recall_count` and `inject_count` are `0` (indicating usage is not persisted on the server, not that the Experience had zero uses). Errors: `400 INVALID_URI` / `INVALID_ARGUMENT`, `403 PERMISSION_DENIED`.
**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

## Related Documentation

- [Sessions API](sessions.md)
- [Retrieval API](retrieval.md)
- [Rules API (Beta)](rules.md)
- [Content API](content.md)
- [Admin API](admin.md)
- [Memory and Sessions Guide](../../features/memory-and-sessions.md)
