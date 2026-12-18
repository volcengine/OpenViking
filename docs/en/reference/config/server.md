---
description: "Minimal example, per-module JSON snippets, and complete field reference tables for OpenViking Server (ov.conf)."
---

# Server Configuration (`ov.conf`)

OpenViking Server reads its JSON configuration file `ov.conf` at startup. For first-time setup, run `openviking-server init`, then verify environment and model connectivity with `openviking-server doctor`.

```bash
# Lookup order: --config → OPENVIKING_CONFIG_FILE → ~/.openviking/ov.conf → /etc/openviking/ov.conf
export OPENVIKING_CONFIG_FILE=/path/to/ov.conf
openviking-server --config /path/to/ov.conf
```

- **Environment variables**: `${NAME}` expands from the process environment at load time; missing variables abort startup and report only the variable name and key path. `$NAME` and `${NAME:-default}` stay literal.
- **Applying edits**: `ov.conf` is read only at startup. Single-worker servers support **Save & Restart** in Studio (`POST /api/v1/admin/restart`; switch to raw file mode when `${NAME}`/`%VAR%` literals are present); multi-worker deployments restart via your orchestrator. Unknown fields log a startup `WARNING` and are ignored, **except under `gateway`** (which fails validation).
- **Complete JSON Schema**: [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) (auto-exported from Pydantic and verified in CI; map it via editor `json.schemas` for autocomplete).

## Minimal Example

Before launching, activate models in the [Volcano Ark Model Console](https://console.volcengine.com/ark/region:ark+cn-beijing/model) and create keys in [API Key Management](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey) (see [Cloud Providers](../../operate/deployment/cloud-providers.md) for plan endpoints, default model IDs, and browser sign-in):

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

## Models (`embedding` / `vlm` / `query_planner` / `rerank`)

All four blocks validate independently; omitting `query_planner` falls back to `vlm`, and configuring valid credentials automatically enables `rerank`:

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

**`embedding` Fields** (channels: `dense`, `sparse`, `hybrid`; hybrid search uses `hybrid` or `dense` + `sparse` with `storage.vectordb.sparse_weight > 0`):

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `max_concurrent` | integer (`>= 1`) | `10` | Max concurrent document indexing calls (queries uncapped) |
| `max_retries` | integer (`>= 0`) | `3` | Transient retries (`429` backoff `5s`–`120s`; others `0.5s`–`8s`) |
| `text_source` | `"content_only"` / `"summary_first"` | `"content_only"` | Source text for indexing (raw content vs summary first) |
| `max_input_tokens` | integer | `4096` | Estimated token cap when embedding raw content |
| `circuit_breaker` | object | `failure_threshold: 5`, `reset_timeout: 60`, `max_reset_timeout: 600` | Circuit breaker threshold and half-open probe backoff (s) |
| `<channel>.provider` | `volcengine`, `vikingdb`, `openai`, `azure`, `gemini`, `ollama`, `jina`, `voyage`, `dashscope`, `minimax`, `cohere`, `litellm`, `local` | `"local"` | Only `volcengine` and `vikingdb` support `sparse`/`hybrid` |
| `<channel>.model` / `api_base` / `api_key` | string | — | Model ID, endpoint, and key (`vikingdb` uses `ak`, `sk`, `region`) |
| `<channel>.dimension` | integer (`> 0`) | Model default | Vector dimension matching model and collection (`local` fixed `512`) |
| `<channel>.input` | `"text"` / `"multimodal"` | `"text"` | `"multimodal"` supports text, images, and image-to-image search |
| `<channel>.batch_size` | integer | — | Request batch size |
| `<channel>.encoding_format` / `extra_body` | `"float"`\|`"base64"` / object | — | OpenAI / Azure compatible gateways only |
| `<channel>.credentials` | array | `[]` | Ordered failover credentials (index `0` highest priority) |

**`vlm` / `query_planner` Fields:**

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `volcengine`, `openai`, `openai-codex`, `kimi`, `glm`, `litellm` | — | Model backend (`openai-codex` uses Responses API) |
| `model` / `api_base` / `api_key` | string | — | Model ID, endpoint, and key (omit `api_key` for Codex OAuth) |
| `thinking` | boolean | `false` | Volcengine Ark thinking mode toggle |
| `temperature` | float / `null` | `null` | Sampling temperature (`null` omits field and uses provider default) |
| `reasoning_effort` | string | Unset | Reasoning effort for `openai`, `azure`, `kimi`, `glm`, `openai-codex` |
| `max_concurrent` / `max_retries` | integer | `32` / `3` | Concurrency cap and transient retries (`0` disables) |
| `timeout` / `keepalive_expiry` | float (s) | `600.0` / SDK default | Per-request timeout; OpenAI-compatible idle keep-alive (`0` disables reuse) |
| `extra_headers` / `extra_request_body` | object | `{}` | Custom headers and extra completion body (e.g., Ollama `{"think": false}`) |
| `credentials` / `backup` | array / object | `[]` / `null` | Ordered failover credentials (`failback_timeout_seconds: 600`, `failback_request_count: 50`); single-level fallback VLM |
| `media.enabled` / `max_concurrent` / `video_fps` | bool / int / float | `false` / `2` / `1.0` | Audio/video understanding toggle, concurrency, and FPS (`0.2`–`5.0`; `file_processing_timeout: 1800`) |

**`rerank` Fields:**

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `provider` | `vikingdb`, `openai`, `cohere`, `litellm`, `jev` / `null` | `null` | Auto-detected from credentials when omitted; no `credentials` or `max_retries` |
| `ak` / `sk` / `region` / `host` | string | `region: "cn-beijing"` | VikingDB auth and data host (BytePlus uses `ap-southeast-1` + host) |
| `model_name` / `model_version` | string | `doubao-seed-rerank` / `251028` | VikingDB Rerank model name and version |
| `api_key` / `api_base` / `model` | string | — | OpenAI-compatible, Cohere, LiteLLM, and Jev credentials/endpoints |
| `threshold` | float (`0.0`–`1.0`) | `0.1` | Min rerank score (filters rerank score only; request `score_threshold` wins) |
| `max_input_tokens` / `timeout` | int (`0` or `>= 128`) / float | `0` / `30.0` | Max tokens per query-doc pair (`0` no truncation); timeout (s) |
| `api_url` / `mode` / `candidates_visible` | URL / `"noul"`\|`"choice"` / bool | `null` / `"noul"` / `false` | Jev-only (`choice` recommends `threshold: 0`) |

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

<details>
<summary><b>Other Model Providers (OpenAI, Azure, Codex, Gemini, Kimi, GLM, Ollama, etc.)</b></summary>

| Role | `provider` | `api_base` / Auth | Example `model` | Key Extra Fields |
|---|---|---|---|---|
| Embedding | `vikingdb` | `ak`, `sk`, `region: "cn-beijing"` | `bge_large_zh` | `dimension: 1024` |
| Embedding | `openai` / `azure` | `https://api.openai.com/v1` / Azure endpoint | `text-embedding-3-small` | `encoding_format: "float"`, `extra_body` |
| Embedding | `gemini` / `ollama` / `jina` / `voyage` | Provider `api_key` (Ollama: `http://127.0.0.1:11434/v1`) | `gemini-embedding-2` / `nomic-embed-text` | Gemini uses `query_param`/`document_param` |
| Embedding | `local` | Requires `pip install "openviking[local-embed]"` | `bge-small-zh-v1.5-f16` | Fixed `dimension: 512` |
| VLM | `openai` / `openai-codex` | `https://api.openai.com/v1` or Codex OAuth | `gpt-5.4` / `gpt-5.6-terra` | `reasoning_effort`; omit `api_key` with OAuth |
| VLM | `kimi` / `glm` / `litellm` (Ollama) | Plan endpoint or `http://127.0.0.1:11434` | `kimi-code` / `glm-5v-turbo` / `ollama/llama3.1` | Ollama: `extra_request_body: {"think": false}` |
| Rerank | `openai` / `cohere` / `litellm` / `jev` | Provider `api_key` (`openai` also requires `api_base`) | Per provider | `jev` supports `api_url`, `mode: "noul"\|"choice"` |

Other compatible providers (`dashscope`, `minimax`, `cohere`, `litellm`) take `provider`, `api_base`, and credentials. See [Cloud Providers](../../operate/deployment/cloud-providers.md) for BytePlus ModelArk and VikingDB endpoints.

</details>

## Storage and Cache (`storage` / `cache`)

Single-host deployments use `local` file/vector storage with a unified `storage.meta_store` (`sqlite`) covering Account, Task, Watch, and Compile metadata together (when `meta_store` is set, do not configure `task_store`, `compile_store`, `watch_store`, or `server.account_store.provider` separately):

```json
{
  "storage": {
    "workspace": "./data",
    "agfs": { "backend": "local" },
    "vectordb": { "backend": "local", "name": "context" },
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

**`storage` and `cache` Fields:**

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `storage.workspace` | path | `"./data"` | Local data root directory |
| `storage.agfs.backend` | `"local"`, `"local_to_nas"`, `"s3"`, `"memory"` | `"local"` | Primary file backend (`"local_to_nas"` enables parallel grep on NAS; `"s3"` supports Volcengine TOS, etc.) |
| `storage.agfs.s3` | object | — | `bucket`, `region`, `endpoint`, `access_key`, `secret_key`, `prefix`, `use_ssl: true`, `use_path_style` (`false` for TOS, `true` for MinIO/AWS), `directory_marker_mode` (`"nonempty"` for TOS), `cache_enabled` (`false` multi-process) |
| `storage.agfs.cachefs` | object | `backend: "local"` | Query cache layer; set `backend: "cache"` to share Redis |
| `storage.agfs.coordination` | object | `provider: "memory"` | Watch leader & version coordination: `"memory"`, `"sqlite"` (never NFS), `"cache"` (required multi-node) |
| `storage.agfs.pathlock` | object | `provider: "filesystem"`, `lock_expire_secs: 30.0` | Path locks: `"filesystem"`, `"memory"`, `"sqlite"` (never NFS), `"postgres"` (`postgres_dsn_env`), `"cache"` (Redis) |
| `storage.agfs.queuefs` | object | `mode: "shared"`, `backend: "sqlite"` | Task queue: `"sqlite"`, `"cache"`, `"postgres"` (`postgres_dsn_env`, `postgres_lease_seconds: 60`), `"memory"` |
| `storage.agfs.backups` | object / `null` | `null` | V2 async multi-write backups; see [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md) |
| `storage.vectordb.backend` | `local`, `volcengine`, `vikingdb`, `pgvector`, `cuvs`, `http`, `opengauss` | `"local"` | Vector backend (Volcengine VikingDB recommended for production; BytePlus, `pgvector`, `cuVS` in [Vector Backends](../../operate/storage/vector-backends.md)) |
| `storage.vectordb.name` / `project` | string | `"context"` / `"default"` | Collection name and project |
| `storage.vectordb.distance_metric` / `dimension` | `"cosine"`\|`"l2"`\|`"ip"` / int | `"cosine"` / follows Embedding | Distance metric and vector dimension |
| `storage.vectordb.sparse_weight` / `enable_path_glob` | float / bool | `0.0` / backend default | Sparse weight (`> 0` for hybrid); remote `path_glob` (enabled by default on VikingDB) |
| `storage.meta_store` | `provider`: `"sqlite"` / `"http"` | Unset (`sqlite` recommended single-host) | Unified store for Account / Task / Watch / Compile (requires 32-byte base64 `encryption_key`; `http` also takes `base_url`, `token`; cannot mix with individual stores) |
| `storage.task_store` / `compile_store` / `watch_store` | `provider`: `sqlite`, `mysql`, `postgres`, `file` | Fresh `task_store` defaults to `sqlite`; others `file` | Configure individually only when splitting databases (share DB + `service_name` multi-instance; SQL under `openviking/service/sql/`; non-`file` `watch_store` requires `credential_encryption_key`) |
| `cache.instances.<name>` | `provider`: `"redis"` / `"dynamic"` | Must include `default` | Redis `params`: `mode` (`standalone`/`cluster`/`sentinel`), `endpoints` (`redis://`/`rediss://`), `username`, `password_env`, `pool_size: 32`, `connect_timeout_ms: 10000`, `command_timeout_ms: 5000` (`> 0`), `default_ttl_seconds: 300` |

## HTTP Server, Roles, and Defaults (`server`)

```json
{
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "workers": 1,
    "roles": ["api", "queue_worker", "scheduler"],
    "auth_mode": "api_key",
    "root_api_key": "${OV_ROOT_API_KEY}",
    "public_base_url": "https://ov.your-domain.com",
    "cors_origins": ["*"],
    "temp_upload": { "default_mode": "local" },
    "user_config_defaults": {
      "privacy": { "mode": "off", "restore": true },
      "auto_commit_policy": {
        "pending_token_threshold": 150000,
        "message_count_threshold": 100,
        "idle_timeout_seconds": 86400,
        "keep_recent_count": 0
      }
    },
    "tool_output_externalization": {
      "enabled": true,
      "threshold_chars": 20000,
      "preview_chars": 2000,
      "failure_mode": "preserve_raw"
    }
  }
}
```

**`server` Fields:**

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `host` / `port` | IP / integer | `"127.0.0.1"` / `1933` | HTTP bind address and port |
| `workers` | integer (`>= 1`) | `1` | Uvicorn workers (all workers load the same `roles`) |
| `roles` | array of `api`, `queue_worker`, `scheduler` | All three | Split via `--roles`; OAuth and embedded Gateway require **all three roles in one process** |
| `auth_mode` / `root_api_key` | `"dev"`, `"api_key"`, `"trusted"`, `"oidc"`, `"ldap"` / string | Auto-inferred / `null` | Auth mode and Root API key (see [Authentication](../../operate/security/authentication.md)) |
| `executor_threads` / `timeout_keep_alive` | integer | `64` / `5` (s) | asyncio thread pool cap; idle keep-alive (set above upstream LB idle timeout) |
| `cors_origins` / `profile_enabled` | string[] / bool | `["*"]` / `false` | CORS allowlist; allow `profile=1` profiling |
| `with_bot` / `bot_api_url` | bool / URL | `false` / `"http://localhost:18790"` | Managed VikingBot API proxy and endpoint |
| `public_base_url` / `upload_signed_ttl_seconds` | URL / integer | `null` / `600` (s) | Public MCP base URL (`OPENVIKING_PUBLIC_BASE_URL` wins) and signed token TTL |
| `temp_upload` | `default_mode`: `"local"` / `"shared"` | `"local"`, `512 MiB`, `12 h` | Temp upload backend (`"shared"` required multi-replica) and retention |
| `enable_task_history_cleanup` / `gc_freeze_on_startup` | bool / bool | `true` / `true` | Clean expired task history every 5 min (`false` on read replicas); `gc.freeze()` after boot |
| `agent_evolution.enabled` | boolean | `false` | Cluster default for case / trajectory / experience extraction |
| `account_store` | `file`, `postgres`, `mysql`, `redis_mysql`, `sqlite` | Managed by `meta_store` or `"file"` | Configure only when `storage.meta_store` is not used (`read_only: true` on read replicas; SQL under `openviking/server/account_stores/sql/`; `credential_storage`: `"hash"`/`"encrypted"`) |
| `user_config_defaults` | object | Built-in defaults | Deployment defaults: `add_targets.{resource_uri, skill_uri}`, `memory_policy`, `privacy`, `auto_commit_policy` (`pending_token_threshold` `0`–`1000000`, `message_count_threshold` `0`–`1000`, `idle_timeout_seconds` `0` or `300`–`604800`, `keep_recent_count` `0`–`500`, `min_commit_interval_seconds` `0`–`604800`) |
| `tool_output_externalization` | object | `enabled: true` | Offload oversized tool outputs to `tool-results/`: `threshold_chars: 20000`, `preview_chars: 2000`, `assistant_turn_inline_budget_chars: 100000`, `assistant_turn_preview_budget_chars: 10000`, `min_preview_chars: 1000`, `failure_mode`: `"preserve_raw"`/`"reject"`/`"preview_only"` |
| `observability.usage_audit` | `backend`: `"sqlite"` / `"postgres"` | `"sqlite"` | Usage/audit store; for `"postgres"`, apply `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql` (`002_*` on upgrade) |
| `usage_reporter` | `sinks`: `file_log` / `custom` | `enabled: false` | Memory usage reporting (`file_log`: `path`, `resource_id_env`, `rotation_interval_hours: 1`, `backup_count: 168`; deduplicate on `(tenant_id, object_id)`) |

## Retrieval, Memory, and Parsers (`retrieval` / `grep` / `memory` / `parsers`)

```json
{
  "retrieval": {
    "enable_intent": true,
    "apply_rerank_to_context": false
  },
  "grep": { "engine": "auto", "switch_to_remote_threshold": 10000 },
  "glob": { "engine": "fs", "switch_to_remote_threshold": 100 },
  "memory": {
    "extraction_enabled": true,
    "eager_prefetch": true,
    "session_skill_extraction_enabled": false,
    "session_auto_commit": { "enabled": false, "idle_backend": "local" }
  },
  "queue_workers": {
    "add_resource": { "max_concurrent": 4 },
    "external_parse": { "max_concurrent": 4 },
    "reindex": { "max_concurrent": 4 },
    "session_commit": { "max_concurrent": 4 },
    "external_task": { "max_concurrent": 10 }
  },
  "parsers": {
    "pdf": { "strategy": "auto", "mineru_endpoint": null, "mineru_token": null },
    "code": { "github_domains": ["github.com", "github.example.com"] },
    "directory": { "preserve_structure": true, "max_depth": 10, "max_concurrent": 4 },
    "feishu": { "app_id": "${FEISHU_APP_ID}", "app_secret": "${FEISHU_APP_SECRET}", "domain": "https://open.feishu.cn" },
    "anydoc": { "enabled": true }
  }
}
```

**Fields:**

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `retrieval.enable_intent` / `apply_rerank_to_context` | bool / bool | `true` / `false` | Intent planning with `session_id`; apply `rerank` before context quotas |
| `retrieval.recall_intent_timeout_s` / `recall_rewrite_timeout_s` | float (s) | `5.0` / `30.0` | Intent and digest rewrite timeouts (graceful fallback on timeout) |
| `grep.engine` / `switch_to_remote_threshold` | `"auto"`\|`"fulltext"`\|`"fs"` / int | `"auto"` / `10000` | Remote full-text pre-filtering above threshold (filesystem fallback; VikingDB truncates indexed `content` at **1 MB**, preserving source) |
| `glob.engine` / `switch_to_remote_threshold` | `"fs"`\|`"auto"` / int | `"fs"` / `100` | `"auto"` switches to remote `path_glob` on supporting backends |
| `memory.extraction_enabled` / `session_skill_extraction_enabled` | bool / bool | `true` / `false` | Extract long-term memories / reusable Skills on commit |
| `memory.eager_prefetch` / `prefetch_search_topn` | bool / int | `true` / `5` | Prefetch existing memories before extraction and top-N limit |
| `memory.custom_templates_dir` / `link_enabled` | path / bool | `""` / `false` | Custom memory templates directory; memory link metadata |
| `memory.session_auto_commit` | `enabled`, `idle_backend`: `"local"`\|`"redis"` | `false` / `"local"` | `"redis"` requires top-level `expiry` (`service_name`, `cache.instance` with `default_ttl_seconds: 0`, `shard_count: 128`, `publisher_separate_process: true`) |
| `queue_workers.<queue>.max_concurrent` | integer (`>= 1`) | `4` (`external_task: 10`) | Per-queue worker concurrency (requires restart) |
| `parsers.pdf` | `strategy`: `"auto"`\|`"local"`\|`"mineru"` | `"auto"` | Optional `mineru_endpoint`, `mineru_token`, `mineru_timeout: 300.0`, `mineru_bodys` |
| `parsers.code` | Allowlist arrays | Public hosts | `github_domains`, `gitlab_domains`, `azure_devops_domains`, `code_hosting_domains` (set `TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL` in air-gapped/restricted networks) |
| `parsers.directory` | `preserve_structure` / `max_files` / `max_depth` / `max_concurrent` | `true` / `null` / `10` / `4` | Event-loop shared concurrency; `max_files`/`max_depth` apply under Understanding routing |
| `parsers.feishu` / `anydoc` | object | `domain: "https://open.feishu.cn"` / `enabled: true` | Feishu / Lark docs & sheets; Office/EPUB parsing (other built-ins: `image`, `audio`, `video`, `markdown`, `html`, `text`, `webfeed`) |
| `parser_api` / `compile_api` / `bot.compile` / `rules` | object | Off / defaults | External Understanding parser API, remote Compile Runtime, Bot Compile concurrency (bounded by `vlm.max_concurrent`), and Compiled Rules (see [Rules (Beta)](../../features/rules.md)) |

## Encryption and Logging (`encryption` / `log`)

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": { "key_file": "~/.openviking/master.key" },
    "api_key_hashing": { "enabled": true }
  },
  "log": {
    "level": "INFO",
    "output": "file",
    "rotation": true,
    "rotation_days": 3,
    "rotation_interval": "midnight"
  }
}
```

**Fields:**

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `encryption.enabled` | boolean | `false` | Enable file-level AES-GCM encryption at rest (new writes only) |
| `encryption.provider` | `"local"`, `"volcengine_kms"`, `"vault"` | `"local"` | Root key provider (`volcengine_kms` recommended for cloud production; setup & migration in [Encryption & Public Access](../../operate/security/encryption-and-proxy.md)) |
| `encryption.local` | `key_file` / `root_key` (64-hex, mutually exclusive) | `~/.openviking/master.key` | Local root key |
| `encryption.volcengine_kms` | `key_id`, `region`, `access_key`, `secret_key`, `key_file` | `region: "cn-beijing"` | Volcengine KMS parameters |
| `encryption.vault` | `address`, `token`, `mount_point`, `kv_mount_point`, `kv_version` | `transit` / `secret` / `1` | HashiCorp Vault Transit + KV parameters |
| `encryption.api_key_hashing.enabled` | boolean | `false` | File account store only: Argon2id one-way API key hashing (independent of file encryption) |
| `log.level` | `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL` | `"INFO"` | Unified threshold for Python / Rust / C++ (native changes require restart) |
| `log.output` | `"stdout"`, `"stderr"`, `"file"`, or path | `"stdout"` | `"file"` writes to `{storage.workspace}/log/openviking.log` |
| `log.rotation` / `rotation_days` / `rotation_interval` | bool / int / `"midnight"`\|`"H"`\|`"D"`\|`"W0"`–`"W6"` | `true` / `3` / `"midnight"` | Python rotation notifying Rust to reopen (fixed format: `%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s`) |

## Runtime Dynamic Configuration Scope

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

## Common Troubleshooting

| Symptom | What to Check |
|---|---|
| `Invalid API key` | Verify `api_key`, `api_base` (pay-as-you-go vs plan endpoint), account permissions, and exported `${NAME}` env vars |
| `Vector dimension mismatch` | Match `embedding.*.dimension`, `storage.vectordb.dimension`, model output, and existing collection schema |
| `VLM request timeout` | Check network reachability, raise `vlm.timeout`, or reduce `vlm.max_concurrent` |
| `Rate limit exceeded` (`429`) | Lower `embedding.max_concurrent` / `vlm.max_concurrent` or request higher quota |
| PostgreSQL PathLock error | Verify native `ragfs/postgres` binding, exported `postgres_dsn_env`, UTF8 encoding, and consistent `service_name` |

## Related Documentation

- [Client Configuration (`ovcli.conf`)](./client.md) · [Gateway Configuration](./gateway.md) · [Complete JSON Schema](/schemas/ov.conf.schema.json)
- [`openviking-server` CLI Reference](../cli/openviking-server.md) · [Cloud Providers](../../operate/deployment/cloud-providers.md)
- [Vector Backends](../../operate/storage/vector-backends.md) · [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md) · [Encryption & Public Access](../../operate/security/encryption-and-proxy.md)
