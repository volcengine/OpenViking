---
description: Choose between find and search, scope queries by directory and metadata, evaluate retrieval and memory quality on your own tasks, and tune plugin recall latency.
---

# Retrieval, Evaluation, and Recall Tuning

OpenViking separates fast vector lookup (`find`), session-aware retrieval (`search`), and exact pattern matching (`grep` / `glob`). This guide shows how to pick the right retrieval path, scope queries cleanly, evaluate quality on your own corpus, and tune automatic plugin recall latency.

For full HTTP/SDK parameters, Item Search, and multimodal image queries, see [Retrieval API](../reference/api/retrieval.md). For how intent analysis, global vector search, and reranking work under the hood, see [Retrieval Mechanism](../concepts/retrieval.md).

## Choose a Retrieval Method

| Method | Intent analysis & expansion | Reranking | Default limit | Best for |
| --- | --- | --- | --- | --- |
| `find` | No | Never (vector scores only) | 10 | Fast, predictable semantic lookups and scoped searches |
| `search` (`mode="list"`) | Yes, when session content exists and `retrieval.enable_intent=true` | Text queries when a reranker is configured | 10 per planned query | Multi-turn conversational search, keyword search (`--search-type keywords`) |
| `search` (`mode="context"`) | Yes, with session context | Only when `retrieval.apply_rerank_to_context=true` (default `false`) | Token-budgeted assembly | Ready-to-inject context blocks and optional server-side recall digests |
| `grep` / `glob` | No | No | Path/match scan | Exact strings, regexes, identifiers, and file path patterns |

Score thresholds follow the path: if you omit `score_threshold`, reranked paths default to `rerank.threshold` (`0.1`), while vector-only paths (`find` or rerank fallback) default to `0`.

## Scoped Retrieval Patterns

Scope queries by directory (`--uri`), context type, tier level (`L0`/`L1`/`L2`), or time range to cut noise before increasing `limit`:

```bash
# Scoped semantic search inside one project subtree
ov find "pilot feedback export schedule" --uri viking://resources/onboarding-en-v1

# Filter by context type, tier level (L1 overview + L2 detail), and recency
ov find "authentication" --context-type memory,resource -L 1,2 --after 7d --limit 20

# Conversational search bound to a session
ov search "best practices" --session-id abc123

# Keyword search inside documentation
ov search "SearchByKeywords" --search-type keywords --uri viking://resources/docs

# Token-budgeted context assembly with event time-decay protection
ov search "recent decisions" --mode context --events-time-decay-protection 7d

# Exact regex match scoped to multiple directories
ov grep "authentication" --uri viking://resources/docs --uri viking://resources/sdk
```

Practical scoping rules:
- When `target_uri` is omitted, non-ROOT retrieval searches the caller's user space (`viking://user/{user}`) and shared `viking://resources`. Use `viking://~/memories` or `viking://~/resources` to target the current identity explicitly.
- On commercial VikingDB collections with Item support, declare entity roots with `as_item=true` and pass `--search-as-item` (and `--aggregation max|sum`) to return one grouped entity per hit.
- In `ov search --mode context`, the CLI prints the assembled `rendered` text (or `digest` when returned); pass `-o json` for full `entries` and `stats`. Context mode rejects `--uri` and `--read-content`, and ignores `--level` because assembly picks content tiers automatically.

## Evaluate on Your Own Tasks

Before rolling out configuration changes or upgrading models, run a small, repeatable check on tasks whose ground truth you already know. Download the [evaluation record sheet (CSV)](/quickstart/evaluation-v1.csv) to track baselines over time.

The v1 sample tasks in these guides were verified on isolated local services with OpenViking, CLI, and VikingBot 0.5.2; see the [verification record](/quickstart/verification-v1.txt) for models, executed scope, and observed caveats.

### 1. Fix the test conditions

Record server, CLI, agent/plugin versions, embedding/VLM models, deployment mode, identity, and project scope. Keep demo sources in isolated directories and hold questions, corpus, and models steady when comparing settings. Start with the four sample files in [Resources and Data Organization](resources.md), then swap in your own documents.

### 2. Core test cases

Check retrieval quality with three question classes:

| Case | Question type | Pass criteria |
| --- | --- | --- |
| R1 | Direct answer in one source | Accurate answer with a readable citation URI |
| R2 | Evidence spread across multiple sources | Key facts from every required source preserved faithfully |
| R3 | Unanswered by the sources | Missing information clearly reported instead of guessed |

Check cross-session memory by following [Memory and Sessions](memory-and-sessions.md) to save one convention, then starting a new session under the same identity:

| Case | Task | Pass criteria |
| --- | --- | --- |
| M1 | New session needs the saved convention | Convention is recalled and applied without repeating it |
| M2 | New session asks an unrelated question | Answer stays focused without spurious memory intrusion |

To extend coverage to other capabilities, compare two inputs with [Skills](skills.md), inspect at least one compiled body page from [Context Compilation](context-compilation.md), and verify restore/transfer readiness with [Snapshots](snapshots.md) and [OVPack](ovpack.md).

### 3. Record results and isolate failures

Fill one row per test run with:

| Field | What to record |
| --- | --- |
| Question and input | Complete prompt, source version, or test session |
| Expected facts and sources | Ground truth and evidence URIs written before execution |
| Actual answer and sources | Raw answer and cited URIs |
| Stage and outcome | Import, indexing, retrieval, reading, answering, capture, or recall; pass/fail/unverified |
| Duration | Wall-clock time from submission to verifiable output |
| Environment and notes | Versions, models, identity, config deltas, manual edits |

Diagnose failures from the earliest diverging stage:
- **Missing files** → inspect resource import and task status.
- **Files exist, search returns empty** → inspect background indexing status and `target_uri` / ACL scope.
- **Right hits, poor answer** → inspect which URIs the agent actually read and how it synthesized them.
- **Memory missing or noisy** → trace `capture → extraction → recall → use` in order.

See [Monitoring and Troubleshooting](../operate/observability/monitoring.md) for observer and telemetry diagnostics.

## Tune Plugin Recall Latency

This section applies to connected agent plugins (see [Agent Integrations Overview](../agents/overview.md) for initial setup).

Automatic recall can add up to two extra model calls: **query expansion** and **recall compression (digest)**. When low latency matters most, disable both while keeping vector retrieval, token budgets, and cross-turn deduplication active:

```bash
export OPENVIKING_RECALL_QUERY_EXPANSION=off
export OPENVIKING_RECALL_COMPRESS=off
```

Or persist them in `~/.openviking/ovcli.conf`:

```json
{
  "plugin": {
    "recallQueryExpansion": "off",
    "recallCompress": "off"
  }
}
```

### Choose a compression mode

| Value | Behavior |
| --- | --- |
| `off` | Do not compress recall results (default across all integrations) |
| `server` | Request digest compression on the OpenViking server |
| `client` | Use a local compressor only (`claude -p` in Claude Code, `codex exec` in Codex) |
| `auto` | Prefer a local compressor when available; otherwise request server compression |

Compatibility and precedence notes:
- Server compression is supported by Claude Code, Codex, OpenCode, DSH, pi, Cursor, TRAE, TRAE CN, ZCode, OpenClaw, and the Hermes external plugin (requires a server with context-search rewrite support). The bundled Hermes provider does not support recall digests.
- These settings control **automatic hook recall** only; explicit MCP `search` calls use their call arguments.
- Shared plugins read `plugin` in `ovcli.conf`, and `plugin.<harness>` overrides one client. Environment variables take precedence; legacy `OPENVIKING_RECALL_REWRITE` still works as an alias for `OPENVIKING_RECALL_COMPRESS`.
- These are client-side plugin settings — no server `ov.conf` edit is needed. Restart the agent after editing so hooks reload the config. See [Client Configuration](../reference/config/client.md) and the [shared plugin README](https://github.com/volcengine/OpenViking/blob/main/examples/memory-plugin-shared/README.md#cloud-recall-compression).

### Request timeouts

Query expansion, retrieval, and digest rewriting run sequentially. Server defaults are `5s` for query expansion (`retrieval.recall_intent_timeout_s`) and `30s` for digest rewriting (`retrieval.recall_rewrite_timeout_s`).

Set `OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS` or `plugin.recallContextTimeoutMs` to bound the client wait for the entire context request. When unset, the client uses the plugin's ordinary timeout, raised automatically to at least `15s` when a session carries query expansion (not `off`) and at least `45s` when requesting a digest. Any custom override must exceed the server-side timeouts the request will spend while staying below the host agent's hook timeout — terminating early discards the entire response.

## Related Documentation

- [Retrieval API](../reference/api/retrieval.md) — `find`, `search`, `grep`, `glob`, and Item Search
- [Retrieval Mechanism](../concepts/retrieval.md) — intent analysis, global vector search, and reranking
- [Context Extraction](../concepts/extraction.md) — L0/L1/L2 extraction and semantic vectorization pipeline
- [Client Configuration](../reference/config/client.md) — `ovcli.conf` and plugin settings
- [Agent Integrations Overview](../agents/overview.md) — connecting coding agents and frameworks
- [Plugin Development and Capabilities](../agents/plugin-development.md) — recall digest and hook capability details
- [Monitoring and Troubleshooting](../operate/observability/monitoring.md) — diagnosing indexing and search behavior
