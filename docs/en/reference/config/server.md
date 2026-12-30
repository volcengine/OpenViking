---
description: "Minimal example, per-module JSON snippets, and grouped field reference tables for OpenViking Server (ov.conf)."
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

<table class="ov-grouped-table">
  <thead>
    <tr><th>Section</th><th>Key</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="5"><code>embedding</code></td>
      <td class="ov-key"><code>max_concurrent</code></td>
      <td class="ov-def"><code>10</code></td>
      <td>Max concurrent document indexing calls (queries uncapped)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_retries</code></td>
      <td class="ov-def"><code>3</code></td>
      <td>Transient retries (<code>429</code> backoff <code>5s</code>–<code>120s</code>; others <code>0.5s</code>–<code>8s</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>text_source</code></td>
      <td class="ov-def"><code>"content_only"</code></td>
      <td>Raw content or <code>"summary_first"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_input_tokens</code></td>
      <td class="ov-def"><code>4096</code></td>
      <td>Estimated token cap when embedding raw content</td>
    </tr>
    <tr>
      <td class="ov-key"><code>circuit_breaker</code></td>
      <td class="ov-def"><code>5 / 60s / 600s</code></td>
      <td>Consecutive failure threshold, base reset wait, and max probe backoff</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="5"><code>embedding.&lt;ch&gt;</code><br><small>dense / sparse / hybrid</small></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td><code>volcengine</code>, <code>vikingdb</code>, <code>openai</code>, <code>azure</code>, <code>gemini</code>, <code>ollama</code>, <code>jina</code>, <code>voyage</code>, <code>local</code>, etc. (only first two support <code>sparse</code>/<code>hybrid</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>model</code> / <code>api_base</code> / <code>api_key</code></td>
      <td class="ov-def">—</td>
      <td>Model ID, endpoint, and key (<code>vikingdb</code> uses <code>ak</code>, <code>sk</code>, <code>region</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>dimension</code></td>
      <td class="ov-def">Model default</td>
      <td>Vector dimension matching model &amp; collection (<code>local</code> fixed <code>512</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>input</code> / <code>batch_size</code></td>
      <td class="ov-def"><code>"text"</code></td>
      <td><code>"multimodal"</code> supports text/images/image search; request batch size</td>
    </tr>
    <tr>
      <td class="ov-key"><code>credentials</code></td>
      <td class="ov-def"><code>[]</code></td>
      <td>Ordered failover array (index <code>0</code> highest priority; also supports <code>encoding_format</code>, <code>extra_body</code>)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="8"><code>vlm</code><br><code>query_planner</code></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def">—</td>
      <td><code>volcengine</code>, <code>openai</code>, <code>openai-codex</code>, <code>kimi</code>, <code>glm</code>, <code>litellm</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>thinking</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>Volcengine Ark thinking mode toggle</td>
    </tr>
    <tr>
      <td class="ov-key"><code>temperature</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Sampling temperature (<code>null</code> omits field and uses provider default)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>reasoning_effort</code></td>
      <td class="ov-def">Unset</td>
      <td>Reasoning effort for <code>openai</code>, <code>azure</code>, <code>kimi</code>, <code>glm</code>, <code>openai-codex</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_concurrent</code> / <code>max_retries</code></td>
      <td class="ov-def"><code>32</code> / <code>3</code></td>
      <td>Concurrency cap and transient retries (<code>0</code> disables)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>timeout</code> / <code>keepalive_expiry</code></td>
      <td class="ov-def"><code>600s</code> / SDK</td>
      <td>Per-request timeout; OpenAI-compatible idle keep-alive (<code>0</code> disables reuse)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>credentials</code> / <code>backup</code></td>
      <td class="ov-def"><code>[]</code> / <code>null</code></td>
      <td>Ordered failover credentials (failback <code>600s</code> / <code>50</code> reqs); single-level fallback VLM</td>
    </tr>
    <tr>
      <td class="ov-key"><code>media.*</code></td>
      <td class="ov-def"><code>enabled: false</code></td>
      <td>Audio/video understanding: <code>max_concurrent: 2</code>, <code>video_fps: 1.0</code> (<code>0.2</code>–<code>5.0</code>), <code>file_processing_timeout: 1800</code></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="5"><code>rerank</code></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def">Auto</td>
      <td><code>vikingdb</code>, <code>openai</code>, <code>cohere</code>, <code>litellm</code>, <code>jev</code> (no <code>credentials</code> or <code>max_retries</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>ak</code> / <code>sk</code> / <code>region</code> / <code>host</code></td>
      <td class="ov-def"><code>cn-beijing</code></td>
      <td>VikingDB auth and data host (BytePlus uses <code>ap-southeast-1</code> + host)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>model_name</code> / <code>model_version</code></td>
      <td class="ov-def"><code>doubao-seed-rerank</code></td>
      <td>VikingDB Rerank model &amp; version (default <code>251028</code>); others use <code>api_key</code> / <code>api_base</code> / <code>model</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>threshold</code></td>
      <td class="ov-def"><code>0.1</code></td>
      <td>Min rerank score (<code>0.0</code>–<code>1.0</code>, filters rerank score only; request <code>score_threshold</code> wins)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_input_tokens</code> / <code>timeout</code></td>
      <td class="ov-def"><code>0</code> / <code>30s</code></td>
      <td>Max tokens per query-doc pair (<code>0</code> no truncation); timeout; Jev also supports <code>api_url</code> / <code>mode</code></td>
    </tr>
  </tbody>
</table>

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

Live context mount records use the HTTP Metastore only when `storage.meta_store.provider=http`. With any other provider, or without this setting, the first mount creates `_system/live_context/live_context_nodes.db` in the workspace.

Single-host deployments use `local` file/vector storage with a unified `storage.meta_store` (`sqlite`) covering Account, Task, Watch, and Compile metadata together (when `meta_store` is set, do not configure individual stores separately):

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

<table class="ov-grouped-table">
  <thead>
    <tr><th>Section</th><th>Key</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group"><code>storage</code></td>
      <td class="ov-key"><code>workspace</code></td>
      <td class="ov-def"><code>"./data"</code></td>
      <td>Local data root directory</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="9"><code>storage.agfs</code></td>
      <td class="ov-key"><code>backend</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td><code>"local"</code>, <code>"local_to_nas"</code> (parallel NAS grep), <code>"s3"</code>, <code>"memory"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>grep_respect_ignore_files</code></td>
      <td class="ov-def"><code>true</code></td>
      <td>Read ignore rules during ordinary LocalFS grep. Both <code>local</code> and <code>local_to_nas</code> respect ignore rules by default and treat <code>null</code> as <code>true</code>. Set <code>false</code> to skip probes and include files excluded by <code>.ignore</code>, <code>.gitignore</code> or Git exclude rules. Hidden-file filtering, scope, depth and access checks still apply.</td>
    </tr>
    <tr>
      <td class="ov-key"><code>content_cache</code></td>
      <td class="ov-def"><code>enabled: false</code></td>
      <td>Optional per-<code>VikingFS</code> text-body LRU+TTL cache (<code>ttl_seconds: 600</code>, <code>max_entries: 4096</code>, <code>max_entry_bytes: 262144</code>); single-process / single-writer only, never caches ACL/account checks, and <code>with_meta</code> / <code>max_bytes</code> bypass it</td>
    </tr>
    <tr>
      <td class="ov-key"><code>s3.*</code></td>
      <td class="ov-def">—</td>
      <td><code>bucket</code>, <code>region</code>, <code>endpoint</code>, <code>access_key</code>/<code>secret_key</code>; Volcengine TOS uses <code>use_path_style: false</code>, <code>directory_marker_mode: "nonempty"</code>; set <code>cache_enabled: false</code> multi-process</td>
    </tr>
    <tr>
      <td class="ov-key"><code>cachefs</code></td>
      <td class="ov-def"><code>backend: "local"</code></td>
      <td>Read query cache; set <code>backend: "cache"</code> to share Redis</td>
    </tr>
    <tr>
      <td class="ov-key"><code>coordination</code></td>
      <td class="ov-def"><code>"memory"</code></td>
      <td>Watch leader &amp; version coordination: <code>"memory"</code>, <code>"sqlite"</code> (never NFS), <code>"cache"</code> (required multi-node)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>pathlock</code></td>
      <td class="ov-def"><code>"filesystem"</code></td>
      <td>Path locks: <code>"filesystem"</code>, <code>"sqlite"</code> (never NFS), <code>"postgres"</code> (<code>postgres_dsn_env</code>), <code>"cache"</code> (<code>lock_expire_secs: 30.0</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>queuefs</code></td>
      <td class="ov-def"><code>"sqlite"</code></td>
      <td>Task queue: <code>"sqlite"</code>, <code>"cache"</code>, <code>"postgres"</code> (<code>postgres_dsn_env</code>, <code>postgres_lease_seconds: 60</code>), <code>mode: "shared"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>backups</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>V2 async multi-write backups (<code>initial_partitions: 16</code>, <code>items[]</code>)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4"><code>storage.vectordb</code></td>
      <td class="ov-key"><code>backend</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td><code>local</code>, <code>volcengine</code>, <code>vikingdb</code>, <code>pgvector</code>, <code>cuvs</code>, <code>http</code>, <code>opengauss</code> (Volcengine VikingDB recommended for production)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>name</code> / <code>project</code></td>
      <td class="ov-def"><code>"context"</code> / <code>"default"</code></td>
      <td>Collection name and project name</td>
    </tr>
    <tr>
      <td class="ov-key"><code>distance_metric</code> / <code>dimension</code></td>
      <td class="ov-def"><code>"cosine"</code> / auto</td>
      <td>Distance metric (<code>cosine</code>/<code>l2</code>/<code>ip</code>) and dimension (follows Embedding)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>sparse_weight</code> / <code>enable_path_glob</code></td>
      <td class="ov-def"><code>0.0</code> / default</td>
      <td>Sparse weight (<code>&gt; 0</code> enables hybrid); remote <code>path_glob</code> (on by default on VikingDB)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="2"><code>storage.meta_store</code></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def"><code>"sqlite"</code> rec.</td>
      <td>Unified Account / Task / Watch / Compile store: <code>"sqlite"</code>, <code>"http"</code>, <code>"mysql"</code>, <code>"postgres"</code>, or <code>"file"</code> (<code>"file"</code> deprecated; cannot mix with individual stores)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>params</code></td>
      <td class="ov-def">—</td>
      <td>Non-<code>file</code> requires 32-byte base64 <code>encryption_key</code>; <code>sqlite</code> accepts <code>busy_timeout_ms: 5000</code>; <code>http</code> takes <code>base_url</code>, <code>token</code>; SQL takes connection/TLS params plus <code>account</code> / <code>task.table</code> / <code>watch.table</code> / <code>compile.table</code>. <code>maxsize</code> defaults to <code>32</code> for PostgreSQL and <code>10</code> for MySQL, per store pool (HTTP/MySQL/PG watch requires explicit <code>agfs.coordination</code>)</td>
    </tr>
    <tr>
      <td class="ov-group"><code>storage.*_store</code></td>
      <td class="ov-key"><code>task</code> / <code>compile</code> / <code>watch</code></td>
      <td class="ov-def">Deprecated</td>
      <td>Scheduled for removal next release — migrate to <code>storage.meta_store</code> (SQL under <code>openviking/service/sql/</code>; File → SQLite guide in <code>scripts/maintenance/meta_store/README.md</code>)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3"><code>cache.instances</code><br><small>requires default</small></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def">—</td>
      <td><code>"redis"</code> or <code>"dynamic"</code> (<code>pathlock</code> / <code>expiry</code> / <code>redis_mysql</code> / <code>redis_postgres</code> require <code>"redis"</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>params.mode</code> / <code>endpoints</code></td>
      <td class="ov-def"><code>"standalone"</code></td>
      <td><code>standalone</code> / <code>cluster</code> / <code>sentinel</code>; <code>redis://</code> or TLS <code>rediss://</code> endpoints</td>
    </tr>
    <tr>
      <td class="ov-key"><code>params</code> timeouts &amp; TTL</td>
      <td class="ov-def"><code>5000ms</code> / <code>300s</code></td>
      <td><code>password_env</code>, <code>pool_size: 32</code>, <code>command_timeout_ms &gt; 0</code>, <code>default_ttl_seconds</code> (must be <code>0</code> for <code>expiry</code>)</td>
    </tr>
  </tbody>
</table>

> See [Vector Backends](../../operate/storage/vector-backends.md) for Volcengine VikingDB, BytePlus VikingDB, `pgvector`, and `cuVS`, and [Storage, Cache, and Queues](../../operate/storage/storage-and-cache.md) for V2 multi-write, Redis cache, and PostgreSQL PathLock / QueueFS.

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

<table class="ov-grouped-table">
  <thead>
    <tr><th>Group</th><th>Key</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="4">Bind &amp; Roles</td>
      <td class="ov-key"><code>host</code> / <code>port</code></td>
      <td class="ov-def"><code>127.0.0.1:1933</code></td>
      <td>HTTP bind address and port</td>
    </tr>
    <tr>
      <td class="ov-key"><code>workers</code></td>
      <td class="ov-def"><code>1</code></td>
      <td>Uvicorn worker processes (all workers load the same <code>roles</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>roles</code></td>
      <td class="ov-def">All three</td>
      <td><code>api</code>, <code>queue_worker</code>, <code>scheduler</code> (override with <code>--roles</code>; OAuth &amp; embedded Gateway require all three in one process)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>executor_threads</code> / <code>timeout_keep_alive</code></td>
      <td class="ov-def"><code>64</code> / <code>5s</code></td>
      <td>asyncio thread pool cap; idle keep-alive (set above upstream LB idle timeout)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4">Auth &amp; Public URL</td>
      <td class="ov-key"><code>auth_mode</code> / <code>root_api_key</code></td>
      <td class="ov-def">Auto / <code>null</code></td>
      <td><code>"dev"</code>, <code>"api_key"</code>, <code>"trusted"</code>, <code>"oidc"</code>, <code>"ldap"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>public_base_url</code> / <code>upload_signed_ttl_seconds</code></td>
      <td class="ov-def"><code>null</code> / <code>600s</code></td>
      <td>Public MCP base URL (<code>OPENVIKING_PUBLIC_BASE_URL</code> wins) and signed token TTL</td>
    </tr>
    <tr>
      <td class="ov-key"><code>temp_upload.default_mode</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td>Set <code>"shared"</code> on multi-replica clusters (<code>512 MiB</code> cap, <code>2 d</code> default retention; day-bucket cleanup)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>cors_origins</code> / <code>with_bot</code></td>
      <td class="ov-def"><code>["*"]</code> / <code>false</code></td>
      <td>CORS allowlist; enable managed VikingBot proxy (<code>bot_api_url</code> default <code>18790</code>)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3">Accounts &amp; Defaults</td>
      <td class="ov-key"><code>account_store</code></td>
      <td class="ov-def">Via <code>meta_store</code></td>
      <td>Backend entry deprecated — migrate to <code>storage.meta_store</code>; policy fields <code>bootstrap_default_account</code> and <code>params.read_only</code> (File/HTTP only) remain here</td>
    </tr>
    <tr>
      <td class="ov-key"><code>user_config_defaults</code></td>
      <td class="ov-def">Built-in</td>
      <td>Deployment defaults: <code>add_targets.{resource_uri, skill_uri}</code>, <code>memory_policy</code>, <code>privacy.{mode, restore}</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>auto_commit_policy</code></td>
      <td class="ov-def"><code>150k / 100 / 86400s</code></td>
      <td><code>pending_token_threshold</code>, <code>message_count_threshold</code>, <code>idle_timeout_seconds</code> (<code>0</code> or <code>300</code>–<code>604800</code>), <code>keep_recent_count</code>, <code>min_commit_interval_seconds</code></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4">Runtime &amp; Audit</td>
      <td class="ov-key"><code>tool_output_externalization</code></td>
      <td class="ov-def"><code>enabled: true</code></td>
      <td>Offload large tool outputs: <code>threshold_chars: 20000</code>, <code>preview_chars: 2000</code>, <code>assistant_turn_inline_budget_chars: 100000</code>, <code>failure_mode: "preserve_raw"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>observability.usage_audit</code></td>
      <td class="ov-def"><code>"sqlite"</code></td>
      <td>For <code>"postgres"</code>, apply <code>openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>usage_reporter</code></td>
      <td class="ov-def"><code>enabled: false</code></td>
      <td>Memory usage events: <code>file_log</code> (<code>path</code>, <code>resource_id_env</code>) or <code>custom</code>; deduplicate on <code>(tenant_id, object_id)</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>enable_task_history_cleanup</code> / <code>gc_freeze_on_startup</code></td>
      <td class="ov-def"><code>true</code> / <code>true</code></td>
      <td>Clean expired task history every 5 min (<code>false</code> on read replicas); <code>gc.freeze()</code> after boot; <code>agent_evolution.enabled</code> defaults to <code>false</code></td>
    </tr>
  </tbody>
</table>

> See [Authentication](../../operate/security/authentication.md) for auth modes and account SQL schemas, and [Self-Hosted Deployment](../../operate/deployment/self-hosted.md) for multi-replica and split-role topologies.

### Redis-backed PostgreSQL account cache

Install `openviking[postgres]` and apply `openviking/server/account_stores/sql/postgres/init.sql` to PostgreSQL. Set `server.account_store` as below, with no `storage.meta_store` entry. Define the named instance under `cache.instances` with provider `"redis"`.

```json
{
  "provider": "redis_postgres",
  "params": {
    "postgres": {"host": "127.0.0.1", "port": 5432, "user": "openviking", "database": "openviking"},
    "cache": {"instance": "accountstore"}
  }
}
```

Both `redis_postgres` and `redis_mysql` expire account cache entries 60 seconds after they are written to Redis by default. Set `params.cache.ttl_seconds` to a positive integer to override that value. If you previously relied on the cache instance's `default_ttl_seconds` for `redis_mysql`, set the same value in `params.cache.ttl_seconds` to preserve it.

The database remains the source of truth. All account writers should use the same provider, service name, and Redis instance so writes invalidate cached reads across replicas. If Redis invalidation fails, an existing entry can remain stale until it expires.

## Expiry scheduling (`expiry`) {#shared-expiry-store}

Session idle auto-commit (`memory.session_auto_commit.enabled`) and scheduled Compile (`compile_api.scheduler_enabled`) are off by default. Snapshot GC runs when both `git.enabled` and `git.snapshot.gc.enabled` are on (both default to `true`). These features share one expiry store. When all three are off, the server does not open an expiry database or start an expiry publisher.

On a single host, omit `expiry`: SQLite uses `<storage.workspace>/_system/expiry/expiry.db` on a writable persistent volume. To override its settings, use `expiry.sqlite.path` (absolute path) or `expiry.sqlite.busy_timeout_ms` (default `5000`). For multiple hosts, point the services, publishers, and workers to the same Redis instance and namespace:

```json
{
  "cache": {"instances": {"default": {"provider": "redis", "params": {
    "endpoints": ["redis://redis.example.com:6379"], "default_ttl_seconds": 0
  }}}},
  "expiry": {"provider": "redis", "cache": {"instance": "default"}}
}
```

An explicit `expiry.provider` wins. If omitted, `expiry.cache.instance` selects Redis, then a non-null `expiry.sqlite` selects SQLite (`{}` uses defaults); otherwise the default is SQLite. An invalid selected provider or Redis instance raises an error instead of switching stores. See the [upgrade notes](../../operate/deployment/upgrade.md#shared-expiry) for existing local timers.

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
    "session_auto_commit": { "enabled": false }
  },
  "queue_workers": {
    "idle_poll_interval_seconds": 0.2,
    "add_resource": { "max_concurrent": 4 },
    "external_parse": { "max_concurrent": 4 },
    "reindex": { "max_concurrent": 4 },
    "session_commit": { "max_concurrent": 4 },
    "external_task": { "max_concurrent": 10 }
  },
  "feishu": { "app_id": "${FEISHU_APP_ID}", "app_secret": "${FEISHU_APP_SECRET}", "domain": "https://open.feishu.cn", "max_concurrent": 4 },
  "parsers": {
    "pdf": { "strategy": "auto", "mineru_endpoint": null, "mineru_token": null },
    "code": { "github_domains": ["github.com", "github.example.com"] },
    "directory": { "preserve_structure": true, "max_depth": 10, "max_concurrent": 4 },
    "anydoc": { "enabled": true }
  }
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>Section</th><th>Key</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="2"><code>retrieval</code></td>
      <td class="ov-key"><code>enable_intent</code> / <code>apply_rerank_to_context</code></td>
      <td class="ov-def"><code>true</code> / <code>false</code></td>
      <td>Intent planning with <code>session_id</code>; apply <code>rerank</code> before context quotas</td>
    </tr>
    <tr>
      <td class="ov-key"><code>recall_intent_timeout_s</code> / <code>rewrite_timeout_s</code></td>
      <td class="ov-def"><code>5s</code> / <code>30s</code></td>
      <td>Intent and digest rewrite timeouts (graceful fallback on timeout)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="2"><code>grep</code> / <code>glob</code></td>
      <td class="ov-key"><code>grep.engine</code> / <code>threshold</code></td>
      <td class="ov-def"><code>"auto"</code> / <code>10000</code></td>
      <td><code>"auto"</code> / <code>"fulltext"</code> / <code>"fs"</code>; VikingDB truncates indexed <code>content</code> at <strong>1 MB</strong> (source intact)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>glob.engine</code> / <code>threshold</code></td>
      <td class="ov-def"><code>"fs"</code> / <code>100</code></td>
      <td><code>"auto"</code> switches to remote <code>path_glob</code> on supporting backends</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4"><code>memory</code><br><code>expiry</code></td>
      <td class="ov-key"><code>extraction_enabled</code> / <code>skill_extraction</code></td>
      <td class="ov-def"><code>true</code> / <code>false</code></td>
      <td>Extract long-term memories / reusable Skills on commit</td>
    </tr>
    <tr>
      <td class="ov-key"><code>eager_prefetch</code> / <code>prefetch_search_topn</code></td>
      <td class="ov-def"><code>true</code> / <code>5</code></td>
      <td>Prefetch existing memories before extraction; also supports <code>custom_templates_dir</code>, <code>link_enabled</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>session_auto_commit</code></td>
      <td class="ov-def"><code>enabled: false</code></td>
      <td>Use the shared expiry scheduler for sessions with an idle timeout</td>
    </tr>
    <tr>
      <td class="ov-key"><code>expiry.*</code></td>
      <td class="ov-def"><code>shard_count: 128</code></td>
      <td><code>service_name</code>, <code>cache.instance</code> (Redis <code>default_ttl_seconds: 0</code>), <code>publisher_separate_process: true</code>, <code>session_consumer_concurrency: 8</code></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="2"><code>queue_workers</code></td>
      <td class="ov-key"><code>&lt;queue&gt;.max_concurrent</code></td>
      <td class="ov-def"><code>4</code> (ext <code>10</code>)</td>
      <td><code>add_resource</code>, <code>external_parse</code>, <code>reindex</code>, <code>session_commit</code>, <code>external_task</code> (requires restart)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>idle_poll_interval_seconds</code></td>
      <td class="ov-def"><code>0.2</code></td>
      <td>Idle polling interval in seconds for all queues when no message can be claimed; jittered by ±10% across processes (requires restart). Saturated concurrent workers resume fetching when a delivery completes; otherwise they retain the polling wait. Native retries wait one second before returning to the queue; Semantic replacements after ordinary lock conflicts wait one second before publication. Circuit-breaker and handoff-recovery delays retain their existing rules.</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="5"><code>parsers</code><br>Extensions</td>
      <td class="ov-key"><code>pdf</code></td>
      <td class="ov-def"><code>strategy: "auto"</code></td>
      <td><code>"auto"</code> / <code>"local"</code> / <code>"mineru"</code>; supports <code>mineru_endpoint</code>, <code>mineru_token</code>, <code>mineru_timeout</code>, <code>mineru_bodys</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>code</code></td>
      <td class="ov-def">Public hosts</td>
      <td><code>github_domains</code>, <code>gitlab_domains</code>, <code>azure_devops_domains</code>, <code>code_hosting_domains</code>; set <code>TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL</code> offline</td>
    </tr>
    <tr>
      <td class="ov-key"><code>directory</code></td>
      <td class="ov-def"><code>max_depth: 10</code></td>
      <td><code>max_concurrent: 4</code> (shared event-loop cap), <code>max_files</code> (Understanding routing)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>feishu</code> / <code>anydoc</code></td>
      <td class="ov-def"><code>open.feishu.cn</code> / <code>true</code></td>
      <td>Feishu/Lark import &amp; Office/EPUB parsing (other built-ins: <code>image</code>, <code>audio</code>, <code>video</code>, <code>markdown</code>, <code>html</code>, <code>text</code>, <code>webfeed</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>parser_api</code> / <code>compile_api</code> / <code>bot.compile</code> / <code>rules</code></td>
      <td class="ov-def">Off / defaults</td>
      <td>External <a href="../../features/understanding-api">Understanding API</a>, remote Compile Runtime, Bot Compile concurrency (bounded by <code>vlm.max_concurrent</code>), and Compiled Rules</td>
    </tr>
  </tbody>
</table>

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

<table class="ov-grouped-table">
  <thead>
    <tr><th>Section</th><th>Key</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="5"><code>encryption</code></td>
      <td class="ov-key"><code>enabled</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>Enable file-level AES-GCM encryption at rest (new writes only)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td><code>"local"</code>, <code>"volcengine_kms"</code> (recommended for cloud production), <code>"vault"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>local</code></td>
      <td class="ov-def"><code>~/.openviking/master.key</code></td>
      <td><code>key_file</code> or 64-hex <code>root_key</code> (mutually exclusive)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>volcengine_kms</code> / <code>vault</code></td>
      <td class="ov-def"><code>cn-beijing</code> / <code>transit</code></td>
      <td>KMS (<code>key_id</code>, <code>region</code>, <code>access_key</code>, <code>secret_key</code>, <code>key_file</code>) or Vault (<code>address</code>, <code>token</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>api_key_hashing.enabled</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>File account store only: Argon2id one-way API key hashing (independent of file encryption)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3"><code>log</code></td>
      <td class="ov-key"><code>level</code></td>
      <td class="ov-def"><code>"INFO"</code></td>
      <td><code>DEBUG</code> / <code>INFO</code> / <code>WARNING</code> / <code>ERROR</code> / <code>CRITICAL</code> (Python / Rust / C++; native changes require restart)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>output</code></td>
      <td class="ov-def"><code>"stdout"</code></td>
      <td><code>"stdout"</code>, <code>"stderr"</code>, <code>"file"</code> (<code>{workspace}/log/openviking.log</code>), or custom path</td>
    </tr>
    <tr>
      <td class="ov-key"><code>rotation</code> / <code>format</code></td>
      <td class="ov-def"><code>true</code> / <code>3</code> / <code>midnight</code></td>
      <td>Python rotation notifying Rust to reopen; fixed format <code>%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s</code></td>
    </tr>
  </tbody>
</table>

> See [Encryption & Public Access](../../operate/security/encryption-and-proxy.md) for Volcengine KMS, Local, and HashiCorp Vault setup and migrating plaintext files.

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
