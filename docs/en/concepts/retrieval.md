---
description: Understand OpenViking's session intent analysis, global vector retrieval, find vs. search behavior, internal retrieval modes, and reranking thresholds.
---

# Retrieval Mechanism

OpenViking executes global retrieval over its dual-layer storage (RAGFS + vector/full-text indexes), combining optional session intent analysis before recall, unified path-prefix, tag, time-decay, and ACL filtering during recall, and an optional single rerank pass after recall:

```text
Query → Intent Analysis (optional) → Path/Tag/ACL Filter + Vector/BM25 Recall (w/ Event Decay) → Optional Rerank → Ranked / Assembled Results
```

## `find` vs. `search`

| Aspect | `find` | `search` |
| --- | --- | --- |
| Session context | Not used | Optional (used when `session_id` is supplied) |
| Intent analysis | Not used | LLM-based when `retrieval.enable_intent=true` and session has messages or summary |
| Query count | Single direct query | 0–5 planned `TypedQuery` items |
| Retrieval mode | Always `QUICK` | Auto-selects `THINKING` when reranker is configured; otherwise `QUICK` |
| Latency | Lower | Depends on intent analysis, query count, and reranking |
| Best for | Direct lookup | Complex, multi-context agent tasks |

In `search`, `limit` applies **per planned query**; merged results across queries can therefore exceed `limit`, and cross-query deduplication is not guaranteed.

## Intent Analysis

When `retrieval.enable_intent=true` and the referenced session contains a summary or messages, `IntentAnalyzer` uses the configured `query_planner` model (falling back to `vlm`; see [Server Configuration](../reference/config/server.md)) with three inputs:

- Session compression summary
- Last 5 messages
- Current user query

It emits 0–5 `TypedQuery` objects (each with rewritten `query`, `context_type`, `intent`, and `priority` 1–5):

| Context Type | Query Style | Example |
| --- | --- | --- |
| `skill` | Verb-first action | `"Create RFC document"`, `"Extract PDF tables"` |
| `resource` | Noun phrase | `"RFC document template"`, `"API usage guide"` |
| `memory` | User-scoped statement | `"User's code style preferences"` |

Chitchat or greetings produce `0` queries (skipping unnecessary retrieval), while complex requests can fan out across skills, resources, and memories in parallel.

## Global Retrieval & Modes

`HierarchicalRetriever` executes one global vector search per query constrained by target directories, context type, ACL permissions, metadata filters, and optional `level`. Without an explicit `level`, text queries match L0, L1, and L2 records directly—directory priority queues, recursive traversal, parent-to-child score propagation, and multi-round convergence are no longer used.

| Internal Mode | Vector Candidates Recalled | Rerank Behavior |
| --- | --- | --- |
| `QUICK` | `limit` | Disabled |
| `THINKING` (rerank configured) | `2 × limit` | Single rerank pass over recalled candidates, returning at most `limit` |
| `THINKING` (no usable rerank) | `limit` | Disabled |

Additional mode rules:

- **Independent of LLM reasoning**: `QUICK` / `THINKING` are internal retrieval modes, unrelated to LLM reasoning parameters or intent analysis.
- **Context mode (`search(mode="context")`)**: Recalls via `find()` (vector scores by default). When the server enables `retrieval.apply_rerank_to_context`, merged candidates are reranked once per request against the original query and session expansions before quotas and token budgets apply.
- **Hybrid recall (`search_type="hybrid"`)**: Runs ANN and BM25 recalls concurrently (each `limit`, or `2×limit` when reranking), deduplicates by URI, fuses with normalized RRF (`k=60`), then reranks the merged set; returns fused scores when no reranker is available. Requires a full-text-capable backend; `find` stays semantic-only.
- **Image queries**: Skip text reranking, recall `limit` candidates, and default to `level=2` unless `level` is explicitly specified.

## Filtering Boundaries, BM25 Recall, and Event Time Decay

- **Path prefixes and multi-dimensional filters**: Every indexed record carries its canonical `viking://` URI, tenant/ACL ownership, context type, tier (`L0`/`L1`/`L2`), `k=v` tags, and timestamps. Candidate sets narrow inside the index by `target_uri` prefixes, `tags` (AND), `context_type`, `level`, time window, and `actor_peer_id` so searchable results always match readable permissions.
- **Semantic vectors vs. BM25 keywords**: `search` defaults to dense vector recall; on remote VikingDB backends, `search_type="keywords"` switches to BM25 full-text recall for exact identifiers, error codes, and domain terms; `search_type="hybrid"` recalls from both ANN and BM25, fuses with normalized RRF, and reranks the merged set (`grep` likewise accelerates via full-text candidates by default or scans files directly with `strict=true`).
- **Event time-decay stage**: `events_time_decay_protection` applies exponential decay to `memory_type=events` hits during **vector recall, before model reranking**, using indexed `updated_at` (holding scores constant inside the protection window) while exposing `origin_score` and `time_score` in `list` responses.

## Rerank & Score Thresholds

Rerank runs strictly on candidates already recalled by the global vector search—it never triggers additional searches:

- **Input text**: Uses the `abstract` field stored in each candidate vector record.
- **Pure ranking**: Final scores use rerank scores when available, falling back to vector scores if reranking is disabled, fails, or returns invalid results. Access frequency, update timestamp, and parent directory scores are not blended into ranking.
- **Threshold application**: Applied after reranking. An explicit request `score_threshold` filters any score; when omitted, `rerank.threshold` filters only model rerank scores, while vector scores only need to exceed `0`.

For HTTP/SDK response shapes (`MatchedContext`, `FindResult`, `query_plan`), see [Retrieval API](../reference/api/retrieval.md). For path-prefix indexing, tag filters, BM25 keyword search, and context assembly workflows, see [Retrieval](../features/retrieval.md).

## Related Documents

- [Context Model](context-model.md) — Five context forms, unified retrieval scope, and L0/L1/L2 layers
- [Context Extraction](extraction.md) — How all write paths produce searchable L0/L1/L2 records and vectors
- [Retrieval](../features/retrieval.md) — Path-prefix indexing, tags, BM25 keywords, context assembly, and `grep`/`glob`
- [Retrieval API](../reference/api/retrieval.md) — `find`, `search`, Item Search, and multimodal query contracts
- [Server Configuration](../reference/config/server.md) — `query_planner`, `retrieval`, and `rerank` settings
