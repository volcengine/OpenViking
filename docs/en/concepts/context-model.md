---
description: Understand OpenViking's five context forms (Resource, Memory, Skill, Rule, Live Context) and the L0/L1/L2 progressive loading model.
---

# Context Model

OpenViking models all agent context along two orthogonal dimensions: **context types** (what kind of knowledge is stored, how it enters the system, and how it evolves) and **context layers** (how much detail an agent loads at each step).

<ContextLayersDiagram />

## Context Types

| Type | Purpose | Write / Source | Extraction & Read Path | Feature |
| --- | --- | --- | --- | --- |
| **Resource** | External knowledge and reference material | Import, Watch sync, FS write, compilation | Parser (when imported) → `SemanticQueue` → vectors | [Resources](../features/resources.md) |
| **Memory** | User preferences, facts, and task experience | Session commit, direct write, compilation | Two-phase archive + V3 extraction → `SemanticQueue` → vectors | [Memory and Sessions](../features/memory-and-sessions.md) |
| **Skill** | Reusable workflow instructions and supporting files | Skill install (`ov skills add`), FS write | Direct write → `SemanticQueue` (L1=`SKILL.md`) → vectors | [Skills](../features/skills.md) |
| **Rule (Beta)** | Durable, executable mandatory constraints | Explicit rule compilation | Compile to rule directory → vectors, recalled per task | [Rules (Beta)](../features/rules.md) |
| **Live Context** | Real-time external system state | Streamable HTTP MCP mount | Indexes tool/node descriptor only; L2 calls upstream tool live | [Live Context](../features/live-context.md) |

### Resource

Resources store external reference material—API docs, manuals, specs, papers, and code repositories—organized into directory hierarchies under shared `viking://resources/` or private `viking://~/resources/`. Content changes through explicit re-import or scheduled Watch sync (see [Resources Guide](../features/resources.md)).

### Memory

Memories capture durable knowledge learned across interactions and task runs. They live inside the authenticated user's namespace (`viking://~/memories/...`) or a peer namespace (`viking://user/{user_id}/peers/{peer_id}/memories/...`), never under a separate `viking://agent/memories` root.

| Built-in Type | Default Path | Description |
| --- | --- | --- |
| **profile** | `~/memories/profile.md` | Core user profile facts |
| **preferences** | `~/memories/preferences/` | Topic-organized user preferences |
| **entities** | `~/memories/entities/` | Knowledge about people, projects, and organizations |
| **events** | `~/memories/events/` | Decisions, milestones, and event records |
| **cases** | `~/memories/cases/` | Task cases for training and evaluation |
| **trajectories** | `~/memories/trajectories/` | Reusable task-execution trajectories |
| **experiences** | `~/memories/experiences/` | Lessons distilled from execution outcomes |

Important memory boundaries:

- **Custom templates**: Applications can extend or customize built-in memory types via templates (see [Context Extraction](extraction.md) and [Prompts & Memory Schema](../features/prompts.md)).
- **Disabled schema types**: Schema-defined `memories/tools/` and `memories/skills/` types are disabled. Standalone Skills under `viking://~/skills/` and `viking://agent/skills/` remain supported.
- **Static `soul.md`**: `memories/soul.md` stores static agent instructions initialized with Soul defaults when a user workspace is created (or backfilled if missing on the next self-memory commit). It is editable via file APIs and is never extracted or merged during session commit; existing `soul.md` and `identity.md` files are left untouched.

### Skill (`AgentDefinedContextType`)

A Skill combines `SKILL.md` with optional scripts or reference files to define a repeatable workflow. Agents discover and read the Skill on demand, then execute it with their own tools; execution experience is stored separately as Memory.

- **User-private default**: `viking://~/skills/{skill-name}/`
- **Account-shared**: `viking://agent/skills/{skill-name}/` (requires write permission)
- **Subtypes**: `agent/skills/` holds workflow definitions; `agent/tools/` holds shared MCP tool definitions.

Uploading a `SKILL.md` file as an ordinary resource under `viking://resources/` does not register it as a Skill; use the Skill API or `ov skills add` (see [Skills Guide](../features/skills.md)).

### Rule (Beta)

Rules represent mandatory obligations, prohibitions, and exceptions compiled from policies. OpenViking recalls applicable rules for a task so the agent can verify its evidence and actions against them (see [Rules Guide](../features/rules.md)).

### Live Context

Live Context binds a remote Streamable HTTP MCP tool and preset arguments to a searchable Markdown node under `viking://resources/...`, backed by managed tool catalogs in `viking://~/tools/` or `viking://agent/tools/`. Only the descriptor is indexed statically; reading the node in full (L2) resolves credentials and invokes the upstream tool on demand to append `## Live Result` (see [Live Context Guide](../features/live-context.md)).

### Unified Retrieval Scope

A single search can return resources, memories, and skills together. Default retrieval covers the caller's user space and shared resources; include `viking://agent/skills` explicitly when searching shared skills as well.

## Context Layers (L0 / L1 / L2)

To avoid loading entire document trees into a prompt window, OpenViking organizes every directory into three progressive detail layers:

| Layer | Name | Storage | Default Body Budget | Primary Role |
| --- | --- | --- | --- | --- |
| **L0** | Abstract | `.abstract.md` in a directory | 256 characters | Vector retrieval and rapid relevance screening |
| **L1** | Overview | `.overview.md` in a directory | 4,000 characters | Reranking, directory navigation, and L2 selection |
| **L2** | Detail | Original or parsed files and subdirectories | No uniform limit | Full source content loaded on demand |

### Key Structural Semantics

- **Directory-level sidecars**: L0 and L1 describe **directories**, not individual files. Ordinary file summaries (including text summaries generated for images, audio, or video) aggregate into the containing directory's L0/L1 rather than creating per-file sidecars.
- **Independent existence**: Although usually generated together, either sidecar may exist alone. For instance, `mkdir()` initially writes only `.abstract.md` (using the provided `description` or the directory name). Reads and vector rebuilds process only the layers that exist.
- **Character budgets**: `semantic.abstract_max_chars` (default `256`) and `semantic.overview_max_chars` (default `4000`) govern the generated Markdown body only, excluding frontmatter metadata.
- **L2 format**: L2 stores the original file or parsed representation (for example, a PDF converted to Markdown), so source binary formats are not necessarily preserved.

### How L0 and L1 Are Generated

`SemanticProcessor` generates directory semantics bottom-up:

```text
file summaries / child directory L0 → directory L0 → rendered directory L1 → parent directories
```

- **Resource directories**: A model writes a directory summary from file summaries and child L0 bodies. L1 opens with that summary plus structured navigation entries; L0 takes a concise prefix of the same summary.
- **Memory directories**: A type template can supply a missing L0 as a `manual` preset, and L1 renders directly from stored memory fields—so refreshing a memory directory after ordinary writes needs no LLM text generation.
- **Skill roots**: L0 comes from Skill metadata and L1 uses the `SKILL.md` body.

### OKF Sidecar Format & Read Surfaces

Generated L0/L1 sidecars use minimal OKF Markdown (YAML frontmatter + visible Markdown body):

```markdown
---
directory: viking://resources/docs/auth/
source:
  kind: http
  uri: https://example.com/auth.pdf
generated_by:
  component: SemanticProcessor
  trigger: resource_ingest
freshness:
  total_entries: 3
  sampled_entries: 3
  unsampled_entries: 0
  pending_child_changes: 0
---

API authentication guide covering OAuth 2.0, JWT tokens, and API keys.
```

| Metadata Field | Meaning |
| --- | --- |
| `directory` | Canonical URI of the described directory (required) |
| `source` | Optional import source (typically recorded only on the import root) |
| `generated_by` | Component name and coarse trigger |
| `freshness` | Direct-child coverage and pending change count |

Known fields are schema-validated, while unknown top-level or nested keys are silently dropped. Legacy sidecars without frontmatter remain valid; malformed YAML, a missing `directory`, or invalid field types fail explicitly.

Different read surfaces intentionally expose different views of the same sidecar:

| Read Surface | Returned View |
| --- | --- |
| `abstract()` / `overview()` | Markdown body only |
| `find` / `search` / rerank previews | Markdown body only |
| `ls output=agent` / `tree` agent output | Markdown body only |
| Direct `read(".../.abstract.md")` | Raw frontmatter + Markdown body |
| Standard `ls` | Sidecars hidden by default |

Parent-summary generation consumes only child L0 bodies (`source`, `generated_by`, and `freshness` never enter summarization prompts). For vectorization, the **embedding metadata whitelist** includes only `directory` alongside the body—ensuring normal indexing and admin `vectors_only` reindexing produce identical retrieval inputs. The L1 rerank scalar uses the plain L1 body.

### Freshness, Stable Sampling, and Propagation

`freshness` tracks a directory's **direct children** (not recursive descendants): `total_entries`, `sampled_entries`, `unsampled_entries` (`sampled + unsampled = total`), and `pending_child_changes` (each direct-child change event counted individually).

- **Deterministic stable sampling**: When direct entries exceed `semantic.overview_sample_limit` (default `32`), OpenViking uses order-preserving deterministic sampling so repeated refreshes over an unchanged tree pick the same subset (model-generated wording may still vary).
- **Threshold-based bubbling**: Resource, memory, and skill directories share the automatic freshness policy. Unchanged child L0 bodies do not propagate upward. When a child L0 changes, parents with no baseline or `total_entries <= overview_sample_limit` refresh immediately; larger directories accumulate `pending_child_changes` until `pending_child_changes / total_entries >= semantic.freshness_refresh_ratio` (default `0.10`). Manual refresh/import bypasses the threshold for the requested root only. Propagation stops at the namespace root, and directories below the threshold remain readable with `pending_child_changes > 0` (no timed background refresh is guaranteed).

### Write Protection and `manual` L0 Preservation

Public `write` / `batch_write` APIs allow updating the body of an existing `.abstract.md` or `.overview.md`, with metadata safeguards:

- Public APIs cannot create a brand-new `.abstract.md` or `.overview.md`; the sidecar must already exist.
- Body-only writes retain existing metadata and write canonical OKF; full-OKF writes fail if protected fields are altered; `append` appends to the body only.
- Updating a sidecar body rebuilds only existing L0/L1 vectors without triggering semantic regeneration.
- Editing an existing L0 body marks it `maintenance: manual` (system-managed; cannot be modified or cleared via public write APIs). Subsequent automatic refreshes and semantic rebuilds preserve that manual L0 while continuing to update L1 navigation. Preset L0 descriptions carry the same protection; L1 has no protected manual sections and is overwritten on regeneration.

## Recommended Layer Selection

| Use Case | Layer |
| --- | --- |
| Fast relevance screening across many candidates | **L0** |
| Understanding directory scope and deciding what to open | **L1** |
| Extracting exact facts, code, or citations | **L2** |
| Auditing provenance or staleness (`freshness`) | Direct `read` on raw sidecar |

## Related Documents

- [Viking URI](viking-uri.md) — Scopes, home alias `~`, and canonical directory paths
- [Context Extraction](extraction.md) — How all write paths become L0/L1/L2 records and vectors
- [Retrieval Mechanism](retrieval.md) — Intent analysis, global vector search, and reranking
