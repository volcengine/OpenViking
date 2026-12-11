---
description: Complete field reference, provider snippets, storage backends, roles, and lifecycle rules for OpenViking server configuration (ov.conf).
---

# Server Configuration (`ov.conf`)

OpenViking server reads JSON configuration from `ov.conf` at startup. For initial setup, run `openviking-server init`, then verify with `openviking-server doctor`.

## File Location and Loading

`openviking-server` resolves `ov.conf` in this order:

1. `--config /path/to/ov.conf`
2. `OPENVIKING_CONFIG_FILE` environment variable
3. `~/.openviking/ov.conf`
4. `/etc/openviking/ov.conf`

```bash
export OPENVIKING_CONFIG_FILE=/path/to/ov.conf
openviking-server --config /path/to/ov.conf
```

### Environment Variable Substitution

`${NAME}` tokens in `ov.conf` are substituted from process environment variables when the file is loaded. If any referenced variable is unset, startup fails with an error listing the variable names and config keys (never values). Bare `$NAME` without braces and `${NAME:-default}` syntax are left unchanged.

### Reload Boundary and Studio Restart

The server reads `ov.conf` at startup and does not watch the file for changes. Editing `embedding`, `vlm`, `query_planner`, `rerank`, `retrieval`, `storage`, `parsers`, `log`, or `server` settings requires a server restart; in-flight queue jobs are not migrated.

When running a single-worker `openviking-server`, Studio's **Server configuration** page supports **Save and restart** via ROOT-only `GET /api/v1/admin/configuration?source=file` and `POST /api/v1/admin/restart` (with `{"revision":"<saved file revision>"}`). The server validates the file and revision, returns HTTP `202`, drains active requests, stops its managed VikingBot if enabled, and replaces itself with the original interpreter, arguments, environment, and working directory. Multi-worker and embedded ASGI deployments report restart as unsupported and must be restarted through the deployment platform.

Configurations containing `${NAME}` references, Windows `%VAR%` references, or `$` / `%` literals (including `\u0024` and `\u0025`) are read-only in Studio's form editor; edit them in Studio's file mode instead.

### Configuration Scope and Runtime Updates

OpenViking separates startup configuration from runtime overrides:

- **Startup configuration (`ov.conf`)**: process baseline and runtime config source selection. Never modified by runtime Admin API calls.
- **Runtime settings**: persisted independently at Cluster and Account scope via the runtime configuration source and updated through `GET/PATCH /api/v1/admin/configuration` and `GET/PATCH /api/v1/admin/accounts/{account_id}/configuration`.

| Scope | Configuration | Lifecycle | Effective Behavior |
|---|---|---|---|
| Cluster | `agent_evolution` | Dynamic | ROOT can update via Admin API; serves as cluster default. |
| Account | `feishu`, `agent_evolution` | Dynamic | ROOT or Account ADMIN can update. Unset Account `feishu` uses Cluster; configured `feishu` inherits only `domain` from Cluster. |
| Account | `github`, `acl` | Dynamic | ROOT or Account ADMIN can update; no Cluster fallback. |
| Account | `output_language_override`, `memory.extraction_enabled` | Dynamic | ROOT or Account ADMIN can update. Unset/`null` uses Cluster default; explicit `""` for language enables auto-detection. |
| Account | `vlm`, `query_planner` | Dynamic | ROOT-only. Requires `model` and non-empty `credentials`; `timeout` is optional. Query Planner resolution order: Account `query_planner` → Account `vlm` → Cluster `query_planner` → Cluster `vlm`. |
| Account | `parser_api.api_key` | Dynamic | ROOT-only. Nonblank key used for external parsing under that Account; never falls back to Cluster key on auth failure. |
| Account | `embedding` | Mixed | ROOT-only. Credentials, retries, concurrency, failback, and circuit breaker are dynamic; model identity, vector-space fields, `text_source`, and `max_input_tokens` are create-only. |
| Account | `vectordb` | Create-only | ROOT-only. Must be set at Account creation; remote backends `http`, `volcengine`, and `vikingdb` only. Collections and indexes must be pre-provisioned externally. |

PATCH requests wrap updates in `{"settings": {...}}` with three-state semantics: omitted fields are unchanged, concrete values set/replace, and `null` clears the override from that scope. Objects merge recursively; arrays replace wholesale. See [Admin and ACL API](../api/admin-and-acl.md) for endpoint contracts.

## Minimal Example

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

Merge snippets from sections below into the same `ov.conf` file rather than replacing the file with a fragment. Unknown fields in `ov.conf` and persisted Account settings are ignored for upgrade compatibility (with a startup warning listing every ignored field), **except inside `gateway`**, where unknown keys fail validation.

## Top-Level Settings

| Setting | Type / Values | Default | Purpose |
|---|---|---|---|
| `service_name` | string | `"openviking-server"` | Deployment identifier isolating coordination, relational stores, and Redis namespaces; OTel inherits this when unset |
| `default_account` | string | `"default"` | Default account for the service context |
| `default_user` | string | `"default"` | Default user for the service context |
| `enable_default_resources` | boolean | `true` | Supply omitted local Embedding/VectorDB and preset default Account directories. When `false`, `api_key` mode can start without Cluster resources (`dev` and `trusted` still require valid Cluster VLM, Embedding, and VectorDB) |
| `output_language_override` | string | `""` | Force summary/memory output language; empty string enables auto-detection |
| `allow_private_networks` | boolean | `false` | Allow fetching private-network URLs (loopback, link-local, multicast, reserved, and cloud metadata addresses remain blocked) |
| `embedding` | object | built-in `local` dense model | Dense, sparse, and hybrid embedding (`local` / `bge-small-zh-v1.5-f16` by default) |
| `vlm` | object | empty | Content understanding, summaries, memory extraction, and optional media understanding |
| `query_planner` | object / `null` | `null` | Dedicated model for retrieval intent analysis and recall digest rewriting; falls back to `vlm` |
| `rerank` | object | disabled | Retrieval result reranking |
| `rules` | object | empty | Optional dedicated models and retention controls for compiled Rules |
| `retrieval` | object | built-in defaults | Intent analysis, context reranking, and recall timeouts |
| `grep` | object | built-in defaults | Text pattern search engine selection |
| `glob` | object | built-in defaults | Path glob matching engine selection |
| `cache` | object | disabled | Named `CacheRuntime` instances shared by cache-backed modules |
| `storage` | object | local | Workspace, AGFS/RAGFS, VectorDB, and Task/Watch/Compile stores |
| `queue_workers` | object | built-in defaults | QueueFS consumer worker concurrency |
| `server` | object | local dev | HTTP server, authentication, roles, account store, uploads, and observability |
| `memory` | object | built-in defaults | Memory/skill extraction, links, and automatic session commit |
| `expiry` | object | disabled | Distributed Redis expiry scheduling |
| `parsers` | object | built-in defaults | PDF, code, media, Office/EPUB, directory, Feishu, and webfeed parsing |
| `semantic` | object | built-in defaults | Abstract (L0) and overview (L1) generation limits |
| `parser_api` | object | disabled | External Understanding file parser API |
| `compile_api` | object | disabled | External Compile task API |
| `connector` | object | disabled | External Connector ingestion service |
| `bot` | object | built-in defaults | Built-in VikingBot settings, including `bot.compile` concurrency |
| `encryption` | object | disabled | File-level AES encryption and Argon2id API key hashing |
| `git` | object | local | Snapshot version backend (`local` or `s3`) |
| `log` | object | stdout `INFO` | Unified Python, Rust, and C++ logging |
| `telemetry` | object | disabled | OpenTelemetry tracing |
| `oauth` | object | disabled | MCP OAuth 2.1; see [OAuth](../../operate/security/oauth.md) |
| `gateway` | object | disabled | Embedded OpenViking Gateway; unknown keys fail validation. See [Gateway Configuration](./gateway.md) |
| `prompts` | object | built-in templates | Custom prompt template directory; see [Prompts](../../guides/features/prompts.md) |
| `ingest` | object | built-in defaults | Conversation log ingestion; see [Log Ingestion](../../guides/agents/log-ingestion.md) |
| `runtime_config` | object | `{"source":"file"}` | Persistence backend for runtime Cluster/Account settings |

Deprecated compatibility fields (`auto_generate_l0`, `auto_generate_l1`, `default_search_mode`, `default_search_limit`) are accepted on load with no runtime effect.

## Model Configuration

API-based `embedding`, `vlm`, `query_planner`, and `rerank` sections share common field names, but each module enforces its own schema.

| Field / Path | Applies To | Purpose |
|---|---|---|
| `provider`, `model`, `api_base`, `api_key` | Embedding, VLM, Query Planner, Rerank | Model service, endpoint, and credential |
| `api_version` | Embedding, VLM, Query Planner | API version (e.g. Azure OpenAI) |
| `extra_headers` | Embedding, VLM, Query Planner, Rerank | Additional HTTP headers |
| `extra_request_body` | VLM, Query Planner | Additional completion JSON body fields |
| `extra_body` | `embedding.dense` / `sparse` / `hybrid` | Additional embedding JSON body fields (OpenAI / Azure) |
| `timeout` | VLM, Query Planner, Rerank | Per-request HTTP timeout in seconds |
| `max_retries` | `embedding`, `vlm`, `query_planner` | Transient error retry count (`429`, `5xx`, timeouts, connection errors; exponential backoff `0.5s`–`8s`; `0` disables). Rerank has no `max_retries` |

### Ordered Failover Credentials

`vlm`, `query_planner`, and each `embedding.{dense,sparse,hybrid}` section accept an ordered `credentials` array (index `0` is highest priority). Omitting `model` in an entry inherits the parent `model`. Embedding entries must remain compatible with the parent vector dimension and input mode. Rerank does not support `credentials`.

```json
{
  "vlm": {
    "model": "gpt-5.4",
    "credentials": [
      { "id": "primary", "provider": "openai", "api_key": "${PRIMARY_API_KEY}" },
      { "id": "backup", "provider": "openai", "api_key": "${BACKUP_API_KEY}" }
    ]
  },
  "embedding": {
    "dense": {
      "model": "text-embedding-3-small",
      "dimension": 1536,
      "credentials": [
        { "id": "primary", "provider": "openai", "api_key": "${PRIMARY_API_KEY}" },
        { "id": "backup", "provider": "openai", "api_key": "${BACKUP_API_KEY}" }
      ]
    }
  }
}
```

### `embedding`

Controls dense, sparse, and hybrid vectorization.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `max_concurrent` | integer (`>= 1`) | `10` | Max concurrent document embedding requests (retrieval query embeddings bypass this limit) |
| `max_retries` | integer (`>= 0`) | `3` | Retry count for transient provider errors |
| `text_source` | `"content_only"`, `"summary_first"` | `"content_only"` | Source text for vectorizing text files (`summary_only` is a deprecated alias normalized to `summary_first`) |
| `max_input_tokens` | integer | `4096` | Max estimated raw text tokens sent when `content_only` or fallback content is used |
| `circuit_breaker.failure_threshold` | integer | `5` | Consecutive transient failures to open breaker and re-enqueue tasks |
| `circuit_breaker.reset_timeout` | float (seconds) | `60` | Base half-open probe interval |
| `circuit_breaker.max_reset_timeout` | float (seconds) | `600` | Maximum exponential backoff interval on failed probes |
| `dense` / `sparse` / `hybrid` | object | `dense` with `local` | Channel configuration (see fields below) |

**Channel fields (`embedding.dense` / `sparse` / `hybrid`):**

| Field | Type / Values | Purpose |
|---|---|---|
| `provider` | `volcengine`, `openai`, `azure`, `vikingdb`, `jina`, `ollama`, `gemini`, `voyage`, `dashscope`, `minimax`, `cohere`, `litellm`, `local` | Embedding service. Only `volcengine` and `vikingdb` implement `sparse` / `hybrid`; all others are dense-only |
| `model` | string | Model name or Azure deployment name |
| `api_key`, `api_base`, `api_version` | string | Endpoint and credentials (`ak`, `sk`, `region`, optional `session_token` for `vikingdb`) |
| `dimension` | integer (`> 0`) | Output vector dimension (maps to `output_dimension` on Voyage; fixed `512` on built-in `local`). Must match existing vector collections |
| `input` | `"text"` / `"multimodal"` | Input mode; `"multimodal"` enables text, image, and image-to-image search |
| `batch_size` | integer | Batch size per embedding call |
| `encoding_format` | `"float"` / `"base64"` | OpenAI / Azure only; set `"float"` for gateways that cannot decode base64 embeddings |
| `extra_body` | object | OpenAI / Azure only; merged into request body (e.g. OpenRouter routing) |
| `extra_headers` | object | Additional HTTP headers (e.g. `GroupId` for MiniMax) |
| `query_param`, `document_param` | string | Asymmetric retrieval parameters (e.g. MiniMax `query`/`db`, Gemini task types) |
| `enable_fusion`, `res_level`, `max_video_frames` | bool / int / int | DashScope multimodal controls (defaults: `false`, `2`, `16`) |
| `cache_dir`, `model_path` | path | `local` GGUF provider only; defaults to `~/.cache/openviking/models` (`pip install "openviking[local-embed]"`) |

Changing `model` or `dimension` can make existing vector collections incompatible and require reindexing. Hybrid search requires a supported `sparse`/`hybrid` provider plus `storage.vectordb.sparse_weight > 0` (there is no automatic BM25 sparse fallback).

<details>
<summary><b>Embedding provider examples (Volcengine, OpenAI, Azure, DashScope, Gemini, Ollama, Jina, Voyage, Hybrid)</b></summary>

**Volcengine Ark / BytePlus ModelArk (endpoints and model IDs vary by billing tier):**

| Access mode | `api_base` | Default Embedding model | Default VLM model |
|---|---|---|---|
| Volcengine Pay-as-you-go | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-embedding-vision-251215` | `doubao-seed-2-1-lite-260915` |
| Volcengine Agent Plan | `https://ark.cn-beijing.volces.com/api/plan/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| Volcengine Coding Plan | `https://ark.cn-beijing.volces.com/api/coding/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| BytePlus ModelArk Pay-as-you-go | `https://ark.ap-southeast.bytepluses.com/api/v3` | `skylark-embedding-vision-251215` | `seed-2-0-lite-260428` |
| BytePlus Coding Plan | `https://ark.ap-southeast.bytepluses.com/api/coding/v3` | `skylark-embedding-vision` | `dola-seed-2.0-lite` |

> Subscription plans must use their dedicated plan endpoint and undated model names; calling `/api/v3` bills as pay-as-you-go instead of drawing from plan quota.

```json
{
  "embedding": {
    "dense": {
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

```json
{
  "embedding": {
    "hybrid": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024
    }
  }
}
```

**OpenAI / OpenAI-compatible (e.g. OpenRouter):**

```json
{
  "embedding": {
    "dense": {
      "provider": "openai",
      "api_base": "https://api.openai.com/v1",
      "api_key": "${OPENAI_API_KEY}",
      "model": "text-embedding-3-small",
      "dimension": 1536,
      "encoding_format": "float"
    }
  }
}
```

**Azure OpenAI:**

```json
{
  "embedding": {
    "dense": {
      "provider": "azure",
      "api_base": "https://your-resource.openai.azure.com",
      "api_version": "2025-01-01-preview",
      "api_key": "${AZURE_OPENAI_API_KEY}",
      "model": "your-embedding-deployment",
      "dimension": 3072,
      "encoding_format": "float"
    }
  }
}
```

**DashScope (Alibaba Cloud Model Studio):** Set `api_base` to your workspace root domain only (e.g. `https://<workspace-id>.cn-beijing.maas.aliyuncs.com`; regions include `cn-beijing`, `ap-southeast-1`, `us-east-1`, `ap-northeast-1`; legacy shared hosts `https://dashscope.aliyuncs.com` and `https://dashscope-intl.aliyuncs.com` remain supported). OpenViking appends `/compatible-mode/v1` or the multimodal endpoint automatically based on `input`.

```json
{
  "embedding": {
    "dense": {
      "provider": "dashscope",
      "api_base": "https://your-workspace-id.cn-beijing.maas.aliyuncs.com",
      "api_key": "${DASHSCOPE_API_KEY}",
      "model": "text-embedding-v4",
      "dimension": 1024,
      "input": "text"
    }
  }
}
```

**Gemini (requires `google-genai>=1.39.0` or `openviking[gemini-async]`):**

```json
{
  "embedding": {
    "dense": {
      "provider": "gemini",
      "api_key": "${GOOGLE_API_KEY}",
      "model": "gemini-embedding-2",
      "dimension": 3072,
      "query_param": "RETRIEVAL_QUERY",
      "document_param": "RETRIEVAL_DOCUMENT"
    }
  }
}
```

**Ollama (local OpenAI-compatible endpoint):**

```json
{
  "embedding": {
    "dense": {
      "provider": "ollama",
      "api_base": "http://127.0.0.1:11434/v1",
      "api_key": "ollama",
      "model": "nomic-embed-text",
      "dimension": 768
    }
  }
}
```

**Jina / Voyage / VikingDB:**

```json
{
  "embedding": {
    "dense": {
      "provider": "jina",
      "api_key": "${JINA_API_KEY}",
      "model": "jina-embeddings-v5-text-small",
      "dimension": 1024
    }
  }
}
```

```json
{
  "embedding": {
    "dense": {
      "provider": "voyage",
      "api_base": "https://api.voyageai.com/v1",
      "api_key": "${VOYAGE_API_KEY}",
      "model": "voyage-4-lite",
      "dimension": 1024
    }
  }
}
```

```json
{
  "embedding": {
    "dense": {
      "provider": "vikingdb",
      "model": "bge_large_zh",
      "ak": "${VOLC_AK}",
      "sk": "${VOLC_SK}",
      "region": "cn-beijing",
      "dimension": 1024
    }
  }
}
```

</details>

### `vlm`

Vision Language Model used for L0/L1 summaries, memory extraction, and optional audio/video understanding.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `volcengine`, `openai`, `openai-codex`, `kimi`, `glm`, `litellm` | — | VLM backend (`openai-codex` uses Responses API via Codex OAuth or explicit OpenAI API key + `api_base`) |
| `model` | string | — | Model name or endpoint ID |
| `api_key` | string | — | API key; optional for `openai-codex` with OAuth and `litellm` routes using IAM/ADC credentials |
| `api_base` | URL | provider default | Endpoint URL; for `openai-codex` with standard OpenAI API key, set `https://api.openai.com/v1` |
| `forward_api_key` | boolean | auto | LiteLLM only; set `true` to intentionally forward `api_key` on native routes like Bedrock bearer auth |
| `temperature` | float / `null` | `null` | Sampling temperature; `null` omits the field so provider defaults apply |
| `thinking` | boolean | `false` | Enable thinking mode for Volcengine models |
| `reasoning_effort` | string | unset (`"low"` on GPT-5/o-series) | Reasoning effort for `openai`, `azure`, `kimi`, `glm`, and `openai-codex` |
| `max_concurrent` | integer | `32` | Max concurrent semantic LLM calls |
| `max_retries` | integer | `3` | Retry count for transient errors (`0` disables) |
| `timeout` | float (`> 0`, seconds) | `600.0` | Per-request HTTP timeout |
| `keepalive_expiry` | float (`>= 0`, seconds) | SDK default | Idle connection lifetime for OpenAI-compatible clients (`0` disables reuse) |
| `extra_headers` | object | `{}` | Custom HTTP headers (e.g. OpenRouter `HTTP-Referer`, OpenCode Go `x-opencode-session`) |
| `extra_request_body` | object | `{}` | Extra JSON body fields (e.g. Ollama `{"think": false}`); Anthropic LiteLLM routes reject control/call-owned keys |
| `credentials` | array | `[]` | Ordered failover credential entries (overrides `provider`, `model`, `api_key`, `api_base`, `api_version`, `extra_headers`, `extra_request_body`, `reasoning_effort`, `keepalive_expiry`) |
| `failback_timeout_seconds` | float | `600` | Seconds before attempting failback to higher-priority credential |
| `failback_request_count` | integer | `50` | Successful requests on fallback credential before attempting failback |
| `backup` | object | `null` | Single-level backup VLM config for retryable failover (no nested `backup`) |
| `media.enabled` | boolean | `false` | Enable audio/video understanding using this VLM (reuses credentials, retries, and token accounting) |
| `media.max_concurrent` | integer | `2` | Max concurrent audio/video calls |
| `media.file_processing_timeout` | float (seconds) | `1800` | Max provider-side preprocessing wait |
| `media.file_poll_interval` | float (seconds) | `3` | Preprocessing poll interval |
| `media.video_fps` | float (`0.2`–`5.0`) | `1.0` | Video frame sampling rate sent to Ark |

Audio/video understanding on Volcengine Ark currently supports `MP3`, `WAV`, `AAC`, `M4A` (audio) and `MP4`, `AVI`, `MOV` (video); other parsed media formats (`OGG`, `FLAC`, `OPUS`, `AC3`, `MKV`, `WEBM`, `FLV`, `WMV`, `TS`) are stored and indexed by filename without transcoding. Files uploaded to Ark Files API use Ark's default retention policy and are deleted best-effort after processing (`store: false` by default).

<details>
<summary><b>VLM provider examples (Volcengine, DashScope, OpenAI, Codex OAuth / API key, Kimi, GLM, Ollama)</b></summary>

**Alibaba Cloud DashScope (OpenAI-compatible endpoint; use your workspace domain or legacy `https://dashscope.aliyuncs.com/compatible-mode/v1`):**

```json
{
  "vlm": {
    "provider": "openai",
    "api_base": "https://your-workspace-id.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    "api_key": "${DASHSCOPE_API_KEY}",
    "model": "qwen3.5-plus"
  }
}
```

**OpenAI Codex (OAuth — authenticate with `openviking-server init`):**

```json
{
  "vlm": {
    "provider": "openai-codex",
    "model": "gpt-5.6-terra",
    "api_base": "https://chatgpt.com/backend-api/codex",
    "reasoning_effort": "xhigh"
  }
}
```

**OpenAI Responses API with API key:**

```json
{
  "vlm": {
    "provider": "openai-codex",
    "api_key": "${OPENAI_API_KEY}",
    "api_base": "https://api.openai.com/v1",
    "model": "gpt-5.4",
    "reasoning_effort": "medium"
  }
}
```

**Kimi Coding subscription:**

```json
{
  "vlm": {
    "provider": "kimi",
    "model": "kimi-code",
    "api_key": "${KIMI_API_KEY}",
    "api_base": "https://api.kimi.com/coding"
  }
}
```

**GLM Coding Plan (use vision-capable models such as `glm-4.6v` or `glm-5v-turbo` for image understanding):**

```json
{
  "vlm": {
    "provider": "glm",
    "model": "glm-4.6v",
    "api_key": "${ZAI_API_KEY}",
    "api_base": "https://api.z.ai/api/coding/paas/v4"
  }
}
```

**Ollama via LiteLLM:**

```json
{
  "vlm": {
    "provider": "litellm",
    "api_key": "ollama",
    "model": "ollama/llama3.1",
    "api_base": "http://127.0.0.1:11434",
    "extra_request_body": {
      "think": false
    }
  }
}
```

**Volcengine with media understanding enabled (use the matching plan `api_base` and model ID for subscription plans):**

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_key": "${ARK_API_KEY}",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "timeout": 1200,
    "max_retries": 3,
    "media": {
      "enabled": true,
      "max_concurrent": 2,
      "file_processing_timeout": 1800,
      "file_poll_interval": 3,
      "video_fps": 1.0
    }
  }
}
```

</details>

### `query_planner`

Optional lightweight model for `search()` intent analysis, query expansion, and optional recall-digest rewriting. Uses the same schema as `vlm` (including `credentials` and default `temperature: null`). Falls back to `vlm` when omitted or empty; `auto` recall rewriting requires a configured Cluster `query_planner` or an Account `query_planner`/`vlm` override.

For local planning with Ollama (`ollama pull guoxuter/ov_intent_analysis_sft:v7_q8`, or `v4_q8`), OpenViking automatically selects the matching bundled prompt without `prompts.templates_dir` overrides:

```json
{
  "query_planner": {
    "provider": "litellm",
    "model": "ollama/guoxuter/ov_intent_analysis_sft:v7_q8",
    "api_base": "http://127.0.0.1:11434",
    "temperature": 0.0,
    "timeout": 60,
    "extra_request_body": {
      "think": false
    }
  }
}
```

### `rerank`

Reranks retrieval candidates. Rerank has no `enabled` flag; it activates when the chosen provider has valid credentials.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `vikingdb`, `cohere`, `openai`, `litellm`, `jev` / `null` | `null` | Rerank service; auto-detected from credentials if omitted. Explicit provider validates required credentials on load (`ak`+`sk` for `vikingdb`; `api_key` for `cohere`/`jev`; `api_key`+`api_base` for `openai`; `model` for `litellm`) |
| `ak`, `sk`, `host`, `model_name`, `model_version` | string | `doubao-seed-rerank` | VikingDB Rerank credentials and model fields |
| `api_key`, `api_base`, `model`, `extra_headers` | string / object | — | Credentials and endpoint for `openai`, `cohere`, `litellm`, or `jev` (`jev` appends `/v1/systemone` to `api_base` when absent) |
| `api_url` | string / `null` | `null` | Jev only: complete request URL used unchanged, taking precedence over `api_base` (e.g. `https://openrouter.ai/api/alpha/decisions`) |
| `mode` | `"noul"`, `"choice"`, `null` | `"noul"` | Jev mode: `noul` scores each candidate independently; `choice` returns relative probabilities (set `threshold: 0`) |
| `candidates_visible` | boolean | `false` | Jev Noul only: `false` isolates each candidate; `true` shares candidates in state |
| `threshold` | float (`0.0`–`1.0`) | `0.1` | Minimum rerank score kept; filters only rerank scores (never vector scores); request `score_threshold` overrides it |
| `max_input_tokens` | integer (`0` or `>= 128`) | `0` | Max estimated tokens per query-document pair (`0` disables truncation) |
| `timeout` | float (seconds) | `30.0` | Per-request HTTP timeout |
| `log_payloads` | boolean | `false` | Jev only: log safe metadata summaries when `log.level=DEBUG` (omits query/document/response text) |

(Example uses Alibaba Cloud DashScope workspace-scoped rerank endpoint; legacy `https://dashscope.aliyuncs.com/compatible-api/v1/reranks` remains supported.)

```json
{
  "rerank": {
    "provider": "openai",
    "api_key": "${RERANK_API_KEY}",
    "api_base": "https://your-workspace-id.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks",
    "model": "qwen3-rerank",
    "timeout": 120,
    "max_input_tokens": 2048,
    "threshold": 0.1
  }
}
```

### `rules`

Optional models and retention lifecycle settings for compiled Rules (Beta). See [Rules](../../guides/features/rules.md).

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `jev_rule_matcher` | object / `null` | `null` | Jev System One Noul matcher for Scenario filtering and Rule applicability (independent of `rerank`) |
| `compiler` | VLM config / `null` | `null` | Dedicated Rule compiler; falls back to account VLM. Always runs with `thinking=true` (requires a thinking-capable model) |
| `compiler_context_window` | `0` or integer `>= 2048` | `0` | Context window override (`0` auto-detects) |
| `scenario_irrelevance_threshold` | number (`0.5`–`1.0`) | `0.9` | Skip Scenario only at or above this irrelevance probability |
| `archived_retention_days` | integer (`>= 1`) | `30` | Days before archived Rules are permanently deleted |
| `archived_cleanup_interval_seconds` | integer (`>= 60`) | `2592000` | Cleanup scan interval for archived Rules |
| `archived_cleanup_enabled` | boolean | `true` | Enable periodic archived-Rule cleanup |

**`rules.jev_rule_matcher` fields and provider defaults:**

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `typesafe`, `vercel`, `openrouter`, `custom` | `"typesafe"` | Selects default URL (`https://api.typesafe.ai/v1/systemone`, `https://ai-gateway.vercel.sh/typesafe/v1/systemone`, `https://openrouter.ai/api/v1/systemone`) and model (`jev-latest` / `typesafe-ai/jev`) |
| `api_key` | string | required | Provider API key |
| `api_base` | URL / `null` | provider default | Complete POST URL used verbatim (never appends suffixes); required for `custom` |
| `model` | string / `null` | provider default | Model name or endpoint ID; required for `custom` |
| `timeout` | number (seconds) | `30` | HTTP timeout |
| `extra_headers` | object / `null` | `null` | Extra HTTP headers (can override provider defaults) |
| `log_payloads` | boolean | `false` | Log safe request/response summaries at `DEBUG` without rule or task text |

When `jev_rule_matcher` is unconfigured, unavailable, or fails, Scenario and Rule judgments pass candidates without calling a VLM (`decision=pass` / `judge=pass`, score `1.0`). Rule status is `active`, `paused`, or `archived` (`PAUSE` suspends retrieval without expiry; `ARCHIVE` requires explicit deletion intent and starts retention). Empty `applies_when` means applicable everywhere unless `exception` holds. The former `rule_matcher` setting is removed.

## Retrieval, Grep, and Glob

### `retrieval`

| Field | Type | Default | Purpose |
|---|---|---|---|
| `enable_intent` | boolean | `true` | Run intent analysis and query planning when `search()` receives `session_id` |
| `apply_rerank_to_context` | boolean | `false` | Rerank `search(mode="context")` candidates once before quotas and token budget apply (requires usable `rerank`; image queries keep vector scores) |
| `recall_intent_timeout_s` | float (seconds) | `5.0` | Timeout for session intent analysis and context query expansion (falls back to original query) |
| `recall_rewrite_timeout_s` | float (seconds) | `30.0` | Timeout for recall digest rewrite (returns empty `digest` and intact `rendered` on timeout) |

### `grep`

Server-side only; cannot be overridden per request.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `engine` | `"auto"`, `"fulltext"`, `"fs"` | `"auto"` | `"fs"` uses filesystem search. `"auto"` uses available full-text recall when the scoped record count reaches `switch_to_remote_threshold`. `"fulltext"` tries available full-text recall without checking the record count. Both `"auto"` and `"fulltext"` fall back to filesystem search when full-text capability is unavailable or recall fails |
| `switch_to_remote_threshold` | integer (`>= 0`) | `10000` | Record-count threshold for `"auto"`, scoped to the current account and search URI subtree (without restricting records to L2). Counts at or above the threshold select available full-text recall; `0` skips counting; ignored in `"fs"` and `"fulltext"` |

To try full-text recall even for small search scopes:

```json
{
  "grep": {
    "engine": "fulltext"
  }
}
```

Session searches, projected content, and delegated data-access scopes still use filesystem search. Full-text recall only selects candidate files; grep still matches the original file content with the regex.

Custom `CollectionAdapter` implementations can opt in with `supports_fulltext_grep = True`. Set `USE_CONTENT_FIELD = True` when the adapter should store `content` on writes (content storage and full-text read capability are independent). The optional `fulltext_available()` hook returns `True` or `False` for serving readiness (default `None` uses existing collection metadata checks and cache). `fulltext_candidate_limit` bounds candidate recall for the account-bound adapter (default `100000`), setting `candidate_limit_reached` in the grep result when reached. `prepare_content_for_write()` prepares content at the vector-store write boundary while grep continues matching the original file.

For VikingDB / Volcengine FullText grep, OpenViking stores a `content` text field truncated to **1 MB** at the final adapter boundary (source files remain intact). SQL backends (`opengauss`, `pgvector`) also store `content`; `pgvector` grep uses filesystem fallback. `local`, `cuvs`, and `http` do not write `content`.

### `glob`

Server-side only; cannot be overridden per request.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `engine` | `"fs"` / `"auto"` | `"fs"` | `"auto"` uses remote `path_glob` when `storage.vectordb.enable_path_glob` (or backend default) permits and count reaches threshold; falls back to filesystem scan |
| `switch_to_remote_threshold` | integer (`>= 0`) | `100` | Record count threshold for switching to remote `path_glob` (`0` always uses remote) |

## Cache and Storage

### `cache`

Top-level `cache` defines named `CacheRuntime` instances shared by CacheFS, QueueFS (`backend="cache"`), PathLock (`provider="cache"`), AGFS coordination (`provider="cache"`), multi-write metadata (`backups.provider="cache"`), distributed `expiry`, and `redis_mysql` account store. No connection is opened unless at least one consumer selects an instance.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `instances` | object | required when used | Named runtime providers; must include `default` |
| `instances.<name>.provider` | `"redis"` / `"dynamic"` | required | Provider type (`pathlock`, `expiry`, and `redis_mysql` require `"redis"`) |
| `instances.<name>.params` | object | `{}` | Redis settings: `mode` (`standalone`, `cluster`, `sentinel`), `endpoints` (`redis://` or `rediss://`), `username`, `password_env` (preferred over `password`), `db` (`0` for Cluster), `master_name`, `sentinel_username`, `sentinel_password_env`, `pool_size`, `connect_timeout_ms`, `command_timeout_ms`, `default_ttl_seconds`, `tls_insecure_skip_verify` |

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
          "connect_timeout_ms": 1000,
          "command_timeout_ms": 1000
        }
      }
    }
  },
  "storage": {
    "agfs": {
      "cachefs": { "backend": "cache", "instance": "default" },
      "queuefs": { "backend": "cache", "instance": "default" },
      "coordination": { "provider": "cache", "instance": "default" },
      "pathlock": { "provider": "cache", "instance": "default", "lock_expire_secs": 30.0 }
    }
  }
}
```

### `storage` Root Settings

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `workspace` | path | `"./data"` | Local workspace directory |
| `skip_process_lock` | boolean | `false` | Skip `.openviking.lock` on embedded vector backends (`local`, `cuvs`); does not make embedded backends multi-process safe |
| `parse_output.mode` | `"agfs"` / `"local"` | `"agfs"` | Storage backend for intermediate parser artifacts |
| `parse_output.local_root` | path / `null` | system temp dir | Root directory for local parser artifacts (cleaned after commit) |
| `agfs` | object | local RAGFS | File storage, cache, path lock, queue, coordination, and multi-write backups |
| `vectordb` | object | local | Vector database backend |
| `task_store` | object | `{"provider":"file"}` | Durable Task/Work store (`file`, `sqlite`, `mysql`, `postgres`) |
| `compile_store` | object | `{"provider":"file"}` | Compile configs and run history (`file`, `sqlite`, `mysql`, `postgres`) |
| `watch_store` | object | `{"provider":"file"}` | Watch metadata and run occupancy (`file`, `sqlite`, `mysql`, `postgres`) |

### `storage.agfs` (RAGFS)

AGFS runs through the in-process Rust binding (`RAGFSBindingClient`); legacy AGFS HTTP client settings are removed.

| Sub-section / Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `backend` | `"local"`, `"local_to_nas"`, `"s3"`, `"memory"` | `"local"` | Primary file and metadata backend; `"local_to_nas"` mounts the same local directory as `"local"` and enables a parallel directory walk for grep (intended for locally-mounted NAS volumes where per-file I/O latency dominates) |
| `timeout` | float (seconds) | `10.0` | Operation timeout |
| `cachefs.backend` | `"local"` / `"cache"` | `"local"` | Enable CacheFS wrapper; see [Storage and Cache](../../operate/storage/storage-and-cache.md) |
| `cachefs.instance` | string | `"default"` | Named `cache.instances` runtime |
| `cachefs.shared_redis_ttl_seconds` | integer | `0` | TTL override when sharing Redis with QueueFS, PathLock, or Expiry (`0` keeps provider default) |
| `coordination.provider` | `"memory"`, `"sqlite"`, `"cache"` | `"memory"` | Watch leadership and semantic revision tracking (`sqlite` requires local `sqlite_path`, never EFS/NFS; `cache` uses `operation_timeout_ms`, default `5000`). Replaces deprecated `watch_leader_provider` |
| `pathlock.provider` | `"filesystem"`, `"memory"`, `"sqlite"`, `"postgres"`, `"cache"` | `"filesystem"` | Path lock authority (see details below) |
| `pathlock.instance` | string | `"default"` | Redis `cache.instances` entry when `provider="cache"` |
| `pathlock.sqlite_path` | absolute path / `null` | `{workspace}/_system/pathlock/pathlock.db` | Local-disk SQLite lock DB (same host only; never EFS/NFS/SMB) |
| `pathlock.postgres_dsn_env` | env var name / `null` | `null` | Required for `postgres`; env var containing PostgreSQL URL or key/value DSN |
| `pathlock.lock_expire_secs` | float (`>= 1.0`) | `30.0` | Stale lock lease expiry (`lock_timeout_secs` is deprecated and ignored) |
| `queuefs.mode` | `"shared"` / `"worker"` | `"shared"` | `/queue` global namespace vs `/queue/worker-<index\|pid>` |
| `queuefs.backend` | `"memory"`, `"sqlite"`, `"sqlite3"`, `"cache"`, `"postgres"` | `"sqlite"` | QueueFS storage backend (defaults to `sqlite` even when `agfs.backend` is `local`, `local_to_nas`, `s3`, or `memory`; changing PathLock alone does not switch QueueFS off SQLite) |
| `queuefs.instance` | string | `"default"` | Redis `cache.instances` entry for `backend="cache"` |
| `queuefs.db_path` | path / `null` | `{workspace}/_system/queue/queue.db` | SQLite queue DB path (overrides legacy `storage.agfs.queue_db_path`) |
| `queuefs.recover_stale_sec` | integer | `0` | SQLite only: recover stale `processing` messages older than N seconds on startup (`0` recovers all) |
| `queuefs.busy_timeout_ms` | integer | `5000` | SQLite busy timeout in milliseconds |
| `queuefs.postgres_dsn_env` | env var name / `null` | `null` | Required for `backend="postgres"`; see [Storage and Cache](../../operate/storage/storage-and-cache.md) |
| `queuefs.postgres_lease_seconds` | integer (`10`–`86400`) | `60` | PostgreSQL QueueFS consumer lease duration |
| `backups` | object / `null` | `null` | Asynchronous V2 multi-write backups (`initial_partitions` default `16`, `checkpoint_interval_secs` default `86400` min `60`, `reconcile_existing_data` default `false`, `provider` `"filesystem"` or `"cache"`, `items[]` with `name`, `backend`, `params`, optional `encryption`) |

**PathLock operational notes:**

- **SQLite (`provider: "sqlite"`)**: uses WAL with `synchronous=FULL`, 100 ms busy wait (up to 3 attempts with 1 ms / 4 ms backoff), and atomic expired-conflict cleanup (plus up to 256 opportunistic global cleanups). All participants must share the same actual local file and `service_name`; never place on EFS/NFS/SMB.
- **PostgreSQL (`provider: "postgres"`)**: requires PostgreSQL 13+ with UTF8 encoding and a writable primary (no read replicas, no extensions required). Use `sslmode=require` remotely. First startup creates `public.ov_pathlock_tokens`, `public.path_prefix_2048(text)`, and indexes (requires DB `CONNECT` and `public` `USAGE`/`CREATE`; runtime role needs `SELECT`/`INSERT`/`UPDATE`/`DELETE` + `EXECUTE`). Pre-provision helper if migrating separately:
  ```sql
  CREATE FUNCTION public.path_prefix_2048(text) RETURNS bytea
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS 'SELECT pg_catalog.substring(pg_catalog.convert_to($1, ''UTF8''), 1, 2048)';
  ```
- **Switching providers or upgrading holder leases**: stop all participating processes (including queue workers) before switching PathLock providers or rolling out holder-lease native binding upgrades. Never mix lock providers or versions against the same files.
- **Deprecated `storage.transaction`**: replaced by `storage.agfs.pathlock`. `lock_expire` maps automatically if unset; `lock_timeout` and `redo_recovery_enabled` are ignored with a warning.

**`storage.agfs.s3` fields (when `agfs.backend = "s3"`):**

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `bucket`, `region`, `access_key`, `secret_key` | string | `null` | Bucket and credentials |
| `endpoint` | URL or hostname | `null` | Custom S3 endpoint (bare hostnames get `https://` or `http://` from `use_ssl`) |
| `prefix` | string | `""` | Optional object key prefix |
| `use_ssl` | boolean | `true` | Enable HTTPS |
| `use_path_style` | boolean | `true` | `true` for MinIO/SeaweedFS; `false` for VirtualHostStyle (e.g. TOS) |
| `directory_marker_mode` | `"empty"`, `"nonempty"`, `"none"` | `"empty"` | Zero-byte marker (`empty`), non-empty marker for TOS (`nonempty`), or prefix-only (`none`) |
| `normalize_encoding_chars` | string | `"?#%+@" ` | Characters escaped as `!HH` hex bytes (`""` disables; Unicode stays unchanged) |
| `auto_detect_content_type` | boolean | `false` | Set S3 `Content-Type` from filename extension |
| `cache_enabled` | boolean | `true` | Native S3 stat/dir cache; set `false` for immediate cross-process visibility |

### `storage.vectordb`

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `backend` | `local`, `cuvs`, `http`, `volcengine`, `vikingdb`, `opengauss`, `pgvector` | `"local"` | Vector database backend; see [Vector Backends](../../operate/storage/vector-backends.md) |
| `name` | string | `"context"` | Collection name |
| `url` | URL / `null` | `null` | Remote endpoint for `http` backend |
| `project_name` | string | `"default"` | Project name (alias `project`) |
| `distance_metric` | `"cosine"`, `"l2"`, `"ip"` | `"cosine"` | Similarity metric |
| `dimension` | integer | follows Embedding (`0`) | Vector dimension |
| `sparse_weight` | float | `0.0` | Sparse score weight for hybrid index (`> 0` activates sparse signals) |
| `enable_path_glob` | boolean / `null` | backend default | Enable remote `path_glob` (`null` enables on `vikingdb`/`volcengine`, disables on other built-in backends) |
| `volcengine` / `vikingdb` / `cuvs` / `pgvector` | object | — | Backend-specific connection and index parameters |

The `volcengine` backend supports two managed VikingDB services using the same backend type and configuration fields: **Volcengine VikingDB** (Mainland China service) and **BytePlus VikingDB** (Global service — set `console_host` and `data_host` to the BytePlus hosts, such as `vikingdb.ap-southeast-1.byteplusapi.com` and `api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com`; see [Vector Backends](../../operate/storage/vector-backends.md) for full BytePlus configuration including embeddings).

For remote collections (such as Volcengine VikingDB), pre-provision ACL scalar fields (`acl_mode` string, `acl_direct_grants` and `acl_inherited_grants` as scalar-indexed `list<string>` defaulting to `["none"]`) before startup; local backends add and index them automatically.

### Relational Stores (`task_store`, `compile_store`, `watch_store`)

All three default to `{"provider": "file"}` (single-process) and support `sqlite`, `mysql` (`openviking[mysql]`), and `postgres` (`openviking[postgres]`). All shared instances must use the same database, table prefix, and top-level `service_name`. Switching providers never migrates existing rows automatically.

| Store | Supported Providers | Provisioning SQL (MySQL / PostgreSQL) | Required / Notable `params` |
|---|---|---|---|
| `task_store` | `file`, `sqlite`, `mysql`, `postgres` | `openviking/service/sql/task_store_init.sql` + `changes/` (MySQL); `task_store_postgres_init.sql` (PG) | `host`, `port` (`3306`/`5432`), `user`, `password`, `database`, `table` prefix (default `ov_tasks`, max 38 chars MySQL / 37 chars PG), PG `maxsize`/`connect_timeout`/`sslmode`/`sslrootcert`/`sslcert`/`sslkey` |
| `compile_store` | `file`, `sqlite`, `mysql`, `postgres` | `openviking/service/sql/compile_store_init.sql` (MySQL); `compile_store_postgres_init.sql` (PG) | Same connection params; `table` prefix default `ov_compile` (max 51 chars MySQL / 47 chars PG); SQLite `path` default `<workspace>/compile_store/compile.db` |
| `watch_store` | `file`, `sqlite`, `mysql`, `postgres` | `openviking/service/sql/001_watch_tasks.sql` (MySQL); `001_watch_tasks_postgres.sql` (PG 14+) | Requires `credential_encryption_key` (base64-encoded 32-byte key, identical across all nodes) for `sqlite`/`mysql`/`postgres`; `table` default `ov_watch_tasks`; SQLite `path` default `{workspace}/_system/watch/watch.db`, `busy_timeout_ms` default `5000` |

> **Task Tracker persistence:** Async task state (`add_resource`, `add_skill`, `session_commit`, `admin_reindex`) is stored in AGFS under `/local/{account_id}/_system/tasks/{user_id}/{task_id}.json`. Legacy `storage.task_tracker` fields are ignored with a warning.

## HTTP Server, Roles, and Lifecycle (`server`)

### `server` Core Settings

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `host` | IP / hostname | `"127.0.0.1"` | Listen address |
| `port` | integer | `1933` | Listen port |
| `workers` | integer (`>= 1`) | `1` | Uvicorn worker processes (all workers run the same `roles`) |
| `roles` | array of `api`, `queue_worker`, `scheduler` | `["api", "queue_worker", "scheduler"]` | Composable process responsibilities; overridden by `--roles` |
| `executor_threads` | integer (`>= 0`) | `64` | Max asyncio default executor threads per worker (`0` uses Python default) |
| `timeout_keep_alive` | integer (seconds) | `5` | Idle HTTP keep-alive timeout; set higher than upstream proxy/LB idle timeout |
| `auth_mode` | `"dev"`, `"api_key"`, `"trusted"`, `"oidc"`, `"ldap"` / `null` | `null` | Auth mode (`null` infers `api_key` if `root_api_key` is non-empty, else `dev`). See [Authentication](../../operate/security/authentication.md) |
| `root_api_key` | string / `null` | `null` | Root credential; required for `api_key` and `trusted` modes (empty string is invalid) |
| `cors_origins` | string[] | `["*"]` | Allowed CORS origins |
| `profile_enabled` | boolean | `false` | Allow request-scoped `profile=1` cProfile output |
| `with_bot` | boolean | `false` | Enable managed VikingBot gateway and proxy |
| `bot_api_url` | URL | `"http://localhost:18790"` | VikingBot OpenAPI target URL |
| `public_base_url` | URL / `null` | `null` | Public base URL for MCP upload/download instructions (`OPENVIKING_PUBLIC_BASE_URL` takes precedence) |
| `upload_signed_ttl_seconds` | integer (seconds) | `600` | Lifetime of one-shot signed MCP upload/download tokens |
| `enable_task_history_cleanup` | boolean | `true` | Delete expired Task and Compile history every 5 minutes; set `false` on read replicas (keep enabled on at least one writer) |
| `gc_freeze_on_startup` | boolean | `true` | Run `gc.freeze()` after initialization before serving requests; unfreezes on lifespan exit |
| `temp_upload.default_mode` | `"local"` / `"shared"` | `"local"` | Default temporary upload storage backend |
| `temp_upload.shared_max_size_bytes` | integer (bytes) | `536870912` (512 MiB) | Max upload size in `shared` mode |
| `temp_upload.ttl_seconds` | integer (seconds) | `43200` (12 h) | Retention for local and shared temp uploads (`0` disables cleanup) |
| `agent_evolution.enabled` | boolean | `false` | Cluster startup default for extracting cases, trajectories, and experiences |
| `user_config_defaults` | object | see below | Deployment defaults for `add_targets.{resource_uri, skill_uri}`, `memory_policy`, `auto_commit_policy`, and `privacy` (`mode: "off"`, `restore: true`) |

### Server Roles and Lifecycle

`server.roles` accepts any non-empty subset of `api`, `queue_worker`, and `scheduler` (all three enabled by default). Override on the command line with `--roles`:

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

| Role | Responsibilities |
|---|---|
| `api` | Business HTTP and MCP endpoints; Studio, OAuth, and embedded Gateway when configured |
| `queue_worker` | QueueFS consumers and distributed expiry callbacks |
| `scheduler` | Watch, Compile, Session idle, and archived-Rule cleanup scans; distributed expiry publishing |

- **Universal routes**: Every node registers `/health`, `/ready`, and authenticated `/api/v1/system/status`, `/api/v1/system/wait`, `/api/v1/system/consistency` (plus `/metrics` when enabled). Other business routes, MCP, and `--with-bot` require `api`.
- **Co-location constraints**:
  - OAuth (`oauth`) and embedded Gateway (`gateway.enabled: true`) require **all three roles** in the same process so Account/User deletion completes consistently.
  - Skill Compile with built-in VikingBot requires `api` and `queue_worker` in the same process; when split, configure `compile_api.base_url` on both to point to a shared Compile Runtime.
  - Multiple processes require shared stores; local storage acquires an exclusive lock. Schedulers coordinate per module without a global leader.
- **Lifecycle order**: Startup initializes storage and accounts, recovers tasks, then activates roles. `SIGINT`/`SIGTERM` stops producers, drains consumers and writes, then closes dependencies (failed draining retains dependencies so shutdown scripts must wait). Embedded Core usage follows `initialize()` → dependency wiring → `recover()` → `start_background()`, entering and exiting lifespan in the same task.

### `server.account_store`

| `provider` | Setup & Behavior |
|---|---|
| `file` (default) | AGFS JSON registry with process-local indexes. Supports `params.read_only: true` for read-only replicas (pair with read-only mount, `reconcile_system_assets_on_startup: false`, and `api_key_watch_enabled`) |
| `mysql` | Requires `openviking[mysql]`, top-level `service_name`, and pre-provisioned `openviking/server/account_stores/sql/init.sql` + `changes/`. Never creates/migrates tables at runtime |
| `postgres` | Requires `openviking[postgres]`, top-level `service_name`, and pre-provisioned `openviking/server/account_stores/sql/postgres/init.sql` + `changes/0002_user_frozen_files.sql`. Supports `maxsize` (`10`), `connect_timeout` (`10`), `sslmode` (`prefer`), `sslrootcert`, `sslcert`, `sslkey` |
| `redis_mysql` | Requires `openviking[mysql]`. `params.mysql` uses MySQL settings (authoritative); `params.cache.instance` selects a Redis entry from `cache.instances` (requires positive `default_ttl_seconds`, fixed key prefix `ov:account-cache`) |

MySQL and PostgreSQL account stores default to `credential_storage: "hash"` (versioned SHA-256 digest; plaintext never stored). Setting `credential_storage: "encrypted"` stores AES-GCM encrypted keys and requires `credential_encryption_key` (base64-encoded 32-byte key).

### `server.tool_output_externalization`

Moves oversized session tool outputs to the session's `tool-results/` store, leaving a preview stub and `tool_output_ref`.

| Field | Default | Purpose |
|---|---|---|
| `enabled` | `true` | Enable externalization |
| `threshold_chars` | `20000` | Externalize single outputs above this character count |
| `preview_chars` | `2000` | Target preview length per output |
| `assistant_turn_inline_budget_chars` | `100000` | Total inline tool-output budget per assistant turn |
| `assistant_turn_preview_budget_chars` | `10000` | Preview allocation budget across the turn |
| `min_preview_chars` | `1000` | Lower bound per-output preview |
| `aggregate_selection_strategy` | `"largest_first"` | Only supported strategy |
| `failure_mode` | `"preserve_raw"` | Storage failure handling: `"preserve_raw"`, `"reject"`, or `"preview_only"` |

### `server.observability.usage_audit` and `server.usage_reporter`

- **`server.observability.usage_audit.backend`**: `"sqlite"` (default) or `"postgres"`. PostgreSQL requires `openviking[postgres]` and pre-provisioned `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql` (v2 schema; upgrade preview v1 with `002_usage_audit_deletion_fence.sql`). Connection params: `host`, `port`, `user`, `password`, `database`, `schema` (1–63 lowercase chars), `maxsize` (`10`), `connect_timeout` (`10`), `lock_timeout_ms` (`1000`, range `1..60000`), `sslmode`, `sslrootcert`, `sslcert`, `sslkey`.
- **`server.usage_reporter`**: extracts memory usage events (`experience.recall.count`, `experience.inject.count`) from committed session tool parts. Supports built-in `file_log` sink (`path`, `resource_id_env`, `rotation_interval_hours: 1`, `backup_count: 168`) and `custom` sink (`class_path`, `config` implementing `async def write(self, *, events)`). Consumers should deduplicate by `(tenant_id, object_id)`.

### `runtime_config`

Top-level section (sibling of `server`) selecting persistence for dynamic Cluster/Account settings:

| Field | Default | Purpose |
|---|---|---|
| `source` | `"file"` | `"file"` (AGFS `/local/{account_id}/_system/setting.json` and `/local/_system/runtime_config/cluster.json`), `"memory"`, or registered custom source name |
| `module` | `null` | Optional Python module imported to register a custom source |
| `params` | `{}` | Factory parameters for custom sources |

The manager polls Cluster and cached Account configs every 30 seconds and evicts accounts idle for 24 hours.

## Memory, Auto-Commit, and Distributed Expiry

### `memory`

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `custom_templates_dir` | path | `""` | Custom memory schema directory (matching `memory_type` overrides built-ins) |
| `experimental_memory_switch` | boolean | `false` | Enable experimental memory templates |
| `eager_prefetch` | boolean | `true` | Search and read existing memories before extraction |
| `prefetch_search_topn` | integer (`>= 1`) | `5` | Number of prefetched memory results |
| `extraction_enabled` | boolean | `true` | Extract long-term memories on session commit |
| `session_skill_extraction_enabled` | boolean | `false` | Extract reusable skills on session commit |
| `link_enabled` | boolean | `false` | Write and resolve memory links (`from_uri`, `to_uri`, normalized `link_type`, `weight` `0`–`1`, `match_text`, `description`; currently metadata-only, not traversed during retrieval) |
| `session_auto_commit.enabled` | boolean | `false` | Master switch for automatic session commits and idle scanning |
| `session_auto_commit.idle_backend` | `"local"` / `"redis"` | `"local"` | Local metadata scanner vs distributed Redis `expiry` |
| `session_auto_commit.check_interval_seconds` | float (`> 0`) | `600.0` | Minimum interval between local idle scan rounds |
| `session_auto_commit.scan_rate_limit_files_per_second` | float (`> 0`) | `2.0` | Max `.meta.json` reads/sec during local idle scans |

**Per-session `auto_commit_policy` fields** (configured via `POST /api/v1/sessions`, `PATCH /api/v1/sessions/{id}/config`, or `server.user_config_defaults.auto_commit_policy`):

| Field | Type | Default | Range | Purpose |
|---|---|---|---|---|
| `pending_token_threshold` | int | `150000` | `0`–`1000000` | Commit when pending tokens exceed this value |
| `message_count_threshold` | int | `100` | `0`–`1000` | Commit when live uncommitted messages exceed this value |
| `idle_timeout_seconds` | int | `86400` | `0` (off) or `300`–`604800` | Idle timeout; commits full backlog and ignores `keep_recent_count` |
| `keep_recent_count` | int | `0` | `0`–`500` | Recent live messages retained on threshold commits |
| `min_commit_interval_seconds` | int | `0` | `0`–`604800` | Minimum seconds between automatic commits |

### `expiry`

Top-level distributed expiry scheduling (required when `memory.session_auto_commit.idle_backend = "redis"`). The referenced `cache.instances.<instance>` must use `provider: "redis"` with `default_ttl_seconds: 0`. Legacy `expiry.redis` is unsupported; move Redis connection settings into `cache.instances.<instance>.params` (with `redis://` or `rediss://` schemes and millisecond timeouts).

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `service_name` | string | `""` | Stable service namespace shared by all instances (required when enabled) |
| `cache.instance` | string | required | Named Redis instance in `cache.instances` |
| `publisher_separate_process` | boolean | `true` | On `scheduler` nodes, run expiry publisher in a managed child process (`false` runs in-process) |
| `shard_count` | integer (`1`–`512`) | `128` | Logical shard count; must match across all instances |
| `session_consumer_concurrency` | integer (`>= 1`) | `8` | Concurrent session expiry callbacks per `queue_worker` |
| `request_budget_seconds` | number | `5` | Budget per expiry Store operation (must be shorter than owner renewal) |
| `max_inflight_requests` | integer | `128` | Max concurrent expiry Store operations |

## Queue Workers, Parsers, and External Services

### `queue_workers`

All `max_concurrent` values must be positive integers and require a server restart after changes:

| Setting | Default | Scope |
|---|---|---|
| `queue_workers.external_parse.max_concurrent` | `4` | Concurrent ExternalParse jobs (separate from `vlm.media.max_concurrent`) |
| `queue_workers.add_resource.max_concurrent` | `4` | Concurrent AddResource jobs |
| `queue_workers.reindex.max_concurrent` | `4` | Concurrent asynchronous Reindex root jobs |
| `queue_workers.session_commit.max_concurrent` | `8` | Concurrent SessionCommit jobs |
| `queue_workers.external_task.max_concurrent` | `10` | Concurrent external async tasks |

### `parsers`

| Section / Field | Key Options & Defaults |
|---|---|
| `parsers.download_temp_dir` | Temp directory for downloads, Git checkouts (`ov_git_*`), and ZIP extraction (`ov_zip_*`); default `null` (system temp dir) |
| `parsers.pdf` | `strategy`: `"auto"` (default) / `"local"` / `"mineru"`; `mineru_endpoint` (base URL; self-hosted uses `/file_parse`, hosted v4 uses `https://mineru.net/api/v4` with `mineru_token`), `mineru_timeout` (`300.0`), `mineru_bodys` |
| `parsers.code` | `code_summary_mode` (`"ast"`), `extract_functions` (`true`), `extract_classes` (`true`), `max_token_limit` (`50000`). Remote code-host allowlists: `github_domains`, `gitlab_domains`, `azure_devops_domains`, `code_hosting_domains` (also accepted at top-level `code`) |
| `parsers.directory` | `preserve_structure` (`true`), `max_files` (`null`), `max_depth` (`10`), `max_concurrent` (`4`, shared across event loop). `max_files` and `max_depth` apply when Understanding directory routing is enabled |
| `parsers.feishu` | `app_id` (`FEISHU_APP_ID`), `app_secret` (`FEISHU_APP_SECRET`), `domain` (`"https://open.feishu.cn"`, or `"https://open.larksuite.com"` for Lark), `max_rows_per_sheet` (`1000`), `max_records_per_table` (`1000`), `download_images` (`true`) |
| `parsers.anydoc` | `enabled` (`true`); `false` rejects Office/EPUB files |
| `parsers.image`, `audio`, `video`, `markdown`, `html`, `text`, `webfeed` | Built-in format parsers with default chunking and media handling |

### `parser_api`, `compile_api`, and `bot.compile`

- **`parser_api`** (external Understanding parser): `enable` (`false`), `extensions` (`[]`, lowercase without leading dot), `host` (required when enabled), `api_key` (cluster fallback; shared deployments provision per-account `settings.parser_api.api_key`), `enable_feishu_url` (`false`), `enable_resumable_upload` (`false`), `upload_simple_max_bytes` (`536870912`), `upload_part_size_bytes` (`8388608`), `http_timeout_seconds` (`10.0`), `response_timeout_seconds` (`1800`), `poll_interval_ms` (`3000`). Sends `X-OpenViking-Resource-Id` when `OV_RESOURCE_ID` (or `server.ttl_adapter.config.resource_id`) is set.
- **`compile_api`** (external Compile service): `base_url` (`""`; non-empty enables external Compile), `gateway_token` (`""`; sent as `X-Gateway-Token` when set), `http_timeout_seconds` (`10`), `poll_interval_ms` (`30000`).
- **`bot.compile`** (built-in VikingBot Resource Compile concurrency): `map_concurrency`, `shuffle_concurrency`, `reduce_concurrency` (default to `vlm.max_concurrent`; positive integers), `shuffle_batch_size` (`4`, positive integer, cannot be `null`). All Compile tasks share `vlm.max_concurrent`.

## Encryption and Logging

### `encryption`

At-rest encryption protects newly written files with account-specific keys; existing plaintext files are not encrypted automatically. See [Encryption and Proxy](../../operate/security/encryption-and-proxy.md).

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `enabled` | boolean | `false` | Enable file-level AES encryption |
| `provider` | `"local"`, `"vault"`, `"volcengine_kms"` | — | Root key provider |
| `api_key_hashing.enabled` | boolean | `false` | File account-store only: hash API keys with Argon2id (independent of file encryption) |
| `local.key_file` / `local.root_key` | path / 64-hex string | `~/.openviking/master.key` | Local root key file or inline 32-byte hex key (mutually exclusive) |
| `vault.{address, token, mount_point, key_name}` | string | `mount_point: "transit"`, `key_name: "openviking-root"` | HashiCorp Vault Transit settings |
| `volcengine_kms.{key_id, region, access_key, secret_key}` | string | `region: "cn-beijing"` | Volcengine KMS settings |

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "key_file": "~/.openviking/master.key"
    },
    "api_key_hashing": {
      "enabled": true
    }
  }
}
```

### `log`

Controls unified Python, Rust, and C++ logging in `openviking-server`. Output uses UTC milliseconds, single-line JSON-escaped messages, no terminal colors, and `-` for missing correlation IDs. Native changes require a restart.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `level` | `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL` | `"INFO"` | Case-insensitive threshold (`WARN` and `FATAL` aliases; Rust maps `CRITICAL` to `ERROR`) |
| `format` | common format string | see below | Uniform log header across Python, Rust, and C++; custom formats fail validation (legacy format auto-normalizes) |
| `output` | `"stdout"`, `"stderr"`, `"file"`, or path | `"stdout"` | `"file"` writes to `{storage.workspace}/log/openviking.log` |
| `rotation` | boolean | `true` | Rotate Python file logs and ask Rust to reopen |
| `rotation_days` | integer | `3` | Rotated Python log files retained |
| `rotation_interval` | `"midnight"`, `"H"`, `"D"`, `"W0"`–`"W6"` | `"midnight"` | Python rotation interval (C++ file sink does not rotate) |

Common format string:

```text
%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s
```

## Troubleshooting

| Symptom | Check |
|---|---|
| `Invalid API key` | Verify `api_key`, `api_base`, provider permissions, and exported `${NAME}` environment variables |
| `Vector dimension mismatch` | Match `embedding.*.dimension` and `storage.vectordb.dimension` to the model output and existing collection |
| `VLM request timeout` | Check network access, raise `vlm.timeout`, tune `vlm.max_retries`, or lower `vlm.max_concurrent` for bulk imports |
| `Rate limit exceeded` (`429`) | Lower `embedding.max_concurrent` / `vlm.max_concurrent`, keep small `max_retries` (or `0` to fail fast), or raise provider quota |
| PostgreSQL PathLock errors | Verify native binding (`ragfs/postgres`), exported `postgres_dsn_env`, UTF8 database encoding, role permissions, and identical `service_name` across nodes |

## Related Pages

- [Client Configuration (`ovcli.conf`)](./client.md)
- [Gateway Configuration](./gateway.md)
- [`openviking-server` CLI Reference](../cli/openviking-server.md)
- [Self-Hosted Deployment](../../operate/deployment/self-hosted.md)
- [Storage and Cache](../../operate/storage/storage-and-cache.md)
- [Vector Backends](../../operate/storage/vector-backends.md)
