---
description: Retrieve context precisely with OpenViking path-prefix indexing, explicit tag filters, L0/L1/L2 tiers, event time decay, multimodal image search, and Item aggregation.
---

# Semantic Retrieval and Filtering

Unlike flat vector stores, OpenViking builds retrieval directly on top of the `viking://` virtual filesystem and dual-layer indexes: **path-prefix indexing**, **explicit tags**, **L0/L1/L2 tiers**, **time windows and decay**, and **ACL / Peer boundaries** apply consistently across retrieval calls.

<RetrievalOverviewDiagram />

OpenViking splits retrieval into three focused workflows (for compliance rule recall, see [Rules (Beta)](rules.md)):

| Goal | Capability | Guide |
| --- | --- | --- |
| Find context by meaning, path, tags, time, or image | `find` / `search(mode="list")` | **This page** |
| Match exact symbols, error codes, regexes, or file paths | BM25 keywords / `grep` / `glob` | [Keyword, Regex, and Path Search](keyword-and-pattern-search.md) |
| Assemble token-budgeted prompt context for agents | `search(mode="context")` + recall tuning | [Context Assembly and Recall Tuning](context-assembly.md) |

For full HTTP/SDK parameters and response schemas, see [Retrieval API](../reference/api/retrieval.md). For intent analysis and reranking internals, see [Retrieval Mechanism](../concepts/retrieval.md).

## Choosing Between `find` and `search` (List Mode)

| Aspect | `find` | `search` (`mode="list"`) |
| --- | --- | --- |
| Session intent & query planning | Disabled | Enabled when `session_id` has history and `retrieval.enable_intent=true` (0–5 planned queries) |
| Reranking | Never (vector scores only) | Text queries with a configured reranker, plus image queries when multimodal reranking is enabled |
| Default score threshold | `0` when `score_threshold` is omitted | `rerank.threshold` (`0.1`) on reranked paths; `0` on vector fallback |
| Pure metadata filter (omit `query`) | Supported | Not supported (requires `query` or `image_url`) |
| Best for | Direct lookup, low latency, image search, pure filters | Multi-turn conversational semantic search |

## Path-Prefix Indexing (`--uri` / `target_uri`)

Every indexed record carries its canonical `viking://` URI. Scope retrieval to a single project subtree, a personal memory root, or a list of URI prefixes—with ACLs and `--actor-peer-id` Peer boundaries enforced automatically:

```bash
# Search only inside one project subtree rather than scanning the whole index
ov find "OAuth redirect URI validation rules" --uri viking://resources/auth-service

# Restrict lookup to the current user's preference memories
ov find "code review output format" --uri viking://~/memories/preferences

# Restrict the Peer view to one counterpart
ov --actor-peer-id review-agent find "past review feedback" --uri viking://~/peers/review-agent
```

When `target_uri` is omitted, non-ROOT callers search their own user space (`viking://user/{user}`) plus shared account resources (`viking://resources`). Include `viking://agent/skills` explicitly when searching shared skills.

## Explicit Tag Filtering (`--tags k=v`)

When dimensions cut across directories (team, environment, stage), attach `k=v` tags via `ov attrs set-tags` or on write. Passing multiple tags combines them by **AND** (preserving case) across `find`, `search`, `grep`, and `glob`:

```bash
# Tag a directory subtree recursively (see Filesystem guide)
ov attrs set-tags viking://resources/auth-service --tags team=security,env=prod --recursive

# Semantic search with multi-tag AND filtering
ov find "key rotation procedure" --tags team=security,env=prod

# Combine session search with tag filtering
ov search "production auth troubleshooting" --session-id ops-42 --tags team=security,env=prod
```

## Context Types, L0/L1/L2 Tiers, and Pure-Filter Queries

- **Context types (`--context-type`)**: filter to `resource`, `memory`, `skill`, or any combination.
- **Tier levels (`-L` / `level`)**: `0` matches L0 abstracts, `1` matches L1 overviews, and `2` matches L2 source files; add `--read-content` in `list` mode to inline full visible content (pair with `--limit` to bound payload size).
- **Metadata & pure filters (`--filter`)**: `find` lets you omit `query` and filter strictly by `target_uri`, `tags`, `since`/`until`, and structured `filter` expressions.

```bash
# Search L1 overviews and L2 bodies across memories and resources updated in the last 7 days
ov find "release freeze window" --context-type memory,resource -L 1,2 --after 7d --limit 10 --read-content
```

## Time Windows and Event Time-Decay Protection

- **Time windows**: `--after` / `--before` (HTTP `since` / `until`, accepting relative spans such as `48h`, `7d`, or ISO-8601) filter on `time_field` (default `updated_at`, or `created_at`).
- **Event time decay (`--events-time-decay-protection`)**: applies exponential recency decay to `memory_type=events` hits during vector recall (before reranking) based on indexed `updated_at`. `"7d"` keeps scores intact for 7 days before decaying; `"0"` decays immediately. `list` responses expose `origin_score` and `time_score` alongside `score`.

```bash
ov search "recent architecture decisions" --session-id dev-101 --events-time-decay-protection 7d
```

## Multimodal Image Search and Item Aggregation

### Multimodal Image Search

With a multimodal embedding model configured, `find` and `search` accept `--image` (HTTP `image_url`) as a local file path, `data:image/...;base64,...`, HTTP URL, or `viking://` URI. By default, image queries skip text reranking and search L2 leaf nodes. For example, use a sketch to find similar designs.

```bash
ov find --image ./arch-sketch.png --uri viking://resources/design-docs --limit 5
```

#### Enable multimodal reranking

If your rerank endpoint accepts images, set `input` for the `openai` provider in the server configuration. This example assumes a local model server on port 8000.

```json
{
  "rerank": {
    "provider": "openai",
    "api_base": "http://127.0.0.1:8000/rerank",
    "api_key": "your-endpoint-key",
    "model": "Qwen/Qwen3-VL-Reranker-2B",
    "input": "multimodal"
  }
}
```

`search(mode="list")` sends query images and recalled L2 image files to the reranker. The model also sees image candidates for text queries. OpenViking reads each candidate with the current request’s permissions, limits each file to 20 MiB, and uses previews for oversized dimensions. Unreadable images keep their vector scores.

The flat protocol uses `{"content": [...]}` to preserve mixed text and image queries and multiple images. The native DashScope protocol accepts one part per input and represents a single image as `{"image": "..."}`. Mixed or multi-image queries on that protocol fall back to vector scores for the entire batch. Failed rerank requests also fall back to vector scores.

The default `input` is `text`. The behavior of `find` and `context` mode is unchanged. Image recall still requires a multimodal embedding model and compatible indexed vectors.

### Item Search (Entity Aggregation, Preview)

On commercial VikingDB collections configured with Item fields (local open-source indexes return `501 UNIMPLEMENTED`), mark a directory containing chunks or multimodal assets as an entity (`as_item=true` + `item_attrs`), then aggregate L2 chunk scores back to the L0 entity root so one long document or video does not crowd out other items:

```bash
# Declare an entity directory with structured attributes (also supported on add-resource / add-skill)
ov mkdir viking://resources/videos/harbor --as-item --item-attrs '{"city":"shanghai","year":"2026"}'

# Match L2 chunks and aggregate back to L0 Item roots via max or sum
ov find "harbor sunset" --uri viking://resources/videos -L 2 \
  --search-as-item --aggregation max
```

Item Search requires `query` or `image_url` (no pure filter), skips session context, and is mutually exclusive with `--read-content` and event time-decay protection.

## Related Documentation

- [Keyword, Regex, and Path Search](keyword-and-pattern-search.md) — BM25 full-text search, `grep`, and `glob`
- [Context Assembly and Recall Tuning](context-assembly.md) — Token-budgeted `search --mode context` and plugin latency tuning
- [Retrieval Mechanism](../concepts/retrieval.md) — Intent analysis, internal retrieval modes, and reranking internals
- [Retrieval API](../reference/api/retrieval.md) — Complete HTTP and SDK contracts
- [Filesystem](filesystem.md) — Organizing `viking://` directories and tagging with `ov attrs set-tags`
