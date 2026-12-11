---
description: Understand OpenViking's ingestion pipeline, semantic L0/L1 generation, code skeleton extraction, intent analysis, global vector retrieval, and reranking.
---

# Extraction & Retrieval

OpenViking separates turning raw inputs into searchable layered context (**extraction**) from finding relevant records for an agent prompt (**retrieval**). Both pipelines operate over the same dual-layer storage (RAGFS + vector index).

## Context Extraction Pipeline

Resource ingestion proceeds through parsing, target-path resolution, content persistence, asynchronous semantic generation, and vectorization. Memories and skills enter through their own APIs but share semantic processing and vector indexing.

<IngestionPipelineDiagram />

Parsing and directory-summary generation are separate stages. Individual parsers may invoke models or external services, so parsing is not universally LLM-free. Import APIs normally return a `task_id` before processing finishes; poll the task before running dependent searches (see [System & Ops API](../reference/api/system-and-ops.md)).

### 1. Parsers & Document Splitting

Parsers convert source inputs into structured files in a temporary artifact directory (local disk or AGFS):

| Format | Parser | Extensions | Notes |
| --- | --- | --- | --- |
| Markdown | `MarkdownParser` | `.md`, `.markdown` | Splits by heading and character limit |
| Plain text | `TextParser` | `.txt` | Supported |
| PDF | `PDFParser` | `.pdf` | Supported |
| HTML | `HTMLParser` | `.html`, `.htm` | Supported |
| Code | `CodeRepositoryParser` | `.py`, `.js`, `.go`, etc. | Respects `.gitignore` and skips common non-code dirs |
| Image | `ImageParser` | `.png`, `.jpg`, etc. | Depends on media configuration |
| Video | `VideoParser` | `.mp4`, `.avi`, `.mov`, `.mkv`, `.webm`, `.flv`, `.wmv`, `.ts` | `.ts` supports MPEG-TS only; depends on media config |
| Audio | `AudioParser` | `.mp3`, `.wav`, `.ogg`, `.flac`, `.aac`, `.m4a`, `.opus`, `.ac3` | Depends on media configuration |

**Markdown splitting**: `MarkdownParser` groups sections by headings and `max_section_chars` (default `2000`; legacy `max_section_size` and `section_size_flexibility` keys are accepted for compatibility only). Ordinary text obeys the character budget while oversized table rows remain intact. Pass `parse_mode="no_split"` on supported imports to keep a document as a single file (see [Resources & Content API](../reference/api/resources-and-content.md)).

### 2. Tree Resolution & Persistence

`TreeBuilder` inspects parse artifacts and resolves the final URI (defaulting to `viking://resources`; personal resources must explicitly target `viking://~/resources/...`). The ingestion processor then acquires path locks, writes content into RAGFS, enqueues semantic processing, and cleans up temporary artifacts.

### 3. Asynchronous Semantic Queue (Bottom-Up)

`SemanticQueue` processes directories bottom-up (`leaf directories → parent directories → root`). For each directory:

1. **Summarize files concurrently**: Bounded by `vlm.max_concurrent` (default `32`; internal `VLMProcessor` caps are `10` images and `20` sections per call).
2. **Collect child abstracts**: Read existing child `.abstract.md` bodies (frontmatter excluded from prompts).
3. **Generate L0 (`.abstract.md`)**: Summarize selected entries while preserving any `maintenance: manual` L0.
4. **Render L1 (`.overview.md`)**: Deterministically render directory overview and navigation from L0 and entry summaries without a separate overview LLM call.
5. **Persist OKF sidecars**: Write body + protected frontmatter metadata (direct-child coverage and stable sampling above `semantic.overview_sample_limit`, default `32`).
6. **Enqueue vectorization**: Push records to `EmbeddingQueue` using the body plus the whitelisted `directory` metadata field.

Parent refresh propagation follows the freshness threshold rules described in [Context Model](context-model.md).

### 4. Code Skeleton Extraction

Code files follow a fixed skeleton extraction route (applied uniformly to short and long files; not tuned via per-language parser settings):

1. Use a maintained `tags.scm` query when available for the language to extract imports, classes, methods, and functions.
2. Otherwise use `tree-sitter-language-pack.process()`.
3. Fall back to `semantic.code_summary` only if the structural route yields no usable skeleton.

### Extraction Entry Points Across Context Types

| Context Type | Entry Point | Default Base URI | Notes |
| --- | --- | --- | --- |
| **Resource** | Parser → `TreeBuilder` → `SemanticQueue` | `viking://resources` | Supports Watch sync and re-import |
| **Skill** | Direct skill install → `SemanticQueue` | `viking://~/skills` | Optional shared install to `viking://agent/skills` |
| **Memory** | `SessionCompressorV3` → `ExtractLoop` → `MemoryUpdater` → `SemanticQueue` | `viking://~/memories` | Single V3 extraction entry; trajectory, experience, and optional session-skill training run only when extraction produces at least one `case` |

## Retrieval Mechanism

OpenViking uses global vector search with optional session intent analysis before recall and an optional single rerank pass after recall:

```text
Query → Intent Analysis (optional) → Global Vector Search → Optional Rerank → Ranked Results
```

### `find` vs. `search`

| Aspect | `find` | `search` |
| --- | --- | --- |
| Session context | Not used | Optional (used when `session_id` is supplied) |
| Intent analysis | Not used | LLM-based when `retrieval.enable_intent=true` and session has messages or summary |
| Query count | Single direct query | 0–5 planned `TypedQuery` items |
| Retrieval mode | Always `QUICK` | Auto-selects `THINKING` when reranker is configured; otherwise `QUICK` |
| Latency | Lower | Depends on intent analysis, query count, and reranking |
| Best for | Direct lookup | Complex, multi-context agent tasks |

In `search`, `limit` applies **per planned query**; merged results across queries can therefore exceed `limit`, and cross-query deduplication is not guaranteed.

### Intent Analysis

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

### Global Retrieval & Modes

`HierarchicalRetriever` executes one global vector search per query constrained by target directories, context type, ACL permissions, metadata filters, and optional `level`. Without an explicit `level`, text queries match L0, L1, and L2 records directly—directory priority queues, recursive traversal, parent-to-child score propagation, and multi-round convergence are no longer used.

| Internal Mode | Vector Candidates Recalled | Rerank Behavior |
| --- | --- | --- |
| `QUICK` | `limit` | Disabled |
| `THINKING` (rerank configured) | `2 × limit` | Single rerank pass over recalled candidates, returning at most `limit` |
| `THINKING` (no usable rerank) | `limit` | Disabled |

Additional mode rules:

- **Independent of LLM reasoning**: `QUICK` / `THINKING` are internal retrieval modes, unrelated to LLM reasoning parameters or intent analysis.
- **Context mode (`search(mode="context")`)**: Recalls via `find()` (vector scores by default). When the server enables `retrieval.apply_rerank_to_context`, merged candidates are reranked once per request against the original query and session expansions before quotas and token budgets apply.
- **Image queries**: Skip text reranking, recall `limit` candidates, and default to `level=2` unless `level` is explicitly specified.

### Rerank & Score Thresholds

Rerank runs strictly on candidates already recalled by the global vector search—it never triggers additional searches:

- **Input text**: Uses the `abstract` field stored in each candidate vector record.
- **Pure ranking**: Final scores use rerank scores when available, falling back to vector scores if reranking is disabled, fails, or returns invalid results. Access frequency, update timestamp, and parent directory scores are not blended into ranking.
- **Threshold application**: Applied after reranking. An explicit request `score_threshold` filters any score; when omitted, `rerank.threshold` filters only model rerank scores, while vector scores only need to exceed `0`.

For HTTP/SDK response shapes (`MatchedContext`, `FindResult`, `query_plan`), see the [Retrieval API](../reference/api/retrieval.md).

## Related Documents

- [Context Model](context-model.md) — L0/L1/L2 sidecars, OKF format, and freshness thresholds
- [Sessions & Memory](sessions-and-memory.md) — Session commit and V3 memory extraction
- [Reliability & Recovery](reliability.md) — Queue states, completion semantics, and recovery
- [Server Configuration](../reference/config/server.md) — `vlm`, `semantic`, `query_planner`, and `rerank` settings
