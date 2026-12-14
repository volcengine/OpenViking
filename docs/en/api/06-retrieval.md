# Retrieval

OpenViking provides vector similarity search, BM25 keyword search, session-aware retrieval, token-budgeted context assembly, Item aggregation, regex line search (`grep`), and wildcard path matching (`glob`). All JSON responses follow [SDK, HTTP and CLI conventions](01-overview.md).

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/v1/search/find` | `USER / ADMIN / ROOT` | Direct vector, image, or filter-only search (no session, no rerank) |
| `POST` | `/api/v1/search/search` | `USER / ADMIN / ROOT` | Session-aware ranked search (`mode="list"`) or context assembly (`mode="context"`) |
| `POST` | `/api/v1/search/grep` | `USER / ADMIN / ROOT` | Line-level Rust `regex` content search (returns file `size`, optional `strict` scan) |
| `POST` | `/api/v1/search/glob` | `USER / ADMIN / ROOT` | Shell wildcard path matching (`*`, `**`, `?`, `[]`) |

## Shared Retrieval Behavior

| Aspect | `find` | `search` |
|--------|--------|----------|
| Intent Analysis | No | Only when session has summary/messages and `retrieval.enable_intent=true` |
| Session Context | No | Optional (`session_id`) |
| Query Expansion | No | When session content exists and intent analysis is enabled |
| Reranking | Never (vector scores only) | `mode="list"`: text queries when configured (`2 × limit` recalled once); `mode="context"`: only when `retrieval.apply_rerank_to_context=true` |
| Default Limit | `10` | `10` per planned query (`mode="list"`); `10` quota-free (`mode="context"`) |
| Use Case | Simple, image, or filter-only queries | Conversational search or injection-ready context assembly |

- **Target resolution & peer scope**: Empty `target_uri` for non-ROOT searches `viking://user/{user}` and shared `viking://resources`. Home aliases (`viking://~/memories`, `viking://~/resources`, `viking://~/skills`) expand from authenticated identity; uid-less `viking://user/memories` (and the same shape for `resources`, `skills`, `peers`, `privacy`, `sessions`) is rejected. To filter the peer collection to one peer, send header `X-OpenViking-Actor-Peer: <peer_id>` or configure SDK/CLI `actor_peer_id` ([Multi-Tenant: Peer Collection Filter](../concepts/11-multi-tenant.md#peer-restricted-view)).
- **Scoring & thresholds**: Without `score_threshold`, `rerank.threshold` (default `0.1`) applies to reranked paths, while vector-only paths (`find()` and rerank failure fallback) default to `0`. `score` is not universally bounded to `[0, 1]`; see [Runtime Observer (`observer.vikingdb`)](18-observer.md#observer-vikingdb) for runtime metrics and scale.
- **Image search**: Multimodal embedding models accept `image_url` (`data:image/...;base64,...`, `http(s)://`, or `viking://` URI) and search L2 resource leaves by default (can match text or image resources; text-only models reject image queries; applies to images vectorized after enabling or reindexing).
- **Tags & metadata filter**: `tags` accepts `key=value` strings (case preserved) combined with AND. Legacy invalid stored tags are discarded on full index writes or explicit tag updates (reads filter them without modifying storage; repair without re-embedding via `POST /api/v1/content/set_tags` with `{"uri": "<uri>", "tags": [], "mode": "append"}`, adding `"recursive": true` for subtrees; bare values like `default` are removed). `filter` accepts a metadata filter DSL object merged with `context_type`, `since`/`until` (`time_field`), and `tags` (see [Metadata Filter DSL](#metadata-filter-dsl)).
- **Telemetry**: Pass `telemetry: true` (or a `TelemetryRequest` object) on `find` or `search` to include an optional top-level `telemetry` summary in the response envelope.
- **Event time decay (`events_time_decay_protection`)**: Applies to hits tagged `memory_type=events` (written by memory extraction on user/peer event L2 records; identified by tag, not URI/level; existing data is not backfilled; direct content refreshes and tag updates preserve existing memory type) in semantic `find()` and `search` (`mode="list"` and `mode="context"`). Untagged/non-event hits, filter-only `find()`, `recall`, `grep`, and `glob` are unaffected. Values: `null`/omitted (off), `"0"` (immediate decay), or non-negative `"Xm"`/`"Xh"`/`"Xd"` (full score `time_score=1` during window, then server-owned exponential decay matching VikingDB's operator over absolute difference from request time on indexed `updated_at`; no `ov.conf`/`ovcli.conf` change needed). Backends recall `memory_type=events` and untagged/non-event branches separately (preserving scope, permission, and level filters without requiring peer ID) and merge: local C++ expands the event window up to 3x (cap `100,000`, bounded candidate approximation; HTTP vector service forwards the same rule), cloud uses VikingDB score fusion (`limit + offset`), cuVS uses its native index, and distributed openGauss uses ordinary scoring. Decay runs inside the vector engine before model rerank (with rerank each branch requests `2 × limit`, e.g. `limit=10` → ≤20/branch, ≤60 local event candidates, ≤20 merged into rerank; no post-rerank decay; rerank fallback keeps decayed scores; parent-dir scores and hotness are not mixed). List responses expose recall-stage `origin_score` and `time_score` alongside final `score` (product need not equal a rerank `score`).

### Metadata Filter DSL {#metadata-filter-dsl}

`filter` takes a structured predicate tree combined with AND alongside top-level shortcuts (`context_type`, `since`/`until`, `tags`):

| Operator (`op`) | Fields | Description |
|-----------------|--------|-------------|
| `must` / `must_not` | `field`, `conds` (array) | Include or exclude records matching values in `conds` |
| `prefix` / `contains` / `regex` | `field`, `conds` (array) | String prefix, substring, or regex match |
| `range` / `range_out` / `time_range` | `field`, `gt`/`gte`/`lt`/`lte` | Numeric or ISO-8601 datetime range bounds |
| `and` / `or` | `conds` (predicate array) | Logical combination of nested filter nodes |

```json
{
  "op": "and",
  "conds": [
    {"op": "must", "field": "context_type", "conds": ["memory", "resource"]},
    {"op": "time_range", "field": "updated_at", "gte": "2026-03-01T00:00:00Z"}
  ]
}
```

## Semantic & Context Search

### Find {#find}

`POST /api/v1/search/find` · Auth: `USER / ADMIN / ROOT`

Executes a single global vector search in QUICK mode without session context, intent analysis, or reranking. Supports text queries, multimodal image queries, filter-only lookups, and Item Search.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `query` | Body | `string` | No | `""` | Search query; omit for image-only or filter-only lookups |
| `image_url` | Body | `string \| string[]` | No | `null` | One or an ordered list of image URIs (`data:image/...;base64,...`, `http(s)://`, `viking://`); requires multimodal embedding |
| `target_uri` | Body | `string \| string[]` | No | `""` | Restrict search to one or more URI prefixes |
| `context_type` | Body | `string \| string[]` | No | `null` | Filter by `"memory"`, `"resource"`, and/or `"skill"` |
| `tags` | Body | `string[]` | No | `null` | Explicit `key=value` retrieval tags (case preserved), combined with AND |
| `limit` | Body | `integer` | No | `10` | Maximum results returned (`>= 1`) |
| `node_limit` | Body | `integer` | No | `null` | Optional HTTP alias; overrides `limit` when provided (`>= 1`) |
| `score_threshold` | Body | `number` | No | `null` | Minimum relevance score threshold |
| `filter` | Body | `object` | No | `null` | Metadata filter DSL object |
| `since` | Body | `string` | No | `null` | Lower time bound (`2h`, ISO 8601, `YYYY-MM-DD`; naive values are UTC; CLI `--after`) |
| `until` | Body | `string` | No | `null` | Upper time bound (`30m`, ISO 8601, `YYYY-MM-DD`; naive values are UTC; CLI `--before`) |
| `time_field` | Body | `string` | No | `"updated_at"` | Time field for `since`/`until`: `"updated_at"` or `"created_at"` |
| `level` | Body | `integer \| string \| integer[]` | No | `null` | Restrict tiers: `0` (L0), `1` (L1), `2` (L2), or `"0,1,2"` (CLI `--level`/`-L`) |
| `search_as_item` | Body | `boolean` | No | `false` | Set `true` to enable [Item Search](#item-search-preview) |
| `args` | Body | `object` | No | `null` | Optional Item aggregation (`{"aggregation": "max" \| "sum"}`, default `"max"`) |
| `events_time_decay_protection` | Body | `string \| null` | No | `null` | Event decay window (`null`, `"0"`, `"Xm"`/`"Xh"`/`"Xd"`); requires `query` or `image_url` |
| `include_provenance` | Body | `boolean` | No | `false` | Include provenance / query-plan details in result |
| `read_content` | Body | `boolean` | No | `false` | Read each final matched URI with visible-content semantics and inline as `content` (individual read failures leave hit unchanged; bound size with `limit`) |
| `telemetry` | Body | `boolean \| object` | No | `false` | Attach operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"how to authenticate users","target_uri":"viking://resources","tags":["env=prod","team=search"],"since":"7d","time_field":"created_at","limit":10}'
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

**Response fields**: `memories`, `resources`, and `skills` contain `MatchedContext` objects (`uri`, `context_type`, `level`, `abstract`, `overview`, `category`, `score`, `match_reason`, optional `content` when `read_content=true`, optional `origin_score`/`time_score` under event decay, and `item_uuid`/`item_attrs`/`item_extra_info` for Item hits), plus `total` and optional `query_results`/`telemetry`. For progressive loading, semantic L0/L1 hits point to `.abstract.md`/`.overview.md` (pass the parent directory to [Content `overview`](12-content.md)), while L2 hits point to files readable directly via `read`. Errors: `400 INVALID_ARGUMENT` (unknown field, invalid URI/tags, decay without query/image), `501 UNIMPLEMENTED` (`search_as_item=true` on local index).

**SDK**: Python `client.find(query, target_uri="", limit=10, image=None, options={"context_type", "tags", "since", "until", "time_field", "level", "filter", "score_threshold", "read_content", "events_time_decay_protection", "search_as_item", "args", "include_provenance", "telemetry"})` · TypeScript `client.find(query, { targetUri, image, limit, nodeLimit, scoreThreshold, filter, contextType, since, until, timeField, level, tags, includeProvenance, readContent, eventsTimeDecayProtection, telemetry })` · Go `client.Find(ctx, query, &openviking.FindOptions{TargetURI, Image, Limit, ScoreThreshold, Filter, ContextType, Since, Until, TimeField, Level, Tags, ReadContent, EventsTimeDecayProtection})`

### Search (List Mode) {#search}

`POST /api/v1/search/search` · Auth: `USER / ADMIN / ROOT`

Session-aware semantic or BM25 keyword search returning ranked hits (`mode="list"`, default). Ordinary `search()` requires `query` or `image_url` (use `find` for filter-only retrieval); intent analysis runs only when `retrieval.enable_intent=true` and `session_id` has a summary or messages (image and Item queries skip session planning).

**Parameters**

Inherits all 19 `find` body parameters (`limit` caps hits per planned query so `total` may exceed `limit`; in Item mode `limit` caps total Items before classification), plus:

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `mode` | Body | `string` | No | `"list"` | `"list"` for ranked hits; set `"context"` for [Search (Context Mode)](#search-mode-context) |
| `search_type` | Body | `string` | No | `"semantic"` | `"semantic"` (embedding vector recall) or `"keywords"` (BM25 full-text on remote VikingDB; requires non-empty `query`, rejects `image_url`) |
| `session_id` | Body | `string` | No | `null` | Session ID for intent analysis and query expansion (ignored without loading in Item mode) |
| `args` | Body | `object` | No | `null` | For `search_type="keywords"` in `mode="list"`: `bm25_k1` (`float > 0`), `bm25_b` (`float` in `[0, 1]`), `post_process_input_limit` (`int` from effective `limit`/`node_limit` to `2000000`); or Item `aggregation` (`"max"`/`"sum"`). Unknown keys rejected |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"best practices","session_id":"abc123","context_type":"resource","since":"2h","events_time_decay_protection":"1d","limit":10}'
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
      "reasoning": "User is asking about OAuth implementation best practices.",
      "queries": [
        {"query": "OAuth 2.0 best practices", "context_type": "resource", "intent": "Find OAuth guidelines", "priority": 3}
      ]
    },
    "total": 1
  }
}
```

**Response fields**: Same `memories`, `resources`, `skills`, and `total` fields as `find`, plus `query_plan` (`reasoning`, `queries[]`) when intent analysis ran. Errors: `400 INVALID_ARGUMENT` (context-only parameters sent under `mode="list"`, `keywords` with empty `query` or `image_url`, unknown `args` keys), `501 UNIMPLEMENTED`.

**SDK**: Python `client.search(query, session_id=None, target_uri="", limit=10, image=None, options={"search_type", "args", "context_type", "tags", "since", "until", "level", "read_content", "events_time_decay_protection", "search_as_item"})` · TypeScript `client.search(query, { sessionId, searchType, args, targetUri, image, limit, contextType, tags, since, until, level, readContent, eventsTimeDecayProtection })` · Go `client.Search(ctx, query, &openviking.SearchOptions{SessionID, SearchType, TargetURI, Image, Limit, ContextType, Tags, Since, Until, Level, ReadContent, EventsTimeDecayProtection})`

### Search (Context Mode) {#search-mode-context}

`POST /api/v1/search/search` · Auth: `USER / ADMIN / ROOT`

Assembles retrieval results into an injection-ready XML context block (`rendered`) in one request (`mode="context"`): bounded L1 query expansion (≤3 queries, timeout fuse), L0 bucketed or quota-free retrieval (with optional context rerank when `retrieval.apply_rerank_to_context=true`), L2 token-budgeted tier filling and cross-turn dedup, and optional L3 digest rewrite. Replaces deprecated `POST /api/v1/search/recall` ([Memory](16-memory.md)).

**Parameters**

Shares `query`, `search_type`, `image_url`, `context_type`, `limit` (quota-free only; ignored when `purpose` or `quotas` is active), `node_limit`, `score_threshold`, `filter`, `tags`, `since`, `until`, `time_field`, `events_time_decay_protection`, and `telemetry` from list mode (`target_uri`, `read_content=true`, and `args` return `400`; ignored `level` and quota-overridden `limit` are reported in `stats.ignored`), plus:

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `mode` | Body | `string` | Yes | `"list"` | Must be `"context"` |
| `session_id` | Body | `string` | No | `null` | Required to enable `query_expansion` and server-side `dedup_turns` |
| `query_expansion` | Body | `string` | No | `"auto"` | `"auto"` (bounded session expansion, falls back to original) or `"off"` |
| `max_tokens` | Body | `integer` | No | `1600` | Token budget (`64`–`32000`; CJK ≥ `0x3000` counts `1.5` tok/char, else `chars/4`) |
| `quotas` | Body | `object` | No | `null` | Per-bucket caps for `events`/`entities`/`preferences`/`experiences`/`resources`/`skills` (`0` disables; unused slots spill over; ignores `limit`) |
| `purpose` | Body | `string` | No | `null` | Six-bucket preset (total 10): `"chat"` (`events:3, entities:3, preferences:1, experiences:1, resources:1, skills:1`) or `"coding"` (`events:1, entities:2, preferences:1, experiences:1, resources:3, skills:2`); ignored if `quotas` is set |
| `detail` | Body | `string \| object` | No | `null` | Starting/max tier (`"abstract"`, `"overview"`, `"full"`) globally or per category (e.g. `{"events":"overview","preferences":"abstract"}`); omitted uses category defaults (`"auto"` deprecated) |
| `dedup_turns` | Body | `integer` | No | `0` | Skip served URIs for next N recalls on the session (`0`–`100`); ledger at `{session_uri}/.recall_log.json` |
| `exclude_uris` | Body | `string[]` | No | `[]` | Stateless dedup fallback (max 200, unioned with `dedup_turns`); directory URI excludes entire subtree (echo `.abstract.md`/`.overview.md` to exclude node only) |
| `peer_scope` | Body | `string` | No | `"all"` | `"actor"` excludes other peers (keeps global, self, current actor); `"all"` includes them |
| `other_peer_penalty` | Body | `number \| object` | No | Per-category defaults | Score penalty applied to other-peer hits |
| `rewrite` | Body | `boolean \| string` | No | `false` | Server digest rewrite (`true`, `false`, or `"auto"` when `query_planner` model is configured) |
| `rewrite_max_bullets` | Body | `integer` | No | `6` | Digest bullet ceiling (`1`–`20`) |

**Tier, rerank & assembly rules**:

| Category | Default tier | Leftover budget ceiling | Notes |
|----------|--------------|-------------------------|-------|
| `events` | `overview` | `full` | Only file category reading body at default tier (`# Summary` extraction) |
| `entities` / `preferences` / `experiences` | `abstract` | `abstract` | Short bodies already stored whole in abstract scalar |
| `resources` / `skills` | `abstract` | `abstract` | 256-char semantic abstract or `SKILL.md` frontmatter summary; deepening is opt-in |
| `memories` | `abstract` | `abstract` | Built-in memory types outside the four (`cases`, `patterns`, `tools`, `trajectories`, skill-usage); quota-free only (`detail`/`other_peer_penalty` may name it, `quotas` cannot) |
| Directory hits | `overview` | `overview` | Reads `.overview.md` sidecar; preset scope directories (`viking://resources`, `viking://agent` & preset children, user root & first-level dirs) are never returned |

- **Skill collapse & floor**: All vectors in a Skill package collapse into one `<package_root>/SKILL.md` entry (package abstract; bare `uri` if ungenerated) before quotas and `dedup_turns`. Per-entry cap is `max_tokens ÷ candidate_count × 2`; oversized tiers step down without truncation (memory abstract overflow falls back to shorter overview; `resources`/`skills` degrade to bare `uri`; leftover full pass is bounded only by `max_tokens`). Overview skeletons extract `# Summary` (memories), `code_outline` signatures (code), or heading tree + first paragraph (long docs).
- **Context rerank**: When `retrieval.apply_rerank_to_context=true` and `rerank` is configured, text queries rerank merged deduplicated candidates once against `query` joined with expanded queries (`2 × limit` quota-free, or up to `2 × quota` per bucket with unused room spilling over; Skills scored on package abstract; `other_peer_penalty` applies on top; `score_threshold` filters final scores; empty text/failed call keeps vector scores; image queries skip rerank; reported in `stats.rerank`: `{used, candidates, capped}`).

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" -H "Authorization: Bearer $OPENVIKING_API_KEY" \
  -d '{"query":"continue that refactor","mode":"context","session_id":"cc-1a2b3c","query_expansion":"auto","dedup_turns":5,"purpose":"coding","max_tokens":3000}'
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
        "text": "# Summary\nTiers now take a per-category default.",
        "origin": "self"
      }
    ],
    "rendered": "<memory uri=\"viking://user/default/memories/events/2026/07/14/tier_design.md\" type=\"events\" score=\"0.45\" detail=\"full\">\n# Summary\nTiers now take a per-category default.\n</memory>",
    "digest": "",
    "stats": {
      "candidates": 13,
      "returned": 13,
      "dropped": 0,
      "deduped": 0,
      "max_tokens": 3000,
      "used_tokens": 2510,
      "per_entry_cap": 462,
      "detail": null,
      "tier_counts": {"full": 4, "overview": 2, "abstract": 7},
      "fill": {"floor_tokens": 1890, "overview_upgrades": 0, "full_upgrades": 4, "spare_upgrades": 0},
      "query_expansion": "used",
      "rewrite": "off",
      "rewrite_usage": null,
      "excluded": 0,
      "dedup": {"turns": 5, "status": "ok", "cooled": 2, "turn": 34}
    }
  }
}
```

**Response fields**: `entries[]` (`uri`, `category`, `score`, `detail`: `"full"`/`"overview"`/`"abstract"`/`"uri"`, `text`, `origin`), `rendered` (flat XML block), `digest`, and `stats` (budget, tier distribution, `rewrite`: `"off"`/`"ok"`/`"no_relevant"`/`"failed"`/`"timeout"`, `dedup`, optional `retrieval_errors`, `rerank`, `ignored`). When `stats.rewrite == "no_relevant"`, `entries` is kept for inspection, both `digest` and `rendered` are `""`, and URIs stay out of `dedup_turns`. Errors: `400 INVALID_ARGUMENT` (`target_uri`, `read_content=true`, `args`, or unknown `quotas`/`detail` keys).

**SDK**: Python `client.search_context(query, session_id=None, limit=10, image=None, options={"max_tokens", "purpose", "quotas", "detail", "query_expansion", "dedup_turns", "exclude_uris", "peer_scope", "other_peer_penalty", "rewrite", "rewrite_max_bullets"})` · TypeScript `client.searchContext(query, { sessionId, maxTokens, purpose, quotas, detail, queryExpansion, dedupTurns, excludeUris, peerScope, otherPeerPenalty, rewrite, rewriteMaxBullets })` · Go `client.SearchContext(ctx, query, &openviking.SearchContextOptions{SessionID, MaxTokens, Purpose, Quotas, Detail, QueryExpansion, DedupTurns, ExcludeURIs, PeerScope, OtherPeerPenalty, Rewrite, RewriteMaxBullets})`

## Item Search (Preview) {#item-search-preview}

Available on commercial VikingDB backends with an Item-enabled collection (local indexes reject Item requests with HTTP `501`). Item Search groups file hits by declared directory so one entity (e.g., a video with matching subtitles and shot notes) appears once.

- **Declare**: Pass `as_item=true` and optional string map `item_attrs` in [`mkdir`](03-filesystem.md#mkdir), [`add_resource`](02-resources.md#add-resource), or [`add_skill`](04-skills.md#add-skill) (off by default for new Skills). An Item preserves its `item_uuid` on reimport or move between indexed directories; moving to `viking://system` clears source subtree declarations.
- **Query**: Pass `search_as_item=true` to `POST /api/v1/search/find` or `POST /api/v1/search/search` (`mode="list"`). Pass `level: [2]` to match files and return the `level=0` Item root; `args.aggregation` takes `"max"` (default) or `"sum"`, and `score_threshold` applies post-aggregation. Requires `query` or `image_url` (no filter-only queries), uses engine scores directly, skips session context, and requires default values for `read_content`, `include_provenance`, and `events_time_decay_protection`.
- **VikingDB schema**: Shard by `account_id`, use a path field for `uri`, store `list<string>` `item_uuids` (inherited by `uri` in `union` mode) and `item_attrs` (roots only). The first Item import must build L0 with `semantic_and_vectors`. Filters/tags on `item_attrs` use `key=value` and evaluate per candidate record, so root-only attributes can exclude matching L2 files.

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

### Regex Content Search (Grep) {#grep}

`POST /api/v1/search/grep` · Auth: `USER / ADMIN / ROOT`

Searches file contents line-by-line using Rust `regex` syntax (lookaround and backreferences are invalid). Multi-URI requests (1–10 URIs) merge unique matching lines in URI order; once `node_limit` is reached, remaining roots are checked for existence and read access only (`limit_reached: true`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Body | `string \| string[]` | Yes | — | One Viking URI or list of 1–10 URIs |
| `pattern` | Body | `string` | Yes | — | Rust `regex` pattern matched per line |
| `case_insensitive` | Body | `boolean` | No | `false` | Ignore case |
| `exclude_uri` | Body | `string` | No | `null` | URI prefix to exclude from search |
| `node_limit` | Body | `integer` | No | `256` | Maximum matching lines returned |
| `level_limit` | Body | `integer` | No | `10` | Maximum directory depth to traverse |
| `tags` | Body | `string[]` | No | `null` | Pre-filter candidate files by all `k=v` tags (AND) before matching and `node_limit` |
| `include_tags` | Body | `boolean` | No | `false` | Return each matched file's `tags` without filtering |
| `before_context` | Body | `integer` | No | `0` | Context lines before each match (`>= 0`; HTTP and CLI only) |
| `after_context` | Body | `integer` | No | `0` | Context lines after each match (`>= 0`; HTTP and CLI only) |
| `strict` | Body | `boolean` | No | `false` | Bypass full-text index candidate retrieval and scan filesystem directly (HTTP, Python SDK, CLI, MCP; limits and ACL still apply) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/grep \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources","pattern":"authentication","case_insensitive":true,"before_context":1,"after_context":1,"tags":["team=search","env=prod"]}'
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
        "tags": ["team=search", "env=prod"]
      }
    ],
    "count": 1
  }
}
```

**Response fields**: Each match includes `uri`, `line`, `size` (complete file content size in bytes—decrypted size for encrypted files before filtering, `null` when unavailable; never treat unknown as empty; bytes ≠ tokens and line-based partial `read` may not reduce storage I/O), `content`, optional `before_context`/`after_context`, and optional `tags` (included when `tags` or `include_tags=true` is set, `[]` if untagged; omitted otherwise to avoid VectorDB reads). Top-level fields: `count`, optional `limit_reached` (native FS grep applies `node_limit` before ACL filtering—`true` means results may be incomplete even with `< node_limit` visible hits), optional `candidate_limit_reached` (`true` when BM25 candidates hit cap), and optional `notice` (present on index-based candidate retrieval, omitted on filesystem/`strict=true`/fallback scans):
> This search used index-based candidate retrieval, so results may be incomplete. For strict search, call grep again with the same parameters and set strict=true.

Errors: `400 INVALID_ARGUMENT` (invalid regex, >10 URIs, invalid URI/tags), `404 NOT_FOUND`.

**SDK**: Python `client.grep(uri, pattern, case_insensitive=False, node_limit=256, exclude_uri=None, tags=None, include_tags=False, level_limit=10, strict=False)` · TypeScript `client.grep(uri, pattern, { caseInsensitive, nodeLimit, levelLimit, excludeUri, tags, includeTags })` · Go `client.Grep(ctx, uri, pattern, &openviking.GrepOptions{CaseInsensitive, NodeLimit, LevelLimit, ExcludeURI, Tags, IncludeTags})` / `client.GrepMulti(ctx, uris, pattern, opts)`

### Path Wildcard Match (Glob) {#glob}

`POST /api/v1/search/glob` · Auth: `USER / ADMIN / ROOT`

Matches URIs relative to each root using shell wildcards (`*` excluding `/`, `**` recursive dirs, `?` single char, `[]` char range) and merges unique matches in URI order; after `node_limit` is reached, remaining roots are checked for existence and read access only.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `pattern` | Body | `string` | Yes | — | Glob pattern (e.g., `**/*.md`) |
| `uri` | Body | `string \| string[]` | No | `"viking://"` | One Viking URI or list of 1–10 URIs |
| `node_limit` | Body | `integer` | No | `256` | Maximum matches returned |
| `extra_fields` | Body | `string[]` | No | `null` | Attach `name`, `uri`, `path`, `type`, `size`, `mode`, `mtime`, `locked`, `id`, `count` (switches `matches` from URI strings to objects) |
| `tags` | Body | `string[]` | No | `null` | Retain matches carrying all `k=v` tags (AND, before `node_limit`; returns entry objects with `tags`) |
| `include_tags` | Body | `boolean` | No | `false` | Return `tags` per match without filtering (switches `matches` to entry objects) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/search/glob \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"pattern":"**/*.md","uri":"viking://resources","tags":["team=search","env=prod"],"include_tags":true}'
```

**Response** (with `tags`/`include_tags=true`; plain requests without `extra_fields`/`tags`/`include_tags` return bare URI strings and skip VectorDB reads)

```json
{
  "status": "ok",
  "result": {
    "matches": [
      {"uri": "viking://resources/docs/api.md", "tags": ["team=search", "env=prod"]}
    ],
    "count": 1
  }
}
```

**Response fields**: `matches` (URI strings by default, or entry objects containing `uri` plus requested `extra_fields`/`tags`) and `count`. Errors: `400 INVALID_ARGUMENT` (>10 URIs, invalid URI/tags), `404 NOT_FOUND`.

**SDK**: Python `client.glob(pattern, uri="viking://", node_limit=256, extra_fields=None, tags=None, include_tags=False)` · TypeScript `client.glob(pattern, uri, { nodeLimit, tags, includeTags })` · Go `client.Glob(ctx, pattern, uri, &openviking.GlobOptions{NodeLimit, Tags, IncludeTags})` / `client.GlobMulti(ctx, pattern, uris, opts)`

## Related Documentation

- [Resources](02-resources.md) — Resource import and management
- [Content](12-content.md) — Progressive `abstract`, `overview`, `read`, and tag updates
- [File System](03-filesystem.md) — Directory browsing and `mkdir`
- [Sessions](05-sessions.md) — Session context management
- [Memory](16-memory.md) — Memory extraction and deprecated `recall`
- [Runtime Observer](18-observer.md) — VikingDB score metrics and scale
- [Context Layers](../concepts/03-context-layers.md) — L0/L1/L2
