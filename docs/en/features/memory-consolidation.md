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

## Organize preferences by topic after upgrading {#upgrade-preferences}

Older versions added a name folder under `preferences/`. A person's preferences could end up split between their account name and a nickname. The built-in template now uses the existing user or peer scope and writes one file per topic, so you can review and edit related preferences together.

**Most users can continue working without a command.** The first successful long-term memory commit with preferences enabled schedules `preferences_flatten_v2` for the active personal and project scopes. Other projects wait until used. Routine extraction writes only top-level topic files. The background task may still be running when the commit finishes.

Before changing files the service saves a snapshot. The model checks the current user ID, recorded owner and text. Code preserves the existing topic text and appends the user's legacy content, skipping identical blocks. Paraphrases may remain. Conflicts with an existing choice should be set aside for review. Legacy cards clearly and exclusively about other people are deleted separately without transferring their links. Mixed or ambiguous cards stay in place for review.

Find the task with `ov task list --task-type compile` and inspect `migration_id`, `snapshot_oid` and `review` using `ov task status '<task_id>' -o json`. Completion or a review decision stops automatic runs for this version. Failures before writing can retry on later commits, up to three attempts total. Review interrupted or unverified writes against the snapshot.

For example, if you are signed in as `alice`, expect the following changes. All paths are relative to `preferences/`.

| File | Before | Expected result |
| --- | --- | --- |
| `alice/editor.md` | Uses Vim and maps `jj` to Escape | Remove this card only after preserving all its content in the file below |
| `editor.md` | Uses the Dracula dark theme | Keep the theme and add Vim and the `jj` mapping. Create the file if missing |
| `bob/editor.md` | Bob uses Emacs | Delete separately once the whole card is confirmed to be about Bob |
| `guest/editor.md` | Uses Sublime Text, no subject identified | Retain for review |

### Optional manual consolidation

After resolving ambiguous ownership you can run a separate consolidation. Manual consolidation follows your instruction. This example leaves other people's cards untouched.

**Check the scope and take a snapshot.** Run as the user who owns the preferences. For a project, set `target` to its `viking://user/<user_id>/peers/<peer_id>/memories/preferences` directory. Omitting `--to` expands the scope.

> Consolidation edits files in place. Review cards with matching names first. If `alice/editor.md` actually describes Bob's habits, correct the ownership before proceeding. The model cannot consult the original conversations and may attribute Bob's preferences to Alice.

```bash
target='viking://~/memories/preferences'
ov ls "$target" -r -s
ov snapshot commit -m 'Before preference consolidation' --paths "$target" -o json --compact=false
```

**Confirm the snapshot succeeded and save its `commit_oid` before proceeding.** If you recognize an old alias as yours, you can include it in the instruction.

```bash
ov compile memory --to "$target" \
  --instruction "Read each file once. Move my verified preferences from owner subfolders \
into topic files directly under this directory. Cards with legacy_owner or user are sources only. \
Use the matching topic file without an owner field as the destination, creating it if absent. \
Preserve all distinct preferences from both cards. Replace only fully merged sources. \
Leave other people’s and uncertain cards untouched." \
  -o json --compact=false
```

**Verify the changes.** Replace the placeholder with the returned `task_id`. Repeat the status command until the task finishes, then check the files and their contents.

```bash
ov task status '<task_id>' -o json --compact=false
ov ls "$target" -r -s
ov read "$target/editor.md"
ov read "$target/guest/editor.md"
```

Even if the status is `completed` and `result.errors` is empty, inspect `adds`, `updates`, and `deletes`. Inspect the remaining files for unexpected deletions.

If the model chose the wrong destination or owner, preview [what a restore would change](snapshots.md) with `ov snapshot restore '<commit_oid>' "$target" --dry-run`. Check for later edits that restoring the snapshot could overwrite.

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
