---
description: "Complete example-driven reference for OpenViking server configuration (ov.conf): models, storage, vector backends, server roles, and operations."
---

# Server Configuration (`ov.conf`)

OpenViking Server reads its JSON configuration file `ov.conf` at startup. For first-time setup, run `openviking-server init`, then verify environment and model connectivity with `openviking-server doctor`.

> **Complete JSON Schema**: [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) (auto-exported from `OpenVikingConfig` and validated in CI). Associate it via `json.schemas` in your editor for autocomplete and validation.

## Minimal Example

Minimal working `ov.conf` (activate models in the [Volcano Ark Model Console](https://console.volcengine.com/ark/region:ark+cn-beijing/model) and create a key in [API Key Management](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey), or run `openviking-server init` for browser sign-in — see [Cloud Providers](../../operate/deployment/cloud-providers.md)). Subsequent sections provide standalone fragments to merge into the same file; unknown fields are ignored with a startup `WARNING`, **except under `gateway`** (where unknown keys fail validation).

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

## Loading Order, Env Expansion, and Scope

**Lookup order**: `--config /path/to/ov.conf` → `OPENVIKING_CONFIG_FILE` → `~/.openviking/ov.conf` → `/etc/openviking/ov.conf`.

- **Environment variables**: `${NAME}` expands from process environment at load time; missing variables abort startup and report only the variable name and key path. `$NAME` and `${NAME:-default}` are left literal.
- **Applying edits**: `ov.conf` is read only at startup. Single-worker servers support **Save & Restart** in Studio (`POST /api/v1/admin/restart`; switch to raw file mode when `${NAME}`/`%VAR%` literals are present); multi-worker deployments restart through your orchestrator.
- **Runtime overrides**: Admin APIs (`PATCH /api/v1/admin/configuration` and account-level endpoints) never mutate `ov.conf`; changes persist via `runtime_config` using tri-state semantics (omit = keep, value = set/replace, `null` = clear). See [Admin API](../api/admin.md).

| Scope | Keys | Lifecycle | Effective Behavior |
|---|---|---|---|
| Cluster | `agent_evolution` | Dynamic | ROOT only; cluster-wide default |
| Account | `feishu`, `agent_evolution` | Dynamic | ROOT or account ADMIN; missing `feishu` falls back to cluster, configured `feishu` falls back on `domain` only |
| Account | `github`, `acl` | Dynamic | ROOT or account ADMIN; no cluster fallback |
| Account | `output_language_override`, `memory.extraction_enabled` | Dynamic | ROOT or account ADMIN; `null` uses cluster default, `""` forces auto-detect |
| Account | `vlm`, `query_planner`, `parser_api.api_key` | Dynamic | ROOT only; planner order: account `query_planner` → account `vlm` → cluster `query_planner` → cluster `vlm` |
| Account | `embedding` | Mixed | ROOT only; credentials/retries/concurrency/circuit breaker update dynamically, model/vector space are create-time only |
| Account | `vectordb` | Create-time | ROOT only on account creation; remote `volcengine`, `vikingdb`, or `http` with pre-created collections |

## Top-Level Keys

Dedicated sections below cover `embedding`, `vlm`, `query_planner`, `rerank`, `rules`, `retrieval`, `grep`, `glob`, `cache`, `storage`, `server`, `memory`, `expiry`, `queue_workers`, `parsers`, `parser_api`, `compile_api`, `bot`, `encryption`, `log`, and `runtime_config`. Other top-level keys:

| Key | Type / Values | Default | Purpose |
|---|---|---|---|
| `service_name` | string | `"openviking-server"` | Deployment identifier isolating coordination, relational tables, and Redis namespaces |
| `default_account`, `default_user` | string | `"default"` | Default account and user context |
| `enable_default_resources` | boolean | `true` | Provision default local Embedding/VectorDB and default account; disable for `api_key` mode without cluster resources |
| `output_language_override` | string | `""` | Force summary and memory output language (`""` = auto-detect) |
| `allow_private_networks` | boolean | `false` | Allow fetching private-network URLs (loopback, link-local, and cloud metadata IPs remain blocked) |
| `semantic`, `connector`, `git`, `telemetry` | object | Built-in / off | L0/L1 length limits, external Connector, snapshot backend (`local`/`s3`), OTel tracing |
| `oauth`, `gateway`, `prompts`, `ingest` | object | Off / default | See [OAuth](../../operate/security/oauth.md), [Gateway Config](./gateway.md), [Prompts](../../features/prompts.md), [Log Ingestion](../../agents/log-ingestion.md) |

## Model Configuration

### Volcengine Ark / BytePlus ModelArk Endpoints and Default Models

Before configuring, activate your models in the [Volcano Ark Model Console](https://console.volcengine.com/ark/region:ark+cn-beijing/model) and create a key in [API Key Management](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey) (or run `openviking-server init` for browser sign-in — see [Cloud Providers](../../operate/deployment/cloud-providers.md)). See [Ark Model Releases](https://docs.volcengine.com/docs/ark/model-release-announcement?lang=zh) and [Ark Vectorization Docs](https://docs.volcengine.com/docs/ark/vectorization?lang=zh) for available models and dimensions.

| Plan / Mode | `api_base` | Default Embedding Model | Default VLM Model |
|---|---|---|---|
| Volcengine Ark Pay-as-you-go | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-embedding-vision-251215` | `doubao-seed-2-1-lite-260915` |
| Volcengine Ark Agent Plan | `https://ark.cn-beijing.volces.com/api/plan/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| Volcengine Ark Coding Plan | `https://ark.cn-beijing.volces.com/api/coding/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| BytePlus ModelArk Pay-as-you-go | `https://ark.ap-southeast.bytepluses.com/api/v3` | `skylark-embedding-vision-251215` | `seed-2-0-lite-260428` |
| BytePlus Coding Plan | `https://ark.ap-southeast.bytepluses.com/api/coding/v3` | `skylark-embedding-vision` | `dola-seed-2.0-lite` |

> Subscription plans must use their dedicated plan endpoint and undated model IDs; calling `/api/v3` bills pay-as-you-go instead of consuming plan quota.

**Ordered Credential Failover (`credentials`)**: `vlm`, `query_planner`, and `embedding.{dense,sparse,hybrid}` support an ordered `credentials` array (index `0` has highest priority; omitted `model` inherits parent; unsupported on `rerank`):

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

Configures `dense`, `sparse`, and `hybrid` embeddings (defaults to embedded local `bge-small-zh-v1.5-f16`, dimension `512`). Hybrid search requires a `volcengine` or `vikingdb` `hybrid`/`sparse` channel plus `storage.vectordb.sparse_weight > 0`.

**Volcengine Ark Hybrid (Recommended):**

```json
{
  "embedding": {
    "hybrid": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024,
      "input": "multimodal"
    },
    "max_concurrent": 10,
    "max_retries": 3
  }
}
```

**Volcengine VikingDB Embedding:**

```json
{
  "embedding": {
    "dense": {
      "provider": "vikingdb",
      "model": "bge_large_zh",
      "dimension": 1024,
      "ak": "${VOLCENGINE_AK}",
      "sk": "${VOLCENGINE_SK}",
      "region": "cn-beijing"
    }
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `<channel>.provider` | `"local"` | `volcengine`, `vikingdb`, `openai`, `azure`, `gemini`, `ollama`, `jina`, `voyage`, `dashscope`, `minimax`, `cohere`, `litellm`, `local` (only `volcengine`/`vikingdb` support `sparse`/`hybrid`) |
| `<channel>.dimension` / `input` / `batch_size` | Model default / `"text"` / — | Vector dimension (`local` fixed `512`); `"multimodal"` supports image/text search; batch size |
| `max_concurrent` / `max_retries` | `10` / `3` | Document indexing concurrency and transient retries (`429` backs off `5s`–`120s`; others `0.5s`–`8s`) |
| `text_source` / `max_input_tokens` | `"content_only"` / `4096` | `"content_only"` or `"summary_first"`; estimated input token cap |
| `circuit_breaker.{failure_threshold, reset_timeout, max_reset_timeout}` | `5` / `60` / `600` | Consecutive failures to trip circuit breaker and half-open probe backoff (seconds) |

<details>
<summary><b>Other Embedding Providers (OpenAI, Azure, Gemini, Ollama, Jina, Voyage, etc.)</b></summary>

| `provider` | `api_base` / Auth | Example `model` | `dimension` | Key Extra Fields |
|---|---|---|---|---|
| `openai` | `https://api.openai.com/v1`, `api_key` | `text-embedding-3-small` | `1536` | `encoding_format: "float"`, `extra_body` |
| `azure` | `https://<res>.openai.azure.com`, `api_key` | `<deployment>` | `3072` | `api_version: "2025-01-01-preview"`, `encoding_format: "float"` |
| `gemini` | `api_key` (`google-genai>=1.39.0`) | `gemini-embedding-2` | `3072` | `query_param`, `document_param` |
| `ollama` | `http://127.0.0.1:11434/v1`, `api_key: "ollama"` | `nomic-embed-text` | `768` | — |
| `jina` / `voyage` | `api_key` (Voyage: `https://api.voyageai.com/v1`) | `jina-embeddings-v5-text-small` / `voyage-4-lite` | `1024` | — |
| `local` | Requires `pip install "openviking[local-embed]"` | `bge-small-zh-v1.5-f16` | `512` | `cache_dir`, `model_path` |

Other supported providers (`dashscope`, `minimax`, `cohere`, `litellm`) take `provider`, `api_base`, and credentials; see JSON Schema for provider-specific options.

</details>

### `vlm`

Vision-language model used for L0/L1 summaries, memory extraction, and optional audio/video understanding.

**Volcengine Ark (with optional audio/video `media`):**

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "model": "doubao-seed-2-1-lite-260915",
    "thinking": false,
    "max_concurrent": 32,
    "max_retries": 3,
    "timeout": 600,
    "media": {
      "enabled": true,
      "max_concurrent": 2,
      "video_fps": 1.0
    }
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `provider` | — | `volcengine`, `openai`, `openai-codex`, `kimi`, `glm`, `litellm` |
| `thinking` / `temperature` / `reasoning_effort` | `false` / `null` / unset | Volcengine Ark thinking toggle; temperature; OpenAI/Kimi/GLM/Codex reasoning effort |
| `max_concurrent` / `max_retries` / `timeout` | `32` / `3` / `600.0` | Concurrency cap, transient retries, and per-request timeout (seconds) |
| `credentials` / `failback_timeout_seconds` / `failback_request_count` | `[]` / `600` / `50` | Ordered credential failover and primary failback thresholds |
| `backup` | `null` | Single-level fallback VLM config (no nested `backup`) |
| `extra_headers` / `extra_request_body` / `keepalive_expiry` | `{}` / `{}` / SDK default | Custom headers, extra JSON body, and idle keep-alive (`0` disables reuse) |
| `media.{enabled, max_concurrent, file_processing_timeout, file_poll_interval, video_fps}` | `false` / `2` / `1800` / `3` / `1.0` | Audio/video understanding (`video_fps` `0.2`–`5.0`); Ark supports `MP3`/`WAV`/`AAC`/`M4A` and `MP4`/`AVI`/`MOV` |

<details>
<summary><b>Other VLM Providers (OpenAI, Codex, Kimi, GLM, Ollama)</b></summary>

| Scenario | `provider` | `api_base` | Example `model` | Key Fields |
|---|---|---|---|---|
| OpenAI / OpenAI-compatible | `openai` | `https://api.openai.com/v1` | `gpt-5.4` | `api_key`, `reasoning_effort` |
| OpenAI Codex (OAuth / API Key) | `openai-codex` | `https://chatgpt.com/backend-api/codex` or `https://api.openai.com/v1` | `gpt-5.6-terra` / `gpt-5.4` | Omit `api_key` with OAuth; supports `reasoning_effort` |
| Kimi Coding / GLM Coding | `kimi` / `glm` | `https://api.kimi.com/coding` / `https://api.z.ai/api/coding/paas/v4` | `kimi-code` / `glm-5v-turbo` | `api_key` |
| Local Ollama (via LiteLLM) | `litellm` | `http://127.0.0.1:11434` | `ollama/llama3.1` | `api_key: "ollama"`, `extra_request_body: {"think": false}` |

</details>

### `query_planner`

Optional lightweight model for `search()` intent analysis, query expansion, and recall digest rewriting (same schema as `vlm`; falls back to `vlm` when omitted). Use a lightweight Volcengine Ark model or OpenViking's local fine-tuned Ollama model (matches built-in prompt automatically):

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

No separate toggle; configuring valid provider credentials enables reranking.

**Volcengine VikingDB Rerank (Recommended):**

```json
{
  "rerank": {
    "provider": "vikingdb",
    "ak": "${VOLCENGINE_AK}",
    "sk": "${VOLCENGINE_SK}",
    "region": "cn-beijing",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028",
    "threshold": 0.1,
    "timeout": 30
  }
}
```

> For BytePlus VikingDB, set `"region": "ap-southeast-1"` and `"host": "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com"`.

| Field | Default | Notes |
|---|---|---|
| `provider` | `null` (auto-detected) | `vikingdb`, `openai`, `cohere`, `litellm`, `jev` |
| `ak` / `sk` / `region` / `host` / `model_name` / `model_version` | `cn-beijing` / `doubao-seed-rerank` / `251028` | VikingDB Rerank credentials and model |
| `api_key` / `api_base` / `model` / `extra_headers` | — | OpenAI-compatible, Cohere, LiteLLM, and Jev credentials/endpoints |
| `threshold` / `max_input_tokens` / `timeout` | `0.1` / `0` / `30.0` | Minimum rerank score (`0.0`–`1.0`); input token cap (`0` or `>= 128`); timeout (s) |
| `api_url` / `mode` / `candidates_visible` / `log_payloads` | `null` / `"noul"` / `false` / `false` | Jev-only (`mode`: `"noul"` or `"choice"`) |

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

- Omitting `compiler` falls back to account VLM (with `thinking=true`); `compiler_context_window: 0` auto-detects window size.
- `jev_rule_matcher.provider` supports `typesafe`, `vercel`, `openrouter`, and `custom` (`custom` requires `api_base` and `model`); when omitted or unavailable, matching passes without calling VLM.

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

| Field | Values / Default | Notes |
|---|---|---|
| `retrieval.enable_intent` / `apply_rerank_to_context` | `true` / `false` | Run intent planning when `search()` includes `session_id`; apply `rerank` before context quotas |
| `retrieval.recall_intent_timeout_s` / `recall_rewrite_timeout_s` | `5.0` / `30.0` | Intent and digest rewrite timeouts (both degrade gracefully on timeout) |
| `grep.engine` / `switch_to_remote_threshold` | `"auto"` (`"auto"`/`"fulltext"`/`"fs"`) / `10000` | `"auto"` switches to remote full-text filtering above threshold; `"fulltext"` always tries remote first; falls back to filesystem on failure |
| `glob.engine` / `switch_to_remote_threshold` | `"fs"` (`"fs"`/`"auto"`) / `100` | `"auto"` uses remote `path_glob` on backends that support it (such as VikingDB) above threshold |

> VikingDB full-text grep pre-filters candidate files before exact regex matching on source text; indexed `content` truncates at **1 MB** (source files remain intact). Sessions and delegated scopes always scan the filesystem.

## Cache and Storage

### `cache` (Shared `CacheRuntime`)

Top-level `cache.instances` (must include `default`) is shared by CacheFS, QueueFS, PathLock, AGFS coordination, multi-write metadata, distributed `expiry`, and `redis_mysql`; connections are only opened when referenced.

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
      "cachefs": { "backend": "cache", "instance": "default" },
      "queuefs": { "backend": "cache", "instance": "default" },
      "coordination": { "provider": "cache", "instance": "default" },
      "pathlock": { "provider": "cache", "instance": "default", "lock_expire_secs": 30.0 }
    }
  }
}
```

- `provider` supports `"redis"` (`mode`: `standalone` / `cluster` / `sentinel`; TLS via `rediss://`; `command_timeout_ms` must be `> 0`) or `"dynamic"` (C ABI `.so`, CacheFS/QueueFS only). See [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md).

### `storage.agfs` (File & Object Storage)

**Volcengine TOS Object Storage (Recommended, S3-compatible):**

```json
{
  "storage": {
    "workspace": "./data",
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

> Other S3-compatible stores adjust a few keys as needed (e.g., MinIO / AWS S3 keep `use_path_style: true` and `directory_marker_mode: "empty"`); local dev uses default `backend: "local"`, mounted NAS uses `"local_to_nas"`.

**Distributed PathLock, QueueFS, and Multi-Write Backups:**

```json
{
  "storage": {
    "agfs": {
      "backend": "local",
      "coordination": { "provider": "cache", "instance": "default" },
      "pathlock": { "provider": "postgres", "postgres_dsn_env": "OV_PATHLOCK_PG_DSN", "lock_expire_secs": 30.0 },
      "queuefs": { "mode": "shared", "backend": "postgres", "postgres_dsn_env": "OV_QUEUE_PG_DSN", "postgres_lease_seconds": 60 },
      "backups": {
        "initial_partitions": 16,
        "checkpoint_interval_secs": 86400,
        "provider": "filesystem",
        "items": [{ "name": "dr-backup", "backend": "local", "params": { "workspace": "./data/backup" } }]
      }
    }
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `storage.workspace` / `skip_process_lock` / `parse_output.mode` | `"./data"` / `false` / `"agfs"` | Data root; skip `.openviking.lock` (does not enable multi-process writes); intermediate parser staging (`"agfs"`/`"local"`) |
| `agfs.backend` / `timeout` | `"local"` / `10.0` | `"local"`, `"local_to_nas"` (parallel dir walk), `"s3"`, `"memory"` |
| `agfs.cachefs.{backend, instance, shared_redis_ttl_seconds}` | `"local"` / `"default"` / `0` | Read query cache; tighten cache TTL when sharing Redis with QueueFS/PathLock |
| `agfs.coordination.provider` | `"memory"` | Watch leader & version coordination: `"memory"`, `"sqlite"` (never on NFS/EFS), `"cache"` (required multi-node) |
| `agfs.pathlock.provider` | `"filesystem"` | `"filesystem"`, `"memory"`, `"sqlite"` (never on NFS), `"postgres"` (PG 13+ UTF8, auto-init), `"cache"` (Redis) |
| `agfs.queuefs.{mode, backend}` | `"shared"` / `"sqlite"` | `mode`: `"shared"`/`"worker"`; `backend`: `"sqlite"`, `"cache"`, `"postgres"`, `"memory"` (defaults to `sqlite`) |

### `storage.vectordb`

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

**Other Backend Example (`pgvector` / `local` + `cuvs`), see [Vector Backends](../../operate/storage/vector-backends.md):**

```json
{
  "storage": {
    "vectordb": {
      "backend": "pgvector",
      "name": "context",
      "dimension": 1024,
      "pgvector": {
        "host": "${OV_PG_HOST}",
        "port": 5432,
        "user": "${OV_PG_USER}",
        "password": "${OV_PG_PASSWORD}",
        "db_name": "openviking",
        "index_type": "hnsw"
      }
    }
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `backend` | `"local"` | `volcengine`, `vikingdb`, `local`, `pgvector`, `cuvs`, `http`, `opengauss` |
| `name` / `project` / `distance_metric` | `"context"` / `"default"` / `"cosine"` | Collection, project, and distance metric (`"cosine"`/`"l2"`/`"ip"`) |
| `dimension` / `sparse_weight` / `enable_path_glob` | `0` (from embedding) / `0.0` / backend default | Dimension, sparse weight (`> 0` for hybrid), remote `path_glob` (enabled by default on VikingDB) |

### Metadata and Task Stores (`meta_store` / Relational Stores)

**Option 1: Unified `storage.meta_store`** (configures Account, Task, Watch, and Compile metadata together; supports `"sqlite"` single-host or `"http"` external service):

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

> `provider: "http"` requires `base_url`, `token`, a 32-byte base64 `encryption_key`, and explicit `storage.agfs.coordination`.

**Option 2: Individual Relational Stores** (`task_store`, `compile_store`, `watch_store` default to `"file"` and support `sqlite`, `mysql`, `postgres`; multi-instance nodes must share DB and `service_name`):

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
        "sslmode": "require"
      }
    }
  }
}
```

| Store | Init SQL (MySQL / PostgreSQL) | Extra Requirements |
|---|---|---|
| `task_store` | `openviking/service/sql/task_store_init.sql` / `task_store_postgres_init.sql` | Default table prefix `ov_tasks` |
| `compile_store` | `openviking/service/sql/compile_store_init.sql` / `compile_store_postgres_init.sql` | Default table prefix `ov_compile` |
| `watch_store` | `openviking/service/sql/001_watch_tasks.sql` / `001_watch_tasks_postgres.sql` (PG 14+) | Non-`file` backends require 32-byte base64 `credential_encryption_key` |

## HTTP Server, Roles, and Accounts (`server`)

**Production `server` Example:**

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

| Field | Default | Notes |
|---|---|---|
| `host` / `port` / `workers` | `"127.0.0.1"` / `1933` / `1` | Bind address, port, and Uvicorn workers |
| `roles` | `["api", "queue_worker", "scheduler"]` | Composable roles (`--roles` overrides): `api` (HTTP/MCP/Studio), `queue_worker` (queues), `scheduler` (periodic scans) |
| `auth_mode` / `root_api_key` | Auto-inferred / `null` | `"dev"`, `"api_key"`, `"trusted"`, `"oidc"`, `"ldap"` (see [Authentication](../../operate/security/authentication.md)) |
| `executor_threads` / `timeout_keep_alive` | `64` / `5` | Thread pool cap and idle keep-alive (set above upstream LB idle timeout) |
| `with_bot` / `bot_api_url` | `false` / `"http://localhost:18790"` | Managed VikingBot proxy and endpoint |
| `public_base_url` / `upload_signed_ttl_seconds` | `null` / `600` | Public MCP base URL (`OPENVIKING_PUBLIC_BASE_URL` takes precedence) and signed URL TTL |
| `enable_task_history_cleanup` / `gc_freeze_on_startup` | `true` / `true` | Clean expired task history every 5 min (set `false` on read replicas); run `gc.freeze()` after boot |
| `agent_evolution.enabled` / `user_config_defaults` | `false` / defaults | Cluster default for case/trajectory/experience extraction; deployment user defaults (`privacy`, `auto_commit_policy`) |

> Role constraints: OAuth and embedded Gateway require **all three roles in one process**; split VikingBot Skill Compile requires `compile_api.base_url` on both nodes.

**Account Store (`server.account_store`)**: defaults to `"file"` (read replicas set `params.read_only: true`); multi-instance production supports `postgres`, `mysql`, `redis_mysql`, and `sqlite` (SQL schemas under `openviking/server/account_stores/sql/`):

```json
{
  "server": {
    "account_store": {
      "provider": "postgres",
      "params": {
        "host": "${OV_PG_HOST}",
        "port": 5432,
        "user": "${OV_PG_USER}",
        "password": "${OV_PG_PASSWORD}",
        "database": "openviking",
        "credential_storage": "hash",
        "credential_lookup_key": "${OV_CREDENTIAL_KEY}"
      }
    }
  }
}
```

**Tool Output Externalization, Usage Audit, and Usage Reporter:**

```json
{
  "server": {
    "tool_output_externalization": {
      "enabled": true,
      "threshold_chars": 20000,
      "preview_chars": 2000,
      "failure_mode": "preserve_raw"
    },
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
          "lock_timeout_ms": 1000
        }
      }
    },
    "usage_reporter": {
      "enabled": true,
      "sinks": [
        {
          "type": "file_log",
          "config": { "path": "./data/log/usage.jsonl", "rotation_interval_hours": 1, "backup_count": 168 }
        }
      ]
    }
  },
  "runtime_config": { "source": "file" }
}
```

> `usage_audit` defaults to `sqlite`; switching to `postgres` requires applying `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql` (`002_usage_audit_deletion_fence.sql` on v1 upgrade). `usage_reporter` also supports `type: "custom"` (`class_path`).

## Memory, Auto-Commit, and Distributed Expiry (`memory` / `expiry`)

```json
{
  "memory": {
    "extraction_enabled": true,
    "eager_prefetch": true,
    "prefetch_search_topn": 5,
    "session_skill_extraction_enabled": false,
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
    "session_consumer_concurrency": 8
  },
  "server": {
    "user_config_defaults": {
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

- `memory.session_auto_commit.idle_backend` defaults to `"local"`; setting `"redis"` requires top-level `expiry` pointing to a `provider: "redis"` cache instance with `default_ttl_seconds: 0`.
- `auto_commit_policy` can be overridden per session via session APIs (`idle_timeout_seconds`: `0` disables or `300`–`604800`).

## Queue Workers, Parsers, and External Services

**Worker Concurrency and Built-In Parsers:**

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
    "pdf": {
      "strategy": "auto",
      "mineru_endpoint": "https://mineru.net/api/v4",
      "mineru_token": "${MINERU_TOKEN}",
      "mineru_timeout": 300.0
    },
    "code": {
      "extract_functions": true,
      "extract_classes": true,
      "max_token_limit": 50000
    },
    "directory": {
      "preserve_structure": true,
      "max_depth": 10,
      "max_concurrent": 4
    },
    "feishu": {
      "app_id": "${FEISHU_APP_ID}",
      "app_secret": "${FEISHU_APP_SECRET}",
      "domain": "https://open.feishu.cn",
      "download_images": true
    },
    "anydoc": { "enabled": true }
  }
}
```

**External Parser API, Remote Compile, and Bot Compile Concurrency:**

```json
{
  "parser_api": {
    "enable": true,
    "host": "https://parser.example.com",
    "api_key": "${PARSER_API_KEY}",
    "extensions": ["pdf", "docx", "pptx"],
    "enable_feishu_url": false,
    "response_timeout_seconds": 1800
  },
  "compile_api": {
    "base_url": "https://compile.example.com",
    "gateway_token": "${COMPILE_GATEWAY_TOKEN}",
    "poll_interval_ms": 30000
  },
  "bot": {
    "compile": {
      "worker_concurrency": 3,
      "shuffle_batch_size": 4
    }
  }
}
```

> In multi-tenant deployments, configure `settings.parser_api.api_key` per account; total `bot.compile` concurrency remains bounded by `vlm.max_concurrent`.

## Encryption and Logging (`encryption` / `log`)

### `encryption`

At-rest encryption protects new writes with per-tenant keys without auto-encrypting existing plaintext; see [Encryption & Public Access](../../operate/security/encryption-and-proxy.md).

**Volcengine KMS (Recommended for Production):**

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
    "api_key_hashing": { "enabled": true }
  }
}
```

**Local Key Example** (for self-managed KMS such as HashiCorp `vault`, see [Encryption & Public Access](../../operate/security/encryption-and-proxy.md)):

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

| Field | Default | Notes |
|---|---|---|
| `enabled` / `provider` | `false` / `"local"` | Enables file-level AES-GCM encryption; providers: `"volcengine_kms"`, `"local"`, `"vault"` |
| `api_key_hashing.enabled` | `false` | File account store only: Argon2id one-way API key hashing (independent of file encryption) |

### `log`

Controls Python, Rust, and C++ logging uniformly (UTC milliseconds, single-line escaped; native component changes require restart):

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

- `level`: `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`; `output`: `"stdout"`, `"stderr"`, `"file"` (`{storage.workspace}/log/openviking.log`), or custom path; `rotation_interval`: `"midnight"`, `"H"`, `"D"`, `"W0"`–`"W6"`.

## Common Troubleshooting

| Symptom | What to Check |
|---|---|
| `Invalid API key` | Verify `api_key`, `api_base` (pay-as-you-go vs plan endpoint), account permissions, and exported `${NAME}` env vars |
| `Vector dimension mismatch` | Match `embedding.*.dimension`, `storage.vectordb.dimension`, model output, and existing collection schema |
| `VLM request timeout` | Check network reachability, raise `vlm.timeout`, or reduce `vlm.max_concurrent` |
| `Rate limit exceeded` (`429`) | Lower `embedding.max_concurrent` / `vlm.max_concurrent` or request higher Ark quota |
| PostgreSQL PathLock error | Verify native `ragfs/postgres` binding, exported `postgres_dsn_env`, UTF8 encoding, and consistent `service_name` |

## Related Documentation

- [Client Configuration (`ovcli.conf`)](./client.md) · [Gateway Configuration](./gateway.md)
- [`openviking-server` CLI Reference](../cli/openviking-server.md) · [Self-Hosted Deployment](../../operate/deployment/self-hosted.md)
- [Vector Backends](../../operate/storage/vector-backends.md) · [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md)
