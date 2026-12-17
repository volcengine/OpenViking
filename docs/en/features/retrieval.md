---
description: Retrieve context precisely with OpenViking path-prefix indexing, explicit tag filters, L0/L1/L2 tiers, event time decay, BM25 keyword search, token-budgeted context assembly, multimodal image search, Item aggregation, and regex grep / glob.
---

# Retrieval

Unlike flat vector stores, OpenViking builds retrieval directly on top of the `viking://` virtual filesystem and dual-layer indexes: **path-prefix indexing**, **explicit tags**, **L0/L1/L2 tiers**, **time windows and decay**, and **ACL / Peer boundaries** apply consistently across semantic search, BM25 keyword search, context assembly, and exact regex/glob matching.

<RetrievalOverviewDiagram />

For complete HTTP/SDK parameters and response schemas, see [Retrieval API](../reference/api/retrieval.md). For intent analysis, internal modes, and reranking internals, see [Retrieval Mechanism](../concepts/retrieval.md).

## Four Retrieval Paths

| Path | Best for | Intent analysis / Rerank | Key capabilities |
| --- | --- | --- | --- |
| **`find`** | Fast semantic lookup, image search, pure metadata filtering | Never (low latency) | Path prefix, tags, type/level, time decay, multimodal `--image`, pure filter (omit `query`) |
| **`search` (`mode="list"`)** | Multi-turn conversational search, exact-term keyword search | Optional session intent planning; reranks text when configured | Semantic vectors or **BM25 keywords** (`--search-type keywords`), Item aggregation |
| **`search` (`mode="context"`)** | Direct prompt injection for agents | Bounded session expansion; optional server `apply_rerank_to_context` | Token budget, six-bucket quotas (`chat`/`coding`), graceful tier fallback, cross-turn dedup, digest rewrite to XML |
| **`grep` / `glob`** | Exact identifiers, error codes, config keys, file paths | No model calls | Rust `regex` line search (index-accelerated or `strict` FS scan), multi-root path globbing |

Default score thresholds follow the path: omitting `score_threshold` uses `rerank.threshold` (`0.1`) on reranked paths and `0` on pure vector paths (`find` or rerank fallback).

## Path-Prefix Indexing and Multi-Dimensional Filtering

In large workspaces, **narrowing candidates by path, tags, tier, and time before ranking** yields far higher precision than simply raising `limit`:

### 1. Path-Prefix Indexing (`--uri` / `target_uri`)

Every indexed record carries its canonical `viking://` URI. Constrain retrieval to one project subtree, a personal memory root, or a list of URI prefixes—with ACLs and `--actor-peer-id` Peer scoping enforced automatically:

```bash
# Search only inside one project subtree rather than the entire index
ov find "OAuth redirect URI validation rules" --uri viking://resources/auth-service

# Restrict lookup to the current user's preference memories
ov find "code review output format" --uri viking://~/memories/preferences

# Restrict the Peer view to one counterpart
ov --actor-peer-id review-agent find "past review feedback" --uri viking://~/peers/review-agent
```

When `target_uri` is omitted, non-ROOT callers search their own user space (`viking://user/{user}`) plus shared account resources (`viking://resources`).

### 2. Explicit Tag Filtering (`--tags k=v`)

When organizational dimensions cut across directories (team, environment, stage, component), attach `k=v` tags via `ov attrs set-tags` or on write, then filter with multiple tags combined by **AND** across **`find`, `search`, `grep`, and `glob`**:

```bash
# Tag a directory subtree recursively (see Filesystem guide)
ov attrs set-tags viking://resources/auth-service --tags team=security,env=prod --recursive

# Semantic search + tag AND filter
ov find "key rotation procedure" --tags team=security,env=prod

# Regex search and glob matching support the same tag pre-filtering
ov grep "rotate_key" -u viking://resources --tags team=security,env=prod
ov glob "**/*.md" -u viking://resources --tags team=security
```

### 3. Context Type, L0/L1/L2 Tiers, and Pure-Filter Queries

- **Context types (`--context-type`)**: filter to `resource`, `memory`, `skill`, or any combination.
- **Tier levels (`-L` / `level`)**: `0` matches L0 abstracts, `1` matches L1 overviews, and `2` matches L2 source files; add `--read-content` in `list` mode to inline full visible bodies.
- **Metadata & pure filtering (`--filter`)**: `find` allows omitting `query` to filter records purely by `target_uri`, `tags`, `since`/`until`, and structured `filter` expressions.

```bash
# Search only L1 overviews and L2 bodies across memories and resources updated in the last 7 days
ov find "release freeze window" --context-type memory,resource -L 1,2 --after 7d --limit 20
```

### 4. Time Windows and Event Time-Decay Protection

- **Time windows**: `--after` / `--before` (HTTP `since` / `until`, accepting relative spans like `48h`, `7d` or ISO-8601) filter on `time_field` (default `updated_at`, or `created_at`).
- **Event time decay (`--events-time-decay-protection`)**: applies exponential recency decay to `memory_type=events` hits during vector recall (before reranking). Pass `"7d"` to keep scores intact for 7 days before decaying, or `"0"` for immediate decay; `list` responses include `origin_score` and `time_score` for inspection.

```bash
ov search "recent architecture decisions" --session-id dev-101 --events-time-decay-protection 7d
```

## Keyword Search (BM25), Regex `grep`, and Path `glob`

Dense embeddings generalize concepts well, but exact symbols, error codes, config keys, and internal identifiers benefit from lexical matching:

### 1. BM25 Full-Text Keyword Search

On remote VikingDB backends, pass `--search-type keywords` to `search` for BM25 full-text recall, optionally tuning `bm25_k1` (`> 0`) and `bm25_b` (`[0, 1]`) via `--args`, combined with `--uri`, `--tags`, and time filters:

```bash
# Exact match on error codes or identifiers
ov search "ERR_PATH_LOCK_TIMEOUT" --search-type keywords --uri viking://resources/docs

# Tune BM25 parameters
ov search "SessionCompressorV3" --search-type keywords \
  --uri viking://resources/codebase \
  --args '{"bm25_k1":1.5,"bm25_b":0.75}'
```

### 2. Regex Content Search (`grep`) and `strict` Mode

`grep` runs Rust `regex` line matching across up to 10 `-u/--uri` roots, with `-x` exclusions, `-i` case-insensitivity, `-b`/`-a` context lines, and `--tags` pre-filtering:

```bash
# Search config keys across multiple roots with 2 lines of surrounding context
ov grep "recall_rewrite_timeout_s" \
  -u viking://resources/docs -u viking://resources/codebase \
  -x viking://resources/docs/archive \
  -b 2 -a 2 --tags env=prod
```

- **Index-accelerated by default**: when full-text indexing is available, `grep` pulls candidate files from the index before regex matching for low latency (returning a `notice` indicating index-based candidate recall).
- **Direct scan (`strict=true`)**: pass `strict: true` over HTTP/SDK to bypass index candidates and scan filesystem files directly whenever 100% completeness is required.

### 3. Wildcard Path Matching (`glob`)

Match file and directory paths with `*`, `**`, `?`, and `[]` across multiple roots, with tag filters and `-f/--fields` metadata objects:

```bash
ov glob "**/SKILL.md" -u viking://~/skills -u viking://agent/skills -f uri,size,mtime,tags
```

## Token-Budgeted Context Assembly (`search --mode context`)

When an agent needs prompt-ready context in a single server call before each turn, use `mode="context"` instead of manually stitching `find` results:

```bash
curl -sS -X POST "http://127.0.0.1:1933/api/v1/search/search" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{
    "query": "continue the ACL refactor",
    "mode": "context",
    "session_id": "cc-1a2b3c",
    "purpose": "coding",
    "max_tokens": 3000,
    "dedup_turns": 5,
    "events_time_decay_protection": "7d"
  }'
```

Built-in assembly controls (see [Retrieval API](../reference/api/retrieval.md#search-context-mode)):
- **Six-bucket quotas & presets**: `purpose="coding"` (favors `resources` and `skills`) or `purpose="chat"` (favors `events` and `entities`), or explicit `quotas` across `events`, `entities`, `preferences`, `experiences`, `resources`, and `skills` (unused slots spill over to other buckets).
- **Token budget & graceful tier fallback**: enforces `max_tokens` (`64`–`32000`); oversized items step down through `full → overview → abstract → uri` instead of hard-truncating text, returning prompt-ready XML in `rendered`.
- **Cross-turn deduplication (`dedup_turns`)**: skips recently injected URIs for the next N recall turns (tracked in `{session_uri}/.recall_log.json`), plus stateless `exclude_uris` subtree exclusions.
- **Peer weighting & digest rewrite**: configure `peer_scope` (`actor`/`all`) and `other_peer_penalty`; enable `rewrite: true | "auto"` to synthesize a compact server-side `digest` (returning empty strings without polluting dedup logs when nothing is relevant).

## Multimodal Image Search and Item Aggregation

### Multimodal Image Search

With a multimodal embedding model configured, `find` and `search` accept `--image` (HTTP `image_url`) as a local file path, `data:image/...;base64,...`, HTTP URL, or `viking://` URI, defaulting to L2 leaf nodes:

```bash
ov find --image ./arch-sketch.png --uri viking://resources/design-docs --limit 5
```

### Item Search (Entity Aggregation)

On commercial VikingDB collections with Item fields enabled, mark a directory containing chunks or multimodal assets as an entity (`as_item=true` + `item_attrs`), then aggregate L2 chunk hits back to the L0 entity root so one long document or video does not crowd out other results:

```bash
# Declare an entity directory with structured attributes
ov mkdir viking://resources/videos/harbor --as-item --item-attrs '{"city":"shanghai","year":"2026"}'

# Match L2 chunks and aggregate back to L0 Item roots via max or sum
ov find "harbor sunset" --uri viking://resources/videos -L 2 \
  --search-as-item --aggregation max
```

## Tuning Plugin Auto-Recall Latency

In agent plugins, automatic hook recall can invoke up to two extra model calls: **query expansion (`recallQueryExpansion`)** and **recall compression (`recallCompress`)**. To minimize latency while keeping retrieval, token budgets, and cross-turn deduplication active, disable both in `~/.openviking/ovcli.conf` or via environment variables:

```json
{
  "plugin": {
    "recallQueryExpansion": "off",
    "recallCompress": "off"
  }
}
```

- **`recallCompress` modes**: `off` (default), `server` (server-side digest rewrite), `client` (local Claude Code / Codex compressor only), or `auto` (prefer local compressor, fall back to server). Environment variables `OPENVIKING_RECALL_QUERY_EXPANSION` and `OPENVIKING_RECALL_COMPRESS` override config; `plugin.<harness>` overrides a single host.
- **Timeouts**: server defaults are `5s` for query expansion (`retrieval.recall_intent_timeout_s`) and `30s` for digest rewrite (`retrieval.recall_rewrite_timeout_s`). Override total client wait time with `OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS` or `plugin.recallContextTimeoutMs` (keep it above the server total and below your host's hook timeout).

## Related Documentation

- [Retrieval Mechanism](../concepts/retrieval.md) — Intent analysis, internal modes (`QUICK`/`THINKING`), and reranking internals
- [Retrieval API](../reference/api/retrieval.md) — Full HTTP and SDK contracts for `find`, `search`, Item Search, `grep`, and `glob`
- [Filesystem](filesystem.md) — Organizing `viking://` trees and managing tags with `ov attrs set-tags`
- [Tenants, Users, and Peer Isolation](tenancy-and-peers.md) — Tenant boundaries and `actor_peer_id` query scoping
- [Client Configuration](../reference/config/client.md) — `ovcli.conf` plugin recall and timeout settings
