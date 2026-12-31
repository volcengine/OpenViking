---
description: HTTP and SDK API reference for semantic find, session-aware and context-assembled search, Item Search, regex grep, and glob matching.
---

# Retrieval API

HTTP and SDK contract for semantic vector search, BM25 keyword search, token-budgeted context assembly, Item aggregation, regex line search, and wildcard path matching. All endpoints use the [standard response envelope](overview.md). For tuning and progressive reading workflows, see the [Retrieval & Recall Guide](../../features/retrieval.md).

## Endpoints

| Method | Path | Summary |
|---|---|---|
| `POST` | `/api/v1/search/find` | Direct vector, image, or filter-only search (no session, no rerank) |
| `POST` | `/api/v1/search/search` | Session-aware ranked search (`mode="list"`) or context assembly (`mode="context"`) |
| `POST` | `/api/v1/search/grep` | Line-level Rust `regex` content search with optional `strict` scan |
| `POST` | `/api/v1/search/glob` | Wildcard path matching (`*`, `**`, `?`, `[]`) |

**Shared retrieval rules:**
- **Target resolution & peer scope**: Empty `target_uri` searches `viking://user/{user}` and shared `viking://resources`. Personal directory aliases use `viking://~/memories`, `viking://~/resources`, and `viking://~/skills` (expanded to canonical paths; uid-less `viking://user/memories` is rejected). Send header `X-OpenViking-Actor-Peer: <peer_id>` (or SDK `actor_peer_id`) to filter peer collections; see [Multi-Tenant & Access](../../concepts/multi-tenant-and-access.md).
- **Reranking & thresholds**: `find` never reranks (vector scores only); `search(mode="list")` reranks text queries when configured (`2 × limit` candidates per planned query); `search(mode="context")` reranks only when `retrieval.apply_rerank_to_context=true`. Omitting `score_threshold` defaults to `rerank.threshold` (`0.1`) on reranked paths and `0` on vector-only paths (including rerank fallback). `score` scale depends on backend metric and postprocessing; see [System & Ops API](system-and-ops.md).
- **Image search**: Multimodal embedding models accept `image_url` (`data:image/...;base64,...`, `http(s)://`, or `viking://` URI) and search L2 leaves by default. Text-only embedding models reject image input.
- **Event time decay**: Applies to `memory_type=events` hits in semantic `find` and `search` (`list` and `context`). Set `events_time_decay_protection` to `null` (disabled), `"0"` (immediate decay), or `"Xm"`/`"Xh"`/`"Xd"` (full score inside window, exponential decay over indexed `updated_at` afterward). Decay runs inside the vector engine before rerank; `list` responses expose recall-stage `origin_score` and `time_score` alongside final `score`.

## Semantic & Context Search

### Find

`POST /api/v1/search/find` · Auth: `USER / ADMIN`

Runs a single global vector search without session intent analysis or reranking. Supports text queries, multimodal image queries, filter-only lookups, and Item Search.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `query` | Body | `string` | No | `""` | Query string; omit for image-only or filter-only lookups |
| `image_url` | Body | `string \| string[]` | No | `null` | Image URI(s) (`data:image/...;base64,...`, `http(s)://`, `viking://`); requires multimodal embedding |
| `target_uri` | Body | `string \| string[]` | No | `""` | Scope search to one or more URI prefixes |
| `context_type` | Body | `string \| string[]` | No | `null` | Filter by `memory`, `resource`, and/or `skill` |
| `tags` | Body | `string[]` | No | `null` | `key=value` retrieval tags (case preserved) combined with AND |
| `limit` | Body | `integer` | No | `10` | Max hits returned (`>= 1`) |
| `node_limit` | Body | `integer` | No | `null` | Optional alias overriding `limit` (`>= 1`) |
| `score_threshold` | Body | `number` | No | `null` | Minimum relevance score threshold |
| `filter` | Body | `object` | No | `null` | Metadata filter expression |
| `since` | Body | `string` | No | `null` | Lower time bound (`2h`, `30m`, ISO 8601, `YYYY-MM-DD`; naive values are UTC) |
| `until` | Body | `string` | No | `null` | Upper time bound (same formats as `since`) |
| `time_field` | Body | `string` | No | `"updated_at"` | Field for `since`/`until`: `"updated_at"` or `"created_at"` |
| `level` | Body | `integer \| string \| integer[]` | No | `null` | Restrict tiers: `0` (L0), `1` (L1), `2` (L2), or `"0,1,2"` |
| `search_as_item` | Body | `boolean` | No | `false` | Enable [Item Search](#item-search-preview) |
| `args` | Body | `object` | No | `null` | Item aggregation options, e.g. `{"aggregation":"sum"}` (default `"max"`) |
| `events_time_decay_protection` | Body | `string \| null` | No | `null` | Event decay window (`null`, `"0"`, `"7d"`); requires `query` or `image_url` |
| `include_provenance` | Body | `boolean` | No | `false` | Include provenance metadata in response |
| `extra_fields` | Body | `string[]` | No | `null` | Optional fields to attach: `tags`, `metadata` (`list` mode only; not supported with `search_as_item=true`) |
| `read_content` | Body | `boolean` | No | `false` | Inline full visible file content as `content` per hit (bound with `limit`) |
| `telemetry` | Body | `boolean \| object` | No | `false` | Attach operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query":"how to authenticate users","target_uri":"viking://resources","tags":["env=prod"],"limit":10}'
```

**Response**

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

**Response fields**: `memories`, `resources`, and `skills` contain `MatchedContext` entries (`uri`, `context_type`, `level`, `score`, `abstract`, `size` — matched file size in bytes from indexed `metadata` (`__file_info.size`, with legacy `description` fallback) using storage `stat.size` incl. encryption overhead, L0/L1 refer to `.abstract.md`/`.overview.md`, `null` for item roots/legacy/unknown, `0` is valid, repaired by `reindex` without recomputing vectors, `overview`, `category`, `match_reason`, optional `metadata` when `"metadata"` is in `extra_fields`, optional `content` when `read_content=true`, optional `origin_score`/`time_score` under event decay, and `item_uuid`/`item_attrs`/`item_extra_info` for Item hits), plus `total`. To clean legacy invalid stored tags without re-embedding, call `POST /api/v1/content/set_tags` with `{"uri": "<uri>", "tags": [], "mode": "append"}` (add `"recursive": true` for subtrees). Common errors: `400 INVALID_ARGUMENT` (unknown fields, invalid tags/URI, decay without query/image), `501 UNIMPLEMENTED` (`search_as_item=true` on local index).
**SDK**: Python `client.find(query, target_uri=..., options=...)` · TypeScript `client.find(query, options)` · Go `client.Find(ctx, query, opts)`

### Search (List Mode)

`POST /api/v1/search/search` · Auth: `USER / ADMIN`

Runs session-aware semantic or BM25 keyword retrieval and returns ranked hits (`mode="list"`, default). Requires `query` or `image_url` (use `find` for filter-only lookups); intent analysis runs only when `session_id` has content and `retrieval.enable_intent=true` (skipped for image and Item queries).

**Parameters**

Inherits all `find` body parameters, plus:

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `mode` | Body | `string` | No | `"list"` | `"list"` for ranked hits; set `"context"` for [Search (Context Mode)](#search-context-mode) |
| `search_type` | Body | `string` | No | `"semantic"` | `"semantic"` (vector recall), `"keywords"` (BM25 full-text on remote VikingDB), or `"hybrid"` (ANN + BM25 recall fused then reranked); `keywords`/`hybrid` require non-empty `query` and reject `image_url`, and `hybrid` also rejects `search_as_item` |
| `session_id` | Body | `string` | No | `null` | Session ID for intent analysis and query expansion (ignored in Item mode) |
| `args` | Body | `object` | No | `null` | For `search_type="keywords"` or `"hybrid"`: `bm25_k1` (`> 0`), `bm25_b` (`[0, 1]`), `post_process_input_limit` (`limit`–`2000000`); or Item `aggregation` (`"max"`/`"sum"`). Unknown keys rejected |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query":"best practices","session_id":"abc123","context_type":"resource","events_time_decay_protection":"1d","limit":10}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "memories": [],
    "resources": [
      {
        "context_type": "resource",
        "uri": "viking://resources/docs/oauth-best-practices/.overview.md",
        "level": 1,
        "score": 0.95,
        "category": "",
        "match_reason": "Context-aware match: OAuth login best practices",
        "abstract": "OAuth 2.0 best practices for login pages.",
        "overview": "Covers token handling, redirect URI validation, and state parameters."
      }
    ],
    "skills": [],
    "query_plan": {
      "reasoning": "Expand OAuth implementation query using session history.",
      "queries": [
        {
          "query": "OAuth 2.0 best practices",
          "context_type": "resource",
          "intent": "Find OAuth implementation guidelines",
          "priority": 3
        }
      ]
    },
    "total": 1
  }
}
```

**Response fields**: Same `memories`, `resources`, `skills`, and `total` structure as `find`, plus `query_plan` (`reasoning`, `queries[]`) when intent analysis ran. `limit` caps hits per planned query (so `total` may exceed `limit` across expanded queries; in Item mode `limit` caps total Items). Common errors: `400 INVALID_ARGUMENT` (context-only fields sent under `mode="list"`, `image_url` or empty `query` with `keywords`/`hybrid`, `search_as_item` with `hybrid`, unknown `args` keys, backend without full-text support).
**SDK**: Python `client.search(query, session_id=..., options=...)` · TypeScript `client.search(query, options)` · Go `client.Search(ctx, query, opts)`

`search_type="hybrid"` recalls concurrently from ANN and BM25 (each modality fetches `limit` hits, or `2×limit` when reranking is active), deduplicates by URI, fuses with normalized RRF (`k=60`: first in both modalities = `1.0`, first in one = `0.5`), then feeds the existing rerank/threshold/limit pipeline; without a usable reranker it returns the fused scores. It requires a full-text-capable backend (`volcengine`/`vikingdb`/`opengauss`); `find` remains semantic-only; `events_time_decay_protection` applies to the vector branch only.

### Search (Context Mode) {#search-context-mode}

`POST /api/v1/search/search` · Auth: `USER / ADMIN`

Assembles an injection-ready XML context block (`rendered`) inside a token budget with optional bounded query expansion, cross-turn deduplication, and server-side digest rewrite (`mode="context"`).

**Parameters**

Shares `query`, `search_type`, `image_url`, `context_type`, `limit` (quota-free only), `node_limit`, `score_threshold`, `filter`, `tags`, `since`, `until`, `time_field`, `events_time_decay_protection`, and `telemetry` from list mode (`target_uri`, `read_content=true`, `extra_fields`, and `args` return `400`; `level` is ignored), plus:

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `mode` | Body | `string` | Yes | `"list"` | Must be `"context"` |
| `session_id` | Body | `string` | No | `null` | Required to enable `query_expansion` and `dedup_turns` |
| `query_expansion` | Body | `string` | No | `"auto"` | `"auto"` (bounded session expansion, max 3 queries, falls back to original) or `"off"` |
| `max_tokens` | Body | `integer` | No | `1600` | Token budget (`64`–`32000`; CJK ≥ `0x3000` = 1.5 tok/char, else chars/4) |
| `purpose` | Body | `string` | No | `null` | Six-bucket preset: `"chat"` (`events:3, entities:3, preferences:1, experiences:1, resources:1, skills:1`) or `"coding"` (`events:1, entities:2, preferences:1, experiences:1, resources:3, skills:2`); ignored when `quotas` is set |
| `quotas` | Body | `object` | No | `null` | Per-bucket caps for `events`, `entities`, `preferences`, `experiences`, `resources`, `skills` (`0` disables; unused slots spill over; ignores `limit`) |
| `detail` | Body | `string \| object` | No | `null` | Global or per-category tier cap (`"abstract"`, `"overview"`, `"full"`; omitted uses category defaults; `"auto"` deprecated) |
| `dedup_turns` | Body | `integer` | No | `0` | Skip served URIs for next N recalls on the session (`0`–`100`); ledger at `{session_uri}/.recall_log.json` |
| `exclude_uris` | Body | `string[]` | No | `[]` | Stateless URI exclusions (max 200; directory URIs exclude whole subtree) |
| `peer_scope` | Body | `string` | No | `"all"` | `"actor"` excludes other peers; `"all"` includes them |
| `other_peer_penalty` | Body | `number \| object` | No | Preset | Score penalty applied to other-peer hits |
| `rewrite` | Body | `boolean \| string` | No | `false` | Server digest rewrite (`true`, `false`, or `"auto"` when `query_planner` is configured) |
| `rewrite_max_bullets` | Body | `integer` | No | `6` | Digest bullet ceiling (`1`–`20`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query":"continue that refactor","mode":"context","session_id":"cc-1a2b3c","purpose":"coding","dedup_turns":5,"max_tokens":3000}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "entries": [
      {
        "uri": "viking://user/default/memories/events/2026/07/14/tier_design.md",
        "category": "events",
        "score": 0.45,
        "detail": "full",
        "text": "# Summary\nTier defaults now adapt per category.",
        "origin": "self"
      }
    ],
    "rendered": "<memory uri=\"viking://user/default/memories/events/2026/07/14/tier_design.md\" type=\"events\" score=\"0.45\" detail=\"full\">\n# Summary\nTier defaults now adapt per category.\n</memory>",
    "digest": "",
    "stats": {
      "candidates": 13,
      "returned": 1,
      "max_tokens": 3000,
      "used_tokens": 210,
      "query_expansion": "used",
      "rewrite": "off",
      "dedup": {"turns": 5, "status": "ok", "cooled": 2, "turn": 34}
    }
  }
}
```

**Response fields**: `entries[]` (`uri`, `category`, `score`, `detail`, `text`, `origin`), `rendered` (injection-ready XML block), `digest` (rewritten summary or `""`), and `stats` (budget usage, `tier_counts`, `query_expansion`, `rewrite` = `"off"|"ok"|"no_relevant"|"failed"|"timeout"`, `dedup`, plus optional `ignored`, `rerank`, `retrieval_errors`). Default tiers: `events` starts at `overview` (may deepen to `full`); `entities`/`preferences`/`experiences`/`memories` (quota-free only)/`resources`/`skills` default to `abstract`; directory hits read `.overview.md` (preset scope roots excluded); Skill packages collapse to `<package_root>/SKILL.md` before quotas and dedup. Per-entry cap is `max_tokens ÷ candidate_count × 2` (tiers step down instead of truncating, down to bare `uri`). When `stats.rewrite == "no_relevant"`, both `digest` and `rendered` are `""` and URIs are not added to the dedup ledger. Common errors: `400 INVALID_ARGUMENT` (`target_uri`, `read_content=true`, `args`, or unknown `quotas`/`detail` keys).
**SDK**: Python `client.search_context(query, ...)` · TypeScript `client.searchContext(query, options)` · Go `client.SearchContext(ctx, query, opts)`

## Item Search (Preview) {#item-search-preview}

Available on commercial VikingDB collections configured with Item fields (`account_id` shard, path `uri`, `list<string>` `item_uuids` inherited in `union` mode, `item_attrs` on roots). Local indexes return `501 UNIMPLEMENTED`.

- Declare an Item directory with `as_item=true` (and optional string map `item_attrs`) in [Filesystem API (`mkdir`)](filesystem.md), [Resources API (`add_resource`)](resources.md), or [Skills API (`add_skill`)](skills.md) (off by default). Reimporting or moving between indexed directories preserves `item_uuid`; moving to `viking://system` clears source subtree declarations.
- Query with `search_as_item=true` on `POST /api/v1/search/find` or `POST /api/v1/search/search` (`mode="list"`). Pass `level: [2]` to match files and return their `level=0` Item roots aggregated by `args.aggregation` (`"max"` default or `"sum"`; `score_threshold` applies post-aggregation).
- Requires `query` or `image_url` (no filter-only queries), uses engine scores directly, skips session context, and requires default values for `read_content`, `include_provenance`, `extra_fields`, and `events_time_decay_protection`.

```json
{
  "query": "harbor at sunset",
  "target_uri": "viking://resources/videos/harbor",
  "level": [2],
  "search_as_item": true,
  "args": {"aggregation": "max"}
}
```

## Pattern & Path Matching

### Regex Content Search (Grep)

`POST /api/v1/search/grep` · Auth: `USER / ADMIN`

Searches file content line-by-line using Rust `regex` syntax (lookaround and backreferences are invalid). Multi-URI requests merge unique matching lines in URI order.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | `string \| string[]` | Yes | — | Single URI or list of 1–10 `viking://` URIs |
| `exclude_uri` | Body | `string` | No | `null` | URI prefix to exclude from search |
| `pattern` | Body | `string` | Yes | — | Rust `regex` pattern matched per line |
| `case_insensitive` | Body | `boolean` | No | `false` | Case-insensitive matching |
| `tags` | Body | `string[]` | No | `null` | Pre-filter files by all `k=v` tags (AND) |
| `files_with_matches` | Body | `boolean` | No | `false` | Return deduplicated matching file URIs only (`files`, `count`, `files_scanned`); `node_limit` counts files and context lines are ignored |
| `before_context` | Body | `integer` | No | `0` | Context lines returned before each match (`>= 0`) |
| `after_context` | Body | `integer` | No | `0` | Context lines returned after each match (`>= 0`) |
| `extra_fields` | Body | `string[]` | No | `null` | Attach optional fields on each match (`tags`, `metadata`) without filtering |
| `node_limit` | Body | `integer` | No | `256` | Max matched lines returned (or max files when `files_with_matches=true`) |
| `level_limit` | Body | `integer` | No | `10` | Max directory depth to traverse |
| `strict` | Body | `boolean` | No | `false` | Bypass full-text index candidate retrieval and scan filesystem directly (`node_limit`, `level_limit`, and ACL still apply) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/grep \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources","pattern":"authentication","case_insensitive":true,"before_context":1,"after_context":1,"tags":["team=search"],"strict":false}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "matches": [
      {
        "uri": "viking://resources/docs/auth.md",
        "line": 15,
        "size": 16384,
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

**Response fields**: Default mode returns `matches[]` (`uri`, `line`, `size` — full file content size in bytes, decrypted size for encrypted files, `null` when unavailable, `content`, optional `before_context`/`after_context`, optional `tags`/`metadata`) and `count`; `files_with_matches=true` (CLI `-l` / `--files-with-matches`) returns deduplicated `files[]`, `count`, and `files_scanned` without `matches` or line contents (retaining `limit_reached`/`candidate_limit_reached`/`notice`). Optional `limit_reached` (native filesystem grep applies `node_limit` before ACL filtering and sets `true` if truncated), optional `candidate_limit_reached` (`true` when BM25 candidates hit their cap), and optional `notice`. Any result using index-based candidate retrieval includes `result.notice` (omitted on filesystem or `strict=true` scans):
> This search used index-based candidate retrieval, so results may be incomplete. For strict search, call grep again with the same parameters and set strict=true.

Common errors: `400 INVALID_ARGUMENT` (invalid regex, >10 URIs, invalid URI/tags), `404 NOT_FOUND`.
**SDK**: Python `client.grep(uri, pattern, ...)` · TypeScript `client.grep(uri, pattern, options)` · Go `client.Grep(ctx, uri, pattern, opts)` / `client.GrepMulti(ctx, uris, pattern, opts)`

### Path Wildcard Match (Glob)

`POST /api/v1/search/glob` · Auth: `USER / ADMIN`

Matches file and directory URIs using shell wildcards (`*`, `**`, `?`, `[]`) relative to each root, merging unique matches in URI order.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `pattern` | Body | `string` | Yes | — | Glob pattern (e.g., `**/*.md`) |
| `uri` | Body | `string \| string[]` | No | `"viking://"` | Single URI or list of 1–10 root URIs |
| `node_limit` | Body | `integer` | No | `256` | Max matches returned |
| `extra_fields` | Body | `string[]` | No | `null` | Attach `name`, `uri`, `path`, `type`, `size`, `mode`, `mtime`, `locked`, `id`, `count`, `tags`, and/or `metadata` (switches `matches` from URI strings to objects) |
| `tags` | Body | `string[]` | No | `null` | Filter matches by all `k=v` tags (AND; returns entry objects with `tags`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/glob \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"pattern":"**/*.md","uri":"viking://resources","tags":["team=search"],"extra_fields":["tags","metadata"]}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "matches": [
      {
        "uri": "viking://resources/docs/api.md",
        "tags": ["team=search"],
        "metadata": {
          "__file_info": {"size": 2048, "created_by": "u_alice", "updated_by": "u_alice"}
        }
      }
    ],
    "count": 1
  }
}
```

**Response fields**: `matches` (array of URI strings by default, or entry objects containing `uri` plus requested `extra_fields` when `extra_fields` or `tags` is set) and `count`. Common errors: `400 INVALID_ARGUMENT` (>10 URIs, invalid URI/tags), `404 NOT_FOUND`.
**SDK**: Python `client.glob(pattern, uri=..., ...)` · TypeScript `client.glob(pattern, uri, options)` · Go `client.Glob(ctx, pattern, uri, opts)` / `client.GlobMulti(ctx, pattern, uris, opts)`

## Related Documentation

- [Retrieval & Recall Guide](../../features/retrieval.md)
- [Retrieval Mechanism](../../concepts/retrieval.md)
- [Resources & Content API](content.md)
- [Sessions & Memory API](memory.md)
- [Context Model](../../concepts/context-model.md)
