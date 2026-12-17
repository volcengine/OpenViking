---
description: Complete field reference, provider snippets, storage backends, roles, and lifecycle rules for OpenViking server configuration (ov.conf).
---

# Server Configuration (`ov.conf`)

OpenViking server loads JSON configuration from `ov.conf` at startup. Run `openviking-server init` for initial setup and `openviking-server doctor` to verify environment and model connectivity.

> **Complete JSON Schema**: [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) (auto-exported from the `OpenVikingConfig` Pydantic model and verified in CI). Diff this file across releases to inspect added, changed, or default-updated fields, or map it in your editor (such as VS Code `json.schemas`) for autocomplete and validation.

## File Loading, Substitution, and Scope

`openviking-server` resolves `ov.conf` in order: `--config /path/to/ov.conf` → `OPENVIKING_CONFIG_FILE` → `~/.openviking/ov.conf` → `/etc/openviking/ov.conf`.

- **Environment substitution**: `${NAME}` tokens are expanded from process environment variables on load. Unset variables abort startup and report variable names and config keys (never values). Bare `$NAME` and `${NAME:-default}` are left unchanged.
- **Reload boundary & Studio restart**: `ov.conf` is read only at startup; changes to `embedding`, `vlm`, `query_planner`, `rerank`, `retrieval`, `storage`, `parsers`, `log`, or `server` require restart (in-flight queue jobs are not migrated). Single-worker `openviking-server` supports Studio **Save and restart** via ROOT-only `GET /api/v1/admin/configuration?source=file` and `POST /api/v1/admin/restart` (`{"revision":"<saved file revision>"}`), returning HTTP `202`, draining active requests, stopping managed VikingBot, and replacing itself in place. Multi-worker and embedded ASGI deployments must restart via their platform. Files containing `${NAME}`, `%VAR%`, or `$`/`%` literals (including `\u0024`/`\u0025`) are read-only in Studio's form editor; edit them in Studio's file mode.
- **Startup vs runtime settings**: Runtime Admin API calls never edit `ov.conf`. Dynamic Cluster/Account overrides are persisted via `runtime_config` and updated through `GET/PATCH /api/v1/admin/configuration` and `GET/PATCH /api/v1/admin/accounts/{account_id}/configuration` using `{"settings": {...}}` three-state semantics (omitted = unchanged, value = set/replace, `null` = clear override; objects merge recursively, arrays replace wholesale). See [Admin API](../api/admin.md).

| Scope | Configuration | Lifecycle | Effective Behavior |
|---|---|---|---|
| Cluster | `agent_evolution` | Dynamic | ROOT-only; cluster default. |
| Account | `feishu`, `agent_evolution` | Dynamic | ROOT or Account ADMIN. Unset Account `feishu` uses Cluster; configured `feishu` inherits only `domain`. |
| Account | `github`, `acl` | Dynamic | ROOT or Account ADMIN; no Cluster fallback. |
| Account | `output_language_override`, `memory.extraction_enabled` | Dynamic | ROOT or Account ADMIN. Unset/`null` uses Cluster default; explicit `""` language enables auto-detection. |
| Account | `vlm`, `query_planner` | Dynamic | ROOT-only; requires `model` + non-empty `credentials` (`timeout` optional). Planner order: Account `query_planner` → Account `vlm` → Cluster `query_planner` → Cluster `vlm`. |
| Account | `parser_api.api_key` | Dynamic | ROOT-only; never falls back to Cluster key on auth failure. |
| Account | `embedding` | Mixed | ROOT-only. Credentials, retries, concurrency, failback, and circuit breaker are dynamic; model identity, vector-space fields, `text_source`, and `max_input_tokens` are create-only. |
| Account | `vectordb` | Create-only | ROOT-only at Account creation; remote `http`, `volcengine`, `vikingdb` only with pre-provisioned collections/indexes. |

## Minimal Example

Merge snippets from sections below into one `ov.conf`. Unknown keys in `ov.conf` and persisted Account settings are ignored with a startup warning, **except inside `gateway`**, where unknown keys fail validation.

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
  "storage": { "workspace": "./data" },
  "server": { "host": "127.0.0.1", "port": 1933 }
}
```

## Top-Level Settings

Sections detailed below: `embedding`, `vlm`, `query_planner`, `rerank`, `rules`, `retrieval`, `grep`, `glob`, `cache`, `storage`, `queue_workers`, `server`, `memory`, `expiry`, `parsers`, `parser_api`, `compile_api`, `bot`, `encryption`, `log`, `runtime_config`. Other top-level keys:

| Setting | Type / Values | Default | Purpose |
|---|---|---|---|
| `service_name` | string | `"openviking-server"` | Isolates coordination, relational stores, and Redis namespaces; inherited by OTel when unset |
| `default_account`, `default_user` | string | `"default"` | Default account and user for service context |
| `enable_default_resources` | boolean | `true` | Supply omitted local Embedding/VectorDB and preset default Account dirs; when `false`, `api_key` mode can start without Cluster resources (`dev`/`trusted` still require valid Cluster VLM, Embedding, VectorDB) |
| `output_language_override` | string | `""` | Force summary/memory output language (`""` = auto-detect) |
| `allow_private_networks` | boolean | `false` | Allow fetching private-network URLs (loopback, link-local, multicast, reserved, and cloud metadata remain blocked) |
| `semantic` | object | built-in defaults | Abstract (L0) and overview (L1) generation limits |
| `connector` | object | disabled | External Connector ingestion service |
| `git` | object | local | Snapshot version backend (`local` or `s3`) |
| `telemetry` | object | disabled | OpenTelemetry tracing |
| `oauth` | object | disabled | MCP OAuth 2.1; see [OAuth](../../operate/security/oauth.md) |
| `gateway` | object | disabled | Embedded Gateway (strict schema); see [Gateway Configuration](./gateway.md) |
| `prompts` | object | built-in | Custom prompt template directory; see [Prompts](../../features/prompts.md) |
| `ingest` | object | built-in defaults | Conversation log ingestion; see [Log Ingestion](../../agents/log-ingestion.md) |

Deprecated no-op compatibility keys: `auto_generate_l0`, `auto_generate_l1`, `default_search_mode`, `default_search_limit`.

## Model Configuration

API-based `embedding`, `vlm`, `query_planner`, and `rerank` share common fields (`provider`, `model`, `api_base`, `api_key`, `api_version`, `extra_headers`, `timeout`), while `extra_request_body` applies to VLM/Query Planner and `extra_body` applies to OpenAI/Azure Embedding. `max_retries` (exponential backoff `0.5s`–`8s` on `429`, `5xx`, timeouts, connection errors; `0` disables) applies to `embedding`, `vlm`, and `query_planner` (not `rerank`).

**Ordered failover (`credentials`)**: `vlm`, `query_planner`, and `embedding.{dense,sparse,hybrid}` accept an ordered `credentials` array (index `0` highest priority; omitted `model` inherits parent; Embedding entries must match parent dimension and input mode). Rerank does not support `credentials`.

```json
{
  "vlm": {
    "model": "gpt-5.4",
    "credentials": [
      { "id": "primary", "provider": "openai", "api_key": "${PRIMARY_API_KEY}" },
      { "id": "backup", "provider": "openai", "api_key": "${BACKUP_API_KEY}" }
    ]
  }
}
```

**Volcengine Ark / BytePlus ModelArk endpoints & default models by billing tier:**

| Access mode | `api_base` | Default Embedding model | Default VLM model |
|---|---|---|---|
| Volcengine Pay-as-you-go | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-embedding-vision-251215` | `doubao-seed-2-1-lite-260915` |
| Volcengine Agent Plan | `https://ark.cn-beijing.volces.com/api/plan/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| Volcengine Coding Plan | `https://ark.cn-beijing.volces.com/api/coding/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| BytePlus ModelArk Pay-as-you-go | `https://ark.ap-southeast.bytepluses.com/api/v3` | `skylark-embedding-vision-251215` | `seed-2-0-lite-260428` |
| BytePlus Coding Plan | `https://ark.ap-southeast.bytepluses.com/api/coding/v3` | `skylark-embedding-vision` | `dola-seed-2.0-lite` |

> Subscription plans must use their dedicated plan endpoint and undated model names; calling `/api/v3` bills as pay-as-you-go instead of plan quota.

### `embedding`

Controls dense, sparse, and hybrid vectorization. Defaults to built-in `dense` (`provider: "local"`, `bge-small-zh-v1.5-f16`, fixed dimension `512`). Changing `model` or `dimension` may require reindexing. Hybrid search requires `volcengine` or `vikingdb` `sparse`/`hybrid` plus `storage.vectordb.sparse_weight > 0` (no automatic BM25 fallback).

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `max_concurrent` | integer (`>= 1`) | `10` | Max concurrent document embedding calls (query embeddings bypass this) |
| `max_retries` | integer (`>= 0`) | `3` | Retry count for transient errors (`429` rate limits use dedicated exponential backoff `5s`–`120s` with jitter; other transient errors use `0.5s`–`8s` with jitter) |
| `text_source` | `"content_only"`, `"summary_first"` | `"content_only"` | Text vectorization source (`summary_only` deprecated alias → `summary_first`) |
| `max_input_tokens` | integer | `4096` | Max estimated raw text tokens for `content_only` or fallback content |
| `circuit_breaker.{failure_threshold, reset_timeout, max_reset_timeout}` | int / float / float | `5` / `60` / `600` | Consecutive transient failures to open & re-enqueue; base and max probe backoff (s) |
| `<channel>.provider` | `volcengine`, `openai`, `azure`, `vikingdb`, `jina`, `ollama`, `gemini`, `voyage`, `dashscope`, `minimax`, `cohere`, `litellm`, `local` | `"local"` | Channel (`dense`, `sparse`, or `hybrid`). Only `volcengine` & `vikingdb` support `sparse`/`hybrid` |
| `<channel>.model`, `api_key`, `api_base`, `api_version` | string | — | Model/deployment name and endpoint (`vikingdb` uses `ak`, `sk`, `region`, optional `session_token`) |
| `<channel>.dimension` | integer (`> 0`) | provider default | Vector dimension (Voyage maps to `output_dimension`; `local` fixed `512`) |
| `<channel>.input`, `batch_size` | `"text"` / `"multimodal"`, int | `"text"` | `"multimodal"` enables text/image/image-to-image search; batch size per call |
| `<channel>.encoding_format`, `extra_body` | `"float"`/`"base64"`, object | — | OpenAI/Azure only (`"float"` for gateways without base64 decode; `extra_body` e.g. OpenRouter routing) |
| `<channel>.extra_headers`, `query_param`, `document_param` | object / string | — | Custom headers (e.g. MiniMax `GroupId`) and asymmetric retrieval params (MiniMax, Gemini) |
| `<channel>.enable_fusion`, `res_level`, `max_video_frames` | bool / int / int | `false` / `2` / `16` | DashScope multimodal controls |
| `<channel>.cache_dir`, `model_path` | path | `~/.cache/openviking/models` | `local` GGUF provider only (`pip install "openviking[local-embed]"`) |

<details>
<summary><b>Embedding provider examples (DashScope, Volcengine Hybrid, OpenAI, Azure, Gemini, Ollama, Jina, Voyage, VikingDB)</b></summary>

**Alibaba Cloud DashScope** — set `api_base` to your workspace root domain only (`https://<workspace-id>.<region>.maas.aliyuncs.com`; regions: `cn-beijing`, `ap-southeast-1`, `us-east-1`, `ap-northeast-1`; legacy `https://dashscope.aliyuncs.com` and `https://dashscope-intl.aliyuncs.com` remain supported). OpenViking appends `/compatible-mode/v1` or the multimodal path automatically:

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

**Volcengine Hybrid:**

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

**Other dense providers (`embedding.dense`):**

| Provider | `api_base` / Auth | Example `model` | `dimension` | Key Extra Fields |
|---|---|---|---|---|
| `openai` | `https://api.openai.com/v1`, `api_key` | `text-embedding-3-small` | `1536` | `encoding_format: "float"`, `extra_body` |
| `azure` | `https://<res>.openai.azure.com`, `api_key` | `<deployment>` | `3072` | `api_version: "2025-01-01-preview"`, `encoding_format: "float"` |
| `gemini` | `api_key` (needs `google-genai>=1.39.0`) | `gemini-embedding-2` | `3072` | `query_param: "RETRIEVAL_QUERY"`, `document_param: "RETRIEVAL_DOCUMENT"` |
| `ollama` | `http://127.0.0.1:11434/v1`, `api_key: "ollama"` | `nomic-embed-text` | `768` | — |
| `jina` | default, `api_key` | `jina-embeddings-v5-text-small` | `1024` | — |
| `voyage` | `https://api.voyageai.com/v1`, `api_key` | `voyage-4-lite` | `1024` | — |
| `vikingdb` | `ak`, `sk`, `region: "cn-beijing"` | `bge_large_zh` | `1024` | optional `session_token` |

</details>

### `vlm`

Vision Language Model for L0/L1 summaries, memory extraction, and optional audio/video understanding.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `volcengine`, `openai`, `openai-codex`, `kimi`, `glm`, `litellm` | — | Backend (`openai-codex` uses Responses API via Codex OAuth or OpenAI API key + `api_base`) |
| `model`, `api_key`, `api_base` | string / URL | — | Model/endpoint (`api_key` optional for Codex OAuth and IAM/ADC LiteLLM routes; Codex with API key uses `https://api.openai.com/v1`) |
| `forward_api_key` | boolean | auto | LiteLLM only: `true` explicitly forwards `api_key` on native routes (e.g. Bedrock bearer auth) |
| `temperature` | float / `null` | `null` | Sampling temperature (`null` omits field) |
| `thinking` | boolean | `false` | Thinking mode for Volcengine models |
| `reasoning_effort` | string | unset (`"low"` on GPT-5/o-series) | Reasoning effort for `openai`, `azure`, `kimi`, `glm`, `openai-codex` |
| `max_concurrent`, `max_retries` | integer | `32` / `3` | Concurrent semantic LLM calls; transient retries (`0` disables) |
| `timeout`, `keepalive_expiry` | float (s) | `600.0` / SDK default | Per-request timeout; idle keep-alive for OpenAI-compatible clients (`0` disables reuse) |
| `extra_headers`, `extra_request_body` | object | `{}` | Custom headers (OpenRouter `HTTP-Referer`, OpenCode Go `x-opencode-session`) and extra JSON body (e.g. Ollama `{"think": false}`; Anthropic LiteLLM rejects control/call-owned keys) |
| `credentials`, `failback_timeout_seconds`, `failback_request_count` | array / float / int | `[]` / `600` / `50` | Ordered failover entries (overrides provider/model/endpoint/headers/body/`reasoning_effort`/`keepalive_expiry`) and failback thresholds |
| `backup` | object / `null` | `null` | Single-level backup VLM config for retryable failover (no nested `backup`) |
| `media.{enabled, max_concurrent, file_processing_timeout, file_poll_interval, video_fps}` | bool / int / float / float / float | `false` / `2` / `1800` / `3` / `1.0` | Audio/video understanding (reuses credentials/retries/tokens; `video_fps` `0.2`–`5.0`). Ark supports `MP3`/`WAV`/`AAC`/`M4A` and `MP4`/`AVI`/`MOV` (`store: false`, best-effort delete); other parsed formats (`OGG`, `FLAC`, `OPUS`, `AC3`, `MKV`, `WEBM`, `FLV`, `WMV`, `TS`) index by filename without transcoding |

<details>
<summary><b>VLM provider examples (DashScope, Volcengine Media, OpenAI Codex, Kimi, GLM, Ollama)</b></summary>

**Alibaba Cloud DashScope** (workspace-scoped endpoint; legacy `https://dashscope.aliyuncs.com/compatible-mode/v1` remains supported):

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

**Volcengine with media understanding enabled** (use the tier table above for subscription plans):

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_key": "${ARK_API_KEY}",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "timeout": 1200,
    "media": { "enabled": true, "max_concurrent": 2, "video_fps": 1.0 }
  }
}
```

**Other VLM providers (`vlm`):**

| Scenario | `provider` | `api_base` | Example `model` | Notable Fields |
|---|---|---|---|---|
| OpenAI Codex (OAuth via `init`) | `openai-codex` | `https://chatgpt.com/backend-api/codex` | `gpt-5.6-terra` | `reasoning_effort: "xhigh"` (no `api_key`) |
| OpenAI Responses API (API key) | `openai-codex` | `https://api.openai.com/v1` | `gpt-5.4` | `api_key`, `reasoning_effort: "medium"` |
| Kimi Coding subscription | `kimi` | `https://api.kimi.com/coding` | `kimi-code` | `api_key: "${KIMI_API_KEY}"` |
| GLM Coding Plan (vision) | `glm` | `https://api.z.ai/api/coding/paas/v4` | `glm-4.6v` / `glm-5v-turbo` | `api_key: "${ZAI_API_KEY}"` |
| Ollama via LiteLLM | `litellm` | `http://127.0.0.1:11434` | `ollama/llama3.1` | `api_key: "ollama"`, `extra_request_body: {"think": false}` |

</details>

### `query_planner`

Optional lightweight model for `search()` intent analysis, query expansion, and recall-digest rewriting (same schema as `vlm`, default `temperature: null`). Falls back to `vlm` when omitted; `auto` recall rewriting requires a Cluster `query_planner` or Account `query_planner`/`vlm`. For local Ollama (`ollama pull guoxuter/ov_intent_analysis_sft:v7_q8` or `v4_q8`), OpenViking auto-selects the bundled prompt:

```json
{
  "query_planner": {
    "provider": "litellm",
    "model": "ollama/guoxuter/ov_intent_analysis_sft:v7_q8",
    "api_base": "http://127.0.0.1:11434",
    "temperature": 0.0,
    "timeout": 60,
    "extra_request_body": { "think": false }
  }
}
```

### `rerank`

No `enabled` flag; activates when the chosen provider has valid credentials.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `vikingdb`, `cohere`, `openai`, `litellm`, `jev` / `null` | `null` | Auto-detected if omitted; explicit provider validates required credentials (`vikingdb`: `ak`+`sk`; `cohere`/`jev`: `api_key`; `openai`: `api_key`+`api_base`; `litellm`: `model`) |
| `ak`, `sk`, `host`, `model_name`, `model_version` | string | `doubao-seed-rerank` | VikingDB Rerank credentials and model |
| `api_key`, `api_base`, `model`, `extra_headers` | string / object | — | Credentials and endpoint (`jev` appends `/v1/systemone` if absent) |
| `api_url` | string / `null` | `null` | Jev only: full URL used verbatim over `api_base` (e.g. `https://openrouter.ai/api/alpha/decisions`) |
| `mode`, `candidates_visible` | `"noul"`/`"choice"`, bool | `"noul"` / `false` | Jev mode (`choice` returns relative probabilities — set `threshold: 0`; Noul `candidates_visible: true` shares candidates in state) |
| `threshold`, `max_input_tokens`, `timeout`, `log_payloads` | float / int / float / bool | `0.1` / `0` / `30.0` / `false` | Min rerank score (`0.0`–`1.0`, never filters vector scores; request `score_threshold` overrides); token cap (`0` or `>= 128`); HTTP timeout (s); Jev `DEBUG` metadata logs |

DashScope workspace-scoped example (legacy `https://dashscope.aliyuncs.com/compatible-api/v1/reranks` remains supported):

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

Compiled Rules (Beta) models and retention controls; see [Rules](../../features/rules.md). When `jev_rule_matcher` is unset, unavailable, or fails, judgments pass without calling a VLM (`decision=pass`/`judge=pass`, score `1.0`). Rule statuses are `active`, `paused` (`PAUSE` suspends retrieval without expiry), and `archived` (`ARCHIVE` starts retention); empty `applies_when` applies everywhere unless `exception` holds. Legacy `rule_matcher` is removed.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `compiler`, `compiler_context_window` | VLM config / `0` or `>= 2048` | `null` / `0` | Dedicated compiler (falls back to account VLM; always runs `thinking=true`); `0` auto-detects context window |
| `scenario_irrelevance_threshold` | number (`0.5`–`1.0`) | `0.9` | Skip Scenario at or above this irrelevance probability |
| `archived_retention_days`, `archived_cleanup_interval_seconds`, `archived_cleanup_enabled` | int (`>= 1`) / int (`>= 60`) / bool | `30` / `2592000` / `true` | Retention days, cleanup scan interval, and periodic cleanup switch |
| `jev_rule_matcher.provider` | `typesafe`, `vercel`, `openrouter`, `custom` | `"typesafe"` | Jev Noul matcher (independent of `rerank`). Default URLs: `https://api.typesafe.ai/v1/systemone`, `https://ai-gateway.vercel.sh/typesafe/v1/systemone`, `https://openrouter.ai/api/v1/systemone`; default model `jev-latest` / `typesafe-ai/jev` |
| `jev_rule_matcher.{api_key, api_base, model, timeout, extra_headers, log_payloads}` | string / URL / string / num / obj / bool | `timeout: 30`, `log_payloads: false` | `api_key` required; `api_base` (used verbatim) and `model` required for `custom`; `log_payloads` logs safe metadata at `DEBUG` |

## Retrieval, Grep, and Glob

- **`retrieval`**: `enable_intent` (`true`: run intent analysis/planning when `search()` gets `session_id`), `apply_rerank_to_context` (`false`: rerank `search(mode="context")` once before quotas/token budget; image queries keep vector scores), `recall_intent_timeout_s` (`5.0`, falls back to original query), `recall_rewrite_timeout_s` (`30.0`, returns empty `digest` and intact `rendered`).
- **`grep`** (server-side only, not overridable per request):

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `engine` | `"auto"`, `"fulltext"`, `"fs"` | `"auto"` | `"fs"` uses filesystem search. `"auto"` uses full-text recall when scoped record count reaches `switch_to_remote_threshold`. `"fulltext"` tries available full-text recall regardless of count. Both `"auto"` and `"fulltext"` fall back to filesystem search if unavailable or failed |
| `switch_to_remote_threshold` | integer (`>= 0`) | `10000` | Record-count threshold for `"auto"` scoped to current account + search URI subtree (not restricted to L2; `0` skips counting; ignored in `"fs"`/`"fulltext"`) |

```json
{ "grep": { "engine": "fulltext" } }
```

Session searches, projected content, and delegated data-access scopes still use filesystem search; full-text recall only selects candidate files, and grep still applies the regex to original files. Custom `CollectionAdapter` classes can opt in via `supports_fulltext_grep = True`, store `content` independently via `USE_CONTENT_FIELD = True`, report readiness via `fulltext_available()` (returns `True`/`False`; default `None` uses collection metadata/cache), bound candidate recall with `fulltext_candidate_limit` (default `100000`, setting `candidate_limit_reached`), and transform payloads via `prepare_content_for_write()`. VikingDB / Volcengine FullText grep truncates the stored `content` field to **1 MB** at the adapter boundary (source files stay intact); `opengauss`/`pgvector` also store `content` (`pgvector` grep falls back to filesystem); `local`, `cuvs`, and `http` do not write `content`.

- **`glob`** (server-side only): `engine` (`"fs"` default, or `"auto"` using remote `path_glob` when `storage.vectordb.enable_path_glob` / backend default permits and count reaches threshold, with filesystem fallback) and `switch_to_remote_threshold` (`100`; `0` always uses remote).

## Cache and Storage

### `cache`

Defines named `CacheRuntime` instances shared by CacheFS, QueueFS (`backend="cache"`), PathLock (`provider="cache"`), AGFS coordination (`provider="cache"`), multi-write metadata (`backups.provider="cache"`), distributed `expiry`, and `redis_mysql` account store. No connection opens unless selected by a consumer.

- `instances` (object, must include `default`): each entry has `provider` (`"redis"` or `"dynamic"`; `pathlock`, `expiry`, and `redis_mysql` require `"redis"`) and `params` (Redis: `mode` `standalone`/`cluster`/`sentinel`, `endpoints` `redis://` or `rediss://`, `username`, `password_env` preferred over `password`, `db` `0` for Cluster, `master_name`, `sentinel_username`, `sentinel_password_env`, `pool_size`, `connect_timeout_ms`, `command_timeout_ms`, `default_ttl_seconds`, `tls_insecure_skip_verify`).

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

### `storage` Root and `storage.agfs` (RAGFS)

**`storage` root**: `workspace` (`"./data"`), `skip_process_lock` (`false`; skips `.openviking.lock` on embedded `local`/`cuvs` without making them multi-process safe), `parse_output.mode` (`"agfs"`/`"local"`), `parse_output.local_root` (`null` → system temp dir, cleaned after commit), plus `agfs`, `vectordb`, `task_store`, `compile_store`, `watch_store`.

AGFS runs in-process via Rust binding (`RAGFSBindingClient`); legacy HTTP AGFS client settings are removed.

| `storage.agfs` Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `backend`, `timeout` | `"local"`, `"local_to_nas"`, `"s3"`, `"memory"` / float (s) | `"local"` / `10.0` | Primary file/metadata store; `"local_to_nas"` mounts the same local dir as `"local"` and enables parallel directory walk for grep on locally-mounted NAS volumes |
| `cachefs.{backend, instance, shared_redis_ttl_seconds}` | `"local"`/`"cache"`, string, int | `"local"`, `"default"`, `0` | CacheFS wrapper; TTL override when sharing Redis with QueueFS/PathLock/Expiry (`0` = provider default). See [Storage and Cache](../../operate/storage/storage-and-cache.md) |
| `coordination.provider` | `"memory"`, `"sqlite"`, `"cache"` | `"memory"` | Watch leadership & semantic revisions (`sqlite` needs local `sqlite_path`, never EFS/NFS; `cache` uses `operation_timeout_ms`, default `5000`). `watch_leader_provider: auto` is removed — set `coordination.provider` explicitly (`"cache"` multi-node, `"memory"` single-process) with MySQL/PostgreSQL/HTTP Watch stores; deprecated explicit `local`/`cache` still map |
| `pathlock.{provider, instance, sqlite_path, postgres_dsn_env, lock_expire_secs}` | `"filesystem"`, `"memory"`, `"sqlite"`, `"postgres"`, `"cache"` | `"filesystem"`, `"default"`, `{workspace}/_system/pathlock/pathlock.db`, `null`, `30.0` | Lock authority (`lock_expire_secs >= 1.0`; `lock_timeout_secs` deprecated/ignored). Legacy `storage.transaction` is deprecated (`lock_expire` auto-maps if unset; `lock_timeout`/`redo_recovery_enabled` ignored with warning) |
| `queuefs.{mode, backend, instance, db_path, recover_stale_sec, busy_timeout_ms, postgres_dsn_env, postgres_lease_seconds}` | `mode`: `"shared"`/`"worker"`; `backend`: `"memory"`, `"sqlite"`, `"sqlite3"`, `"cache"`, `"postgres"` | `"shared"`, `"sqlite"`, `"default"`, `{workspace}/_system/queue/queue.db`, `0`, `5000`, `null`, `60` | Defaults to `sqlite` even when `agfs.backend` is `local`, `local_to_nas`, `s3`, or `memory` (changing PathLock alone does not move QueueFS off SQLite). `db_path` overrides legacy `queue_db_path`; `postgres_lease_seconds` `10`–`86400` |
| `backups` | object / `null` | `null` | Async V2 multi-write backups (`initial_partitions: 16`, `checkpoint_interval_secs: 86400` min `60`, `reconcile_existing_data: false`, `provider`: `"filesystem"`/`"cache"`, `items[]` with `name`, `backend`, `params`, optional `encryption`) |
| `s3.{bucket, region, access_key, secret_key, endpoint, prefix, use_ssl, use_path_style, directory_marker_mode, normalize_encoding_chars, auto_detect_content_type, cache_enabled}` | S3 settings | `use_ssl: true`, `use_path_style: true`, `directory_marker_mode: "empty"`, `normalize_encoding_chars: "?#%+@"` , `auto_detect_content_type: false`, `cache_enabled: true` | Used when `agfs.backend = "s3"`. `use_path_style: false` for TOS VirtualHostStyle; `directory_marker_mode`: `"empty"`/`"nonempty"` (TOS)/`"none"`; set `cache_enabled: false` for immediate cross-process visibility |

Copy-ready object storage (`storage.agfs.backend = "s3"`) example (Volcengine TOS; for MinIO/AWS S3 keep `use_path_style: true` and `directory_marker_mode: "empty"`; for Alibaba Cloud OSS set `"use_path_style": false` and add `"disable_batch_delete": true`):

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

**PathLock notes**: SQLite (`provider: "sqlite"`) uses WAL + `synchronous=FULL`, 100 ms busy wait (up to 3 retries with 1 ms/4 ms backoff), atomic expired-conflict cleanup (plus up to 256 global cleanups); all participants must share one local file and `service_name` (never EFS/NFS/SMB). PostgreSQL (`provider: "postgres"`) requires PG 13+, UTF8, writable primary (`sslmode=require` remotely), and auto-creates `public.ov_pathlock_tokens` + `public.path_prefix_2048(text)` (needs `CONNECT` + `public` `USAGE`/`CREATE`; runtime needs `SELECT`/`INSERT`/`UPDATE`/`DELETE` + `EXECUTE`; separate migration helper: `CREATE FUNCTION public.path_prefix_2048(text) RETURNS bytea LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS 'SELECT pg_catalog.substring(pg_catalog.convert_to($1, ''UTF8''), 1, 2048)';`). Stop all processes before switching PathLock providers or upgrading holder leases.

### `storage.vectordb`

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `backend` | `local`, `cuvs`, `http`, `volcengine`, `vikingdb`, `opengauss`, `pgvector` | `"local"` | Vector backend; see [Vector Backends](../../operate/storage/vector-backends.md) |
| `name`, `project_name`, `url` | string / URL | `"context"`, `"default"`, `null` | Collection name, project (`project` alias), remote URL (`http`) |
| `distance_metric`, `dimension`, `sparse_weight`, `enable_path_glob` | `"cosine"`/`"l2"`/`"ip"`, int, float, bool/`null` | `"cosine"`, `0` (follows Embedding), `0.0`, backend default | Similarity metric, dimension, hybrid sparse weight (`> 0`), remote `path_glob` (`null` enables on `vikingdb`/`volcengine` only) |
| `volcengine` / `vikingdb` / `cuvs` / `pgvector` | object | — | Backend-specific connection and index params |

`volcengine` serves both **Volcengine VikingDB** (Mainland China) and **BytePlus VikingDB** (Global — set `console_host` and `data_host` to BytePlus hosts such as `vikingdb.ap-southeast-1.byteplusapi.com` and `api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com`; see [Vector Backends](../../operate/storage/vector-backends.md)). Remote collections require pre-provisioned ACL scalar fields (`acl_mode` string; scalar-indexed `list<string>` `acl_direct_grants` and `acl_inherited_grants` defaulting to `["none"]`); local backends add them automatically.

### Relational Stores (`task_store`, `compile_store`, `watch_store`)

All three default to `{"provider": "file"}` and support `sqlite`, `mysql` (`openviking[mysql]`), and `postgres` (`openviking[postgres]`). Shared instances must match database, table prefix, and `service_name`; switching providers does not migrate rows.

| Store | Provisioning SQL (MySQL / PostgreSQL) | Required / Notable `params` |
|---|---|---|
| `task_store` | `openviking/service/sql/task_store_init.sql` + `changes/` / `task_store_postgres_init.sql` | `host`, `port` (`3306`/`5432`), `user`, `password`, `database`, `table` prefix (default `ov_tasks`, max 38 MySQL / 37 PG), PG `maxsize`/`connect_timeout`/`sslmode`/`sslrootcert`/`sslcert`/`sslkey` |
| `compile_store` | `openviking/service/sql/compile_store_init.sql` + `changes/` / `compile_store_postgres_init.sql` (`*_postgres.sql`) | Same connection params; `table` default `ov_compile` (max 51 MySQL / 47 PG); SQLite `path` default `<workspace>/compile_store/compile.db` |
| `watch_store` | `openviking/service/sql/001_watch_tasks.sql` / `001_watch_tasks_postgres.sql` (PG 14+) | Requires `credential_encryption_key` (base64 32-byte key, identical across nodes) for `sqlite`/`mysql`/`postgres`; `table` default `ov_watch_tasks`; SQLite `path` `{workspace}/_system/watch/watch.db`, `busy_timeout_ms: 5000` |

> Async task state (`add_resource`, `add_skill`, `session_commit`, `admin_reindex`) is selected via `storage.task_store` or the shared `storage.meta_store` (default file backend writes under AGFS `/local/{account_id}/_system/tasks/{user_id}/{task_id}.json`).

## HTTP Server, Roles, and Lifecycle (`server`)

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `host`, `port`, `workers` | IP / int / int (`>= 1`) | `"127.0.0.1"`, `1933`, `1` | Listen address, port, Uvicorn worker count (all workers share `roles`) |
| `roles` | array of `api`, `queue_worker`, `scheduler` | `["api", "queue_worker", "scheduler"]` | Composable responsibilities; overridden by `--roles` |
| `executor_threads`, `timeout_keep_alive` | int (`>= 0`) / int (s) | `64` / `5` | Asyncio executor threads/worker (`0` = Python default); idle keep-alive (> upstream LB timeout) |
| `auth_mode`, `root_api_key` | `"dev"`, `"api_key"`, `"trusted"`, `"oidc"`, `"ldap"` / string | `null` / `null` | `null` infers `api_key` if `root_api_key` is non-empty, else `dev`; `root_api_key` required for `api_key`/`trusted`. See [Authentication](../../operate/security/authentication.md) |
| `cors_origins`, `profile_enabled` | string[] / bool | `["*"]` / `false` | Allowed CORS origins; allow request `profile=1` cProfile output |
| `with_bot`, `bot_api_url` | bool / URL | `false` / `"http://localhost:18790"` | Managed VikingBot gateway/proxy and OpenAPI target URL |
| `public_base_url`, `upload_signed_ttl_seconds` | URL / int (s) | `null` / `600` | Public base URL for MCP upload/download (`OPENVIKING_PUBLIC_BASE_URL` takes precedence) and one-shot signed token TTL |
| `enable_task_history_cleanup`, `gc_freeze_on_startup` | bool / bool | `true` / `true` | Clean expired Task/Compile history every 5 min (`false` on read replicas, keep on >= 1 writer); run `gc.freeze()` after startup |
| `temp_upload.{default_mode, shared_max_size_bytes, ttl_seconds}` | `"local"`/`"shared"`, int, int | `"local"`, `536870912` (512 MiB), `43200` (12 h) | Temp upload mode, shared size cap, retention (`0` disables cleanup) |
| `agent_evolution.enabled`, `user_config_defaults` | bool / object | `false` / defaults | Cluster default for case/trajectory/experience extraction; defaults for `add_targets.{resource_uri, skill_uri}`, `memory_policy`, `auto_commit_policy`, `privacy` (`mode: "off"`, `restore: true`) |

### Composable Roles & Lifecycle

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

- **`api`**: Business HTTP/MCP endpoints, plus Studio, OAuth, and embedded Gateway when enabled.
- **`queue_worker`**: QueueFS consumers and distributed expiry callbacks.
- **`scheduler`**: Watch, Compile, Session idle, and archived-Rule cleanup scans; distributed expiry publishing.
- **Constraints & lifecycle**: Every node serves `/health`, `/ready`, and authenticated `/api/v1/system/{status,wait,consistency}` (plus `/metrics` when enabled); business routes, MCP, and `--with-bot` require `api`. OAuth and embedded Gateway require **all three roles** in one process. Built-in VikingBot Skill Compile requires `api` + `queue_worker` together (when split, set `compile_api.base_url` on both). Multi-process setups need shared stores; schedulers coordinate per module with no global leader. Startup: init storage/accounts → recover tasks → start roles. `SIGINT`/`SIGTERM`: stop producers → drain consumers/writes → close dependencies. Embedded Core: `initialize()` → wire deps → `recover()` → `start_background()` (lifespan enter/exit in same task).

### Account Store, Tool Output, Audit, and `runtime_config`

- **`server.account_store`**:
  - `file` (default): AGFS JSON + process-local indexes; supports `params.read_only: true` for replicas (pair with read-only mount, `reconcile_system_assets_on_startup: false`, `api_key_watch_enabled`).
  - `mysql` / `postgres`: require `openviking[mysql]` or `openviking[postgres]`, top-level `service_name`, and pre-provisioned SQL (`openviking/server/account_stores/sql/init.sql` + `changes/` for MySQL; `sql/postgres/init.sql` + `changes/0002_user_frozen_files.sql` for PG, with `maxsize: 10`, `connect_timeout: 10`, `sslmode: "prefer"`, `sslrootcert`, `sslcert`, `sslkey`). Default `credential_storage: "hash"` keeps `sha256:v1` without a key, or derives an HKDF HMAC-SHA256 lookup key when `credential_lookup_key` (base64 32 bytes) or `credential_encryption_key` is set (dual-candidate lookup + conditional rotation; changing legacy hash material invalidates OAuth tokens bound to that fingerprint); `"encrypted"` uses AES-GCM and requires `credential_encryption_key`.
  - `sqlite`: single-host durable local DB (`openviking[sqlite]`, top-level `service_name` required); `params`: `path` (`<storage.workspace>/_system/accounts.db`), `busy_timeout_ms` (`5000`), `maxsize` (`10`), `credential_storage` (`"hash"`/`"encrypted"`), `credential_encryption_key`.
  - `redis_mysql`: authoritative `params.mysql` + Redis `params.cache.instance` (positive `default_ttl_seconds`, fixed prefix `ov:account-cache`).
- **`storage.meta_store`**: configures all four metadata stores (Task, Watch, Compile, Account) together:
  - `provider: "http"`: `params` include `base_url`, `token`, base64 32-byte `encryption_key` (AES-GCM credentials, derived Task/Watch field keys, and HMAC lookup index with legacy SHA-256 fallback), optional `http_timeout_seconds: 30`, paired with explicit `storage.agfs.coordination` (e.g. `{"provider": "cache", "instance": "default"}`).
  - `provider: "sqlite"`: single-host local DBs (`openviking[sqlite]`, `params`: required base64 32-byte `encryption_key` for Watch private state, optional `busy_timeout_ms: 5000`); places DBs under `storage.workspace` (`_system/accounts.db`, `task_store/tasks.db`, `_system/watch/watch.db`, `compile_store/compile.db`); `read_only: true` is unsupported. Keep `server.account_store.bootstrap_default_account` for account policies.
- **`server.tool_output_externalization`**: moves oversized tool outputs to `tool-results/` with a preview stub and `tool_output_ref`. Defaults: `enabled: true`, `threshold_chars: 20000`, `preview_chars: 2000`, `assistant_turn_inline_budget_chars: 100000`, `assistant_turn_preview_budget_chars: 10000`, `min_preview_chars: 1000`, `aggregate_selection_strategy: "largest_first"`, `failure_mode: "preserve_raw"` (`"preserve_raw"` / `"reject"` / `"preview_only"`).
- **`server.observability.usage_audit`**: `backend` `"sqlite"` (default) or `"postgres"` (requires `openviking[postgres]` and `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql`, v1 upgrade `002_usage_audit_deletion_fence.sql`; params: `host`, `port`, `user`, `password`, `database`, `schema`, `maxsize: 10`, `connect_timeout: 10`, `lock_timeout_ms: 1000` `1..60000`, SSL fields).
- **`server.usage_reporter`**: extracts `experience.recall.count` / `experience.inject.count` from committed sessions to built-in `file_log` (`path`, `resource_id_env`, `rotation_interval_hours: 1`, `backup_count: 168`) or `custom` (`class_path`, `config` implementing `async def write(self, *, events)`); deduplicate by `(tenant_id, object_id)`.
- **`runtime_config`** (top-level): `source` (`"file"` default — AGFS `/local/{account_id}/_system/setting.json` and `/local/_system/runtime_config/cluster.json`, `"memory"`, or custom), `module` (`null`), `params` (`{}`). Polls every 30 s; evicts idle accounts after 24 h.

## Memory, Auto-Commit, and Distributed Expiry

### `memory`

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `custom_templates_dir`, `experimental_memory_switch` | path / bool | `""` / `false` | Custom memory schema dir (overrides matching `memory_type`); experimental templates |
| `eager_prefetch`, `prefetch_search_topn` | bool / int (`>= 1`) | `true` / `5` | Prefetch existing memories before extraction and result count |
| `extraction_enabled`, `session_skill_extraction_enabled`, `link_enabled` | bool | `true` / `false` / `false` | Extract memories/skills on commit; write/resolve memory links (`from_uri`, `to_uri`, `link_type`, `weight` `0`–`1`, `match_text`, `description`; metadata-only today) |
| `session_auto_commit.{enabled, idle_backend, check_interval_seconds, scan_rate_limit_files_per_second}` | bool / `"local"`\|`"redis"` / float / float | `false` / `"local"` / `600.0` / `2.0` | Auto-commit master switch, local scanner vs Redis `expiry`, scan interval (`> 0`), max `.meta.json` reads/sec (`> 0`) |

**Per-session `auto_commit_policy`** (via `POST /api/v1/sessions`, `PATCH /api/v1/sessions/{id}/config`, or `server.user_config_defaults.auto_commit_policy`): `pending_token_threshold` (`150000`, `0`–`1000000`), `message_count_threshold` (`100`, `0`–`1000`), `idle_timeout_seconds` (`86400`, `0` off or `300`–`604800`; commits full backlog ignoring `keep_recent_count`), `keep_recent_count` (`0`, `0`–`500`), `min_commit_interval_seconds` (`0`, `0`–`604800`).

### `expiry`

Top-level distributed expiry scheduling (required when `memory.session_auto_commit.idle_backend = "redis"`). Referenced `cache.instances.<instance>` must use `provider: "redis"` with `default_ttl_seconds: 0`. Legacy `expiry.redis` is unsupported.

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `service_name`, `cache.instance` | string / string | `""` / required | Shared deployment namespace (required when enabled) and Redis instance name |
| `publisher_separate_process`, `shard_count` | bool / int (`1`–`512`) | `true` / `128` | Run publisher as managed child on `scheduler` (`false` in-process); logical shards (must match across nodes) |
| `session_consumer_concurrency`, `request_budget_seconds`, `max_inflight_requests` | int / num / int | `8` / `5` / `128` | Concurrent callbacks per `queue_worker`; per-op budget (< owner renewal); max inflight store ops |

## Queue Workers, Parsers, and External Services

- **`queue_workers`** (positive integers; restart required): `external_parse.max_concurrent` (`4`, separate from `vlm.media.max_concurrent`), `add_resource.max_concurrent` (`4`), `reindex.max_concurrent` (`4`), `session_commit.max_concurrent` (`8`), `external_task.max_concurrent` (`10`).
- **`parsers`**:
  - `download_temp_dir` (`null` → system temp dir for downloads, `ov_git_*`, `ov_zip_*`)
  - `pdf`: `strategy` (`"auto"`/`"local"`/`"mineru"`), `mineru_endpoint` (`/file_parse` self-hosted or `https://mineru.net/api/v4` with `mineru_token`), `mineru_timeout` (`300.0`), `mineru_bodys`
  - `code`: `code_summary_mode` (`"ast"`), `extract_functions` (`true`), `extract_classes` (`true`), `max_token_limit` (`50000`), host allowlists `github_domains`, `gitlab_domains`, `azure_devops_domains`, `code_hosting_domains` (also accepted at top-level `code`)
  - `directory`: `preserve_structure` (`true`), `max_files` (`null`), `max_depth` (`10`), `max_concurrent` (`4`, shared across event loop; `max_files`/`max_depth` apply with Understanding directory routing)
  - `feishu`: `app_id` (`FEISHU_APP_ID`), `app_secret` (`FEISHU_APP_SECRET`), `domain` (`"https://open.feishu.cn"` or `"https://open.larksuite.com"`), `max_rows_per_sheet` (`1000`), `max_records_per_table` (`1000`), `download_images` (`true`)
  - `anydoc`: `enabled` (`true`; `false` rejects Office/EPUB); built-in format parsers: `image`, `audio`, `video`, `markdown`, `html`, `text`, `webfeed`
- **`parser_api`** (external Understanding parser): `enable` (`false`), `extensions` (`[]`, lowercase without dot), `host` (required when enabled), `api_key` (cluster fallback; use per-account `settings.parser_api.api_key` in shared deployments), `enable_feishu_url` (`false`), `enable_resumable_upload` (`false`), `upload_simple_max_bytes` (`536870912`), `upload_part_size_bytes` (`8388608`), `http_timeout_seconds` (`10.0`), `response_timeout_seconds` (`1800`), `poll_interval_ms` (`3000`); sends `X-OpenViking-Resource-Id` when `OV_RESOURCE_ID` is set.
- **`compile_api`**: `base_url` (`""`; non-empty enables external Compile), `gateway_token` (`""`; sent as `X-Gateway-Token`), `http_timeout_seconds` (`10`), `poll_interval_ms` (`30000`).
- **`bot.compile`**: `worker_concurrency` (`3`, independent of `vlm.max_concurrent`), `map_concurrency`, `shuffle_concurrency`, `reduce_concurrency` (inherit `worker_concurrency`, positive ints), `shuffle_batch_size` (`4`, positive int, non-null). All Compile tasks still share `vlm.max_concurrent` total model capacity.

## Encryption and Logging

### `encryption`

At-rest encryption protects newly written files with per-account keys (existing plaintext is not auto-encrypted). See [Encryption and Proxy](../../operate/security/encryption-and-proxy.md).

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `enabled`, `provider` | bool / `"local"`, `"vault"`, `"volcengine_kms"` | `false` / — | Enable file-level AES encryption and root key provider |
| `api_key_hashing.enabled` | bool | `false` | File account-store only: Argon2id API key hashing (independent of file encryption) |
| `local.{key_file, root_key}` | path / 64-hex string | `~/.openviking/master.key` | Local root key file or inline 32-byte hex key (mutually exclusive) |
| `vault.{address, token, mount_point, key_name}` | string | `mount_point: "transit"`, `key_name: "openviking-root"` | HashiCorp Vault Transit settings |
| `volcengine_kms.{key_id, region, access_key, secret_key}` | string | `region: "cn-beijing"` | Volcengine KMS settings |

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": { "key_file": "~/.openviking/master.key" },
    "api_key_hashing": { "enabled": true }
  }
}
```

### `log`

Unified Python, Rust, and C++ logging (UTC ms, single-line JSON-escaped messages, no colors, `-` for missing correlation IDs; native changes require restart).

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `level` | `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL` | `"INFO"` | Case-insensitive (`WARN`/`FATAL` aliases; Rust maps `CRITICAL` → `ERROR`) |
| `format` | common format string | exact string below | Uniform header; custom formats fail validation (legacy auto-normalizes) |
| `output` | `"stdout"`, `"stderr"`, `"file"`, or path | `"stdout"` | `"file"` writes `{storage.workspace}/log/openviking.log` |
| `rotation`, `rotation_days`, `rotation_interval` | bool / int / `"midnight"`, `"H"`, `"D"`, `"W0"`–`"W6"` | `true` / `3` / `"midnight"` | Python file rotation + Rust reopen signal (C++ file sink does not rotate) |

```text
%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s
```

## Troubleshooting

| Symptom | Check |
|---|---|
| `Invalid API key` | Verify `api_key`, `api_base`, provider permissions, and exported `${NAME}` env vars |
| `Vector dimension mismatch` | Match `embedding.*.dimension` and `storage.vectordb.dimension` to model output and existing collection |
| `VLM request timeout` | Check network access, raise `vlm.timeout`, tune `vlm.max_retries`, or lower `vlm.max_concurrent` |
| `Rate limit exceeded` (`429`) | Lower `embedding.max_concurrent` / `vlm.max_concurrent`, keep small `max_retries` (or `0`), or raise quota |
| PostgreSQL PathLock errors | Verify native binding (`ragfs/postgres`), exported `postgres_dsn_env`, UTF8 DB, role privileges, and matching `service_name` |

## Related Pages

- [Client Configuration (`ovcli.conf`)](./client.md)
- [Gateway Configuration](./gateway.md)
- [`openviking-server` CLI Reference](../cli/openviking-server.md)
- [Self-Hosted Deployment](../../operate/deployment/self-hosted.md)
- [Storage and Cache](../../operate/storage/storage-and-cache.md)
- [Vector Backends](../../operate/storage/vector-backends.md)
