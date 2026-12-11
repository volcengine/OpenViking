---
description: Compile OpenViking resources and sessions into LLM Wikis, knowledge graphs, daily reports, and distilled conclusions, or consolidate existing memories in place.
---

# Context Compilation

`ov compile` reads resources, notes, web pages, or session archives from OpenViking and transforms them into structured, retrievable outputs written back into OpenViking. Swapping the Skill changes the output shape; passing `memory` consolidates existing memories in place without an external agent runtime.

| Mode / Skill | Output shape | Best for |
| --- | --- | --- |
| **LLM Wiki** | Interlinked Markdown pages (`entity/`, `concept/`, `method/`…) + `index.md` | Team-searchable knowledge bases with source citations |
| **Knowledge Graph** | `entities/*.md` nodes + `relations.jsonl` directed edges | Typed entity and relationship traversal |
| **Daily Report** | One `<YYYY-MM-DD>.md` page per date | Reconstructing daily work and decisions from logs and sessions |
| **Knowledge Distillation** | `<topic>/<conclusion>.md` pages (no `index.md` by default) | Cross-source findings, trends, and structural comparisons |
| **Memory Consolidation** (`memory`) | In-place dedup, merge, split, and compaction under `memories/` | Cleaning accumulated duplicate or split memories |

For the full HTTP contract, scheduling options, and task schema, see [Agents and Bot API](../../reference/api/agents-and-bot.md) and [System and Ops API](../../reference/api/system-and-ops.md).

## Prerequisites

- **Skill-based compile**: An OpenViking server with a configured Compile Runtime (locally, install `openviking[bot]` and start with `--with-bot`; see [Quickstart](../../getting-started/quickstart.md) and [VikingBot](../vikingbot.md)).
- **Memory consolidation**: Runs in-process inside the OpenViking server; VikingBot is not required.
- **CLI & repository**: `ov` CLI connected to your service (`~/.openviking/ovcli.conf` or `OPENVIKING_CLI_CONFIG_FILE`). Paths starting with `examples/...` or `openviking/...` assume you run commands from the [OpenViking repository](https://github.com/volcengine/OpenViking) root. Visualization scripts require Python 3 (and the `openviking` package for `wiki_graph.py`).

## Named Configurations, Incremental Runs, and Runtime Setup

### Create once, run incrementally

Create a named configuration once with `--from` (repeatable or comma-separated), `--to` (created automatically), `--skill`, and optional `--instruction` / `--args`, then trigger runs by name:

```bash
ov compile create --compile-name research-summary \
  --from viking://resources/research \
  --to viking://resources/research-wiki \
  --skill viking://agent/skills/llm-wiki \
  --instruction "Organize the research into a team-searchable Wiki and cite full viking:// URIs"

ov compile --compile-name research-summary
```

Execution returns a `cmp_...` task ID immediately:

```bash
ov task status <cmp_task_id>
ov task cancel <cmp_task_id>
```

Key operational behavior:
- **Incremental baseline**: The first run is full; subsequent successful runs advance a shared manual/scheduled baseline. Recurring schedules are configured via `/api/v1/compile/create` `args`.
- **Naming rules**: `compile_name` is required, case-sensitive, unique per user within an account, cannot start with `-`, and allows Han characters, ASCII letters, digits, `_`, or `-` (max 64 chars if ASCII-only; max 32 chars if containing Han characters). Creation converts spaces in `compile_name` to underscores (`_`), returns the normalized name, and prepares and tags the output directory without executing Compile. The legacy one-off `ov compile --from ... --to ... --skill ...` form is deprecated and always runs a full compile.
- **Image source limits**: Compile sends images up to 2,048 px on the long edge and 3.75 MiB inline (larger static images are resized/compressed while citations keep the original URI). Downloads fail precheck above 20 MiB, and images above 24 million pixels are rejected before decoding.
- **Studio and retries**: Web Studio exposes `/compile`, `/compile/new`, and `/compile/tasks/<task_id>`. List cursors are signed with a process-local key (invalidated on restart and not portable across replicas). For HTTP retries, reuse the same `Idempotency-Key` with identical parameters (changed params return `409`; completed/cancelled records expire after 24 hours, failed records after 7 days). To change the Compile storage backend, see [Server Configuration](../../reference/config/server.md).

### Running Skills that execute scripts on VikingBot

Skills such as `llm-wiki` invoke helper scripts (e.g. `scripts/write_wiki.py`). Merge one of the following snippets into `ov.conf` and restart VikingBot:

**Host execution (Direct, default backend)** — for trusted Skills, enable `allow_compile_exec` (and keep `allow_exec: true` if previously disabled):

```json
{
  "bot": {
    "sandbox": {
      "backends": {
        "direct": {
          "allow_compile_exec": true
        }
      }
    }
  }
}
```

**Container execution (OpenSandbox)** — start Docker and ensure the script's interpreter and `ov` are available in the container:

```json
{
  "bot": {
    "sandbox": {
      "backend": "opensandbox"
    }
  }
}
```

## Scenario Recipes

### 1. LLM Wiki

Organizes scattered documents into interlinked Markdown pages led by `index.md`. Default page types are `entity` and `concept`; the Skill also supports `method`, `comparison`, `analysis`, and `summary` (only when explicitly requested).

- Skill source: [llm-wiki](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/compile/example-skills/llm-wiki) (or download standalone [Wiki Skill v1](/quickstart/llm-wiki-v1.zip) to test with the Lighthouse corpus from [Resources](./resources.md) and compare with the [sample Wiki page](/quickstart/wiki-output-en-v1.txt)).
- Requires `python3` and `ov write` in the script execution environment for `scripts/write_wiki.py`.

```bash
ov add-skill openviking/system_assets/compile/example-skills/llm-wiki -p viking://agent/skills --wait

ov compile create --compile-name research-wiki \
  --from viking://resources/research \
  --to viking://resources/research-wiki \
  --skill viking://agent/skills/llm-wiki \
  --instruction "Organize into a team-searchable Wiki, keeping full viking:// sources and marking undecided items"
ov compile --compile-name research-wiki

# Inspect after task completes
ov tree viking://resources/research-wiki
ov read viking://resources/research-wiki/index.md
```

Visualize directly from OpenViking into a standalone interactive HTML graph (accepts multiple Wiki URIs for side-by-side comparison):

```bash
python examples/compile/graph-show/llm-wiki/wiki_graph.py \
  viking://resources/research-wiki \
  -o research-wiki-graph.html --title "Research Knowledge Base"
```

### 2. Knowledge Graph

Extracts typed `entities/<entity-id>.md` nodes and directed edges in `relations.jsonl`, merging evidence incrementally across reruns:

```json
{"from": "sun-wukong", "relation": "member_of", "label": "belongs to", "to": "pilgrimage-team", "evidence": ["viking://resources/source.md"]}
```

- Skill source: [knowledge-graph](https://github.com/volcengine/OpenViking/tree/main/examples/compile/ov-compile-skills/knowledge-graph)

```bash
ov add-skill examples/compile/ov-compile-skills/knowledge-graph -p viking://agent/skills --wait

ov compile create --compile-name research-graph \
  --from viking://resources/journal \
  --to viking://resources/journal-kg \
  --skill viking://agent/skills/knowledge-graph \
  --instruction "Extract characters, places, artifacts, and their relationships into a traversable graph"
ov compile --compile-name research-graph
```

`knowledge_graph.py` reads from a local directory and validates JSON syntax, entity IDs, and edge endpoints before generating HTML. Download `entities/*.md` and `relations.jsonl` to a fresh directory (`ov get` does not overwrite existing local files), then render:

```bash
SRC="viking://resources/journal-kg"
DST="./journal-kg"
mkdir -p "$DST"
ov ls -r -s "$SRC" | while read -r uri; do
  case "$uri" in
    "$SRC"/entities/*.md|"$SRC"/relations.jsonl) ;;
    *) continue ;;
  esac
  rel="${uri#$SRC/}"
  mkdir -p "$DST/$(dirname "$rel")"
  ov get "$uri" "$DST/$rel"
done

python examples/compile/graph-show/knowledge-graph/knowledge_graph.py \
  ./journal-kg -o journal-kg.html --title "Knowledge Graph"
```

### 3. Daily Report

Compiles timestamped logs, sessions, IM messages, and meeting notes into one `<YYYY-MM-DD>.md` page per date. Always state the **date (or range), timezone, subject, and focus** in `--instruction`.

- Skill source: [daily-report](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/compile/example-skills/daily-report)

```bash
ov add-skill openviking/system_assets/compile/example-skills/daily-report -p viking://agent/skills --wait

ov compile create --compile-name daily-report \
  --from viking://resources/work-logs \
  --to viking://resources/daily-report \
  --skill viking://agent/skills/daily-report \
  --instruction "One daily report per day for 2026-08-18 to 2026-08-20 in Asia/Shanghai, focused on outcomes and decisions"
ov compile --compile-name daily-report

ov read viking://resources/daily-report/2026-08-20.md
```

### 4. Knowledge Distillation

Extracts cross-source conclusions grouped by topic (`<topic>/<conclusion>.md`) while retaining citations and uncertainties. No `index.md` is generated unless `--instruction` asks for one; pass multiple comma-separated `--from` URIs to compare knowledge bases.

- Skill source: [knowledge-distillation](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/compile/example-skills/knowledge-distillation)

```bash
ov add-skill openviking/system_assets/compile/example-skills/knowledge-distillation -p viking://agent/skills --wait

ov compile create --compile-name finance-comparison \
  --from viking://resources/finance-2024,viking://resources/finance-2025 \
  --to viking://resources/finance-insights \
  --skill viking://agent/skills/knowledge-distillation \
  --instruction "Compare the two yearly knowledge bases; surface changes and structural drivers in revenue quality, profitability, and risk"
ov compile --compile-name finance-comparison

ov tree viking://resources/finance-insights
```

### 5. Memory Consolidation (`ov compile memory`)

Deduplicates, merges, splits, and compacts **existing memories in place** directly inside OpenViking (no VikingBot required). `compile create` rejects `skill="memory"` — this mode is always a one-off run and does not accept `--from`.

```bash
# Consolidate all enabled memory types under the current user's memories root (default --to viking://~/memories)
ov compile memory \
  --instruction "Consolidate existing memories without losing facts; keep distinct objects separate"

# Or target a single memory-type directory (e.g. entities or preferences)
ov compile memory \
  --to viking://user/<user_id>/memories/entities \
  --instruction "Ah-Zhen and Chen Jingxian are the same person; merge them while keeping all unique facts"
```

Key behavior and safety guarantees:
- **Scope**: Accepts a memories root (`.../memories`, including `profile.md` when present) or a memory-type directory (`.../memories/entities`). Static `soul.md`, disabled/unregistered types, and `peers/*/memories` are excluded unless you explicitly target a peer's memories root.
- **Strict write boundary**: Every explicit create, update, rename, delete, replacement, or explicit link must stay inside `--to` (violations reject the whole batch before writes; automatic link/backlink integrity maintenance on neighboring types remains allowed).
- **Conservative & fact-preserving**: Never fabricates facts and merges only clearly identical identities unless `--instruction` explicitly names an alias. Renames write the new URI, migrate links/backlinks, and delete the old URI (`adds` + `deletes`), reporting a conflict instead of overwriting if the target already exists.
- **Message-dependent types**: Because consolidation has no raw conversation messages, it cannot create message-dependent types (including built-in `events` and `trajectories`); existing ones may still be deleted with a valid replacement.
- **Checking results**: The task returns file URI lists (`adds`, `updates`, `deletes`), counts, `memory_types`, `trace_id`, and `errors`. Partial success completes as `completed` with failures listed in `errors` — always check `errors`, not just task status.

```json
{
  "memory_type": "entities",
  "trace_id": "tr_01abc",
  "adds": [],
  "updates": ["viking://user/xiaomei/memories/entities/person/chen-jingxian.md"],
  "deletes": ["viking://user/xiaomei/memories/entities/person/ah-zhen.md"],
  "total_adds": 0,
  "total_updates": 1,
  "total_deletes": 1,
  "errors": []
}
```

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Compile Runtime unavailable | Confirm `openviking[bot]` is installed and `--with-bot` / server runtime config is active |
| Source or Skill not found | Verify exact URIs, read ACLs, and that source ingestion completed |
| Skill script fails to execute | Check `allow_compile_exec` (Direct) or Docker / container tools (`opensandbox`) in `ov.conf` |
| Output lacks citations or misses facts | Inspect read logs, tighten `--instruction` with explicit citation rules, and rerun against a fresh target |

## Related Documentation

- [Agents and Bot API](../../reference/api/agents-and-bot.md) — Compile create/run/schedule HTTP contract
- [Skills and Agent Evolution](./skills.md) — authoring and installing custom compile Skills
- [VikingBot](../vikingbot.md) — built-in Compile Runtime setup
- [Server Configuration](../../reference/config/server.md) — Compile store and sandbox settings
- [Resources and Data Organization](./resources.md) — preparing source directories and `wiki/` output paths
