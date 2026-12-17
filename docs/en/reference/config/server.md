---
description: "Complete configuration structure, JSON examples, and field reference for OpenViking Server (ov.conf)."
---

# Server Configuration (`ov.conf`)

OpenViking Server reads its JSON configuration file `ov.conf` at startup. For first-time setup, run `openviking-server init`, then validate environment and model connectivity with `openviking-server doctor`.

```bash
# Lookup order: --config → OPENVIKING_CONFIG_FILE → ~/.openviking/ov.conf → /etc/openviking/ov.conf
export OPENVIKING_CONFIG_FILE=/path/to/ov.conf
openviking-server --config /path/to/ov.conf
```

- **Environment variables**: `${NAME}` expands from the process environment at load time; missing variables abort startup and report only the variable name and key path. `$NAME` and `${NAME:-default}` stay literal.
- **Reload boundary**: `ov.conf` is read only at startup. Single-worker servers support **Save & Restart** in Studio (`POST /api/v1/admin/restart`; switch to raw file mode when `${NAME}`/`%VAR%` literals are present); multi-worker or embedded ASGI deployments restart via your orchestrator.
- **Complete JSON Schema**: [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) (auto-exported from `OpenVikingConfig` and validated in CI). Associate it via `json.schemas` in your editor for autocomplete and validation.

## Configuration Structure

The skeleton below shows common top-level groups (not a runnable config). For first launch, copy the [Minimal Example](#minimal-example) at the bottom and merge individual section snippets into the same `ov.conf`:

```json
{
  "service_name": "openviking-server",
  "embedding": {},
  "vlm": {},
  "query_planner": {},
  "rerank": {},
  "rules": {},
  "retrieval": {},
  "grep": {},
  "glob": {},
  "cache": {},
  "storage": {},
  "server": {},
  "memory": {},
  "expiry": {},
  "queue_workers": {},
  "parsers": {},
  "encryption": {},
  "log": {}
}
```

Omitted optional modules use built-in defaults; unknown keys are ignored with a startup `WARNING`, **except under `gateway`** (where unknown keys fail validation).

## Top-Level Configuration

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `service_name` | string | `"openviking-server"` | Deployment ID isolating coordination state, relational tables, and Redis namespaces (inherited by OTel if unset) |
| `default_account` | string | `"default"` | Default account for service context |
| `default_user` | string | `"default"` | Default user for service context |
| `enable_default_resources` | boolean | `true` | Provision default local Embedding/VectorDB and default account; disable for `api_key` mode without cluster resources |
| `output_language_override` | string | `""` | Force summary and memory output language (`""` = auto-detect) |
| `allow_private_networks` | boolean | `false` | Allow fetching private-network URLs (loopback, link-local, multicast, reserved, and cloud metadata IPs remain blocked) |
| `semantic` | object | Built-in defaults | L0 abstract and L1 overview length limits |
| `git` | object | `local` | Snapshot version backend (`local` or `s3`); see [Snapshots](../../features/snapshots.md) |
| `connector` | object | Disabled | External Connector ingestion service |
| `telemetry` | object | Disabled | OpenTelemetry tracing |
| `oauth` | object | Disabled | MCP OAuth 2.1; see [OAuth](../../operate/security/oauth.md) |
| `gateway` | object | Disabled | Embedded Gateway (strict schema validation); see [Gateway Configuration](./gateway.md) |
| `prompts` | object | Built-in templates | Custom prompt templates directory; see [Prompts](../../features/prompts.md) |
| `ingest` | object | Built-in defaults | Conversation log ingestion; see [Log Ingestion](../../agents/log-ingestion.md) |
| `runtime_config` | object | `{"source": "file"}` | Persistence backend for runtime overrides: `source` (`"file"`/`"memory"`/custom), `module`, `params` (polled every 30 s; idle accounts evicted after 24 h) |

### Runtime Dynamic Configuration Scope

Only the explicitly declared fields below can be modified dynamically via Admin APIs (`PATCH /api/v1/admin/configuration` and account-level endpoints using tri-state semantics: omit = keep, value = set, `null` = clear; never mutates `ov.conf` — see [Admin API](../api/admin.md)):

| Scope | Keys | Lifecycle | Effective Behavior |
|---|---|---|---|
| Cluster | `agent_evolution` | Dynamic | ROOT only; cluster-wide default |
| Account | `feishu`, `agent_evolution` | Dynamic | ROOT or account ADMIN; missing `feishu` falls back to cluster, configured `feishu` falls back on `domain` only |
| Account | `github`, `acl` | Dynamic | ROOT or account ADMIN; no cluster fallback |
| Account | `output_language_override`, `memory.extraction_enabled` | Dynamic | ROOT or account ADMIN; `null` uses cluster default, `""` forces auto-detect |
| Account | `vlm`, `query_planner`, `parser_api.api_key` | Dynamic | ROOT only; planner order: account `query_planner` → account `vlm` → cluster `query_planner` → cluster `vlm` |
| Account | `embedding` | Mixed | ROOT only; credentials/retries/concurrency/circuit breaker update dynamically, model/vector space are create-time only |
| Account | `vectordb` | Create-time | ROOT only on account creation; remote `volcengine`, `vikingdb`, or `http` with pre-created collections |

## Model Configuration

API-backed `embedding`, `vlm`, `query_planner`, and `rerank` share common field names but validate independently. Examples below default to Volcengine Ark and VikingDB — activate models in the [Volcano Ark Model Console](https://console.volcengine.com/ark/region:ark+cn-beijing/model) and create keys in [API Key Management](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey) (see [Cloud Providers](../../operate/deployment/cloud-providers.md) for plan endpoints, default model IDs, and browser sign-in):

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "temperature": 0,
    "max_retries": 3,
    "thinking": false
  },
  "query_planner": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "thinking": false
  },
  "rerank": {
    "provider": "vikingdb",
    "ak": "${VOLCENGINE_AK}",
    "sk": "${VOLCENGINE_SK}",
    "host": "api-vikingdb.vikingdb.cn-beijing.volces.com",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028",
    "threshold": 0.1,
    "max_input_tokens": 0
  }
}
```

| Shared Field / Path | Modules | Purpose |
|---|---|---|
| `provider`, `model`, `api_base`, `api_key` | Embedding, VLM, Query Planner, Rerank | Provider type, model name, endpoint URL, and API key |
| `api_version` | Embedding, VLM, Query Planner | API version (e.g., Azure OpenAI) |
| `extra_headers` | Embedding, VLM, Query Planner, Rerank | Custom HTTP request headers |
| `extra_request_body` | VLM, Query Planner | Extra JSON fields in completion body (e.g., Ollama `{"think": false}`) |
| `extra_body` | `embedding.{dense,sparse,hybrid}` | Extra JSON fields in embedding body (OpenAI / Azure compatible gateways) |
| `timeout` | VLM, Query Planner, Rerank | Per-request HTTP timeout (seconds) |
| `max_retries` | Embedding, VLM, Query Planner | Retries on transient errors (`429`, `5xx`, timeouts, connection errors; default `3`, `0` disables; unsupported on `rerank`) |
| `credentials` | Embedding, VLM, Query Planner | Ordered credential failover array (index `0` highest priority; omitted `model` inherits parent; unsupported on `rerank`) |

**Ordered Credential Failover Example (`credentials`):**

```json
{
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "credentials": [
      { "id": "primary", "api_key": "${ARK_API_KEY_PRIMARY}" },
      { "id": "backup", "api_key": "${ARK_API_KEY_BACKUP}" }
    ]
  }
}
```

### `embedding`

Defaults to embedded local dense embedding (`provider: "local"`, `bge-small-zh-v1.5-f16`, dimension `512`). For dense + sparse hybrid retrieval, configure `hybrid` (or `dense` + `sparse`) and set `storage.vectordb.sparse_weight > 0`:

```json
{
  "embedding": {
    "max_concurrent": 10,
    "max_retries": 3,
    "text_source": "content_only",
    "max_input_tokens": 4096,
    "circuit_breaker": {
      "failure_threshold": 5,
      "reset_timeout": 60,
      "max_reset_timeout": 600
    },
    "hybrid": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024,
      "input": "multimodal",
      "batch_size": 32
    }
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `max_concurrent` | integer (`>= 1`) | `10` | Max concurrent document indexing calls (query embedding is uncapped) |
| `max_retries` | integer (`>= 0`) | `3` | Transient retries (`429` exponential backoff `5s`–`120s`; others `0.5s`–`8s`) |
| `text_source` | `"content_only"` / `"summary_first"` | `"content_only"` | Text source for indexing (`summary_only` deprecated and normalized to `summary_first`) |
| `max_input_tokens` | integer | `4096` | Estimated max input tokens when embedding raw content |
| `circuit_breaker.failure_threshold` | integer | `5` | Consecutive transient failures to trip breaker and re-enqueue work |
| `circuit_breaker.reset_timeout` | float (seconds) | `60` | Base wait before half-open probe |
| `circuit_breaker.max_reset_timeout` | float (seconds) | `600` | Max probe backoff after failed probes |
| `<channel>.provider` | `volcengine`, `vikingdb`, `openai`, `azure`, `gemini`, `ollama`, `jina`, `voyage`, `dashscope`, `minimax`, `cohere`, `litellm`, `local` | `"local"` | Channel is `dense`, `sparse`, or `hybrid` (only `volcengine` and `vikingdb` support `sparse`/`hybrid`) |
| `<channel>.dimension` | integer (`> 0`) | Model default | Vector dimension matching model output and collection (`local` fixed `512`) |
| `<channel>.input` | `"text"` / `"multimodal"` | `"text"` | `"multimodal"` supports text, images, and image-to-image search |
| `<channel>.batch_size` | integer | — | Request batch size |
| `<channel>.encoding_format` | `"float"` / `"base64"` | SDK default | OpenAI / Azure only (set `"float"` if gateway rejects base64) |
| `<channel>.query_param` / `document_param` | string | — | Asymmetric retrieval hints (Gemini, MiniMax) |
| `<channel>.cache_dir` / `model_path` | path | `~/.cache/openviking/models` | `local` GGUF only (requires `pip install "openviking[local-embed]"`) |

<details>
<summary><b>Other Embedding Providers (VikingDB, OpenAI, Azure, Gemini, Ollama, Jina, Voyage, Local)</b></summary>

| `provider` | `api_base` / Auth | Example `model` | `dimension` | Key Extra Fields |
|---|---|---|---|---|
| `vikingdb` | `ak`, `sk`, `region: "cn-beijing"` | `bge_large_zh` | `1024` | Optional `session_token` |
| `openai` | `https://api.openai.com/v1`, `api_key` | `text-embedding-3-small` | `1536` | `encoding_format: "float"`, `extra_body` |
| `azure` | `https://<res>.openai.azure.com`, `api_key` | `<deployment>` | `3072` | `api_version: "2025-01-01-preview"` |
| `gemini` | `api_key` (`google-genai>=1.39.0`) | `gemini-embedding-2` | `3072` | `query_param`, `document_param` |
| `ollama` | `http://127.0.0.1:11434/v1`, `api_key: "ollama"` | `nomic-embed-text` | `768` | — |
| `jina` / `voyage` | `api_key` (Voyage: `https://api.voyageai.com/v1`) | `jina-embeddings-v5-text-small` / `voyage-4-lite` | `1024` | — |
| `local` | Requires `pip install "openviking[local-embed]"` | `bge-small-zh-v1.5-f16` | `512` | `cache_dir`, `model_path` |

Other supported providers (`dashscope`, `minimax`, `cohere`, `litellm`) take `provider`, `api_base`, and credentials; see JSON Schema for provider-specific options.

</details>

### `vlm` and `query_planner`

`vlm` generates L0/L1 summaries, memory extractions, and optional audio/video understanding. `query_planner` uses the same schema for intent analysis, query expansion, and recall digest rewriting, falling back to `vlm` when omitted (also supports OpenViking's local fine-tuned Ollama model `ollama/guoxuter/ov_intent_analysis_sft:v7_q8` with built-in prompt matching).

Volcengine Ark audio/video understanding example:

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "model": "doubao-seed-2-1-lite-260915",
    "timeout": 1200,
    "media": {
      "enabled": true,
      "max_concurrent": 2,
      "video_fps": 1.0
    }
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `volcengine`, `openai`, `openai-codex`, `kimi`, `glm`, `litellm` | — | VLM backend (`openai-codex` uses Responses API via Codex OAuth or explicit OpenAI key) |
| `thinking` | boolean | `false` | Volcengine Ark thinking mode toggle |
| `temperature` | float / `null` | `null` | Sampling temperature (`null` omits field and uses provider default) |
| `reasoning_effort` | string | Unset (`"low"` on GPT-5/o-series) | Reasoning effort for `openai`, `azure`, `kimi`, `glm`, `openai-codex` |
| `forward_api_key` | boolean | Auto | LiteLLM only: explicitly forward `api_key` on native routes like Bedrock Bearer Token |
| `max_concurrent` | integer | `32` | Max concurrent semantic LLM calls |
| `max_retries` | integer (`>= 0`) | `3` | Transient retries (`0` disables) |
| `timeout` | float (seconds) | `600.0` | Per-request timeout |
| `keepalive_expiry` | float (seconds) | SDK default | Idle connection keep-alive for OpenAI-compatible clients (`0` disables reuse) |
| `backup` | object / `null` | `null` | Single-level fallback VLM for retryable failures (no nested `backup`) |
| `failback_timeout_seconds` | float (seconds) | `600` | Time threshold before failing back to primary credential |
| `failback_request_count` | integer | `50` | Request-count threshold before failing back to primary credential |
| `media.enabled` | boolean | `false` | Enable audio/video understanding (Ark supports `MP3`/`WAV`/`AAC`/`M4A` and `MP4`/`AVI`/`MOV`; other formats index by filename) |
| `media.max_concurrent` | integer | `2` | Max concurrent media understanding requests |
| `media.video_fps` | float (`0.2`–`5.0`) | `1.0` | Video frame sampling rate |
| `media.file_processing_timeout` | float (seconds) | `1800` | Max wait for provider-side media processing |
| `media.file_poll_interval` | float (seconds) | `3.0` | Poll interval for media processing |

<details>
<summary><b>Other VLM Providers (OpenAI, Codex, Kimi, GLM, Ollama)</b></summary>

| Scenario | `provider` | `api_base` | Example `model` | Key Fields |
|---|---|---|---|---|
| OpenAI / OpenAI-compatible | `openai` | `https://api.openai.com/v1` | `gpt-5.4` | `api_key`, `reasoning_effort` |
| OpenAI Codex (OAuth / API Key) | `openai-codex` | `https://chatgpt.com/backend-api/codex` or `https://api.openai.com/v1` | `gpt-5.6-terra` / `gpt-5.4` | Omit `api_key` with OAuth; supports `reasoning_effort` |
| Kimi Coding / GLM Coding | `kimi` / `glm` | `https://api.kimi.com/coding` / `https://api.z.ai/api/coding/paas/v4` | `kimi-code` / `glm-5v-turbo` | `api_key` |
| Local Ollama (via LiteLLM) | `litellm` | `http://127.0.0.1:11434` | `ollama/llama3.1` | `api_key: "ollama"`, `extra_request_body: {"think": false}` |

</details>

### `rerank`

No separate toggle; configuring valid provider credentials enables reranking (see [Model Configuration](#model-configuration) for the Volcengine VikingDB snippet; for BytePlus VikingDB set `region: "ap-southeast-1"` and `host: "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com"`).

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `vikingdb`, `openai`, `cohere`, `litellm`, `jev` / `null` | `null` | Auto-detected from credentials when omitted; validates required credentials when set |
| `ak`, `sk`, `region`, `host` | string | `region: "cn-beijing"` | VikingDB credentials and data host |
| `model_name`, `model_version` | string | `doubao-seed-rerank` / `251028` | VikingDB Rerank model name and version |
| `api_key`, `api_base`, `model` | string | — | OpenAI-compatible, Cohere, LiteLLM, and Jev credentials/endpoints |
| `api_url` | URL / `null` | `null` | Jev only: exact request URL used unchanged instead of `api_base` |
| `mode` | `"noul"` / `"choice"` | `"noul"` | Jev mode (`choice` returns relative probabilities; set `threshold: 0`) |
| `candidates_visible` | boolean | `false` | Jev Noul only: share all candidate states when `true` |
| `threshold` | float (`0.0`–`1.0`) | `0.1` | Min rerank score (filters rerank score only, not vector score; per-request `score_threshold` takes precedence) |
| `max_input_tokens` | integer (`0` or `>= 128`) | `0` | Max estimated tokens per query-document pair (`0` disables truncation) |
| `timeout` | float (seconds) | `30.0` | Per-request timeout |
| `log_payloads` | boolean | `false` | Jev only: log safe metadata summaries at `DEBUG` (never logs content) |

### `rules`

Dedicated compiler, archive cleanup, and Jev matcher settings for Compiled Rules (Beta); see [Rules (Beta)](../../features/rules.md):

```json
{
  "rules": {
    "compiler": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "model": "doubao-seed-2-1-lite-260915"
    },
    "compiler_context_window": 0,
    "scenario_irrelevance_threshold": 0.9,
    "archived_retention_days": 30,
    "archived_cleanup_enabled": true,
    "jev_rule_matcher": {
      "provider": "typesafe",
      "api_key": "${JEV_API_KEY}",
      "timeout": 30
    }
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `compiler` | VLM config / `null` | `null` | Dedicated rule compiler (falls back to account VLM; always runs with `thinking=true`) |
| `compiler_context_window` | `0` or integer (`>= 2048`) | `0` | Compiler context window (`0` auto-detects) |
| `scenario_irrelevance_threshold` | number (`0.5`–`1.0`) | `0.9` | Skip Scenario when irrelevance probability reaches threshold |
| `archived_retention_days` | integer (`>= 1`) | `30` | Retention days before physical deletion of archived rules |
| `archived_cleanup_interval_seconds` | integer (`>= 60`) | `2592000` | Periodic cleanup scan interval (seconds) |
| `archived_cleanup_enabled` | boolean | `true` | Enable periodic cleanup of expired archived rules |
| `jev_rule_matcher.provider` | `typesafe`, `vercel`, `openrouter`, `custom` | `"typesafe"` | Jev Noul matcher (passes without calling VLM when omitted or unavailable) |
| `jev_rule_matcher.api_key` | string | Required | Jev provider API key |
| `jev_rule_matcher.api_base` / `model` | URL / string | Provider default | Required for `custom`; defaults per provider otherwise |
| `jev_rule_matcher.timeout` / `log_payloads` | float / bool | `30.0` / `false` | Timeout (seconds) and `DEBUG` safe summary logging |

## Retrieval, Grep, and Glob

```json
{
  "retrieval": {
    "enable_intent": true,
    "apply_rerank_to_context": false,
    "recall_intent_timeout_s": 5.0,
    "recall_rewrite_timeout_s": 30.0
  },
  "grep": {
    "engine": "auto",
    "switch_to_remote_threshold": 10000
  },
  "glob": {
    "engine": "fs",
    "switch_to_remote_threshold": 100
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `retrieval.enable_intent` | boolean | `true` | Run intent analysis and query planning when `search()` includes `session_id` |
| `retrieval.apply_rerank_to_context` | boolean | `false` | Apply `rerank` to `search(mode="context")` candidates before quotas and token budgets |
| `retrieval.recall_intent_timeout_s` | float (seconds) | `5.0` | Intent planning timeout (falls back to raw query on timeout) |
| `retrieval.recall_rewrite_timeout_s` | float (seconds) | `30.0` | Digest rewrite timeout (returns empty `digest` while keeping `rendered`) |
| `grep.engine` | `"auto"` / `"fulltext"` / `"fs"` | `"auto"` | `"auto"` switches to remote full-text filtering above threshold; `"fulltext"` tries remote first; falls back to filesystem on failure |
| `grep.switch_to_remote_threshold` | integer (`>= 0`) | `10000` | Record-count threshold per account/subtree for `"auto"` (`0` skips counting) |
| `glob.engine` | `"fs"` / `"auto"` | `"fs"` | `"auto"` uses remote `path_glob` on backends that support it (such as VikingDB) |
| `glob.switch_to_remote_threshold` | integer (`>= 0`) | `100` | Threshold to switch `glob` to remote index |

> VikingDB full-text grep pre-filters candidate files before exact regex matching on source text; indexed `content` truncates at **1 MB** (source files remain intact). Sessions and delegated scopes always scan the filesystem.

## Storage and Cache

### `storage` Basics and AGFS

```json
{
  "storage": {
    "workspace": "./data",
    "skip_process_lock": false,
    "parse_output": {
      "mode": "agfs",
      "local_root": null
    },
    "agfs": {
      "backend": "local",
      "timeout": 10.0
    },
    "vectordb": {
      "backend": "local"
    }
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `storage.workspace` | path | `"./data"` | Local data root directory |
| `storage.skip_process_lock` | boolean | `false` | Skip embedded local vector `.openviking.lock` (does not enable multi-process writes) |
| `storage.parse_output.mode` | `"agfs"` / `"local"` | `"agfs"` | Intermediate parser artifact storage (`"local"` avoids shared AGFS writes and cleans up after commit) |
| `storage.parse_output.local_root` | path / `null` | System temp dir | Root dir for `parse_output.mode = "local"` |
| `storage.agfs.backend` | `"local"`, `"local_to_nas"`, `"s3"`, `"memory"` | `"local"` | Primary file and metadata backend (`"local_to_nas"` enables parallel grep dir walk on mounted NAS) |
| `storage.agfs.timeout` | float (seconds) | `10.0` | AGFS operation timeout |
| `storage.agfs.backups` | object / `null` | `null` | V2 async multi-write backups; see [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md) |

### Object Storage (Volcengine TOS / S3-Compatible)

```json
{
  "storage": {
    "agfs": {
      "backend": "s3",
      "s3": {
        "bucket": "my-openviking-bucket",
        "region": "cn-beijing",
        "endpoint": "https://tos-s3-cn-beijing.volces.com",
        "access_key": "${TOS_ACCESS_KEY}",
        "secret_key": "${TOS_SECRET_KEY}",
        "prefix": "openviking",
        "use_ssl": true,
        "use_path_style": false,
        "directory_marker_mode": "nonempty",
        "cache_enabled": false
      }
    }
  }
}
```

| `storage.agfs.s3` Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `bucket`, `region` | string | Required | Bucket name and region |
| `endpoint` | URL | — | S3-compatible endpoint (Volcengine TOS example: `https://tos-s3-cn-beijing.volces.com`) |
| `access_key`, `secret_key` | string | — | Access credentials (prefer `${ENV_VAR}` expansion) |
| `prefix` | string | `""` | Object key prefix |
| `use_ssl` | boolean | `true` | Use HTTPS |
| `use_path_style` | boolean | `true` | Set `false` for virtual-host endpoints like Volcengine TOS; keep `true` for MinIO / AWS S3 |
| `directory_marker_mode` | `"empty"` / `"nonempty"` / `"none"` | `"empty"` | Directory marker write style (`"nonempty"` recommended for Volcengine TOS) |
| `normalize_encoding_chars` | string | `"?#%+@"` | Special characters normalized in object paths |
| `auto_detect_content_type` | boolean | `false` | Auto-detect `Content-Type` on upload |
| `disable_batch_delete` | boolean | `false` | Disable S3 batch delete (`DeleteObjects`) for backends that reject it |
| `cache_enabled` | boolean | `true` | Client-side S3 metadata cache (set `false` for multi-process visibility) |

### Coordination, PathLock, and QueueFS (`coordination` / `pathlock` / `queuefs`)

```json
{
  "storage": {
    "agfs": {
      "coordination": {
        "provider": "cache",
        "instance": "default",
        "operation_timeout_ms": 5000
      },
      "pathlock": {
        "provider": "postgres",
        "postgres_dsn_env": "OV_PATHLOCK_PG_DSN",
        "lock_expire_secs": 30.0
      },
      "queuefs": {
        "mode": "shared",
        "backend": "postgres",
        "postgres_dsn_env": "OV_QUEUE_PG_DSN",
        "postgres_lease_seconds": 60
      }
    }
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `agfs.coordination.provider` | `"memory"`, `"sqlite"`, `"cache"` | `"memory"` | Watch leader and version coordination (`"cache"` required multi-node; never place `"sqlite"` on NFS/EFS) |
| `agfs.coordination.instance` / `sqlite_path` / `operation_timeout_ms` | string / path / int | `"default"` / local default / `5000` | Cache instance, SQLite path, and operation timeout |
| `agfs.pathlock.provider` | `"filesystem"`, `"memory"`, `"sqlite"`, `"postgres"`, `"cache"` | `"filesystem"` | Path lock backend (never `"sqlite"` on NFS; `"postgres"` requires PG 13+ UTF8 primary and auto-creates tables) |
| `agfs.pathlock.instance` | string | `"default"` | Redis instance when `provider: "cache"` |
| `agfs.pathlock.sqlite_path` | path | `{workspace}/_system/pathlock/pathlock.db` | Shared local SQLite lock DB path (same-host containers must share the physical file) |
| `agfs.pathlock.postgres_dsn_env` | string | `null` | Required for `"postgres"`: env var holding the DSN (`sslmode=require` for remote DBs) |
| `agfs.pathlock.lock_expire_secs` | float (`>= 1.0`) | `30.0` | Lock lease expiry (seconds); stop all participating processes before switching providers |
| `agfs.queuefs.mode` | `"shared"` / `"worker"` | `"shared"` | Use `"shared"` for multi-instance competing consumers |
| `agfs.queuefs.backend` | `"sqlite"`, `"cache"`, `"postgres"`, `"memory"` | `"sqlite"` | Queue backend (always defaults to `sqlite` regardless of `agfs.backend` or `pathlock`) |
| `agfs.queuefs.db_path` | path | `{workspace}/_system/queue/queue.db` | SQLite queue DB path |
| `agfs.queuefs.busy_timeout_ms` / `recover_stale_sec` | int / int | `5000` / `0` | SQLite busy wait (ms) and stale in-progress recovery threshold (seconds) |
| `agfs.queuefs.postgres_dsn_env` / `postgres_lease_seconds` | string / int (`10`–`86400`) | `null` / `60` | PostgreSQL QueueFS env var and consumer lease; see [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md) |

### Vector Database (`storage.vectordb`)

**Volcengine VikingDB (Recommended for Production):**

```json
{
  "storage": {
    "vectordb": {
      "backend": "volcengine",
      "name": "openviking_context",
      "index_name": "context_index",
      "project": "default",
      "distance_metric": "cosine",
      "sparse_weight": 0.3,
      "volcengine": {
        "region": "cn-beijing",
        "ak": "${VOLCENGINE_AK}",
        "sk": "${VOLCENGINE_SK}"
      }
    }
  }
}
```

> For **BytePlus VikingDB**, keep `backend: "volcengine"` and set both `volcengine.console_host` (`vikingdb.ap-southeast-1.byteplusapi.com`) and `volcengine.data_host` (`api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com`). Pre-created remote collections must declare ACL scalar fields (`acl_mode` string plus indexed `list<string>` `acl_direct_grants` and `acl_inherited_grants`, default `["none"]`).

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `backend` | `volcengine`, `vikingdb`, `local`, `pgvector`, `cuvs`, `http`, `opengauss` | `"local"` | Vector backend; see [Vector Backends](../../operate/storage/vector-backends.md) for `pgvector` and `cuvs` examples |
| `name` | string | `"context"` | Collection name |
| `project` | string | `"default"` | Project name (alias `project_name`) |
| `url` | URL / `null` | `null` | Remote `http` vector service URL |
| `distance_metric` | `"cosine"` / `"l2"` / `"ip"` | `"cosine"` | Distance metric |
| `dimension` | integer | `0` (follows Embedding) | Vector dimension |
| `sparse_weight` | float | `0.0` | Sparse vector weight (`> 0` enables hybrid search) |
| `enable_path_glob` | boolean / `null` | Backend default | Remote `path_glob` toggle (enabled by default on VikingDB) |

### Shared Cache (`cache`)

Top-level `cache.instances` (must include `default`) is shared by CacheFS, QueueFS, PathLock, coordination, multi-write metadata, distributed `expiry`, and `redis_mysql`; connections open only when referenced. See [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md).

```json
{
  "service_name": "production",
  "cache": {
    "instances": {
      "default": {
        "provider": "redis",
        "params": {
          "mode": "sentinel",
          "endpoints": ["redis://sentinel-1:26379", "redis://sentinel-2:26379"],
          "master_name": "mymaster",
          "password_env": "OPENVIKING_REDIS_PASSWORD",
          "pool_size": 32,
          "connect_timeout_ms": 1000,
          "command_timeout_ms": 1000,
          "default_ttl_seconds": 300
        }
      }
    }
  },
  "storage": {
    "agfs": {
      "cachefs": { "backend": "cache", "instance": "default", "shared_redis_ttl_seconds": 0 },
      "queuefs": { "backend": "cache", "instance": "default" },
      "coordination": { "provider": "cache", "instance": "default" },
      "pathlock": { "provider": "cache", "instance": "default", "lock_expire_secs": 30.0 }
    }
  }
}
```

| `cache.instances.<name>` Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `"redis"` / `"dynamic"` | — | `pathlock`, `expiry`, and `redis_mysql` require `"redis"`; `"dynamic"` loads a C ABI `.so` |
| `params.mode` | `"standalone"` / `"cluster"` / `"sentinel"` | `"standalone"` | Redis topology (`db: 0` required for Cluster) |
| `params.endpoints` | string[] | Required | `redis://` or TLS `rediss://` endpoints |
| `params.username` / `password_env` | string | — | Auth username and password env var (preferred over literal `password`) |
| `params.master_name` / `sentinel_username` / `sentinel_password_env` | string | — | Sentinel master group and credentials |
| `params.pool_size` | integer | `32` | Connection pool size |
| `params.connect_timeout_ms` / `command_timeout_ms` | integer (`> 0`) | `10000` / `5000` | Connect and command timeouts (`0` is rejected) |
| `params.default_ttl_seconds` | integer (`>= 0`) | `300` | Default TTL in seconds (must be `0` when used by `expiry`) |
| `params.tls_insecure_skip_verify` | boolean | `false` | Skip TLS cert verification (testing only) |

### Metadata and Task Stores (`meta_store` / Relational Stores)

**Option 1: Unified `storage.meta_store`** (configures Account, Task, Watch, and Compile metadata together; do not mix with individual store blocks; supports `"sqlite"` single-host or `"http"` external service):

```json
{
  "storage": {
    "meta_store": {
      "provider": "sqlite",
      "params": {
        "encryption_key": "${OV_META_ENCRYPTION_KEY}",
        "busy_timeout_ms": 5000
      }
    }
  }
}
```

```json
{
  "storage": {
    "meta_store": {
      "provider": "http",
      "params": {
        "base_url": "https://meta.example.com",
        "token": "${OV_META_TOKEN}",
        "encryption_key": "${OV_META_ENCRYPTION_KEY}",
        "http_timeout_seconds": 30
      }
    }
  }
}
```

> Under `sqlite`, the four DBs live under `storage.workspace` (`_system/accounts.db`, `task_store/tasks.db`, `_system/watch/watch.db`, `compile_store/compile.db`) and do not support `read_only: true`. Under `http`, configure `storage.agfs.coordination` explicitly.

**Option 2: Individual Relational Stores** (`task_store`, `compile_store`, and `watch_store` default to `"file"` and support `sqlite`, `mysql`, `postgres`; multi-instance nodes must share DB and `service_name`):

```json
{
  "storage": {
    "task_store": {
      "provider": "postgres",
      "params": {
        "host": "${OV_PG_HOST}",
        "port": 5432,
        "user": "${OV_PG_USER}",
        "password": "${OV_PG_PASSWORD}",
        "database": "openviking",
        "table": "ov_tasks",
        "maxsize": 10,
        "connect_timeout": 10,
        "sslmode": "require"
      }
    }
  }
}
```

| Store | Init SQL (MySQL / PostgreSQL) | Defaults & Requirements |
|---|---|---|
| `task_store` | `openviking/service/sql/task_store_init.sql` / `task_store_postgres_init.sql` | Table prefix `ov_tasks`; PG supports `sslrootcert`/`sslcert`/`sslkey` |
| `compile_store` | `openviking/service/sql/compile_store_init.sql` / `compile_store_postgres_init.sql` | Table prefix `ov_compile`; SQLite default `<workspace>/compile_store/compile.db` |
| `watch_store` | `openviking/service/sql/001_watch_tasks.sql` / `001_watch_tasks_postgres.sql` (PG 14+) | Table prefix `ov_watch_tasks`; non-`file` backends require 32-byte base64 `credential_encryption_key` |

## HTTP Server, Roles, and Accounts (`server`)

```json
{
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "workers": 2,
    "roles": ["api", "queue_worker", "scheduler"],
    "auth_mode": "api_key",
    "root_api_key": "${OV_ROOT_API_KEY}",
    "public_base_url": "https://ov.your-domain.com",
    "cors_origins": ["*"],
    "temp_upload": {
      "default_mode": "shared",
      "shared_max_size_bytes": 536870912,
      "ttl_seconds": 43200
    }
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `host` | IP / hostname | `"127.0.0.1"` | HTTP bind address |
| `port` | integer | `1933` | HTTP port |
| `workers` | integer (`>= 1`) | `1` | Uvicorn worker processes (all workers load the same `roles`) |
| `roles` | array of `api`, `queue_worker`, `scheduler` | All three | Composable process roles (`--roles` overrides) |
| `auth_mode` | `"dev"`, `"api_key"`, `"trusted"`, `"oidc"`, `"ldap"` / `null` | `null` | Auth mode (infers `api_key` if `root_api_key` is set, else `dev`); see [Authentication](../../operate/security/authentication.md) |
| `root_api_key` | string / `null` | `null` | Root API key |
| `executor_threads` | integer (`>= 0`) | `64` | Per-worker asyncio thread pool cap (`0` uses Python default) |
| `timeout_keep_alive` | integer (seconds) | `5` | Idle HTTP keep-alive timeout (set above upstream LB idle timeout) |
| `cors_origins` | string[] | `["*"]` | Allowed CORS origins |
| `profile_enabled` | boolean | `false` | Allow `profile=1` profiling parameter |
| `with_bot` | boolean | `false` | Enable managed VikingBot API proxy |
| `bot_api_url` | URL | `"http://localhost:18790"` | VikingBot OpenAPI endpoint |
| `public_base_url` | URL / `null` | `null` | Public MCP upload/download base URL (`OPENVIKING_PUBLIC_BASE_URL` takes precedence) |
| `upload_signed_ttl_seconds` | integer (seconds) | `600` | Signed upload/download token TTL |
| `temp_upload.default_mode` | `"local"` / `"shared"` | `"local"` | Temp upload mode (`"shared"` required for multi-replica) |
| `temp_upload.shared_max_size_bytes` | integer | `536870912` (512 MiB) | Shared temp upload size cap |
| `temp_upload.ttl_seconds` | integer (`>= 0`) | `43200` (12 h) | Temp upload retention (`0` disables cleanup) |
| `enable_task_history_cleanup` | boolean | `true` | Clean expired task history every 5 min (set `false` on read replicas, keep `true` on at least one writer) |
| `gc_freeze_on_startup` | boolean | `true` | Run `gc.freeze()` after startup initialization |
| `agent_evolution.enabled` | boolean | `false` | Cluster default for case / trajectory / experience extraction |

### Composable Roles and Lifecycle (`server.roles`)

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

| Role | Responsibilities & Mounted Surfaces |
|---|---|
| `api` | Business HTTP / MCP APIs, Studio, OAuth, embedded Gateway, and `--with-bot` |
| `queue_worker` | QueueFS consumption and distributed expiry callbacks |
| `scheduler` | Watch, Compile, Session idle, archived-rule cleanup scans, and expiry publishing |

- Every node exposes `/health`, `/ready`, and authenticated `/api/v1/system/{status,wait,consistency}` (`/metrics` when enabled).
- OAuth and embedded Gateway require **all three roles in one process**; split VikingBot Skill Compile requires `compile_api.base_url` on both nodes.
- Lifecycle: startup initializes storage and accounts → recovers tasks → activates roles; `SIGINT`/`SIGTERM` stops producers → drains consumers and writes → closes dependencies.

### Account Store (`server.account_store`)

```json
{
  "service_name": "production",
  "server": {
    "account_store": {
      "provider": "postgres",
      "bootstrap_default_account": true,
      "params": {
        "host": "${OV_PG_HOST}",
        "port": 5432,
        "user": "${OV_PG_USER}",
        "password": "${OV_PG_PASSWORD}",
        "database": "openviking",
        "maxsize": 10,
        "connect_timeout": 10,
        "sslmode": "require",
        "credential_storage": "hash",
        "credential_lookup_key": "${OV_CREDENTIAL_KEY}"
      }
    }
  }
}
```

| Provider | Dependencies & Init SQL | Key Parameters |
|---|---|---|
| `file` (default) | AGFS JSON + in-memory index | `read_only: true` (pair with `server.api_key_watch_enabled: true` on read replicas) |
| `postgres` | `openviking[postgres]`; `openviking/server/account_stores/sql/postgres/init.sql` + `changes/0002_user_frozen_files.sql` | Requires top-level `service_name`; supports `maxsize`, `connect_timeout`, `sslmode`/`sslrootcert`/`sslcert`/`sslkey`, `credential_storage` (`"hash"`/`"encrypted"`), `credential_lookup_key`/`credential_encryption_key` |
| `mysql` | `openviking[mysql]`; `openviking/server/account_stores/sql/init.sql` + `changes/` | Same `service_name` and credential parameters |
| `redis_mysql` | `mysql` + top-level Redis `cache` | `params.mysql` + `params.cache.instance` (prefix `ov:account-cache`) |
| `sqlite` | `openviking[sqlite]` | Single-host local DB, default `<storage.workspace>/_system/accounts.db`, `busy_timeout_ms: 5000` |

### User Defaults and Auto-Commit Policy (`server.user_config_defaults`)

Deployment-wide defaults support `add_targets`, `memory_policy`, `privacy`, and `auto_commit_policy` (per-user settings take precedence):

```json
{
  "server": {
    "user_config_defaults": {
      "add_targets": {
        "resource_uri": "viking://resources",
        "skill_uri": "viking://agent/skills"
      },
      "privacy": {
        "mode": "off",
        "restore": true
      },
      "auto_commit_policy": {
        "pending_token_threshold": 150000,
        "message_count_threshold": 100,
        "idle_timeout_seconds": 86400,
        "keep_recent_count": 0,
        "min_commit_interval_seconds": 0
      }
    }
  }
}
```

| `auto_commit_policy` Field | Default | Range | Purpose |
|---|---|---|---|
| `pending_token_threshold` | `150000` | `0`–`1000000` | Auto-commit when pending tokens strictly exceed threshold |
| `message_count_threshold` | `100` | `0`–`1000` | Auto-commit when pending live messages strictly exceed threshold |
| `idle_timeout_seconds` | `86400` | `0` (off) or `300`–`604800` | Idle timeout auto-commit (archives all messages and ignores `keep_recent_count`) |
| `keep_recent_count` | `0` | `0`–`500` | Recent live messages kept unarchived after threshold commit |
| `min_commit_interval_seconds` | `0` | `0`–`604800` | Minimum interval between auto-commits (throttling) |

### Tool Output Externalization (`server.tool_output_externalization`)

Stores oversized session tool outputs under `tool-results/` while keeping a preview stub and `tool_output_ref` inline:

```json
{
  "server": {
    "tool_output_externalization": {
      "enabled": true,
      "threshold_chars": 20000,
      "preview_chars": 2000,
      "assistant_turn_inline_budget_chars": 100000,
      "assistant_turn_preview_budget_chars": 10000,
      "min_preview_chars": 1000,
      "aggregate_selection_strategy": "largest_first",
      "failure_mode": "preserve_raw"
    }
  }
}
```

| Field | Default | Purpose |
|---|---|---|
| `enabled` | `true` | Enable tool output externalization |
| `threshold_chars` | `20000` | Externalize single outputs exceeding this character count |
| `preview_chars` | `2000` | Target preview character length per output |
| `assistant_turn_inline_budget_chars` | `100000` | Total inline character budget per assistant turn |
| `assistant_turn_preview_budget_chars` | `10000` | Shared preview character budget across outputs in a turn |
| `min_preview_chars` | `1000` | Lower bound per individual preview |
| `aggregate_selection_strategy` | `"largest_first"` | Externalize largest outputs first when trimming turn size |
| `failure_mode` | `"preserve_raw"` | On storage failure: `"preserve_raw"`, `"reject"`, or `"preview_only"` |

### Usage Audit and Usage Reporter (`usage_audit` / `usage_reporter`)

```json
{
  "server": {
    "observability": {
      "usage_audit": {
        "enabled": true,
        "backend": "postgres",
        "postgres": {
          "host": "${OV_PG_HOST}",
          "port": 5432,
          "user": "${OV_PG_USER}",
          "password": "${OV_PG_PASSWORD}",
          "database": "openviking",
          "schema": "openviking_usage_audit",
          "maxsize": 10,
          "connect_timeout": 10,
          "lock_timeout_ms": 1000,
          "sslmode": "require"
        }
      }
    },
    "usage_reporter": {
      "enabled": true,
      "extractors": ["memory_usage"],
      "sinks": [
        {
          "type": "file_log",
          "config": {
            "path": "/var/log/openviking_usage/usage.log",
            "resource_id_env": "OV_RESOURCE_ID",
            "rotation_interval_hours": 1,
            "backup_count": 168
          }
        }
      ]
    }
  }
}
```

- `usage_audit` defaults to `backend: "sqlite"`; switching to `"postgres"` requires `openviking[postgres]` and applying `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql` (`002_usage_audit_deletion_fence.sql` for v1 upgrades).
- `usage_reporter` also supports `type: "custom"` (`class_path` implementing `async def write(self, *, events)`); downstream consumers deduplicate on `(tenant_id, object_id)`.

## Memory and Distributed Expiry (`memory` / `expiry`)

```json
{
  "memory": {
    "custom_templates_dir": "",
    "experimental_memory_switch": false,
    "eager_prefetch": true,
    "prefetch_search_topn": 5,
    "extraction_enabled": true,
    "session_skill_extraction_enabled": false,
    "link_enabled": false,
    "session_auto_commit": {
      "enabled": true,
      "idle_backend": "redis",
      "check_interval_seconds": 600.0,
      "scan_rate_limit_files_per_second": 2.0
    }
  },
  "expiry": {
    "service_name": "production",
    "cache": { "instance": "default" },
    "publisher_separate_process": true,
    "shard_count": 128,
    "session_consumer_concurrency": 8,
    "request_budget_seconds": 5.0,
    "max_inflight_requests": 128
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `memory.custom_templates_dir` | path | `""` | Custom memory templates directory (matching `memory_type` overrides built-ins) |
| `memory.experimental_memory_switch` | boolean | `false` | Enable experimental memory templates |
| `memory.eager_prefetch` / `prefetch_search_topn` | bool / int (`>= 1`) | `true` / `5` | Prefetch existing memories before extraction and top-N limit |
| `memory.extraction_enabled` | boolean | `true` | Extract long-term memories on session commit |
| `memory.session_skill_extraction_enabled` | boolean | `false` | Extract reusable Skills on session commit |
| `memory.link_enabled` | boolean | `false` | Read/write memory link metadata (not traversed at retrieval time) |
| `memory.session_auto_commit.enabled` | boolean | `false` | Master auto-commit switch (per-session thresholds in `auto_commit_policy`) |
| `memory.session_auto_commit.idle_backend` | `"local"` / `"redis"` | `"local"` | `"redis"` requires top-level `expiry` pointing to a Redis cache instance with `default_ttl_seconds: 0` |
| `memory.session_auto_commit.check_interval_seconds` | float (`> 0`) | `600.0` | Minimum interval between local idle scans (seconds) |
| `memory.session_auto_commit.scan_rate_limit_files_per_second` | float (`> 0`) | `2.0` | Max `.meta.json` reads per second |
| `expiry.service_name` / `cache.instance` | string / string | `""` / Required | Stable deployment namespace and Redis cache instance |
| `expiry.publisher_separate_process` | boolean | `true` | Run expiry publisher in a dedicated subprocess under `scheduler` (`false` = in-process) |
| `expiry.shard_count` | integer (`1`–`512`) | `128` | Logical shards (must match across all cluster nodes) |
| `expiry.session_consumer_concurrency` | integer | `8` | Expiry callback concurrency per `queue_worker` |
| `expiry.request_budget_seconds` / `max_inflight_requests` | float / int | `5.0` / `128` | Per-operation storage budget and max in-flight requests |

## Queue Workers, Parsers, and External Services

### `queue_workers` and `parsers`

```json
{
  "queue_workers": {
    "add_resource": { "max_concurrent": 4 },
    "external_parse": { "max_concurrent": 4 },
    "reindex": { "max_concurrent": 4 },
    "session_commit": { "max_concurrent": 4 },
    "external_task": { "max_concurrent": 10 }
  },
  "parsers": {
    "download_temp_dir": null,
    "pdf": {
      "strategy": "auto",
      "mineru_endpoint": "https://mineru.net/api/v4",
      "mineru_token": "${MINERU_TOKEN}",
      "mineru_timeout": 300.0,
      "mineru_bodys": { "backend": "hybrid-auto-engine", "lang_list": ["ch"] }
    },
    "code": {
      "github_domains": ["github.com", "github.example.com"],
      "gitlab_domains": ["gitlab.com"],
      "azure_devops_domains": ["dev.azure.com"],
      "code_hosting_domains": ["github.com", "gitlab.com", "gitee.com"],
      "max_token_limit": 50000
    },
    "directory": {
      "preserve_structure": true,
      "max_files": null,
      "max_depth": 10,
      "max_concurrent": 4
    },
    "feishu": {
      "app_id": "${FEISHU_APP_ID}",
      "app_secret": "${FEISHU_APP_SECRET}",
      "domain": "https://open.feishu.cn",
      "max_rows_per_sheet": 1000,
      "max_records_per_table": 1000,
      "download_images": true
    },
    "anydoc": { "enabled": true }
  }
}
```

| Parser / Field | Purpose & Key Notes |
|---|---|
| `download_temp_dir` | Temp dir for downloads, `ov_git_*`, and `ov_zip_*` (defaults to system temp dir) |
| `pdf` | `strategy`: `"auto"` (MinerU then local fallback), `"local"`, or `"mineru"`; `mineru_bodys` forwards extra MinerU request fields |
| `code` | Private code-host allowlists (`github_domains`, `gitlab_domains`, `azure_devops_domains`, `code_hosting_domains`; also accepted at top-level `code`). In air-gapped or GitHub-restricted networks, set `TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL` to the bundled proxy manifest or self-hosted mirror |
| `directory` | `max_concurrent` (`4`) is shared across the event loop; `max_files`/`max_depth` apply when Understanding directory routing is enabled |
| `feishu` | Feishu / Lark document & spreadsheet import (`domain`: `https://open.feishu.cn` or `https://open.larksuite.com`) |
| `anydoc` | Office & EPUB parsing (`enabled: false` rejects them); other built-in parsers: `image`, `audio`, `video`, `markdown`, `html`, `text`, `webfeed` |

### External Parser API, Remote Compile, and Bot Compile

```json
{
  "parser_api": {
    "enable": true,
    "host": "https://parser.example.com",
    "api_key": "${PARSER_API_KEY}",
    "extensions": ["pdf", "docx", "pptx"],
    "enable_feishu_url": false,
    "enable_resumable_upload": false,
    "upload_simple_max_bytes": 536870912,
    "upload_part_size_bytes": 8388608,
    "http_timeout_seconds": 10.0,
    "response_timeout_seconds": 1800,
    "poll_interval_ms": 3000
  },
  "compile_api": {
    "base_url": "https://compile.example.com",
    "gateway_token": "${COMPILE_GATEWAY_TOKEN}",
    "http_timeout_seconds": 10,
    "poll_interval_ms": 30000
  },
  "bot": {
    "compile": {
      "worker_concurrency": 3,
      "map_concurrency": 3,
      "shuffle_concurrency": 3,
      "reduce_concurrency": 3,
      "shuffle_batch_size": 4
    }
  }
}
```

- In multi-tenant deployments, configure `settings.parser_api.api_key` per account (auth failures do not fall back to cluster key); setting `OV_RESOURCE_ID` attaches `X-OpenViking-Resource-Id`.
- Under `bot.compile`, omitted `map`/`shuffle`/`reduce_concurrency` inherit `worker_concurrency`; total concurrency remains bounded by `vlm.max_concurrent`.

## Encryption and Logging (`encryption` / `log`)

### `encryption`

At-rest encryption protects newly written files with per-tenant keys without auto-encrypting existing plaintext (full setup, Local/Vault snippets, and migration: [Encryption & Public Access](../../operate/security/encryption-and-proxy.md)):

```json
{
  "encryption": {
    "enabled": true,
    "provider": "volcengine_kms",
    "volcengine_kms": {
      "key_id": "d926aa0d-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
      "region": "cn-beijing",
      "access_key": "${VOLCENGINE_AK}",
      "secret_key": "${VOLCENGINE_SK}",
      "key_file": "~/.openviking/openviking-volcengine-root-key.enc"
    },
    "api_key_hashing": {
      "enabled": true
    }
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `enabled` | boolean | `false` | Enable file-level AES-GCM encryption at rest |
| `provider` | `"volcengine_kms"`, `"local"`, `"vault"` | `"local"` | Root key provider (Volcengine KMS recommended for production) |
| `volcengine_kms.{key_id, region, access_key, secret_key, key_file}` | string | `region: "cn-beijing"` | Volcengine KMS key and local wrapped root-key cache path |
| `local.{key_file, root_key}` | path / 64-hex string | `~/.openviking/master.key` | Local root key file or inline 32-byte hex key (mutually exclusive) |
| `vault.{address, token, mount_point, kv_mount_point, kv_version, root_key_name, encrypted_root_key_key}` | string / int | `transit` / `secret` / `1` | HashiCorp Vault Transit + KV parameters |
| `api_key_hashing.enabled` | boolean | `false` | File account store only: Argon2id one-way API key hashing (independent of file encryption) |

### `log`

Controls Python, Rust, and C++ logging uniformly (UTC milliseconds, single-line JSON-escaped; native changes require restart):

```json
{
  "log": {
    "level": "INFO",
    "output": "file",
    "rotation": true,
    "rotation_days": 3,
    "rotation_interval": "midnight"
  }
}
```

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `level` | `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL` | `"INFO"` | Case-insensitive (`WARN`/`FATAL` accepted; Rust maps `CRITICAL` to `ERROR`) |
| `format` | Public format string | Exact value below | Unified log header (custom formats fail validation; legacy built-in format auto-normalizes) |
| `output` | `"stdout"`, `"stderr"`, `"file"`, or path | `"stdout"` | `"file"` writes to `{storage.workspace}/log/openviking.log` |
| `rotation` | boolean | `true` | Python log rotation notifying Rust to reopen (C++ file sink does not rotate) |
| `rotation_days` | integer | `3` | Rotated log files retained |
| `rotation_interval` | `"midnight"`, `"H"`, `"D"`, `"W0"`–`"W6"` | `"midnight"` | Rotation interval |

Exact public `format` value:

```text
%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s
```

## Minimal Example

Before launching, activate models in the [Volcano Ark Model Console](https://console.volcengine.com/ark/region:ark+cn-beijing/model) and create a key in [API Key Management](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey) (or run `openviking-server init`):

```json
{
  "service_name": "openviking-server",
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "thinking": false
  },
  "storage": {
    "workspace": "./data"
  },
  "server": {
    "host": "127.0.0.1",
    "port": 1933
  }
}
```

## Common Troubleshooting

| Symptom | What to Check |
|---|---|
| `Invalid API key` | Verify `api_key`, `api_base` (pay-as-you-go vs plan endpoint), account permissions, and exported `${NAME}` env vars |
| `Vector dimension mismatch` | Match `embedding.*.dimension`, `storage.vectordb.dimension`, model output, and existing collection schema |
| `VLM request timeout` | Check network reachability, raise `vlm.timeout`, or reduce `vlm.max_concurrent` |
| `Rate limit exceeded` (`429`) | Lower `embedding.max_concurrent` / `vlm.max_concurrent` or request higher quota |
| PostgreSQL PathLock error | Verify native `ragfs/postgres` binding, exported `postgres_dsn_env`, UTF8 encoding, and consistent `service_name` |

## Related Documentation

- [Client Configuration (`ovcli.conf`)](./client.md) · [Gateway Configuration](./gateway.md)
- [`openviking-server` CLI Reference](../cli/openviking-server.md) · [Cloud Providers](../../operate/deployment/cloud-providers.md)
- [Vector Backends](../../operate/storage/vector-backends.md) · [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md)
