---
description: Package reusable workflows as Skills, install and reuse them across conversations, and track Experience trajectories with Agent Evolution.
---

# Skills and Agent Evolution

A **Skill** packages a repeatable workflow — its instructions, output format, constraints, and auxiliary files — so any agent can discover, read, and apply it to new inputs. OpenViking stores, indexes, and retrieves Skills; the consuming agent or harness handles activation, tool permissions, and execution.

For full Skill formats, update options, and MCP-to-Skill conversion details, see [Skills API](../../reference/api/skills.md). For Session and Agent Evolution endpoints, see [Sessions and Memory API](../../reference/api/sessions-and-memory.md).

## Storage Scopes and Supported Formats

Skills live in two scopes:

| Scope | URI | Visibility |
| --- | --- | --- |
| User private | `viking://~/skills/` (`viking://user/{user_id}/skills/`) | Current authenticated identity |
| Account shared | `viking://agent/skills/` | Shared within the current account (subject to ACLs) |

When adding a Skill without an explicit target, OpenViking resolves the destination in order: request `target_uri` → user `add_targets.skill_uri` → server `user_config_defaults.add_targets.skill_uri` → current user's private root. `viking://user/skills/` (without user ID) and peer-scoped skills are unsupported.

OpenViking accepts four input forms:
1. **`SKILL.md` files** with YAML frontmatter.
2. **Skill packages and collections**: local directories, ZIP archives, or Git/GitHub tree URLs containing `SKILL.md` and auxiliary files (auxiliary files enter the summary and embedding pipeline automatically).
3. **Structured skill dicts** (`name`, `description`, `content`, etc.).
4. **MCP tool definitions** (detected when `inputSchema` is present; converted into Skill documentation without connecting to an MCP server or registering executable tools).

## Walkthrough: Add and Reuse a Skill

### Prerequisites

- **OpenViking service and CLI**: Configured via the [Quickstart](../../getting-started/quickstart.md).
- **VikingBot**: Enabled with a working model via [VikingBot](../vikingbot.md) to run `ov chat`.
- **Permissions**: Write access to `viking://agent/skills/`, with the CLI and VikingBot connected to the same service.

### 1. Install and inspect the sample Skill

Download the [feedback-brief Skill package](/quickstart/feedback-brief-v1.zip), extract it, and add it to the shared skill root:

```bash
unzip feedback-brief-v1.zip
ov add-skill ./feedback-brief -p viking://agent/skills --wait
ov skills list
ov read viking://agent/skills/feedback-brief/SKILL.md
```

The sample Skill instructs the agent to rely strictly on the supplied input and produce three sections in the input language:

| Section | Requirements |
| --- | --- |
| Facts | Preserve supplied facts and numbers, citing input IDs |
| Actions | Table of action, owner, and evidence; label suggestions separately and mark missing owners as Unspecified |
| Open questions | List missing details and mark missing dates as Undecided |

### 2. Apply the Skill to two independent inputs

Run two separate sessions so the first conversation's history does not leak into the second:

```bash
ov chat --session feedback-skill-a -m "First discover and read viking://agent/skills/feedback-brief/SKILL.md. Follow that Skill for this input and return the result only in the conversation: Feedback A: Offline export takes 8 minutes. The pilot administrator suggests a progress indicator. The release date is undecided."

ov chat --session feedback-skill-b -m "First discover and read viking://agent/skills/feedback-brief/SKILL.md. Follow that Skill for this input and return the result only in the conversation: Feedback B: The registration template lacks an issue category field. There are 3 duplicate reports. No owner is specified."
```

Compare both briefs against the [sample briefs and Skill read records](/quickstart/skill-output-en-v1.txt):

| Check | Expected result |
| --- | --- |
| Skill added | `feedback-brief` appears in `ov skills list` and `SKILL.md` is readable |
| Agent read the Skill | Tool-call output or Bot logs record a read of `SKILL.md` |
| Workflow reused | Both briefs keep the three sections, action table, and input IDs (A / B) |
| Facts preserved | Numbers and details match each input; suggestions are labeled; missing owners/dates stay Unspecified/Undecided |

## Authoring Your Own `SKILL.md`

Every Skill directory contains a `SKILL.md` with YAML frontmatter (`name` up to 64 ASCII letters/digits/underscores/hyphens, kebab-case recommended, and `description` are required):

```markdown
---
name: feedback-brief
description: Turn raw pilot feedback into a structured facts, actions, and open-questions brief
allowed-tools: Read Bash(python3 *)
tags:
  - reporting
metadata:
  author: example-team
---

# Feedback Brief

## Steps
1. Extract factual observations with source IDs.
2. Separate suggestions from facts in an action table.
3. List undecided items explicitly.
```

Notes for authors and harnesses:
- Use hyphenated **`allowed-tools`** in `SKILL.md` frontmatter (parsed API summaries expose it as `allowed_tools`). Because a summary with `allowed_tools: []` cannot distinguish an omitted field from an explicit empty list, agents should read the full `SKILL.md` before executing.
- `metadata` (such as `metadata.vikingbot.requires`) is preserved as-is; OpenViking does not install external binaries or dependencies automatically.
- Existing Skills upgraded from older versions do not rebuild auxiliary summaries automatically — run a `semantic_and_vectors` reindex if you need summaries populated.

## Tracking Reuse with Agent Evolution

Alongside static Skills, agents accumulate reusable **Experience** memories (`viking://~/memories/experiences/...`) and task **Trajectories** when sessions are committed.

To inspect how often an Experience is read and how linked tasks turned out, OpenViking provides HTTP Agent Evolution endpoints (detailed in [Sessions and Memory API](../../reference/api/sessions-and-memory.md)):

- `GET /api/v1/agent-evolution/experiences/trajectories?experience_uri=...` — paginated list of trajectories in the current user space that recorded a successful explicit `read` of that Experience (optional `start_date` / `end_date` UTC filters).
- `GET /api/v1/agent-evolution/experiences/outcomes?experience_uri=...` — outcome counts across `success`, `failure`, `partial`, `unknown`, and `unfinished`.

Important boundaries:
- A trajectory is linked only when the plugin records a successful OpenViking `read` via session `add message` and the subsequent `session commit` produces a trajectory. Automatic hook recall does **not** count as an explicit read.
- A linked read shows correlation, not proof that the agent followed the Experience or that the Experience caused the outcome.
- Trajectories generated by older server versions before outcome tags were indexed are excluded until re-indexed.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Skill missing from `ov skills list` | Check the `add-skill` output for connection, ACL permission, or model errors |
| CLI reads the Skill, VikingBot cannot | Confirm both connect to the same service and VikingBot's identity can read `viking://agent/skills/` |
| No Skill read in conversation logs | Verify the URI in the prompt is readable and VikingBot's OpenViking tools are enabled |
| Output misses Skill structure | Confirm `SKILL.md` was read, then point out the structural mismatch and ask the agent to revise |

To remove the sample afterward, confirm `feedback-brief` in Studio and delete it.

## Related Documentation

- [Skills API](../../reference/api/skills.md) — `add_skill`, package indexing, and MCP conversion
- [Sessions and Memory API](../../reference/api/sessions-and-memory.md) — Session commit, Memory, and Agent Evolution endpoints
- [Context Compilation](./context-compilation.md) — use a Skill to build maintainable knowledge bases
- [Memory and Sessions](./memory-and-sessions.md) — capturing and committing sessions for memory extraction
- [VikingBot](../vikingbot.md) — configuring `ov chat` and skill execution
