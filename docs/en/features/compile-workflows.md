---
description: Run built-in OpenViking compile Skills to build LLM Wikis, Knowledge Graphs (with interactive HTML visualization), Daily Reports, and cross-source Knowledge Distillation outputs.
---

# Compile Workflows

Once your Compile Runtime and sandbox are configured (see [Context Compilation](context-compilation.md)), swapping the Skill changes the compiled output format. Paths starting with `examples/...` or `openviking/...` assume commands run from the [OpenViking repository](https://github.com/volcengine/OpenViking) root; visualization scripts require Python 3 (and the `openviking` package for `wiki_graph.py`).

| Built-in Skill | Output Shape | Best For |
| --- | --- | --- |
| **LLM Wiki** | Interlinked Markdown pages (`entity/`, `concept/`, `method/`…) + `index.md` | Team-searchable knowledge bases with source citations |
| **Knowledge Graph** | `entities/*.md` nodes + edges in `relations.jsonl` or `relations/*.md` | Typed entity and relationship traversal |
| **Daily Report** | One `<YYYY-MM-DD>.md` page per date | Reconstructing daily work and decisions from logs and sessions |
| **Knowledge Distillation** | `<topic>/<conclusion>.md` pages (no `index.md` by default) | Cross-source findings, trends, and structural comparisons |

## 1. LLM Wiki

Organizes scattered documents into interlinked Markdown pages led by `index.md`. Default page types are `entity` and `concept`; the Skill also supports `method`, `comparison`, `analysis`, and `summary` (only when explicitly requested).

- Skill source: [llm-wiki](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/compile/example-skills/llm-wiki) (or download standalone [Wiki Skill v1](/quickstart/llm-wiki-v1.zip) to test with the Lighthouse corpus from [Resources](resources.md) and compare with the [sample Wiki page](/quickstart/wiki-output-en-v1.txt)).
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

## 2. Knowledge Graph

Extracts typed `entities/<entity-id>.md` nodes and directed edges, merging evidence incrementally across reruns:

```json
{"from": "sun-wukong", "relation": "member_of", "label": "belongs to", "to": "pilgrimage-team", "evidence": ["viking://resources/source.md"]}
```

By default, edges share one `relations.jsonl`. For large graphs, add `Shard edges by source entity` to `--instruction` on a fresh target. Markdown-only workers also use this layout. Each `relations/<from-id>.md` holds one fenced `jsonl` block of outgoing edges. Refreshes preserve the existing layout. Use only one layout per target.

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

`knowledge_graph.py` reads from a local directory and validates JSON syntax, entity IDs, and edge endpoints before generating HTML. Download `entities/*.md` and either `relations.jsonl` or `relations/*.md` to a fresh directory (`ov get` does not overwrite existing local files), then render:

```bash
SRC="viking://resources/journal-kg"
DST="./journal-kg"
mkdir -p "$DST"
ov ls -r -s "$SRC" | while read -r uri; do
  case "$uri" in
    "$SRC"/entities/*.md|"$SRC"/relations.jsonl|"$SRC"/relations/*.md) ;;
    *) continue ;;
  esac
  rel="${uri#$SRC/}"
  mkdir -p "$DST/$(dirname "$rel")"
  ov get "$uri" "$DST/$rel"
done

python examples/compile/graph-show/knowledge-graph/knowledge_graph.py \
  ./journal-kg -o journal-kg.html --title "Knowledge Graph"
```

## 3. Daily Report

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

## 4. Knowledge Distillation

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

## Related Documentation

- [Context Compilation](context-compilation.md) — Named configs, incremental baselines, sandboxes, and troubleshooting
- [Memory Consolidation](memory-consolidation.md) — In-process memory dedup and compaction with `ov compile memory`
- [Skills](skills.md) — Authoring custom compile Skills
- [Resources](resources.md) — Preparing source directories for compilation
