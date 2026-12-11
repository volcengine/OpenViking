---
description: HTTP API reference for long-term memory storage, extraction diff schema, memory recall, rules entry points, and Agent Evolution endpoints.
---

# Memory & Agent Evolution API

Long-term memories are produced by [session commits](sessions.md), stored in the user or peer memory namespace, and read, edited, deleted, or searched via the [Content](content.md), [Filesystem](filesystem.md), and [Retrieval](retrieval.md) APIs.

For authentication, standard response envelopes, and error codes, see [HTTP API & SDK Conventions](overview.md). For workflow guides and memory concepts, see [Memory and Sessions](../../guides/features/memory-and-sessions.md) and [Sessions and Memory Concepts](../../concepts/sessions-and-memory.md).

## Endpoints

| Method | Path | Description | Surface |
| --- | --- | --- | --- |
| `POST` | `/api/v1/search/recall` | Deprecated preset over `POST /api/v1/search/search` (`mode="context"`) | HTTP (deprecated) |
| `POST` | `/api/v1/rules/compile` | Submit a background rule compilation task | HTTP, Python ([Rules API](rules.md)) |
| `POST` | `/api/v1/rules/search` | Retrieve active rules applicable to task context | HTTP, Python ([Rules API](rules.md)) |
| `GET` | `/api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}` | List trajectories linked to reads of an Experience | HTTP only |
| `GET` | `/api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}` | Count outcome distribution for linked trajectories | HTTP only |

---

## Built-in Memory Types & Storage

Memories live under the authenticated user's canonical namespace `viking://user/{user_id}/memories/` (URI-based APIs also accept the `viking://~/memories/` home alias). Peer-enabled categories also store under `viking://user/{user_id}/peers/{peer_id}/memories/`.

| Category | Canonical Self Location | Description |
| --- | --- | --- |
| `profile` | `viking://user/{user_id}/memories/profile.md` | User profile information |
| `preferences` | `viking://user/{user_id}/memories/preferences/` | User preferences grouped by topic |
| `entities` | `viking://user/{user_id}/memories/entities/` | Important entities (people, projects) |
| `events` | `viking://user/{user_id}/memories/events/` | Significant events |
| `cases` | `viking://user/{user_id}/memories/cases/` | Trainable and evaluable task cases |
| `trajectories` | `viking://user/{user_id}/memories/trajectories/` | Reusable operation contracts distilled from task trajectories |
| `experiences` | `viking://user/{user_id}/memories/experiences/` | Reusable execution insights |
| `tools` | `viking://user/{user_id}/memories/tools/` | Tool usage knowledge (disabled by default) |
| `skills` | `viking://user/{user_id}/memories/skills/` | Skill workflow knowledge (disabled by default) |

Notes:
- Actual extraction depends on the effective `memory_policy` and Agent Evolution settings. Deployment templates can extend or override the registry; account template endpoints are documented in the [Admin API](admin.md).
- `memories/soul.md` stores static agent instructions initialized from defaults when a workspace is created (or backfilled on the next self-memory commit if missing). It is edited directly via the [Content/Filesystem APIs](content.md) and is never auto-extracted or merged on commit. Existing `soul.md` and `identity.md` files remain unchanged.
- To list, read, update, or delete individual memory files directly, call the [Filesystem API](filesystem.md) and [Content API](content.md).

---

## Extraction Diff (`memory_diff.json`)

When Phase 2 long-term memory extraction completes on `POST /api/v1/sessions/{session_id}/commit`, OpenViking writes `<archive_uri>/memory_diff.json` for auditing (an empty diff with zero counts is still written when extraction produces no changes). Read it through the [Content API](content.md).

| Field | Type | Description |
| --- | --- | --- |
| `archive_uri` | string | Archive directory URI for the commit |
| `extracted_at` | string | ISO 8601 extraction timestamp |
| `operations.adds` | array | Created memories (`uri`, `memory_type`, `after`) |
| `operations.updates` | array | Updated memories (`uri`, `memory_type`, `before`, `after`) |
| `operations.deletes` | array | Deleted memories (`uri`, `memory_type`, `deleted_content`) |
| `skipped_operations` | array | Intentionally skipped operations (`memory_type`, `page_id`, `reason_code`, `reason`); no file change |
| `summary` | object | Counters: `total_adds`, `total_updates`, `total_deletes`, `total_skipped` |

```json
{
  "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [{"uri": "viking://user/alice/memories/profile.md", "memory_type": "profile", "after": "Backend engineer using Go."}],
    "updates": [{"uri": "viking://user/alice/memories/preferences/style.md", "memory_type": "preferences", "before": "Concise", "after": "Concise bullet points"}],
    "deletes": []
  },
  "skipped_operations": [{"memory_type": "events", "page_id": 101, "reason_code": "invalid_ranges", "reason": "No valid event range could be resolved"}],
  "summary": {"total_adds": 1, "total_updates": 1, "total_deletes": 0, "total_skipped": 1}
}
```

---

## Memory Recall & Rules

### Memory Recall

Use `POST /api/v1/search/search` with `mode="context"` ([Retrieval API](retrieval.md)) to retrieve memories and assemble an injection-ready block. Server MCP exposes the same operation as `search(mode="context")`; there is no separate `recall` tool.

- **Deprecated**: `POST /api/v1/search/recall` is kept only for legacy callers as a thin preset over `search(mode="context")` with `purpose="coding"` and v1 defaults. Responses include header `Deprecation: true`. Do not use it in new integrations.

### Rules (Beta)

Compiled behavioral constraints are stored as Markdown under `viking://user/{user_id}/memories/rules`:

- `POST /api/v1/rules/compile` — accepts `instruction` (up to 64,000 chars) and/or up to 16 text-parseable `sources` (existing `resource_uri` or resource import request); returns HTTP `202` with a `rul_` background task (`task_type="rule_compile"`).
- `POST /api/v1/rules/search` — accepts required `task_context` (1–64,000 chars) and optional `rule_probability_threshold` (`0`–`1`, default `0.65`); returns HTTP `200` with active matching `rules`, `scenarios`, `rendered`, `delivery`, `scenario_selection`, and optional `judge`/`warning`.

See [Rules API (Beta)](rules.md) for full request/response contracts and error semantics.

---

## Agent Evolution

HTTP-only endpoints reporting trajectories linked to explicit reads of an Experience and their outcome distribution. All queries are restricted to Experiences and trajectories owned by the authenticated user.

**Linkage requirements**: The client/plugin must record a successful OpenViking `read` via `POST /api/v1/sessions/{session_id}/messages`, and the session commit containing that record must produce a trajectory (`viking://~/memories/experiences/...` resolves to the session owner's namespace). Automatic recall and hook injection do not count as explicit reads; commits that produce no trajectory do not increment `total`. A read establishes linkage, not proof that the agent followed the Experience or that it caused the outcome.

### List Experience Trajectories

`GET /api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}`

| Query Parameter | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `experience_uri` | string | Yes | - | Experience file URI in the current user namespace |
| `limit` | int | No | `50` | Page size (`1`–`1000`) |
| `offset` | int | No | `0` | Zero-based result offset |
| `start_date` | string | No | - | Earliest trajectory creation date, inclusive (UTC `YYYY-MM-DD`) |
| `end_date` | string | No | - | Latest trajectory creation date, inclusive (UTC `YYYY-MM-DD`) |

**HTTP API**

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

Each item includes only the indexed fields present among `uri`, `name`, `description`, `created_at`, and `updated_at`.

### Get Experience Outcome Distribution

`GET /api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}`

Counts linked trajectories across the five outcome buckets using exact scalar-tag aggregation (without loading every trajectory file). Accepts required `experience_uri` and optional inclusive UTC `YYYY-MM-DD` `start_date` / `end_date`.

**HTTP API**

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

Always returns all five buckets (`success`, `failure`, `partial`, `unknown`, `unfinished`). Legacy trajectories created before outcome tagging and not yet re-indexed are excluded.

## Related Documentation

- [Sessions API](sessions.md)
- [Retrieval API](retrieval.md)
- [Rules API (Beta)](rules.md)
- [Resources & Content API](content.md)
- [Admin, ACL & Privacy API](privacy.md)
- [Memory and Sessions Guide](../../guides/features/memory-and-sessions.md)
