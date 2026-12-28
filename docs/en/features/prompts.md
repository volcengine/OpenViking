---
description: Customize OpenViking prompt templates and memory schema YAMLs, inspect active template keys and variables, and safely validate prompt overrides.
---

# Prompt and Schema Customization

OpenViking separates model instructions from memory data structures into two template layers:

1. **Regular prompt templates** (`openviking/prompts/templates/<category>/*.yaml`) — Jinja2 instructions controlling image/document parsing, semantic summarization, retrieval intent planning, working-memory compression, and recall digests.
2. **Memory schema templates** (`openviking/system_assets/memory/memory_templates/builtin/*.yaml`) — structural definitions specifying fields, filenames, Markdown bodies, embedding text, directories, and merge rules per memory type.

**Rule of thumb**: modify a regular prompt template to change *how the model extracts or summarizes*; modify or extend a memory schema to change *what a memory contains, where it lives, or how it merges*.

## Configuration and Loading Order

| Setting | Purpose |
| --- | --- |
| `prompts.templates_dir` | Override directory in `ov.conf` for regular prompt templates |
| `OPENVIKING_PROMPT_TEMPLATES_DIR` | Environment variable overriding `prompts.templates_dir` |
| `memory.custom_templates_dir` | Directory in `ov.conf` for custom or overriding memory schemas |
| `memory.experimental_memory_switch` | Loads built-in `memory/experimental_memory/*.yaml` schemas when enabled |

### Override regular prompt templates

Resolution order (first match wins, falling back per relative path to built-in templates):
1. Explicitly passed template directory
2. `OPENVIKING_PROMPT_TEMPLATES_DIR`
3. `prompts.templates_dir` in `ov.conf`
4. Built-in `openviking/prompts/templates/`

Copy the built-in file, keep its `<category>/<name>.yaml` relative path, and configure `ov.conf`:

```json
{
  "prompts": {
    "templates_dir": "/path/to/custom-prompts"
  }
}
```

> **Session Skill schema caveat**: `skill_extract/session_skills.yaml` is loaded directly from `skill_extract/` under the selected prompt directory with **no per-file fallback** to built-in files. When setting `prompts.templates_dir` or `OPENVIKING_PROMPT_TEMPLATES_DIR` while using Session Skill extraction, copy the built-in `skill_extract/` directory as well.

### Extend or override memory schemas

Loading order (flat `.yaml`/`.yml` files only, non-recursive; a later schema with the same `memory_type` replaces the earlier one):
1. Built-in `memory/` schemas
2. Built-in `memory/experimental_memory/` schemas (when `memory.experimental_memory_switch` is enabled)
3. `memory.custom_templates_dir` (or `<prompt_dir>/memory/` if `custom_templates_dir` is unset)

```json
{
  "memory": {
    "custom_templates_dir": "/path/to/custom-memory"
  }
}
```

`PromptManager` caches regular templates and memory registries persist in memory. **Restart the server** (or clear caches and rebuild registries in embedded mode) after editing YAML files.

## YAML Format Contracts

### Regular prompt YAML

```yaml
metadata:
  id: "semantic.document_summary"
  name: "Document Summary"
  description: "Generate summary for documentation files"
  version: "1.0.0"
  language: "en"
  category: "semantic"

variables:
  - name: "file_name"
    type: "string"
    description: "Input file name"
    required: true
    max_length: 256

template: |
  Summarize {{ file_name }}...

output_schema: {}
llm_config: {}
```

Keep `metadata.id` aligned with the relative path and keep variable names unchanged so callers stay compatible. `output_schema` and `llm_config` are optional.

### Memory schema YAML

Reference built-in definitions in [memory_templates/builtin](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/memory/memory_templates/builtin) before overriding:

```yaml
memory_type: "entities"
description: "Describe third-party entities in {{ language or 'English' }}."
directory: "viking://user/{{ user_space }}/memories/entities"
filename_template: "{{ category|lower }}/{{ name }}.md"
enabled: true
operation_mode: "upsert"
stage: "user"
peer_enabled: true
fields:
  - name: "category"
    type: "string"
    description: "Entity category"
  - name: "name"
    type: "string"
    description: "Entity name"
  - name: "content"
    type: "string"
    description: "Facts"
    merge_op: "patch"
content_template: |-
  # {{ name }}
  {{ content }}
embedding_template: |-
  {{ category }}
  {{ name }}
  {{ content }}
overview_template: |-
  # {{ directory_name }}
  {% for item in items %}
  - [{{ item.file_content.name|default(item.file_name, true) }}](./{{ item.file_name }})
  {% endfor %}
```

Built-in entity and preference cards use the user's terminology in the output language. New filenames preserve the case of names such as `OpenViking.md`. Spaces in a URI become underscores. Updates keep the same name and put changes in the body. Existing files are not renamed on upgrade.

Key schema fields:
- `stage`: defaults to `user` (session user-memory extraction); `agent` is reserved for execution-derived schemas (`trajectories`, `experiences`).
- `peer_enabled`: defaults to `true` (stores separately under peer directories when a peer is identified); set `false` to keep in user space.
- `operation_mode`: update mode (e.g. `upsert`).

### Memory schema variables and `extract_context` helpers

| Template position | When rendered | Available variables |
| --- | --- | --- |
| `description`, `fields[].description` | Schema construction before model call | `language` only (use fallback <code v-pre>{{ language or 'English' }}</code>) |
| `directory` | Lookup, file init, and write URI | `user_space` (keep independent of post-extraction fields so lookup/init work; write URI also receives memory fields) |
| `filename_template` | Write URI | Memory fields + `user_space` (fields used here define memory identity) |
| `content_template` | Writing Markdown body | Merged fields, `content`, `links`, `backlinks`, `source_uri`, `uri_basename(uri)`, `link_target(uri)` (init seeds from `fields[].init_value` or `""`) |
| `embedding_template` | Vector indexing | Extra fields + `content` (plain abstract) |
| `overview_template` | Generating directory `.overview.md` | `memory_type`, `directory_name`, `items` (`file_name`, `file_content`) |

During extraction (not file init), path, body, embedding, and overview templates also receive `extract_context` helpers:
- `read_message_ranges(ranges)` — structured source messages for selected ranges.
- `get_first_message_time_from_ranges(ranges)`, `get_first_message_time_with_weekday_from_ranges(ranges)` — first source message date (optional weekday; may be empty).
- `get_year(ranges)`, `get_month(ranges)`, `get_day(ranges)`, `get_timestamp_from_ranges(ranges)` — date parts or compact timestamp (falls back to current time).
- `get_session_timestamp()`, `get_source_archive_suffix()` — session timestamp and stable archive/scope suffix.
- `get_event_content(ranges, summary[, ratio_threshold])` assembles the event body.

Error handling: undeclared variables in `description` or `fields[].description` raise `unknown_variable` and abort that extraction batch; missing write-URI placeholders are rejected; embedding/body render errors fall back to plain abstract/content; failed overview renders keep the existing `.overview.md`. For account-level template overrides and allowlists (such as Events bodies), see [Admin and ACL API](../reference/api/admin.md).

## Template Reference

Presence in `openviking/prompts/templates/` does not guarantee a template runs on every request — call paths, model names, and feature flags control activation.

### Active prompt templates

| Template ID | Effective stage / condition | Key inputs |
| --- | --- | --- |
| `compression.ov_wm_v2` | Initial working-memory document generation | `messages` |
| `compression.ov_wm_v2_update` | Incremental working-memory update (keep/update/append) | `previous_working_memory`, `messages` |
| `parsing.image_summary` | Image node semantic overview | `context` |
| `parsing.audio_summary`, `parsing.video_summary` | Audio/video overview (requires media-capable VLM) | `filename`, `fallback_language` (+ media file) |
| `retrieval.intent_analysis` | Pre-retrieval query planning (when intent enabled + session has content) | `compression_summary`, `recent_messages`, `current_message`, `context_type`, `target_abstract` |
| `retrieval.ov_intent_analysis_sft_v4`, `retrieval.ov_intent_analysis_sft_v7` | Selected automatically when planner `model` exactly matches `ollama/guoxuter/ov_intent_analysis_sft:v4_q8` or `v7_q8` | Model-specific planner contract |
| `retrieval.recall_rewrite` | Optional server-side recall digest compression | `query`, `rendered`, `max_bullets` |
| `semantic.code_summary`, `semantic.document_summary`, `semantic.file_summary` | Semantic queue file summaries by file type | `file_name`, `content`, `output_language` |
| `semantic.overview_generation` | Directory-level `.overview.md` generation | `dir_name`, `file_summaries`, `children_abstracts`, `output_language` |
| `skill.overview_generation` | Skill retrieval summary | `skill_name`, `skill_description`, `skill_content` |
| `skill.privacy_extraction` | Detecting user-maintained private config placeholders in Skills | `skill_name`, `skill_description`, `skill_content` |
| `vision.batch_filtering` | Multi-image keep/drop filtering | `document_title`, `image_count`, `images_info` |
| `vision.image_filtering` | Single-image keep/drop filtering | `document_title`, `context` |
| `vision.image_understanding` | Image 3-layer understanding (`abstract`, `overview`, `detail_text`) | `instruction`, `context` |
| `vision.page_understanding` | Single scanned-PDF page understanding | `instruction`, `page_num` |
| `vision.page_understanding_batch` | Multi-page scanned-PDF understanding | `page_count`, `instruction` |
| `vision.table_understanding` | Table image 3-layer understanding | `instruction`, `context` |
| `vision.unified_analysis` | Unified multimodal document analysis (images, tables, chapters) | `title`, `instruction`, `reason`, `content_preview`, `image_count`, `images_section`, `table_count`, `tables_section` |

### Built-in memory schemas

| `memory_type` | Default state | Key fields |
| --- | --- | --- |
| `profile` | Enabled | `content` |
| `preferences` | Enabled | `user`, `topic`, `content` |
| `entities` | Enabled | `category`, `name`, `content` |
| `events` | Enabled | `event_name`, `goal`, `summary`, `ranges` |
| `cases` | Enabled | `case_name`, `task_signature`, `input`, `rubric`, `evidence` |
| `experiences` | Enabled | `experience_name`, `content`, `supersedes` (optional) |
| `trajectories` | Enabled (`stage: agent`, add-only) | `trajectory_name`, `outcome`, `retrieval_anchor`, `content` |
| `skills` | **Disabled** (`enabled: false`) | `skill_name`, `total_executions`, `success_count`, `fail_count`, `best_for`, `recommended_flow` |
| `tools` | **Disabled** (`enabled: false`) | `tool_name`, `static_desc`, `call_count`, `success_time`, `when_to_use`, `optimal_params` |

Also note `skill_extract/session_skills.yaml` (separate schema for user-requested Session Skill extraction, distinct from `memory/skills.yaml`).

### Retained / inactive templates

These files remain in `openviking/prompts/templates/` for extensions or maintenance but have **no active call sites** in the current server — editing them does not change live behavior:
- `compression.structured_summary` (`latest_archive_overview`, `messages`)
- `indexing.relevance_scoring` (`query`, `candidate`)
- `parsing.chapter_analysis` (`start_page`, `end_page`, `total_pages`, `content`), `parsing.context_generation` (`title`, `content`, `children_info`, `instruction`, `context_type`, `is_leaf`), `parsing.semantic_grouping` (`items`, `threshold`, `mode`)
- `processing.interaction_learning` (`interactions_summary`, `effective_resources`, `successful_skills`), `processing.strategy_extraction` (`reason`, `instruction`, `abstract`), `processing.tool_chain_analysis` (`tool_calls`)
- `test.skill_test_generation` (`skills_info`)

## Safe Customization and Validation

| Change type | Risk | Guidance |
| --- | --- | --- |
| Wording, examples, inclusion/exclusion rules, tone | Low | Start here; change one category at a time |
| Output style, summary granularity | Medium | Re-evaluate on fixed before/after test inputs |
| Variable names, output JSON structure, memory field names | High | Breaks callers or downstream parsers if mismatched |
| `directory`, `filename_template`, `merge_op` | Very high | Alters storage paths, identity, and merge semantics |

Validation checklist:
1. Verify YAML syntax, matching relative path, unchanged variable names, and server restart.
2. Re-run the affected stage on isolated test inputs with identical models (e.g. re-parse images for `vision`, re-import docs for `semantic`, rerun `search` for `retrieval`, commit a fresh session for `compression`/`memory`). Note that changing `compression.ov_wm_v2` affects working memory and archive overviews, not long-term memory extraction.
3. Compare before/after outputs using a fact to retain, noise to omit, and an edge condition — smoother wording does not prove higher accuracy.

| Symptom | First thing to check |
| --- | --- |
| Output unchanged after edit | Server not restarted, `templates_dir` unset, wrong relative path, or SFT planner model selected a dedicated template |
| Missing variable error | Placeholder name changed from caller contract, or undeclared variable in schema `description` |
| Broken parsing / malformed output | Prompt output format drifted from downstream parser expectations |
| New memory type never appears | `memory.custom_templates_dir` not active, nested subdirectory used (only top-level YAML loaded), or schema failed validation in logs |

## Related Documentation

- [Server Configuration](../reference/config/server.md) — `prompts` and `memory` config sections
- [Context Extraction](../concepts/extraction.md) — session commit and V3 memory extraction pipeline
- [Admin and ACL API](../reference/api/admin.md) — account memory template overrides
- [Retrieval](retrieval.md) — testing before/after semantic and keyword retrieval impact
