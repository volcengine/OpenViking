---
description: "Ready-to-copy configuration recipes, core module examples, and an interactive full-schema explorer for OpenViking Server (ov.conf)."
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
- **How to use this page**: the top half gives ready-to-copy recipes and high-frequency core blocks; the bottom half provides an auto-synced [Full Schema Reference](#full-schema-reference) with instant search and filtering.

## Complete Configuration Recipes

Before launching, activate models in the [Volcano Ark Model Console](https://console.volcengine.com/ark/region:ark+cn-beijing/model) and create keys in [API Key Management](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey) (see [Cloud Providers](../../operate/deployment/cloud-providers.md) for plan endpoints, default model IDs, and browser sign-in). Pick the recipe matching your deployment:

::: code-group

```json [Minimal Local]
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

```json [Volcengine Cloud (Single Node)]
{
  "service_name": "openviking-prod",
  "embedding": {
    "hybrid": {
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
  "rerank": {
    "provider": "vikingdb",
    "ak": "${VOLCENGINE_AK}",
    "sk": "${VOLCENGINE_SK}",
    "host": "api-vikingdb.vikingdb.cn-beijing.volces.com",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028",
    "threshold": 0.1
  },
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
        "use_path_style": false,
        "directory_marker_mode": "nonempty"
      }
    },
    "vectordb": {
      "backend": "volcengine",
      "name": "openviking_context",
      "index_name": "context_index",
      "project": "default",
      "sparse_weight": 0.3,
      "volcengine": {
        "region": "cn-beijing",
        "ak": "${VOLCENGINE_AK}",
        "sk": "${VOLCENGINE_SK}"
      }
    }
  },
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
  },
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "auth_mode": "api_key",
    "root_api_key": "${OV_ROOT_API_KEY}",
    "public_base_url": "https://ov.your-domain.com"
  }
}
```

```json [Multi-Replica Shared (HA)]
{
  "service_name": "openviking-ha",
  "cache": {
    "instances": {
      "default": {
        "provider": "redis",
        "params": {
          "mode": "sentinel",
          "endpoints": ["redis://sentinel-1:26379", "redis://sentinel-2:26379"],
          "master_name": "mymaster",
          "password_env": "OPENVIKING_REDIS_PASSWORD",
          "default_ttl_seconds": 0
        }
      }
    }
  },
  "storage": {
    "agfs": {
      "backend": "s3",
      "s3": {
        "bucket": "my-openviking-bucket",
        "region": "cn-beijing",
        "endpoint": "https://tos-s3-cn-beijing.volces.com",
        "access_key": "${TOS_ACCESS_KEY}",
        "secret_key": "${TOS_SECRET_KEY}",
        "use_path_style": false,
        "directory_marker_mode": "nonempty",
        "cache_enabled": false
      },
      "coordination": { "provider": "cache", "instance": "default" },
      "pathlock": { "provider": "postgres", "postgres_dsn_env": "OV_PATHLOCK_PG_DSN", "lock_expire_secs": 30.0 },
      "queuefs": { "mode": "shared", "backend": "postgres", "postgres_dsn_env": "OV_QUEUE_PG_DSN", "postgres_lease_seconds": 60 }
    },
    "vectordb": {
      "backend": "volcengine",
      "name": "openviking_context",
      "project": "default",
      "volcengine": { "region": "cn-beijing", "ak": "${VOLCENGINE_AK}", "sk": "${VOLCENGINE_SK}" }
    },
    "task_store": {
      "provider": "postgres",
      "params": { "host": "${OV_PG_HOST}", "port": 5432, "user": "${OV_PG_USER}", "password": "${OV_PG_PASSWORD}", "database": "openviking", "sslmode": "require" }
    }
  },
  "memory": {
    "session_auto_commit": { "enabled": true, "idle_backend": "redis" }
  },
  "expiry": {
    "service_name": "openviking-ha",
    "cache": { "instance": "default" },
    "shard_count": 128
  },
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "workers": 2,
    "auth_mode": "api_key",
    "root_api_key": "${OV_ROOT_API_KEY}",
    "temp_upload": { "default_mode": "shared" },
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

:::

## Core Module Configuration

### Models (`embedding` / `vlm` / `query_planner` / `rerank`)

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

- **Hybrid retrieval & audio/video**: switch `embedding.dense` to `embedding.hybrid` and set `storage.vectordb.sparse_weight > 0` for hybrid search; set `vlm.media.enabled: true` for Ark audio/video understanding (all options in [Full Schema Reference](#full-schema-reference)).
- **Ordered credential failover**: `embedding.{dense,sparse,hybrid}`, `vlm`, and `query_planner` accept an ordered `credentials` array (index `0` highest priority; unsupported on `rerank`):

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

### Storage, Vector Backends, and Cache (`storage` / `cache`)

To avoid duplicating operational guides, use the dedicated pages for backend setup and tuning:

| Capability | Recommended Setup | Guide & Key Notes |
|---|---|---|
| **Object Storage (AGFS S3)** | Volcengine TOS (`use_path_style: false`, `directory_marker_mode: "nonempty"`) | Set `cache_enabled: false` for multi-process visibility; MinIO / AWS S3 keep `use_path_style: true`; mounted NAS uses `backend: "local_to_nas"` |
| **Vector Database** | Volcengine VikingDB (`backend: "volcengine"`) | BytePlus hosts, `pgvector`, and NVIDIA `cuVS` examples in [Vector Backends](../../operate/storage/vector-backends.md); pre-created remote collections require ACL scalar fields |
| **Cache, Multi-Write, Locks & Queues** | Shared Redis `cache` / PostgreSQL PathLock & QueueFS | V2 backups, CacheFS, and PostgreSQL QueueFS SQL/grants in [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md) (never put SQLite locks/queues on NFS) |
| **Unified Metadata Store** | `storage.meta_store` (`sqlite` or `http`) | Manages Account / Task / Watch / Compile together; individual relational store SQL scripts live under `openviking/service/sql/` |

### HTTP Server, Roles, and Defaults (`server`)

> The `server` section is validated by `ServerConfig` (separate from `ov.conf.schema.json` below), so its core options are summarized here.

| Field | Default | Purpose |
|---|---|---|
| `server.host` / `port` / `workers` | `"127.0.0.1"` / `1933` / `1` | Bind address, port, and Uvicorn workers (all workers load the same `roles`) |
| `server.roles` | `["api", "queue_worker", "scheduler"]` | Split processes with `--roles`; OAuth and embedded Gateway require **all three roles in one process** |
| `server.auth_mode` / `root_api_key` | Auto-inferred / `null` | `"dev"`, `"api_key"`, `"trusted"`, `"oidc"`, `"ldap"` (see [Authentication](../../operate/security/authentication.md)) |
| `server.public_base_url` / `upload_signed_ttl_seconds` | `null` / `600` | Public MCP upload/download base URL (`OPENVIKING_PUBLIC_BASE_URL` takes precedence) and signed URL TTL |
| `server.temp_upload.default_mode` | `"local"` | Use `"shared"` in multi-replica clusters (`512 MiB` cap, `12 h` retention) |
| `server.executor_threads` / `timeout_keep_alive` | `64` / `5` | Thread pool cap and idle keep-alive (set above upstream LB idle timeout) |
| `server.with_bot` / `bot_api_url` | `false` / `"http://localhost:18790"` | Managed VikingBot API proxy and URL |
| `server.enable_task_history_cleanup` / `gc_freeze_on_startup` | `true` / `true` | Clean expired task history every 5 min (set `false` on read replicas); run `gc.freeze()` after boot |
| `server.account_store` | `{"provider": "file"}` | Supports `file` (`read_only: true` on read replicas), `postgres`, `mysql`, `redis_mysql`, `sqlite` (SQL under `openviking/server/account_stores/sql/`) |
| `server.user_config_defaults` | Built-in defaults | Deployment defaults: `add_targets.{resource_uri, skill_uri}`, `memory_policy`, `privacy.{mode, restore}`, `auto_commit_policy` (`pending_token_threshold: 150000`, `message_count_threshold: 100`, `idle_timeout_seconds: 86400`, `keep_recent_count: 0`, `min_commit_interval_seconds: 0`) |
| `server.tool_output_externalization` | `enabled: true` | Offload oversized tool outputs to `tool-results/`: `threshold_chars: 20000`, `preview_chars: 2000`, `assistant_turn_inline_budget_chars: 100000`, `assistant_turn_preview_budget_chars: 10000`, `min_preview_chars: 1000`, `failure_mode: "preserve_raw"` |
| `server.observability.usage_audit` | `backend: "sqlite"` | For `"postgres"`, apply `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql` (`002_*` on upgrade) |
| `server.usage_reporter` | `enabled: false` | Memory usage reporting via built-in `file_log` (`path`, `resource_id_env`, `rotation_interval_hours: 1`, `backup_count: 168`) or `custom` (`class_path`); deduplicate on `(tenant_id, object_id)` |

**Role responsibilities (`server.roles`)**: `api` serves HTTP / MCP / Studio / `--with-bot`; `queue_worker` consumes QueueFS and expiry callbacks; `scheduler` runs Watch / Compile / Session idle / archived-rule cleanup scans and expiry publishing. Every node exposes `/health`, `/ready`, and authenticated `/api/v1/system/{status,wait,consistency}`; graceful shutdown stops producers, drains consumers and writes, then closes dependencies.

### Retrieval, Parsers, Encryption, and Logging Notes

- **Retrieval & full-text grep**: `retrieval.enable_intent` controls intent planning when `session_id` is passed; `grep.engine` defaults to `"auto"` (switches to remote full-text filtering above `10000` records, falling back to filesystem on failure); VikingDB full-text grep truncates indexed `content` at **1 MB** while preserving full source files.
- **Parsers & network allowlists**: add self-hosted GitHub Enterprise / GitLab hosts under `parsers.code.{github_domains, gitlab_domains, azure_devops_domains, code_hosting_domains}` (also accepted at top-level `code`). In air-gapped or GitHub-restricted networks, set `TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL` to the bundled proxy manifest or your mirror; `bot.compile` concurrency remains bounded by `vlm.max_concurrent`.
- **Encryption at rest**: `encryption.provider: "volcengine_kms"` is recommended for production; see [Encryption & Public Access](../../operate/security/encryption-and-proxy.md) for Local/Vault setup and migrating plaintext data.
- **Logging format**: `log` controls Python, Rust, and C++ output uniformly (native changes require restart); `output: "file"` writes to `{storage.workspace}/log/openviking.log`, and the exact public `format` string is `%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s`.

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

## Full Schema Reference

Rendered directly from the CI-verified [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) covering every `OpenVikingConfig` field, type, default, and description with zero manual drift. Switch groups or search by keyword; click any field path to copy it:

<ConfigSchemaExplorer />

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
- [Vector Backends](../../operate/storage/vector-backends.md) · [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md) · [Encryption & Public Access](../../operate/security/encryption-and-proxy.md)
