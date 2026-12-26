---
description: Record and commit sessions, manage User and Peer memory scopes, track experience reuse with Agent Evolution, inspect memory_diff.json audits, and configure opt-in Working Memory.
---

# Memory and Sessions

OpenViking sessions capture conversation messages and, on commit, extract long-term memories (preferences, project context, facts, and reusable experience) so agents do not have to re-learn background across new conversations.

| Scenario | Information to retain | Later use |
| --- | --- | --- |
| Personalized answers | Preferred language, summary format, writing style | Format responses without repeating instructions |
| Project collaboration | Project background, prior decisions, file-naming conventions | Continue project work in a fresh session |
| Reusing experience | Approaches and pitfalls learned from past tasks | Recall proven steps when similar issues appear |

For the underlying memory schema and extraction pipeline, see [Context Extraction](../concepts/extraction.md) and [Context Model](../concepts/context-model.md). For full Session and Memory endpoints (including updating or deleting memories directly), see [Sessions and Memory API](../reference/api/memory.md).

## Prerequisites

- **Service, CLI, and agent**: Connect to OpenViking via the [Quickstart](../getting-started/quickstart.md) and enable [VikingBot](../agents/vikingbot.md) if you want to test recall with `ov chat`.
- **Shared identity**: Connect the CLI and the agent to the **same service and user identity** so the second session can read memories saved by the first.
- **Models**: The server requires working VLM (memory extraction) and embedding models. Using a dedicated demo account makes cleanup easier.

## Session Lifecycle: Capture, Commit, Inspect, and Recall

This walkthrough uses the fictional Cape project to verify the full loop: **create session → add messages → commit → inspect extracted memories → recall in a new session**.

### 1. Capture and commit a session

Create a session with `--no-auto-commit` so commit timing stays explicit, add a message with project conventions, and commit:

```bash
ov session new --session-id cape-docs-a --no-auto-commit

ov session add-message cape-docs-a --role user --content "This is the fictional Cape project. Each review covers exactly two risks. Summaries use three bullet points in Chinese, and the delivery file is named cape-review.csv. Please follow these conventions when preparing future Cape reviews."

ov session commit cape-docs-a
```

Save the returned `task_id` and `archive_uri`. An `accepted` response means the messages are archived and memory extraction has been queued in the background — it does not mean memories are queryable yet.

### 2. Inspect extracted memories

Poll the background task until its status becomes `completed` (if `failed` or `cancelled`, inspect the error before proceeding):

```bash
ov task status <task_id>
```

Read `memory_diff.json` under the returned `<archive_uri>`, find a `uri` in `operations.adds` or `operations.updates`, and inspect the generated memory text:

```bash
ov read "<archive_uri>/memory_diff.json"
ov read "<memory-uri>"
```

Confirm the extracted memory preserves all three conventions: two risks per review, three Chinese summary bullet points, and `cape-review.csv`. Filenames and categories vary by extraction policy; always follow the returned URI. To edit, delete, or list memories directly afterward, use Studio or the Memory endpoints in [Sessions and Memory API](../reference/api/memory.md).

### 3. Recall in a new session

Start a fresh session under the same identity and give only the project name and task:

```bash
ov chat --session cape-docs-b -m "Search saved Cape project memories. Prepare the next review outline following the project conventions and suggest the delivery filename. Cite the memory URIs used."
```

Verify three checkpoints from tool output or Bot logs:

| Stage | What to check |
| --- | --- |
| Saved | `memory_diff.json` records the change, and the memory text contains the conventions |
| Retrieved | Retrieval tool results include the matching memory URI and content |
| Used | The outline reserves two risks, three Chinese bullet points, and `cape-review.csv`, citing the retrieved URIs |

Run an unrelated session to confirm saved memories do not hijack unrelated queries:

```bash
ov chat --session cape-docs-c -m "What is 17 plus 25?"
```

The answer should stay focused (`42`) without bringing in Cape review formatting.

### 4. Troubleshooting session memory

| Symptom | What to check |
| --- | --- |
| Commit returns `skipped` | No unarchived messages existed; check `ov session get cape-docs-a` |
| Task fails or stalls | Inspect `ov task status <task_id>`, model connectivity, and server memory settings |
| Expected memory missing | Check the original message, `memory_diff.json`, and active extraction policies (equivalent memory may already exist) |
| Saved memory not recalled | Confirm CLI and agent share the same service URL, user identity, memory scope, and enabled retrieval tools |
| Recalled memory ignored in answer | Inspect tool outputs and prompt instructions; ask the agent to revise using the retrieved memory |

To clean up demo data, inspect `memory_diff.json` to locate newly added URIs (and review any updated existing memories before editing or deleting them in Studio).

## User and Peer Memory Scopes

Memories are isolated across two scopes (see [Tenants, Users, and Peer Isolation](tenancy-and-peers.md) for the full account and user model):

| Scope | Path | Purpose |
| --- | --- | --- |
| **User memory (Self)** | `viking://~/memories/...` (expands to `viking://user/{user_id}/memories/...`) | The authenticated user's own profile, preferences, entities, events, and experiences |
| **Peer memory** | `viking://~/peers/{peer_id}/memories/...` | Memories scoped to a specific stable counterpart (such as an external contact, review agent, or channel participant) under that user |

To capture and extract memories for a specific Peer, enable `peer` extraction in `memory_policy` and tag messages with `--peer-id`:

```bash
curl -sS -X POST "$OV_URL/api/v1/sessions" \
  -H "X-API-Key: $ALICE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"session_id":"peer-review-a","auto_commit_policy":null,"memory_policy":{"self":{"enabled":false},"peer":{"enabled":true},"memory_types":["preferences"]}}'

ov session add-message peer-review-a --role user --peer-id review-agent \
  --content "Prefer review recommendations in Issue, Impact, and Recommendation columns."
ov session commit peer-review-a
```

When reading or searching later, pass `--actor-peer-id <peer_id>` to restrict a request's Peer view to that single Peer (other Peers under `viking://~/peers/` are denied, while user-level memories and shared resources remain visible per normal permissions).

## Tracking Reuse with Agent Evolution

When `memory_policy.memory_types` includes `experiences` (with `agent_evolution.enabled` active) and a session commit yields at least one `case`, OpenViking distills reusable **Experience** memories (`viking://~/memories/experiences/...`) and task **Trajectories**.

Use the HTTP Agent Evolution endpoints (detailed in [Memory and Agent Evolution API](../reference/api/memory.md)) to inspect how often an Experience was explicitly read and how linked tasks turned out:

- `GET /api/v1/agent-evolution/experiences/trajectories?experience_uri=...` — paginated list of trajectories in the current user space that recorded a successful explicit `read` of that Experience (optional `start_date` / `end_date` UTC filters).
- `GET /api/v1/agent-evolution/experiences/outcomes?experience_uri=...` — outcome counts across `success`, `failure`, `partial`, `unknown`, and `unfinished`.

Important boundaries:
- A trajectory is linked only when the plugin records a successful OpenViking `read` via session `add-message` and the subsequent `session commit` produces a trajectory. Automatic hook recall does **not** count as an explicit read.
- A linked read shows correlation, not proof that the agent followed the Experience or that the Experience caused the outcome.
- Trajectories generated by older server versions before outcome tags were indexed are excluded until re-indexed.

## Storage Layout and Audit (`memory_diff.json`)

Sessions are stored under the user namespace (use `viking://~/sessions/{session_id}` or the full canonical URI; legacy forms `viking://user/sessions/{session_id}` and `viking://session/{session_id}` are rejected):

```text
viking://user/{user_id}/sessions/{session_id}/
├── messages.jsonl            # Live unarchived messages
├── .abstract.md              # Session L0 abstract (when Working Memory is enabled)
├── .overview.md              # Session L1 overview (when Working Memory is enabled)
├── history/
│   ├── archive_001/
│   │   ├── messages.jsonl    # Written in Phase 1
│   │   ├── .abstract.md      # Written in Phase 2 (when Working Memory is enabled)
│   │   ├── .overview.md      # Written in Phase 2 (when Working Memory is enabled)
│   │   ├── memory_diff.json  # Written in Phase 2 (memory audit record)
│   │   └── .done             # Phase 2 completion marker
│   └── archive_NNN/
└── tools/
    └── {tool_id}/tool.json
```

Every completed archive writes `memory_diff.json` into `history/archive_NNN/` (wait for the commit `task_id` to complete before reading it):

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

## Working Memory (Opt-In Default)

OpenViking defaults to `working_memory.enabled=false`. Commits **still archive raw messages and extract long-term memories** — this switch does **not** affect long-term memory, recall, profiles, or tools; it only skips generating archive `overview` and retention checkpoint summaries.

- **Enable per commit**: pass boolean `enable_working_memory: true` to `POST /api/v1/sessions/{id}/commit` (overrides only WM for that commit without altering other policy fields; response returns `effective_enable_working_memory`).
- **Enable by policy**: turn on `working_memory.enabled` explicitly in Studio or via the session/user policy API.

For users without a saved policy, set the deployment default in `~/.openviking/ov.conf` and restart the server. Merge the following settings into the existing configuration:

```json
{
  "server": {
    "user_config_defaults": {
      "memory_policy": {
        "working_memory": {"enabled": true}
      }
    }
  }
}
```

Place `user_config_defaults` under `server`, not at the root of `ov.conf`. Explicit session/user policies and per-commit overrides still take precedence.

Default behavior across integrations:

| Integration | Default behavior | Explicit opt-in |
| --- | --- | --- |
| Claude Code, Codex / TraeCode CLI, OpenCode | Host history stays authoritative; no automatic archive injection | `resumeArchiveInject: true` (supplemental injection of existing archives; does not generate summaries) |
| Pi official extension | Native Pi compaction | `takeoverEnabled: true` |
| OpenClaw | `contextManagementMode: "native"` | `contextManagementMode: "openviking"` |
| VikingBot | `session_context_enabled: true` (explicitly requests WM) | Set `false` for local mode |
| LangChain / LangGraph | Middleware defaults to `include_session_context=False` (pair with `history_factory` for host history) | Legacy OV history adapters require explicit WM |

> For upgrade migration notes, draining in-flight queue snapshots, exporting legacy OV-managed histories, and rollback guidance, see [Upgrade and Migration Guide](../operate/deployment/upgrade.md#working-memory-migration).

## Related Documentation

- [Context Extraction](../concepts/extraction.md) — two-phase session commit, V3 memory extraction, and Agent Evolution
- [Context Model](../concepts/context-model.md) — built-in memory types, `soul.md`, and L0/L1/L2 layers
- [Sessions and Memory API](../reference/api/sessions.md) — commit, archive, context, and memory CRUD APIs
- [Retrieval](retrieval.md) — Path scoping, tag filters, event time decay, and context assembly
- [Plugin Development and Capabilities](../agents/plugin-development.md) — how each agent plugin handles capture, commit, and recall
- [VikingBot](../agents/vikingbot.md) — session context mode and CLI chat setup
