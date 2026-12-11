# Context Compilation Overview

`ov compile` reads documents, notes, web pages, or session records from OpenViking and uses a Skill to organize them into a Wiki, knowledge graph, daily report, or other output stored in OpenViking.

## How it works

Compilation with an installed Skill needs:

- `--from`: one or more source directories.
- `--to`: the output directory.
- `--skill`: the URI of an installed Skill that defines the output's content and structure.

Use the optional `--instruction` to specify this run's scope, audience, language, emphasis, or date range.

The configured [Agent Runtime](../api/23-agent-runtime.md) runs the compilation; local deployments can use the built-in [VikingBot](../concepts/15-vikingbot.md). It reads the sources and Skill under the requesting user's identity, then organizes and writes content in a dedicated agent loop. The task runs asynchronously and returns a `task_id` for checking progress and results.

## Create a configuration and run it

First import the sources and install the Skill using the [LLM Wiki example](02-llm-wiki.md), then run:

```bash
ov compile create --compile-name research-summary \
  --from viking://resources/research \
  --to viking://resources/research-wiki \
  --skill viking://agent/skills/llm-wiki \
  --instruction "Organize the research into a knowledge base the team can search"
ov compile --compile-name research-summary
```

The command returns a `cmp_...` task ID immediately. Use `ov task status <id>` to check progress and `ov task cancel <id>` to stop it. The full field reference, task lifecycle, and HTTP API are in the [Agent Runtime API](../api/23-agent-runtime.md).

## Reuse a saved compilation

Creation requires a caller-selected `compile_name`, converts spaces to underscores, returns the normalized name, prepares and tags the output directory, and does not execute Compile. Each execution returns a new `cmp_...` task ID. The first run is full; later successful runs advance a shared manual/scheduled baseline. Use `/api/v1/compile/create` with scheduling controls in `args` for recurring execution. Saved configurations are independent even when they share an output directory. Ordinary file moves and deletes never update saved configuration.

## With a shell and without one

The built-in compile Skill (`llm-wiki`) has two procedures. When the Compile Runtime can run commands, the Skill runs its scripts: OpenViking splits the compile into nodes, each run by its own short session, and the scripts plan, check and write between the nodes. When it cannot, the same Skill compiles in one session that reads and writes every file with the agent's tools. OpenViking asks the Runtime which case applies and passes the answer to the Skill as the `shell` task parameter. A Runtime that does not answer the question is treated as having a shell.

Without a shell, one session cannot cover a large corpus well. Before a manual compile whose source directories hold at least `compile_api.no_shell_confirm_files` files (100 by default) starts, OpenViking refuses the request with `FAILED_PRECONDITION` and the reason `confirm_no_shell`. Enable script execution for the Runtime (for VikingBot, see the configuration at the end of this page) and compile again, or send the request again with `args.confirm_no_shell` set to `true` to compile without scripts. The `ov` CLI and Web Studio ask before they send it again. A scheduled run has nobody to ask and compiles without scripts.

## Resume a failed compile

A compile that runs as nodes keeps what its finished nodes produced for seven days after it fails (`compile_api.graph_retry_retention_seconds`). To continue from it, start the compile again and pass the failed task's ID as `resume_from` in `args`. A node whose input content has not changed takes the earlier output; only the failed nodes and those whose input changed run again:

```json
{"from": ["viking://resources/docs"], "to": "viking://resources/wiki", "skill": "viking://system/compile/example-skills/llm-wiki", "args": {"resume_from": "cmp_<failed task id>"}}
```

`resume_from` must name a compile that failed under the same user, and it needs a Runtime that can run the Skill's scripts; anything else is rejected. `args.token_budget` sets the maximum source tokens one node reads (2000 to 400000, 60000 by default).

## Use Web Studio

Studio separates saved configuration creation from one-off full execution. Saved configurations are keyed by `compile_name` and rerun with that name. Studio provides a Compile list at `/compile`, a form at `/compile/new`, and task details at `/compile/tasks/<task_id>`. Select and preview a Skill, browse source directories, submit multiple sources, inspect or cancel a task, and open its output directory. The Filesystem terminal also supports `compile` and `task`; it can hand parameters to the form.

Task-list cursors are signed with a process-local key and bound to the caller and filters. Restarting the service invalidates old cursors; refresh the list to start again. A cursor from one replica is not portable to another. Pagination scans stored task records rather than using an index, so read cost grows with retained history.

For HTTP submission retries, reuse the same `Idempotency-Key` and request parameters; a changed request with the same key returns `409`. Recovery lasts only as long as the task record: completed/cancelled records expire 24 hours after their last update, failed records after 7 days. This is not permanent submission history or a cross-instance exactly-once guarantee. See [Agent Runtime](../api/23-agent-runtime.md) for submission recovery and [Tasks](../api/17-tasks.md) for task operations.

## Swap the Skill, get a different output

The Skill defines the output. The repository includes these examples; LLM Wiki and Knowledge Graph also include visualization scripts:

| Skill | Output shape | Good for | Example |
|-------|-------------|----------|---------|
| **LLM Wiki** | A set of interlinked Markdown pages (entity, concept, method…) plus a navigation `index.md` | A knowledge base that both people and agents can quickly search, navigate, and reuse | [LLM Wiki example](./02-llm-wiki.md) |
| **Knowledge Graph** | `entities/*.md` nodes plus a `relations.jsonl` edge file | Structured knowledge you traverse by entity, type, and relationship | [Knowledge Graph example](./03-knowledge-graph.md) |
| **Daily Report** | One `<YYYY-MM-DD>.md` page per date | Reconstructing "what actually happened each day" from conversations, sessions, messages, and task records | [Daily Report example](./04-daily-report.md) |
| **Knowledge Distillation** | Topic-organized high-level conclusion pages | Distilling cross-source findings, trends, and changes out of one or more knowledge bases | [Knowledge Distillation example](./05-knowledge-distillation.md) |

The first two examples also give the complete `ov` commands from **importing sources → adding the Skill → running compile → visualizing the output**, ending in an interactive HTML graph.

## Not only new artifacts: consolidating existing memories

Besides compiling source material into new knowledge artifacts with a Skill, `ov compile` has a special mode — set `--skill` to `memory` to consolidate an existing **memory** directory in place (dedup, merge, split, compact), without going through VikingBot. See [Memory Consolidation](./06-memory-consolidation.md).

## Prerequisites

- For the Skill-based examples, a running OpenViking service with a Compile Runtime configured. For local use, install the `openviking[bot]` dependencies and enable the built-in VikingBot with `--with-bot`. The `--skill memory` mode runs in-process without a Compile Runtime and takes no `--from`. The default endpoint is `http://localhost:1933`; remote use needs an API Key — see [Authentication](../guides/04-authentication.md). No service yet? Start with the [Quick Start](../getting-started/02-quickstart.md).
- The `ov` CLI configured with a connection (`~/.openviking/ovcli.conf`, or a file selected by `OPENVIKING_CLI_CONFIG_FILE`).
- Paths beginning with `examples/...` are relative to the repository. Download the [OpenViking repository](https://github.com/volcengine/OpenViking) and run the commands from its root.
- Python 3 for the visualization scripts. The [LLM Wiki script](https://github.com/volcengine/OpenViking/blob/main/examples/compile/graph-show/llm-wiki/wiki_graph.py) also requires the `openviking` Python package.

## Using VikingBot to compile with a Skill that includes scripts

If the Skill needs to run a script during compilation. Choose where the script will run, merge the corresponding settings below into your existing `ov.conf`, and restart VikingBot.

**Run on the host (Direct).** Direct is the default backend. Scripts run with the permissions of the VikingBot process. For a trusted Skill, enable `allow_compile_exec`. If you have explicitly disabled `allow_exec` under the same node, set it back to its default value of `true`.

```json
{
  "bot": {
    "sandbox": {
      "backends": {
        "direct": { "allow_compile_exec": true }
      }
    }
  }
}
```

**Run in a container (OpenSandbox).** For a locally managed OpenSandbox, start Docker and select the `opensandbox` backend. Make sure the interpreter and commands the script uses are available inside the container.

```json
{
  "bot": {
    "sandbox": { "backend": "opensandbox" }
  }
}
```

## Related docs

- [VikingBot concepts](../concepts/15-vikingbot.md) — the built-in Compile runtime
- [Agent Runtime API](../api/23-agent-runtime.md) — full reference for creating, inspecting, and cancelling Compile tasks
- [Skills API](../api/04-skills.md) — managing and customizing Skills
