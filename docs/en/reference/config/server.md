---
description: "Minimal example and per-module JSON configuration reference for OpenViking Server (ov.conf)."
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
- **Complete JSON Schema**: [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) (auto-exported from Pydantic and verified in CI; associate it in your editor via `json.schemas` for full autocomplete).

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

- **Hybrid retrieval & audio/video**: switch `embedding.dense` to `embedding.hybrid` and set `storage.vectordb.sparse_weight > 0` for hybrid search; set `vlm.media.enabled: true` (`video_fps` default `1.0`) for Ark audio/video understanding.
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

## Storage and Cache (`storage` / `cache`)

Defaults to local files and embedded local vector storage (`backend: "local"`). For cloud production, **Volcengine TOS** + **Volcengine VikingDB** are recommended:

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
        "use_path_style": false,
        "directory_marker_mode": "nonempty",
        "cache_enabled": false
      }
    },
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

- **Object storage / NAS**: MinIO and AWS S3 keep `use_path_style: true` and `directory_marker_mode: "empty"`; mounted NAS volumes use `agfs.backend: "local_to_nas"`.
- **Other vector backends**: see [Vector Backends](../../operate/storage/vector-backends.md) for BytePlus VikingDB, `pgvector`, and NVIDIA `cuVS`; pre-created remote collections require ACL scalar fields.
- **Cache, multi-write, locks, and queues**: see [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md) for shared Redis `cache`, V2 backups, and PostgreSQL PathLock / QueueFS (never put SQLite locks/queues on NFS).
- **Metadata and task stores**: configure `storage.meta_store` (`sqlite` or `http`) to manage Account / Task / Watch / Compile together, or configure `task_store`, `compile_store`, and `watch_store` individually (`file`/`sqlite`/`mysql`/`postgres`; SQL schemas under `openviking/service/sql/`).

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
    "account_store": { "provider": "file" },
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

- **Authentication & roles**: `auth_mode` accepts `"dev"`, `"api_key"`, `"trusted"`, `"oidc"`, `"ldap"` (see [Authentication](../../operate/security/authentication.md)); split `roles` via `--roles` across `api` (HTTP/MCP/Studio/`--with-bot`), `queue_worker` (queues), and `scheduler` (periodic scans) — OAuth and embedded Gateway require **all three roles in one process**.
- **Account & audit stores**: `account_store` also supports `postgres`, `mysql`, `redis_mysql`, and `sqlite` (SQL under `openviking/server/account_stores/sql/`; read replicas set `params.read_only: true`); `observability.usage_audit` defaults to `sqlite` (for `postgres`, apply `openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql`); `usage_reporter` supports `file_log` or `custom` (deduplicate on `(tenant_id, object_id)`).
- **Multi-replica & tuning**: set `temp_upload.default_mode: "shared"` on multi-replica clusters; set `enable_task_history_cleanup: false` on read replicas; keep `timeout_keep_alive` (default `5` s) above upstream LB idle timeout.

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

- **Full-text grep**: `grep.engine: "auto"` switches to remote full-text filtering above threshold (falling back to filesystem on failure); VikingDB full-text grep truncates indexed `content` at **1 MB** while preserving full source files.
- **Distributed auto-commit**: `memory.session_auto_commit.idle_backend: "redis"` requires top-level `expiry` referencing a Redis `cache` instance with `default_ttl_seconds: 0`.
- **Code hosts & offline grammars**: add self-hosted GitLab / Azure DevOps hosts under `parsers.code.{gitlab_domains, azure_devops_domains, code_hosting_domains}`; in air-gapped or GitHub-restricted networks, set `TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL` to the bundled proxy manifest or your mirror.
- **External services**: also supports `parser_api` (Understanding API), `compile_api` (remote Compile Runtime), `bot.compile` (concurrency bounded by `vlm.max_concurrent`), and `rules` (Compiled Rules — see [Rules (Beta)](../../features/rules.md)).

## Encryption and Logging (`encryption` / `log`)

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

- **Key providers**: `volcengine_kms` is recommended for production; see [Encryption & Public Access](../../operate/security/encryption-and-proxy.md) for Local / HashiCorp Vault setup and migrating plaintext files.
- **Logging format**: `log` uniformly controls Python, Rust, and C++ logs (native changes require restart); `output: "file"` writes to `{storage.workspace}/log/openviking.log` using the fixed format `%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s`.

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
