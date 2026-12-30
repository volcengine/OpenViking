---
description: Assemble prompt-ready agent context in one server call with search --mode context (token budgets, six-bucket quotas, tier fallback, cross-turn dedup, digest rewrite) and tune plugin auto-recall latency.
---

# Context Assembly and Recall Tuning

In real agent loops, a raw ranked list of hits is rarely enough: you need **token budgeting**, **balanced quotas across memories, resources, and skills**, **cross-turn deduplication** so the same items are not repeated every turn, and **predictable hook latency**.

OpenViking's **`search --mode context`** consolidates this orchestration into one server request, returning prompt-ready XML (`rendered`) or a concise synthesized `digest`. For the complete parameter contract, see [Retrieval API (Context Mode)](../reference/api/retrieval.md#search-context-mode).

```text
Query + session_id
  → Bounded query expansion (query_expansion, up to 3 queries)
  → Vector / keyword recall (with tags, event decay, Peer weighting)
  → Optional single rerank pass (retrieval.apply_rerank_to_context)
  → Six-bucket quotas (purpose / quotas) + cross-turn dedup cooldown (dedup_turns)
  → Token budgeting & tier fallback (full → overview → abstract → uri)
  → Optional server digest rewrite → rendered XML / digest + stats
```

## Quick Example

CLI and HTTP usage:

```bash
# CLI prints rendered text (or non-empty digest) directly; add -o json for entries and stats
ov search "continue the ACL refactor" --mode context --session-id cc-1a2b3c \
  --events-time-decay-protection 7d
```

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
    "events_time_decay_protection": "7d",
    "rewrite": "auto"
  }'
```

> Context mode targets global prompt assembly: it rejects `target_uri`, `read_content=true`, and `args` (`400 INVALID_ARGUMENT`) and ignores `level` (tier selection is handled automatically).

## Six-Bucket Quotas and Purpose Presets

Pick a preset via `purpose` or supply custom `quotas` across all six context buckets (setting a bucket to `0` disables it; unused slots spill over to other high-scoring buckets):

| Preset `purpose` | `events` | `entities` | `preferences` | `experiences` | `resources` | `skills` | Best For |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`coding`** | 1 | 2 | 1 | 1 | 3 | 2 | Engineering tasks (prioritizes resources and skills) |
| **`chat`** | 3 | 3 | 1 | 1 | 1 | 1 | Conversational tasks (prioritizes recent events and entities) |

- Supplying explicit `quotas` overrides `purpose` and `limit`.
- Skill packages collapse into a single `<package-root>/SKILL.md` entry before quota and dedup checks so auxiliary files do not consume duplicate slots.

### System-Level Custom Quotas (`context_quotas.json`) {#system-context-quotas}

An account `ADMIN` or `ROOT` can declare account-wide purpose profiles in `viking://system/strategy/search/context_quotas.json`, including custom buckets pointing at shared knowledge such as `team_experiences` from [Team Experience Compilation](team-experiences.md):

```json
{
  "default": {
    "events": { "uri": ["viking://~/memories/events"], "limit": 5 },
    "team_experiences": {
      "uri": ["viking://resources/team-experiences/"],
      "limit": 3,
      "min_score": 0.2
    }
  }
}
```

Key rules:
- **Lookup order**: exact `purpose` match → `default` → built-in six buckets. Per-request `quotas` and `score_threshold` take precedence over the file.
- **Bounds**: up to `20` buckets per profile, `limit` capped at `50`, optional `min_score` in `[0.0, 1.0]`, max file size `64 KiB`; `uri` accepts `viking://~/` and path variables, and skips any `viking://system/...` target.
- **Permissions and caching**: writable by `ADMIN` and `ROOT` only (readable by all roles); cached per account for `30s` and invalidated immediately on write or delete.

## Token Budgets and Graceful Tier Fallback

`max_tokens` caps the assembled payload (`64`–`32000`; CJK characters ≥ `0x3000` count as 1.5 tokens and other characters as `len / 4`):

- **Default tiers (`detail`)**: `events` defaults to `overview` (upgrading to `full` when budget allows); `entities`, `preferences`, `experiences`, `resources`, and `skills` default to `abstract`. Override globally or per category with `"abstract"`, `"overview"`, or `"full"`.
- **Step-down instead of hard truncation**: each entry is bounded by `max_tokens ÷ candidates × 2`. Oversized entries step down cleanly through **`full → overview → abstract → bare uri`** instead of cutting Markdown mid-sentence.

## Cross-Turn Deduplication, Peer Weighting, and Digest Rewrite

- **Cross-turn cooldown (`dedup_turns`)**: accepts `0`–`100` (requires `session_id`); recently injected URIs are logged in `{session_uri}/.recall_log.json` and skipped for the next N recall turns. Use `exclude_uris` (up to 200 items; directory URIs exclude entire subtrees) for stateless exclusions. When rewrite succeeds, only URIs cited in the final `digest` enter cooldown, even if `entries` and `rendered` contain more results. If you display only `rendered`, disable rewrite to apply cooldown to the full block.
- **Peer weighting**: `peer_scope="actor"` excludes other Peers, while `"all"` keeps all Peers and applies `other_peer_penalty` to non-actor Peer hits.
- **Server-side digest rewrite (`rewrite`)**: `true` or `"auto"` (`"auto"` requires `query_planner`) synthesizes candidates into up to `rewrite_max_bullets` (default `6`) bullets in `digest`. When the model judges candidates irrelevant (`stats.rewrite == "no_relevant"`), both `digest` and `rendered` return `""` without writing to the dedup log.

## Tuning Agent Plugin Auto-Recall Latency

In coding-agent and framework plugins (see [Agents Overview](../agents/overview.md)), automatic hook recall calls `search --mode context` and can add up to two extra model calls: **query expansion (`recallQueryExpansion`)** and **recall compression (`recallCompress`)**.

To prioritize lowest latency while keeping retrieval, token budgets, and cross-turn deduplication active, turn both off:

```bash
export OPENVIKING_RECALL_QUERY_EXPANSION=off
export OPENVIKING_RECALL_COMPRESS=off
```

Or persist the settings in `~/.openviking/ovcli.conf` (`plugin.<harness>` overrides a single host; env vars take precedence):

```json
{
  "plugin": {
    "recallQueryExpansion": "off",
    "recallCompress": "off"
  }
}
```

### Compression Modes

| `recallCompress` | Behavior |
| --- | --- |
| `off` (default) | No digest rewrite; inject `rendered` context directly |
| `server` | Request OpenViking server-side `rewrite` compression |
| `client` | Local compressor only (`claude -p` for Claude Code, `codex exec` for Codex) |
| `auto` | Prefer local compressor when available, otherwise fall back to server compression |

- These settings govern **hook auto-recall only** (restart the agent host after editing; no server `ov.conf` change needed). Explicit MCP `search` calls honor per-call parameters. Legacy `OPENVIKING_RECALL_REWRITE` remains supported as an alias for `OPENVIKING_RECALL_COMPRESS`.

### Timeout Budgets

Query expansion, retrieval, and digest rewrite run sequentially:
- **Server defaults**: `5s` for query expansion (`retrieval.recall_intent_timeout_s`) and `30s` for digest rewrite (`retrieval.recall_rewrite_timeout_s`).
- **Client total cap**: set `OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS` or `plugin.recallContextTimeoutMs`. When unset, plugins floor the timeout at `15s` with session query expansion enabled and `45s` when requesting server digests. Keep custom caps **above the sum of expected server stages and below your host's hook timeout** (an early client timeout discards the whole response).

## Related Documentation

- [Semantic Retrieval and Filtering](retrieval.md) — `find`, `search(list)`, path prefixes, tags, and event decay
- [Keyword, Regex, and Path Search](keyword-and-pattern-search.md) — BM25 keywords, `grep`, and `glob`
- [Retrieval API (Context Mode)](../reference/api/retrieval.md#search-context-mode) — Full request parameters, `stats`, and errors
- [Plugin Development and Capabilities](../agents/plugin-development.md) — Recall compression and hook behavior per host
- [Client Configuration](../reference/config/client.md) — Complete `ovcli.conf` plugin settings
