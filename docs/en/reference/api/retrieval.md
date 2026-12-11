---
description: HTTP and SDK API reference for semantic find, session-aware and context-assembled search, Item Search, regex grep, and glob matching.
---

# Retrieval API

Semantic vector search, BM25 keyword search, context-budgeted assembly, Item aggregation, regex line search, and glob matching. See the [Retrieval & Recall Guide](../../guides/features/retrieval.md) for tuning and progressive reading workflows.

## Endpoints & Modes

| Method | Path | Purpose | Reranking |
|---|---|---|---|
| `POST` | `/api/v1/search/find` | Direct vector / image / filter-only search (QUICK, no session) | Never (vector scores only) |
| `POST` | `/api/v1/search/search` | Session-aware `mode="list"` (semantic / BM25 keywords) or `mode="context"` assembly | `list`: text queries when reranker configured; `context`: only if `retrieval.apply_rerank_to_context=true` |
| `POST` | `/api/v1/search/grep` | Line-level Rust `regex` content search with optional `strict` scan | N/A |
| `POST` | `/api/v1/search/glob` | Wildcard path matching (`*`, `**`, `?`, `[]`) | N/A |

- **Score thresholds**: `score_threshold` sets the minimum returned score. When omitted, reranked paths default to `rerank.threshold` (`0.1`) and vector-only paths (`find`, or rerank fallback) default to `0`. `score` scale depends on backend metric and postprocessing; see [System & Ops API](system-and-ops.md).
- **Target resolution**: Empty `target_uri` searches `viking://user/{user}` and shared `viking://resources` for non-ROOT callers. Use `viking://~/memories`, `viking://~/resources`, and `viking://~/skills` for personal directory aliases (uid-less `viking://user/memories` is rejected). Send `X-OpenViking-Actor-Peer: <peer_id>` (or SDK `actor_peer_id`) to filter peer collections; see [Multi-Tenant & Access](../../concepts/multi-tenant-and-access.md).
- **Image search**: Multimodal embedding models accept `image_url` (`data:image/...;base64,...`, `http(s)://`, or `viking://` URI) and search L2 leaves by default. Text-only embedding models reject image queries.
- **Event time decay**: Applies to `memory_type=events` hits in semantic `find` and `search` (`list` & `context`). Pass `events_time_decay_protection` as `null` (disabled), `"0"` (immediate decay), or `"Xm"`/`"Xh"`/`"Xd"` (full score inside window, exponential decay over indexed `updated_at` afterward). Decay runs inside the vector engine before model rerank; `list` responses expose recall-stage `origin_score` and `time_score` alongside final `score`.

## Semantic Find (`find`)

`POST /api/v1/search/find` executes a single global vector search without session intent analysis or reranking. Supports text queries, image queries, and filter-only lookups.

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `query` | string | No | `""` | Query string; may be omitted for image or filter-only lookups |
| `image_url` | string \| string[] | No | `null` | Image URI(s) (`data:image/...`, `http(s)://`, `viking://`); requires multimodal embedding |
| `target_uri` | string \| string[] | No | `""` | Scope search to URI prefix(es) |
| `context_type` | string \| string[] | No | `null` | Filter by `memory`, `resource`, and/or `skill` |
| `tags` | string[] | No | `null` | Strict `k=v` retrieval tags combined with AND |
| `limit` / `node_limit` | int | No | `10` | Max hits returned (`node_limit` overrides `limit`) |
| `score_threshold` | float | No | `null` | Minimum relevance score |
| `filter` | object | No | `null` | Metadata filter expression |
| `since` / `until` | string | No | `null` | Time bounds (`2h`, `30m`, ISO 8601, `YYYY-MM-DD`; naive values are UTC) |
| `time_field` | string | No | `"updated_at"` | Time field for `since`/`until`: `updated_at` or `created_at` |
| `level` | int \| string \| int[] | No | `null` | Restrict tier(s): `0` (L0), `1` (L1), `2` (L2), or `"0,1,2"` |
| `search_as_item` | bool | No | `false` | Enable [Item Search](#item-search-preview) |
| `args` | object | No | `null` | Item aggregation options, e.g. `{"aggregation":"sum"}` (default `max`) |
| `events_time_decay_protection` | string \| null | No | `null` | Event decay window (`null`, `"0"`, `"7d"`, etc.) |
| `include_provenance` | bool | No | `false` | Include provenance / query-plan metadata |
| `read_content` | bool | No | `false` | Inline full readable file content as `content` per hit (bound with `limit`) |
| `telemetry` | bool \| object | No | `false` | Attach telemetry metadata |

To clean legacy invalid stored tags without re-embedding, call `POST /api/v1/content/set_tags` with `{"uri": "<uri>", "tags": [], "mode": "append"}` (add `"recursive": true` for subtrees).

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"how to authenticate users","target_uri":"viking://resources","tags":["env=prod"],"limit":10}'
```

**Python SDK**
```python
res = client.find(query="how to authenticate users", target_uri="viking://resources", options={"tags": ["env=prod"], "since": "7d"})
```

**TypeScript SDK**
```typescript
const res = await client.find("authentication", { targetUri: "viking://resources/docs/" });
```

**Go SDK**
```go
res, err := client.Find(ctx, "how to authenticate users", &openviking.FindOptions{TargetURI: "viking://resources/docs", Limit: 10})
```

**Response** (grouped into `memories`, `resources`, `skills`, plus `total`; each `MatchedContext` has `uri`, `context_type`, `level`, `score`, `abstract`, `overview`, `category`, `match_reason`, optional `content`, and for Item hits `item_uuid`/`item_attrs`/`item_extra_info`):
```json
{
  "status": "ok",
  "result": {
    "memories": [],
    "resources": [
      {
        "context_type": "resource",
        "uri": "viking://resources/docs/auth.md",
        "level": 2,
        "score": 0.84,
        "category": "",
        "match_reason": "",
        "abstract": "OAuth 2.0 and API key authentication guide.",
        "overview": null
      }
    ],
    "skills": [],
    "total": 1
  }
}
```

## Session-Aware & Context Search (`search`)

`POST /api/v1/search/search` supports `mode="list"` (default) and `mode="context"`. Note: `POST /api/v1/search/recall` is deprecated in favor of `mode="context"`; see [Sessions & Memory API](memory.md).

### List Mode (`mode="list"`)

Accepts all `find` parameters (requiring `query` or `image_url`; use `find` for filter-only lookups), plus:

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `search_type` | string | No | `"semantic"` | `"semantic"` (vector recall) or `"keywords"` (BM25 full-text on remote VikingDB; requires non-empty `query`, rejects `image_url`) |
| `mode` | string | No | `"list"` | `"list"` (ranked hits) or `"context"` (assembled context block) |
| `session_id` | string | No | `null` | Session ID for intent analysis & query expansion when `retrieval.enable_intent=true` and session has content (SDK: `session`; skipped for images and Item mode) |
| `args` | object | No | `null` | For `search_type="keywords"`: `bm25_k1` (>0), `bm25_b` (`[0, 1]`), `post_process_input_limit` (`limit`..`2000000`); or Item `aggregation` (`max`/`sum`). Unknown keys rejected |

With a usable reranker, each planned query recalls `2 × limit` candidates and reranks once to return at most `limit` hits (total may exceed `limit` across multiple planned queries; in Item mode `limit` caps total Items).

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"best practices","session_id":"abc123","context_type":"resource","events_time_decay_protection":"1d","limit":10}'
```

**Python SDK**
```python
res = client.search(query="best practices", session_id="abc123", options={"context_type": "resource", "since": "2h"})
```

**TypeScript SDK**
```typescript
const res = await client.search("authentication", { targetUri: "viking://resources/docs/" });
```

**Go SDK**
```go
res, err := client.Search(ctx, "best practices", &openviking.SearchOptions{SessionID: "abc123", ContextType: "resource", Limit: 10})
```

**Response**: Same structure as `find`, plus `query_plan` (`reasoning`, `queries[]`) when intent analysis ran.

### Context Assembly Mode (`mode="context"`)

Assembles an injection-ready XML context block (`rendered`) inside a token budget with optional query expansion, cross-turn deduplication, and LLM digest rewrite. Shares `query`, `image_url`, `context_type`, `limit` (quota-free only), `score_threshold`, `filter`, `tags`, `since`/`until`, and `events_time_decay_protection`.

| Field | Type | Default | Description |
|---|---|---|---|
| `session_id` | string | `null` | Required for `query_expansion` and `dedup_turns` |
| `query_expansion` | `"off"` \| `"auto"` | `"auto"` | Bounded session expansion (max 3 queries; falls back to original query) |
| `max_tokens` | int | `1600` | Token budget (`64`–`32000`; CJK ≥ `0x3000` = 1.5 tok/char, else chars/4) |
| `purpose` | `"chat"` \| `"coding"` | `null` | Six-bucket preset quotas (`chat`: `events:3,entities:3,preferences:1,experiences:1,resources:1,skills:1`; `coding`: `events:1,entities:2,preferences:1,experiences:1,resources:3,skills:2`); ignored if `quotas` is set |
| `quotas` | object | `null` | Per-bucket caps for `events`/`entities`/`preferences`/`experiences`/`resources`/`skills` (`0` disables a bucket; unused slots spill to other buckets; ignores `limit`) |
| `detail` | string \| object | `null` | Global or per-category tier cap (`abstract`, `overview`, `full`; omitted uses category default; `"auto"` deprecated) |
| `dedup_turns` | int | `0` | Skip served URIs for next N recalls (`0`–`100`); ledger at `{session_uri}/.recall_log.json` |
| `exclude_uris` | string[] | `[]` | Stateless exclusions (max 200; dir URIs exclude whole subtree) |
| `peer_scope` | `"actor"` \| `"all"` | `"all"` | `"actor"` excludes other peers |
| `other_peer_penalty` | number \| object | Preset | Score penalty for other-peer hits |
| `rewrite` | bool \| `"auto"` | `false` | Server digest rewrite (`auto` uses `query_planner` when configured) |
| `rewrite_max_bullets` | int | `6` | Digest bullet ceiling (`1`–`20`) |

**Assembly & validation rules:**
- **Default tiers**: `events` starts at `overview` and may deepen to `full`; `entities`/`preferences`/`experiences`/`memories` (quota-free only)/`resources`/`skills` default to `abstract`; directory hits read `.overview.md` (preset scope roots excluded). Skill packages collapse to one `<package_root>/SKILL.md` entry before quotas and dedup.
- **Budgeting & floor**: Per-entry cap is `max_tokens ÷ candidate_count × 2` (entries step down tiers instead of truncating, down to bare `uri`). When `stats.rewrite == "no_relevant"`, both `digest` and `rendered` are `""` and URIs are not added to the dedup ledger.
- **Validation**: Context-only fields in `mode="list"`, `target_uri` or `read_content=true` in `mode="context"`, or unknown `quotas` keys return `400`. Ignored fields (`level`, or `limit` under bucketed mode) appear in `stats.ignored`.

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"continue that refactor","mode":"context","session_id":"cc-1a2b3c","purpose":"coding","dedup_turns":5,"max_tokens":3000}'
```

**TypeScript SDK**
```typescript
const ctx = await client.searchContext("continue that refactor", { sessionId: "cc-1a2b3c", purpose: "coding", maxTokens: 3000 });
```

**Response**:
```json
{
  "status": "ok",
  "result": {
    "entries": [
      {"uri": "viking://user/default/memories/events/2026/07/14/tier_design.md", "category": "events", "score": 0.45, "detail": "full", "text": "# Summary\nTier defaults...", "origin": "self"}
    ],
    "rendered": "<memory uri=\"viking://user/default/memories/events/2026/07/14/tier_design.md\" type=\"events\" score=\"0.45\" detail=\"full\">\n# Summary\nTier defaults...\n</memory>",
    "digest": "",
    "stats": {"candidates": 13, "returned": 1, "max_tokens": 3000, "used_tokens": 210, "query_expansion": "used", "rewrite": "off"}
  }
}
```

## Item Search (Preview) {#item-search-preview}

Available on commercial VikingDB collections configured with Item fields (`account_id` shard, path `uri`, `list<string>` `item_uuids` inherited in `union` mode, `item_attrs` on roots). Local indexes return HTTP `501`.

- Declare an Item directory with `as_item=true` (and optional string map `item_attrs`) in [`mkdir`](filesystem.md), [`add_resource`](resources.md), or [`install_skill`](skills.md) (off by default). Reimporting or moving between indexed directories preserves `item_uuid`; moving to `viking://system` clears declarations.
- Query with `search_as_item=true` on `POST /api/v1/search/find` or `POST /api/v1/search/search` (`mode="list"`). Pass `level: [2]` to match files and return their `level=0` Item roots aggregated by `args.aggregation` (`"max"` default or `"sum"`; `score_threshold` applies post-aggregation).
- Requires `query` or `image_url` (no filter-only queries), uses engine scores directly, skips session context, and requires defaults for `read_content`, `include_provenance`, and `events_time_decay_protection`.

```json
{
  "query": "harbor at sunset",
  "target_uri": "viking://resources/videos/harbor",
  "level": [2],
  "search_as_item": true,
  "args": {"aggregation": "max"}
}
```

## Pattern Search (`grep`)

`POST /api/v1/search/grep` searches file lines using Rust `regex` syntax (lookaround and backreferences are invalid). Multi-URI queries merge unique lines in URI order.

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `uri` | string \| string[] | Yes | — | Single URI or list of 1–10 `viking://` URIs |
| `pattern` | string | Yes | — | Rust `regex` pattern matched per line |
| `case_insensitive` | bool | No | `false` | Case-insensitive matching |
| `exclude_uri` | string | No | `null` | URI prefix to exclude |
| `node_limit` | int | No | `256` | Max matches returned |
| `level_limit` | int | No | `10` | Max directory depth |
| `tags` | string[] | No | `null` | Pre-filter files by all `k=v` tags (AND) |
| `include_tags` | bool | No | `false` | Include `tags` array on each match without filtering |
| `before_context` / `after_context` | int | No | `0` | Surrounding context lines per match |
| `strict` | bool | No | `false` | Bypass full-text index candidate retrieval and scan filesystem directly (`node_limit`, `level_limit`, and ACL still apply) |

**Completeness & `notice` contract:**
- Native filesystem grep applies `node_limit` before ACL filtering and sets `limit_reached: true` if truncated; BM25 candidate truncation sets `candidate_limit_reached: true`.
- Any result using index-based candidate retrieval includes `result.notice` (omitted on filesystem or `strict=true` scans):
  > This search used index-based candidate retrieval, so results may be incomplete. For strict search, call grep again with the same parameters and set strict=true.

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/grep \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources","pattern":"authentication","case_insensitive":true,"before_context":1,"after_context":1,"tags":["team=search"],"strict":false}'
```

**Python SDK**
```python
res = client.grep(uri="viking://resources", pattern="authentication", case_insensitive=True, node_limit=1024, tags=["team=search"])
```

**TypeScript SDK**
```typescript
const res = await client.grep("viking://resources/docs/", "authentication", { tags: ["team=search", "env=prod"] });
```

**Go SDK**
```go
limit := 1024
res, err := client.Grep(ctx, "viking://resources", "authentication", &openviking.GrepOptions{CaseInsensitive: true, NodeLimit: &limit})
```

**Response**:
```json
{
  "status": "ok",
  "result": {
    "matches": [
      {
        "uri": "viking://resources/docs/auth.md",
        "line": 15,
        "content": "User authentication is handled by...",
        "before_context": [{"line": 14, "content": "## Authentication"}],
        "after_context": [{"line": 16, "content": "Configure an API key before sending requests."}],
        "tags": ["team=search"]
      }
    ],
    "count": 1
  }
}
```

## Path Glob (`glob`)

`POST /api/v1/search/glob` matches URIs using shell wildcards (`*`, `**`, `?`, `[]`) relative to each root, merging unique matches in URI order.

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `pattern` | string | Yes | — | Glob pattern (e.g. `**/*.md`) |
| `uri` | string \| string[] | No | `"viking://"` | Single URI or list of 1–10 root URIs |
| `node_limit` | int | No | `256` | Max matches returned |
| `extra_fields` | string[] | No | `null` | Attach `name`, `uri`, `path`, `type`, `size`, `mode`, `mtime`, `locked`, `id`, `count` (switches `matches` from URI strings to objects) |
| `tags` | string[] | No | `null` | Filter matches by all `k=v` tags (AND; returns entry objects with `tags`) |
| `include_tags` | bool | No | `false` | Include `tags` on each match (returns entry objects) |

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/search/glob \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"pattern":"**/*.md","uri":"viking://resources","tags":["team=search"],"include_tags":true}'
```

**Python SDK**
```python
res = client.glob(pattern="**/*.md", uri="viking://resources", tags=["team=search"])
```

**TypeScript SDK**
```typescript
const res = await client.glob("**/*.md", "viking://resources/docs/", { tags: ["team=search", "env=prod"] });
```

**Go SDK**
```go
res, err := client.Glob(ctx, "**/*.md", "viking://resources", &openviking.GlobOptions{NodeLimit: openviking.Int(1024)})
```

**Response** (URI strings by default; entry objects when `extra_fields`, `tags`, or `include_tags=true` is set):
```json
{
  "status": "ok",
  "result": {
    "matches": ["viking://resources/docs/api.md", "viking://resources/docs/guide.md"],
    "count": 2
  }
}
```

## Related Documentation

- [Retrieval & Recall Guide](../../guides/features/retrieval.md)
- [Extraction & Retrieval Architecture](../../concepts/extraction-and-retrieval.md)
- [Resources & Content API](content.md)
- [Sessions & Memory API](memory.md)
- [Context Model](../../concepts/context-model.md)
