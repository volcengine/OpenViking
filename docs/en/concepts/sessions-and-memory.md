---
description: Understand OpenViking's session lifecycle, two-phase archive commit, structured memory extraction, Agent Evolution, and memory_diff.json auditing.
---

# Sessions & Memory

Sessions capture multi-turn agent interactions, track which contexts were used, compress conversation history into L0/L1 archives, and feed long-term memory extraction.

## Session Lifecycle & Message Model

A session moves through three stages: **Create → Interact → Commit**. Sessions must be created explicitly before appending messages or committing; looking up a session by ID does not create it.

Each message (`msg_{UUID}`) carries a `role` (`user` or `assistant`), a creation timestamp, and one or more typed parts:

| Part Type | Content | Role in Extraction |
| --- | --- | --- |
| `TextPart` | Plain text | Primary dialogue input |
| `ImagePart` | Image URL (`detail`) | Described by the configured VLM during memory extraction |
| `ContextPart` | Referenced context (`uri`, `context_type`, `abstract`) | Tracks which contexts informed the turn |
| `ToolPart` | Tool invocation input and output | Captures execution steps for cases and trajectories |

For operational steps and SDK/HTTP calls, see [Memory & Sessions Guide](../guides/features/memory-and-sessions.md) and [Sessions & Memory API](../reference/api/sessions-and-memory.md).

## Two-Phase Commit & Archiving

Committing a session separates fast request-time archiving from slower LLM summarization and memory extraction:

### Phase 1: Archive Preparation (Synchronous in Request)

1. Acquire the session path lock, allocate the next archive index (`archive_001`, `archive_002`, ...), and split archived messages from retained messages (by default, all current messages are archived; retention parameters can keep recent messages or turns).
2. Persist the archived slice to `history/archive_NNN/messages.jsonl` and enqueue background processing in the durable queue.
3. Update the live `messages.jsonl`.
4. Return `status: "accepted"` and a `task_id` to track Phase 2. If there are no archivable messages, commit returns `status: "skipped"` with `task_id: null` and creates no background task.

### Phase 2: Summarization & Memory Extraction (Asynchronous)

5. Generate a structured LLM summary and write `.abstract.md` (L0) and `.overview.md` (L1) in the archive directory.
6. Run structured memory extraction and merge updates into the user (or peer) memory namespace.
7. Write `memory_diff.json` into the archive directory as an audit record.
8. Write the `.done` completion marker.

Archive summaries follow a consistent Markdown outline:

```markdown
# Session Summary

**One-line overview**: [Topic]: [Intent] | [Result] | [Status]

## Analysis
Key steps list

## Primary Request and Intent
User's core goal

## Key Concepts
Key technical concepts

## Pending Tasks
Unfinished tasks
```

## Memory Extraction & Agent Evolution

<MemoryExtractionDiagram />

During Phase 2, `SessionCompressorV3` orchestrates schema-driven extraction (`ExtractLoop`) and patch-based merging (`MemoryUpdater`) according to the active memory policy:

- **Namespace routing**: Extracted memories go to the caller's memory space (`viking://~/memories/...`), or to `viking://user/{user_id}/peers/{peer_id}/memories/...` when the conversation involves a stable peer and the memory policy allows peer memory.
- **Built-in & custom types**: OpenViking supports `profile`, `preferences`, `entities`, `events`, `cases`, `trajectories`, and `experiences`, plus custom templates (see [Context Model](context-model.md)).
- **Merge-aware updates**: Existing memories inform extraction. Operations can add, patch/merge, or delete memory files—constrained by memory schemas, permissions, and output validation. Not every commit adds a memory.
- **Agent Evolution gating**: In `memory_policy.memory_types`, including `experiences` enables the full Agent Evolution pipeline and automatically activates `cases` and `trajectories` (subject to the effective `agent_evolution.enabled` switch). If `experiences` is omitted, explicit `cases` and `trajectories` entries are silently ignored. Furthermore, trajectory, experience, and optional executable session-skill training run **only when extraction yields at least one `case`**. Query experience usage and outcome distributions through the [Sessions & Memory API](../reference/api/sessions-and-memory.md); internal offline training utilities are not a public API.

## Memory Audit (`memory_diff.json`)

Every completed archive writes `memory_diff.json` into `history/archive_NNN/` so applications and operators can inspect exact changes (wait for the commit `task_id` to complete before reading it):

```json
{
  "archive_uri": "viking://user/alice/sessions/chat_001/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [
      {
        "uri": "viking://user/alice/memories/profile.md",
        "memory_type": "profile",
        "after": "Newly created file content"
      }
    ],
    "updates": [
      {
        "uri": "viking://user/alice/memories/entities/project.md",
        "memory_type": "entities",
        "before": "Content before modification",
        "after": "Content after modification"
      }
    ],
    "deletes": [
      {
        "uri": "viking://user/alice/memories/entities/old.md",
        "memory_type": "entities",
        "deleted_content": "Deleted file content"
      }
    ]
  },
  "skipped_operations": [
    {
      "memory_type": "events",
      "page_id": 101,
      "reason_code": "invalid_ranges",
      "reason": "No valid event range could be resolved"
    }
  ],
  "summary": {
    "total_adds": 1,
    "total_updates": 1,
    "total_deletes": 1,
    "total_skipped": 1
  }
}
```

| Field | Meaning |
| --- | --- |
| `operations.adds` | Newly created memory files (`after` only) |
| `operations.updates` | Modified memory files (`before` and `after`); no-op updates are omitted, though metadata changes may record an update even when body text is unchanged |
| `operations.deletes` | Removed memory files (`deleted_content`) |
| `skipped_operations` | Proposed operations skipped by validation or policy, with stable `reason_code`; not file changes |
| `summary` | Counts per category (all zero if neither changes nor skips occurred) |

## Storage Layout & Boundaries

```text
viking://user/{user_id}/sessions/{session_id}/
├── messages.jsonl            # Live unarchived messages
├── .abstract.md              # Session L0 abstract
├── .overview.md              # Session L1 overview
├── history/
│   ├── archive_001/
│   │   ├── messages.jsonl    # Written in Phase 1
│   │   ├── .abstract.md      # Written in Phase 2
│   │   ├── .overview.md      # Written in Phase 2
│   │   ├── memory_diff.json  # Written in Phase 2 (audit record)
│   │   └── .done             # Phase 2 completion marker
│   └── archive_NNN/
└── tools/
    └── {tool_id}/tool.json
```

Use `viking://~/sessions/{session_id}` (expanded server-side to `viking://user/{user_id}/sessions/{session_id}`) or the full canonical URI. Legacy forms `viking://user/sessions/{session_id}` and `viking://session/{session_id}` are rejected.

## Related Documents

- [Context Model](context-model.md) — Built-in memory types, `soul.md`, and L0/L1/L2 layers
- [Viking URI](viking-uri.md) — User, peer, and session URI namespaces
- [Reliability & Recovery](reliability.md) — Path locks, queue completion, and crash recovery
- [Memory & Sessions Guide](../guides/features/memory-and-sessions.md) — End-to-end usage walkthrough
