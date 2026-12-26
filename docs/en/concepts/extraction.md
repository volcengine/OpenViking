---
description: Understand OpenViking's unified extraction pipeline covering resource parsing, session commit and memory extraction, skill installation, filesystem writes, context compilation, and bottom-up semantic vectorization.
---

# Context Extraction

OpenViking routes every static context write—**resource import**, **session commit and memory extraction**, **skill installation**, **direct filesystem writes (`fs write` / `mkdir`)**, and **context compilation**—into the same dual-layer storage (RAGFS + vector index) and shared asynchronous semantic pipeline (`SemanticQueue → EmbeddingQueue`) to build searchable L0 / L1 / L2 context.

<IngestionPipelineDiagram />

## Unified Write & Extraction Entry Points

Each context source uses its own ingestion front end before converging on the shared semantic refresh and vectorization queues:

| Entry Point | Pipeline | Default Base URI | Notes |
| --- | --- | --- | --- |
| **Resource import / Watch** | Parser → `TreeBuilder` → RAGFS → `SemanticQueue` | `viking://resources` | Personal resources explicitly target `viking://~/resources/...`; supports Watch sync |
| **Session commit & memory extraction** | Two-phase archive → `SessionCompressorV3` → `MemoryUpdater` → `SemanticQueue` | `viking://~/sessions`, `viking://~/memories` | Supports peer memory spaces and Agent Evolution |
| **Skill install** | Direct Skill write (`SKILL.md` + assets) → `SemanticQueue` | `viking://~/skills` | Optional shared install at `viking://agent/skills`; L0 from metadata, L1 from `SKILL.md` |
| **Direct FS write / `mkdir`** | Path-locked RAGFS write → `SemanticQueue` / sidecar refresh | Any writable namespace | Updating an existing `.abstract.md` or `.overview.md` body rebuilds only its vector without re-running semantic generation |
| **Context compilation** | Compile job writes derived pages or rules → target directory → `SemanticQueue` | Target resource, memory, or rule directory | Incremental compilation; outputs are retrieved alongside ordinary context |

> **Live Context exception**: Mounting a remote MCP tool indexes only the tool and node descriptors without persisting static output; a full L2 read invokes the upstream MCP tool on demand and appends `## Live Result` (see [Live Context](../features/live-context.md)).

Parsing and directory-summary generation are separate stages. Individual parsers may invoke models or external services, so parsing is not universally LLM-free. Import and commit APIs normally return a `task_id` before background processing finishes; poll the task before running dependent searches (see [System & Ops API](../reference/api/system-and-ops.md)).

## Resource Parsing & Code Skeleton Extraction

### 1. Parsers & Document Splitting

Parsers convert raw inputs into structured files in a temporary artifact directory (local disk or AGFS):

| Format | Parser | Extensions | Notes |
| --- | --- | --- | --- |
| Markdown | `MarkdownParser` | `.md`, `.markdown` | Splits by heading and character limit |
| Plain text | `TextParser` | `.txt` | Supported |
| PDF | `PDFParser` | `.pdf` | Supported |
| HTML | `HTMLParser` | `.html`, `.htm` | Supported |
| Code | `CodeRepositoryParser` | `.py`, `.js`, `.go`, etc. | Respects `.gitignore` and skips common non-code dirs |
| Image | `ImageParser` | `.png`, `.jpg`, etc. | Depends on media configuration |
| Video | `VideoParser` | `.mp4`, `.avi`, `.mov`, `.mkv`, `.webm`, `.flv`, `.wmv`, `.ts` | `.ts` supports MPEG-TS only; depends on media config |
| Audio | `AudioParser` | `.mp3`, `.wav`, `.ogg`, `.flac`, `.aac`, `.m4a`, `.opus`, `.ac3` | Depends on media configuration |

**Markdown splitting**: `MarkdownParser` groups sections by headings and `max_section_chars` (default `2000`; legacy `max_section_size` and `section_size_flexibility` keys are accepted for compatibility only). Ordinary text obeys the character budget while oversized table rows remain intact. Pass `parse_mode="no_split"` on supported imports to keep a document as a single file (see [Resources & Content API](../reference/api/resources.md)).

### 2. Tree Resolution & Persistence

`TreeBuilder` inspects parse artifacts and resolves the final URI (defaulting to `viking://resources`; personal resources must explicitly target `viking://~/resources/...`). The ingestion processor then acquires path locks, writes content into RAGFS, enqueues semantic processing, and cleans up temporary artifacts.

### 3. Code Skeleton Extraction

Code files follow a fixed skeleton extraction route (applied uniformly to short and long files; not tuned via per-language parser settings):

1. Use a maintained `tags.scm` query when available for the language to extract imports, classes, methods, and functions.
2. Otherwise use `tree-sitter-language-pack.process()`.
3. If neither method yields a usable skeleton, use the `semantic.code_summary` prompt by default. Set `semantic.code_summary_llm_enabled` to `false` to skip this model call.

## Session Commit & Memory Extraction

Sessions follow **Create → Interact → Commit** (sessions must be created explicitly; looking up by ID does not create one), archiving multi-turn conversations and distilling long-term memories.

Each message (`msg_{UUID}`) carries a `role` (`user` or `assistant`), a creation timestamp, and one or more typed parts:

| Part Type | Content | Role in Extraction |
| --- | --- | --- |
| `TextPart` | Plain text | Primary dialogue input |
| `ImagePart` | Image URL (`detail`) | Described by the configured VLM during memory extraction |
| `ContextPart` | Referenced context (`uri`, `context_type`, `abstract`) | Tracks which contexts informed the turn |
| `ToolPart` | Tool invocation input and output | Captures execution steps for cases and trajectories |

### Two-Phase Commit & Archiving

Committing a session separates fast request-time archiving from slower asynchronous LLM work:

1. **Phase 1: Archive Preparation (Synchronous in Request)**
   - Acquire the session path lock, allocate the next archive index (`archive_001`, `archive_002`, ...), and split archived messages from retained messages (all current messages are archived by default).
   - Persist the archived slice to `history/archive_NNN/messages.jsonl`, enqueue background processing in the durable queue, and update live `messages.jsonl`.
   - Return `status: "accepted"` and a `task_id` for Phase 2. If there are no archivable messages, commit returns `status: "skipped"` with `task_id: null`.
2. **Phase 2: Summarization & Memory Extraction (Asynchronous)**
   - When Working Memory is enabled (off by default; see [Memory and Sessions Guide](../features/memory-and-sessions.md)), generate a structured LLM summary and write `.abstract.md` (L0) and `.overview.md` (L1) into the archive directory.
   - Run structured memory extraction and merge updates into the user (or peer) memory namespace, triggering semantic and vector refresh.
   - Write the `memory_diff.json` audit record and `.done` completion marker into the archive directory.

### V3 Memory Extraction & Agent Evolution

<MemoryExtractionDiagram />

During Phase 2, `SessionCompressorV3` orchestrates schema-driven extraction (`ExtractLoop`) and patch-based merging (`MemoryUpdater`) according to the active memory policy:

- **Namespace routing**: Extracted memories go to the caller's memory space (`viking://~/memories/...`), or to `viking://user/{user_id}/peers/{peer_id}/memories/...` when the conversation involves a stable peer and the memory policy allows peer memory.
- **Built-in & custom types**: Supports `profile`, `preferences`, `entities`, `events`, `cases`, `trajectories`, and `experiences`, plus custom templates (see [Context Model](context-model.md) and [Prompts & Memory Schema](../features/prompts.md)).
- **Merge-aware updates**: Existing memories inform extraction. Operations add, patch/merge, or delete memory files—constrained by memory schemas, permissions, and output validation. Not every commit adds a memory.
- **Agent Evolution gating**: Including `experiences` in `memory_policy.memory_types` enables the full Agent Evolution pipeline and automatically activates `cases` and `trajectories` (subject to the effective `agent_evolution.enabled` switch). If `experiences` is omitted, explicit `cases` and `trajectories` entries are ignored without error. Trajectory, experience, and optional session-skill training run **only when extraction yields at least one `case`**.

For session directory layout, the `memory_diff.json` audit schema, Working Memory settings, and an end-to-end walkthrough, see [Memory and Sessions Guide](../features/memory-and-sessions.md).

## Asynchronous Semantic Queue & Vectorization

All persisted directory changes converge on `SemanticQueue`, which processes directories bottom-up (`leaf directories → parent directories → root`). For each directory:

1. **Summarize files concurrently**: Bounded by `vlm.max_concurrent` (default `32`; internal `VLMProcessor` caps are `10` images and `20` sections per call).
2. **Collect child abstracts**: Read existing child `.abstract.md` bodies (frontmatter excluded from prompts).
3. **Generate L0 (`.abstract.md`)**: Summarize selected entries while preserving any `maintenance: manual` L0.
4. **Render L1 (`.overview.md`)**: Deterministically render directory overview and navigation from L0 and entry summaries without a separate overview LLM call.
5. **Persist OKF sidecars**: Write body + protected frontmatter metadata (direct-child coverage and stable sampling above `semantic.overview_sample_limit`, default `32`).
6. **Enqueue vectorization**: Push records to `EmbeddingQueue` using the body plus the whitelisted `directory` metadata field.

Parent refresh propagation follows the freshness threshold rules described in [Context Model](context-model.md).

## Related Documents

- [Context Model](context-model.md) — Five context forms, L0/L1/L2 sidecars, OKF format, and freshness thresholds
- [Retrieval Mechanism](retrieval.md) — Intent analysis, global vector search, and reranking
- [Reliability & Recovery](reliability.md) — Path locks, queue states, completion semantics, and recovery
- [Memory and Sessions Guide](../features/memory-and-sessions.md) — Session layout, `memory_diff.json` audit schema, Working Memory, and walkthrough
- [Server Configuration](../reference/config/server.md) — `vlm`, `semantic`, and memory extraction settings
