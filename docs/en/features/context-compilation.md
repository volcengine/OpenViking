---
description: Create named ov compile configurations, advance incremental baselines, configure Direct or OpenSandbox runtimes, and transform OpenViking sources into structured outputs.
---

# Context Compilation

`ov compile` reads resources, notes, web pages, or session archives from OpenViking and compiles them into structured, retrievable, source-cited outputs written back into OpenViking—or runs in-process without an external runtime to consolidate existing memories in place.

<CompileOverviewDiagram />

| Route | Runtime | Typical Outputs | Guide |
| --- | --- | --- | --- |
| **Skill-based compilation** | Compile Runtime (VikingBot) + named incremental configs | LLM Wiki, Knowledge Graph, Daily Report, Knowledge Distillation | [Compile Workflows](compile-workflows.md) |
| **Team experience compilation** | `GLOBAL` role + `GLOBAL_POLICY.md` consent + `context_quotas.json` | Account-shared team knowledge (`viking://resources/team-experiences/`) | [Team Experience Compilation](team-experiences.md) |
| **Memory consolidation (`memory`)** | In-process one-off execution (no VikingBot needed) | In-place dedup, merge, split, and compaction under `memories/` | [Memory Consolidation](memory-consolidation.md) |

For the full HTTP contract, scheduling options, and task schema, see [Agents and Bot API](../reference/api/agents-and-bot.md) and [System and Ops API](../reference/api/system-and-ops.md).

## Prerequisites

- **Skill-based compile**: An OpenViking server with a configured Compile Runtime (locally, install `openviking[bot]` and start with `--with-bot`; see [Quickstart](../getting-started/quickstart.md) and [VikingBot](../agents/vikingbot.md)).
- **Memory consolidation**: Runs in-process inside the OpenViking server; VikingBot is not required.
- **CLI connection**: `ov` CLI configured via `~/.openviking/ovcli.conf` or `OPENVIKING_CLI_CONFIG_FILE`.

## Named Configurations and Incremental Runs

Create a named configuration once with `--from` (repeatable or comma-separated), `--to` (created automatically), `--skill`, and optional `--instruction` / `--args`, then trigger runs by name or on a schedule:

```bash
ov compile create --compile-name research-summary \
  --from viking://resources/research \
  --to viking://resources/research-wiki \
  --skill viking://agent/skills/llm-wiki \
  --instruction "Organize the research into a team-searchable Wiki and cite full viking:// URIs"

ov compile --compile-name research-summary
```

Set `is_full_mode` to `true` in `--args` to force a full compile for this run only.

```bash
ov compile --compile-name research-summary --args '{"is_full_mode":true}'
```

Execution returns a `cmp_...` task ID immediately so you can poll status, update settings, or cancel:

```bash
ov task status <cmp_task_id>
ov task cancel <cmp_task_id>
ov compile list
ov compile update research-summary --auto-update true
```

Key operational behavior:
- **Incremental baseline**: The first run is full; subsequent successful runs advance a shared manual/scheduled baseline. Configure recurring schedules via `ov compile update --update-schedule` or `/api/v1/compile/create` `args`.
- **Naming rules**: `compile_name` is required, case-sensitive, unique per user within an account, cannot start with `-`, and allows Han characters, ASCII letters, digits, `_`, or `-` (max 64 chars if ASCII-only; max 32 chars if containing Han characters). Creation converts spaces in `compile_name` to underscores (`_`), returns the normalized name, and prepares and tags the output directory without executing Compile. The legacy one-off `ov compile --from ... --to ... --skill ...` form is deprecated and always runs a full compile.
- **Optimistic concurrency**: `ov compile update` sends `revision` (`expected_revision`) automatically to guard against concurrent edits.
- **Image source limits**: Compile sends images up to 2,048 px on the long edge and 3.75 MiB inline (larger static images are resized/compressed while citations keep the original URI). Downloads fail precheck above 20 MiB, and images above 24 million pixels are rejected before decoding.
- **Studio and retries**: Web Studio exposes `/compile`, `/compile/new`, and `/compile/tasks/<task_id>`. List cursors are signed with a process-local key (invalidated on restart and not portable across replicas). For HTTP retries, reuse the same `Idempotency-Key` with identical parameters (changed params return `409`; completed/cancelled records expire after 24 hours, failed records after 7 days). To change the Compile storage backend or `bot.compile.worker_concurrency`, see [Server Configuration](../reference/config/server.md).

## Tell the pipeline how a Skill works

The built-in pipeline gives each source shard to one worker. A compile with several shards then groups the drafts and merges the drafts that cover one subject. By default a planner model reads the Skill and writes the instructions of each stage. A Skill can declare its own worker procedures in the frontmatter of `SKILL.md`:

```yaml
compile:
  map: [references/write-pages.md, references/conflict-spec.md]
  reduce: [references/write-pages.md, references/merge-pages.md, references/conflict-spec.md]
  root_index: true
  cite_markers: true
```

- `map` and `reduce` list the Skill files that hold the procedure of a worker in that stage. Their text becomes the stage task of the worker.
- With `map` set, no planner call is made. A compile with one shard goes from Map straight to publication.
- `root_index: true` makes the pipeline write the root `index.md` from the finished pages (grouped by directory when pages live in subdirectories, or by frontmatter `type` when flat at the root), so no worker writes it.
- `cite_markers: true` lets workers cite sources as short `[[sN]]` markers that the pipeline resolves into links and a `## Sources` section in-process.
- Planning only clusters source documents by topic so related sources land in the same Map shard; it does not decide output directories, file names, or page types. Output structure, granularity, and page types belong exclusively to the Skill.
- To define custom output directories, place the taxonomy file (such as `references/OKF_CONFIG.yaml` or `OKF_CONFIG.yaml`) inside the Skill package and list it under `compile.map` and `compile.reduce` in `SKILL.md`'s frontmatter. The pipeline passes its text to workers as part of their stage task, and workers decide which pages to produce and which directories to write them under after reading the full sources.

```yaml
# Example taxonomy file inside a Skill (for example references/OKF_CONFIG.yaml)
domain_scopes:
  engineering:
    description: Access, architecture, release management
  model:
    description: Model documents
business_domains:
  engineering:
    - name: access
      description: Access
    - name: release
      description: Release management
  model:
    - name: training
      description: Troubleshooting recommender model training
      exclude: Faults of the serving path belong to model/serving
```

The pipeline neither parses this file nor restricts output paths or frontmatter `type` values; both format and placement rules belong to the Skill.

A worker may leave a `result.json` next to its pages; the pipeline records its `skipped` entries in task warnings and never publishes it.

For a Wiki target, every source must be cited by a finished page. A worker whose pages do not cite an assigned source is asked once more to cite it or to skip it with a reason, and the same check asks a merge worker to keep every source its drafts cited. Skipped sources appear in the result warnings. Workers have no shell by default; set `bot.sandbox.allow_compile_exec = true` (with `allow_exec: true` on Direct) if a custom Skill requires running scripts. The built-in LLM Wiki Skill uses `scripts/write_wiki.py` only when one agent runs the whole compile in a runtime that provides a shell.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Compile Runtime unavailable | Confirm `openviking[bot]` is installed and `--with-bot` / server runtime config is active |
| Source or Skill not found | Verify exact URIs, read ACLs, and that source ingestion completed |
| Skill script fails to execute | Enable `bot.sandbox.allow_compile_exec` (and `bot.sandbox.backends.direct.allow_exec` on Direct) so workers receive the `exec` tool; when one agent runs the whole compile, check that the runtime provides a shell |
| Output lacks citations or misses facts | Inspect the read logs and update the saved `--instruction` with explicit citation rules. Run by name with `--args '{"is_full_mode":true}'` to reprocess all sources. |

## Related Documentation

- [Compile Workflows](compile-workflows.md) — LLM Wiki, Knowledge Graph, Daily Report, and Knowledge Distillation recipes
- [Team Experience Compilation](team-experiences.md) — `GLOBAL` role, `GLOBAL_POLICY.md`, and `context_quotas.json` team recall loop
- [Memory Consolidation](memory-consolidation.md) — In-process memory cleanup with `ov compile memory`
- [Skills](skills.md) — Authoring and installing custom compile Skills
- [Agents and Bot API](../reference/api/agents-and-bot.md) — Compile create/run/schedule HTTP contract
- [Server Configuration](../reference/config/server.md) — Compile store, concurrency, and sandbox settings
