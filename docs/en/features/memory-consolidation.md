---
description: Deduplicate, merge, split, and compact existing memories in place with ov compile memory directly inside the OpenViking server, without VikingBot.
---

# Memory Consolidation

Over time, long-term sessions can accumulate duplicate entries for the same entity, fragmented facts across files, or verbose notes under `memories/`. **`ov compile memory`** deduplicates, merges, splits, and compacts **existing memories in place** directly inside the OpenViking server—**no VikingBot or external Compile Runtime is required**.

> Unlike Skill-based compilation, `ov compile create` rejects `skill="memory"` — memory consolidation is always a one-off in-place run and does not accept `--from`.

## Running Memory Consolidation

```bash
# Consolidate all enabled memory types under the current user's memories root (default --to viking://~/memories)
ov compile memory \
  --instruction "Consolidate existing memories without losing facts; keep distinct objects separate"

# Target a single memory-type directory and supply an explicit alias
ov compile memory \
  --to viking://user/<user_id>/memories/entities \
  --instruction "Ah-Zhen and Chen Jingxian are the same person; merge them while keeping all unique facts"
```

The command returns a background task ID; poll completion with `ov task status <task_id>`.

## Scope and Safety Guarantees

- **Scope**: `--to` accepts a memories root (`.../memories`, including `profile.md` when present) or a single memory-type directory (`.../memories/entities`). Static `soul.md`, disabled/unregistered types, and `peers/*/memories` are excluded by default; pass a peer's memories root explicitly to consolidate peer memories.
- **Strict write boundary**: Every explicit create, update, rename, delete, replacement, or explicit link must stay inside `--to`—any out-of-bounds operation rejects the whole batch before writes (automatic link/backlink integrity maintenance on neighboring types remains allowed).
- **Conservative & fact-preserving**: Never fabricates facts and merges only clearly identical identities unless `--instruction` explicitly names an alias. Renames write the new URI, migrate links/backlinks, and delete the old URI (`adds` + `deletes`), reporting a conflict instead of overwriting if the destination already exists.
- **Message-dependent types**: Because consolidation does not read raw conversation messages, it cannot create message-dependent types (including built-in `events` and `trajectories`); existing ones may still be deleted when a valid replacement exists.

## Inspecting Results and Partial Success

Completed tasks return file URI lists (`adds`, `updates`, `deletes`), counts, `memory_types`, `trace_id`, and `errors`:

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

> Partial success can still finish with task status `completed` while recording failures inside `errors`—callers and automation should always inspect `errors`, not just task status.

## Related Documentation

- [Context Compilation](context-compilation.md) — Skill-based compilation, named configs, and sandbox runtimes
- [Compile Workflows](compile-workflows.md) — LLM Wiki, Knowledge Graph, Daily Report, and Knowledge Distillation
- [Memory and Sessions](memory-and-sessions.md) — Session extraction, User/Peer scopes, and `memory_diff.json` audits
- [Snapshots and Versioning](snapshots.md) — Snapshot memories before large consolidation runs for diffing and rollback

## Automatic memory migrations

### What happens after an upgrade

If a release includes a migration, keep using your sessions as usual. After a successful commit that enables long-term extraction for the affected memory type, OpenViking schedules the migration in the background. Personal memories and each Peer space are handled separately. A project you have not used yet waits for its own eligible commit. You do not need to run `ov compile memory`.

OpenViking verifies each original file in a recovery snapshot before writing. A failed migration leaves the session commit intact. Failures before writing can retry on later eligible commits, up to three attempts in total. Migration progress survives restarts.

OpenViking does not automatically retry a version marked `needs_review`. Check `review_reason` to see what happens next.

- `unresolved_items` means the migration left uncertain items in place. Later versions can proceed.
- `unverified_write` means a write was interrupted or could not be verified. OpenViking retains the snapshot ID and affected paths and blocks later versions for this directory. Other directories can still migrate.

Use `ov task list --task-type compile` to find the background task and `ov task status <task_id> -o json` to inspect its result. Check `migration_id`, `review`, `errors`, and the recovery snapshot ID in `snapshot_oid`.

### Adding a migration

Add a bundled `vNNNN_name.py` module under `openviking/service/compile/memory_migrations/`. Modules run in filename order. Give each module a unique, stable `migration_id` and a `memory_type`. Implement `async def plan(run, *, fs, target, ctx, schema, vlm)` to inspect the target and populate `run.operations`, the original files in `run.before`, and expected bodies in `run.after`. Record uncertain cases in `run.review`. Leave writes to the runner so it can lock the affected files, detect concurrent edits, and verify the result.

The server tracks each migration ID per account and target directory outside the memory tree. Use a new ID for a later layout change. A release with no registered migrations schedules no work.
