# Customize processing prompts

OpenViking's prompt system spans two template families plus their loading configuration:

1. **Regular prompt templates** (`openviking/prompts/templates/<category>/*.yaml`): Jinja2 instructions sent to models for vision, parsing, semantic summarization, retrieval intent planning, working-memory compression, and skill extraction.
2. **Memory schema templates** (`openviking/system_assets/memory/memory_templates/builtin/*.yaml`): YAML definitions of memory types, fields, filename/content/embedding/overview templates, directories, and merge strategies.

> **Rule of thumb**: Changing *how the model summarizes, plans, or extracts* → edit a **regular prompt template**. Changing *what a memory file looks like, where it is stored, or how it merges* → edit or extend a **memory schema**.

## Configuration and Override Workflow

| Setting | Purpose |
| --- | --- |
| `prompts.templates_dir` | Override directory in `ov.conf` for regular prompt templates |
| `OPENVIKING_PROMPT_TEMPLATES_DIR` | Environment variable override for regular prompt templates |
| `memory.custom_templates_dir` | Directory in `ov.conf` for custom or overriding memory schemas |
| `memory.experimental_memory_switch` | Loads built-in `memory/experimental_memory/*.yaml` schemas when enabled |

### Override Regular Prompt Templates

Load priority (highest to lowest):
1. Explicitly passed template directory
2. Environment variable `OPENVIKING_PROMPT_TEMPLATES_DIR`
3. `prompts.templates_dir` in `ov.conf`
4. Built-in `openviking/prompts/templates/`

Lookup checks the custom directory first and falls back per-file to built-in templates when a relative path is absent. Copy the built-in target file, keep its `<category>/<name>.yaml` relative path, and preserve caller variable names:

```text
custom-prompts/
├── compression/ov_wm_v2.yaml
├── retrieval/intent_analysis.yaml
└── semantic/document_summary.yaml
```

```json
{
  "prompts": {
    "templates_dir": "/path/to/custom-prompts"
  }
}
```

```bash
export OPENVIKING_PROMPT_TEMPLATES_DIR=/path/to/custom-prompts
```

### Extend Memory Schemas

Memory schema loading order:
1. Built-in `memory/` schemas.
2. Built-in `memory/experimental_memory/` if `memory.experimental_memory_switch` is enabled.
3. `memory.custom_templates_dir` if configured; otherwise `memory/` under the selected prompt directory.

A later schema with the same `memory_type` replaces the earlier definition; a new `memory_type` adds a new type. Only top-level `.yaml` and `.yml` files in each directory are read (no recursive loading). Loading failures are logged — verify which schemas loaded.

```json
{
  "memory": {
    "custom_templates_dir": "/path/to/custom-memory"
  }
}
```

### Session Skill Schemas (`skill_extract/`)

`skill_extract/session_skills.yaml` uses the memory schema format to define user-requested session skills (distinct from usage statistics in `memory/skills.yaml`), but is loaded directly from `skill_extract/` under the selected prompt directory **without** per-file fallback to built-in templates. When using a custom `prompts.templates_dir` or `OPENVIKING_PROMPT_TEMPLATES_DIR` with Session Skill extraction, copy the built-in `skill_extract/` directory alongside your overrides and check schema load logs.

> **Cache and reload**: `PromptManager` caches regular templates by default. After editing files, restart the service process (or clear the manager cache and reload in embedded mode) and recreate memory registries.

## YAML Format and Template Variables

### Regular Prompt YAML

```yaml
metadata:
  id: "semantic.document_summary"    # Matches <category>.<file_stem>
  name: "Document Summary"
  description: "Generate summary for documentation files"
  version: "1.0.0"
  language: "en"
  category: "semantic"

variables:                           # name, type, description, default, required, max_length
  - name: "file_name"
    type: "string"
    description: "Input file name"
    required: true

template: |                          # Jinja2 prompt body sent to the model
  ...

output_schema: {}                    # Optional expected output structure for callers
llm_config: {}                       # Optional model parameter hints (not part of prompt body)
```

Keep `metadata.id` aligned with category/purpose, keep variable names matching caller contracts and `template` placeholders, state structured-output constraints explicitly, and bound length-sensitive inputs via `max_length` or upstream truncation.

### Memory Schema YAML

Built-in schemas live in [openviking/system_assets/memory/memory_templates/builtin](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/memory/memory_templates/builtin); start deployment overrides from them.

```yaml
memory_type: "entities"
description: "Describe third-party entities in {{ language or 'English' }}."
fields:
  - name: "category"
    type: "string"
    description: "Entity category"
    merge_op: "patch"                # Update/merge operation per field
  - name: "name"
    type: "string"
    description: "Entity name"
  - name: "content"
    type: "string"
    description: "Entity details"
directory: "viking://user/{{ user_space }}/memories/entities"
filename_template: "{{ category|lower }}/{{ name|lower }}.md"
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
enabled: true
operation_mode: "upsert"             # Update mode (e.g., upsert)
stage: "user"                        # "user" (default session extraction) or "agent" (execution-derived)
peer_enabled: true                   # true (default): separate under peer dir when peer_id/ranges identify a peer; false: stay in user space
```

Keep `directory` independent of post-extraction fields (put category in `filename_template` when lookup starts at the parent directory). File initialization supplies only `user_space` to paths and skips schemas whose `filename_template` contains placeholders.

### Memory Schema Template Variable Scopes

| Position | Render timing | Available variables |
| --- | --- | --- |
| `description`, `fields[].description` | Schema construction before model call | `language` only; use a fallback such as <code v-pre>{{ language or 'English' }}</code> |
| `directory` | Lookup, file init, and write URI | `user_space` (can include peer path for peer memory); write URI also receives current memory fields |
| `filename_template` | Write URI construction | Current memory fields and `user_space`; referenced fields contribute to memory identity (e.g., `category`, `name` in `entities`) |
| `content_template` | Writing Markdown body | Merged fields, `content`, `links`, `backlinks`, `source_uri`, plus helpers `uri_basename(uri)` and `link_target(uri)`; init seeds fields from `fields[].init_value` or `""` |
| `embedding_template` | Vector indexing text preparation | Memory extra fields plus `content` (plain abstract from body); defaults when unset |
| `overview_template` | Generating directory `.overview.md` | `memory_type`, `directory_name`, and `items` (each with `file_name` and `file_content` mapping fields + content) |

**Extraction context (`extract_context`)**: During extraction (not file initialization), path, body, embedding, and overview renderers receive `extract_context`. Pass the memory's `ranges` field to message-range helpers (for example, built-in `events` uses <code v-pre>filename_template: "{{ extract_context.get_year(ranges) }}/{{ event_name }}.md"</code>):

| Helper | Result |
| --- | --- |
| `read_message_ranges(ranges)` | Structured source-message selection for deployment templates; empty range selects none |
| `get_first_message_time_from_ranges(ranges)`, `get_first_message_time_with_weekday_from_ranges(ranges)` | First source message date (optional weekday); can be empty without source date |
| `get_year(ranges)`, `get_month(ranges)`, `get_day(ranges)`, `get_timestamp_from_ranges(ranges)` | Date parts or compact timestamp from selected messages (falls back to current time) |
| `get_session_timestamp()`, `get_source_archive_suffix()` | Session timestamp (falls back to current time) and stable archive/scope suffix (empty if both omitted) |
| `get_event_content(ranges, summary[, ratio_threshold])`, `get_resource_event_content(ranges, summary)` | Event text from messages/summary, or formatted resource-add event text (can return `""`) |

**Account overrides**: Customized account-level `events` bodies may use `event_name`, `goal`, `summary`, `ranges`, and approved read-only helpers, validated before applying. See [account memory templates](../api/08-admin.md) for exact allowlists and inheritance rules.

**Missing variables and render errors**:
- An undeclared variable in `description` or `fields[].description` raises `unknown_variable` during schema construction (may stop that extraction batch); error line numbers are relative to the description text.
- Write URI rendering rejects absent or null simple placeholders.
- Missing embedding inputs or render errors fall back to the plain abstract; deployment body render exceptions fall back to plain content; overview render failures retain the existing overview. Legacy renderers may leave undefined placeholders in output — verify rendered paths and files with sample data.

## Template Inventory

Presence in `openviking/prompts/templates/` does not guarantee runtime execution — call paths, model selection, and feature switches determine whether a template runs.

### Activation Conditions

| Template or category | When it runs |
| --- | --- |
| `compression.ov_wm_v2`, `compression.ov_wm_v2_update` | Initial working-memory generation and incremental updates in `openviking/session/session.py` |
| `retrieval.intent_analysis` | Pre-retrieval query planning when intent analysis is enabled and session has usable content; exact planner models `ollama/guoxuter/ov_intent_analysis_sft:v4_q8` / `:v7_q8` select `retrieval.ov_intent_analysis_sft_v4` / `retrieval.ov_intent_analysis_sft_v7` instead |
| `retrieval.recall_rewrite` | Optional server recall compression after context assembly |
| `semantic.*` | Selected by semantic queue processor by file type or directory task |
| `parsing.image_summary`, `parsing.audio_summary`, `parsing.video_summary` | Media summaries; audio and video require an enabled VLM supporting the media input |
| `memory/tools.yaml`, `memory/skills.yaml` | Built in with `enabled: false`; editing descriptions alone does not enable them |
| `memory/experimental_memory/*.yaml` | Loaded only when `memory.experimental_memory_switch` is enabled |
| `skill_extract/session_skills.yaml` | Separate schema for Session Skill extraction |

### Active Regular Prompt Templates

| Template | Stage and Purpose | Key Inputs |
| --- | --- | --- |
| `compression.ov_wm_v2` | First working-memory generation for session archive overview | `messages` |
| `compression.ov_wm_v2_update` | Incremental working-memory update (`keep`/`update`/`append`) | `previous_working_memory`, `messages` |
| `parsing.image_summary` | Concise image node summary | `context` |
| `parsing.audio_summary`, `parsing.video_summary` | Media overview retaining topics, events, facts (media passed separately to VLM) | `filename`, `fallback_language` |
| `retrieval.intent_analysis` | Pre-retrieval query plan from summary, recent and current messages | `compression_summary`, `recent_messages`, `current_message`, `context_type`, `target_abstract` |
| `retrieval.ov_intent_analysis_sft_v4`, `retrieval.ov_intent_analysis_sft_v7` | Dedicated SFT query-planner contract (check configured planner `model` before editing default) | Planner-specific contract |
| `retrieval.recall_rewrite` | Query-relevant bullets with source URIs (must pass caller format/source checks) | `query`, `rendered`, `max_bullets` |
| `semantic.code_summary` | Code file summary (structure, functions, classes, logic) | `file_name`, `content`, `output_language` |
| `semantic.document_summary` | Markdown/text/RST documentation summary | `file_name`, `content`, `output_language` |
| `semantic.file_summary` | Generic single-file summary feeding directory overview | `file_name`, `content`, `output_language` |
| `semantic.overview_generation` | Directory overview from file summaries and child abstracts | `dir_name`, `file_summaries`, `children_abstracts`, `output_language` |
| `skill.overview_generation` | Skill retrieval summary | `skill_name`, `skill_description`, `skill_content` |
| `skill.privacy_extraction` | Identify user-maintained private config items for placeholder replacement | `skill_name`, `skill_description`, `skill_content` |
| `vision.batch_filtering` | Multi-image keep/drop filtering in document understanding | `document_title`, `image_count`, `images_info` |
| `vision.image_filtering` | Single-image keep/drop filtering | `document_title`, `context` |
| `vision.image_understanding` | Image 3-layer understanding (`abstract`, `overview`, `detail_text`) | `instruction`, `context` |
| `vision.page_understanding` | Single scanned-PDF page understanding | `instruction`, `page_num` |
| `vision.page_understanding_batch` | Multi-page batch scanned-PDF understanding | `page_count`, `instruction` |
| `vision.table_understanding` | Table image 3-layer parsing and summary | `instruction`, `context` |
| `vision.unified_analysis` | Unified multimodal document analysis (images, tables, chapters) | `title`, `instruction`, `reason`, `content_preview`, `image_count`, `images_section`, `table_count`, `tables_section` |

### Built-In Memory Schemas

| `memory_type` | Default / Stage | Purpose | Key Fields |
| --- | --- | --- | --- |
| `cases` | Enabled / `user` | Concrete task inputs, rubrics, and supporting evidence | `case_name`, `task_signature`, `input`, `rubric`, `evidence` |
| `entities` | Enabled / `user` | Named people, projects, organizations, systems, and attributes | `category`, `name`, `content` |
| `events` | Enabled / `user` | Timeline-aware event summaries, goals, and message ranges | `event_name`, `goal`, `summary`, `ranges` |
| `experiences` | Enabled / `user` | Reusable guidance distilled from task outcomes | `experience_name`, `content`, `supersedes` (optional) |
| `preferences` | Enabled / `user` | Topic-scoped user preferences | `user`, `topic`, `content` |
| `profile` | Enabled / `user` | Stable user profile and background | `content` |
| `skills` | **Disabled** (`enabled: false`) | Skill execution statistics and recommended flows | `skill_name`, `total_executions`, `success_count`, `fail_count`, `best_for`, `recommended_flow` |
| `tools` | **Disabled** (`enabled: false`) | Tool call stats, optimal params, and failure patterns | `tool_name`, `static_desc`, `call_count`, `success_time`, `when_to_use`, `optimal_params` |
| `trajectories` | Enabled / `agent` (add-only) | Reusable operation contracts distilled from multi-step agent traces | `trajectory_name`, `outcome`, `retrieval_anchor`, `content` |

### Retained / Inactive Templates

These templates remain under `openviking/prompts/templates/` for extensions and maintenance, with **no active call sites** in current server source (editing them does not alter live behavior):

| Template | Intended Purpose | Key Inputs |
| --- | --- | --- |
| `compression.structured_summary` | Structured summary for archived sessions | `latest_archive_overview`, `messages` |
| `indexing.relevance_scoring` | Candidate relevance evaluation for ranking | `query`, `candidate` |
| `parsing.chapter_analysis` | Long-document chapter splitting | `start_page`, `end_page`, `total_pages`, `content` |
| `parsing.context_generation` | Semantic titles, abstracts, and overviews for text nodes | `title`, `content`, `children_info`, `instruction`, `context_type`, `is_leaf` |
| `parsing.semantic_grouping` | Semantic merge/split decisions for chunking | `items`, `threshold`, `mode` |
| `processing.interaction_learning` | Distill reusable experience from interaction records | `interactions_summary`, `effective_resources`, `successful_skills` |
| `processing.strategy_extraction` | Extract usage strategies from resource background | `reason`, `instruction`, `abstract` |
| `processing.tool_chain_analysis` | Identify valuable tool-call chain patterns | `tool_calls` |
| `test.skill_test_generation` | Generate Skill test cases | `skills_info` |

## Safe Customization and Validation

### Change Risk Matrix

| Change type | Risk | Guidance |
| --- | --- | --- |
| Wording, output examples, keep/ignore rules, tone | Low | Start here; change one prompt category at a time |
| Output style, extraction preference, summary granularity | Medium | Revalidate target capability on fixed inputs |
| Variable names, expected output structure, memory field names | High | Breaks callers or downstream parsers unless updated together |
| `directory`, `filename_template`, `merge_op` | Very high | Alters storage paths, file identity, retrieval scope, and merge behavior |

Follow a conservative sequence: copy the built-in file first → adjust wording/examples → modify one category at a time → change structural fields last.

### Two-Level Validation

1. **Verify template pickup**: confirm custom directory config, exact relative path, valid YAML, unchanged caller variable names, and process restart (or cache clear + memory registry rebuild).
2. **Verify capability output**: test before and after with identical inputs, models, and separate resources/sessions. Include one fact to retain, one irrelevant detail to omit, and one easily missed condition; track failures, latency, and token usage (smoother prose does not prove better accuracy):
   - `vision`: re-parse images, tables, or scanned PDFs.
   - `semantic` / `parsing`: re-import files and inspect summaries and structure.
   - `retrieval`: rerun search and check query planning and recalled sources.
   - `compression`: commit a fresh test session and inspect working memory and archive overview (does not establish long-term memory changes).
   - `memory`: inspect persisted memory files, directories, field structure, and updates to existing entries.

### Common Troubleshooting

| Symptom | First thing to check |
| --- | --- |
| Output does not change after edit | Service not restarted, custom directory inactive, relative path mismatch, or SFT planner model selected a dedicated template |
| Missing variable error | Placeholder names drifted from caller contract, or undeclared variable in schema `description` |
| Malformed returned structure | Prompt output format changed while downstream parser still expects the old schema |
| New memory type never appears | `memory.custom_templates_dir` inactive, YAML placed in a subdirectory (non-recursive), or schema failed load validation in logs |
| Retrieval quality regresses | Overly aggressive edits to `retrieval`, `semantic`, or `compression` prompts |

## Related Documentation

- [Server Configuration](../configuration/01-server.md) — `prompts` and `memory` configuration keys
- [Session Management](../concepts/08-session.md) — working-memory compression and memory extraction lifecycle
- [Admin API](../api/08-admin.md) — account-level memory template overrides
