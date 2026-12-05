# Server configuration fields

For initial setup, run `openviking-server init`, then run `openviking-server doctor` after saving the configuration.

The OpenViking server reads `ov.conf`. The default path is:

```text
~/.openviking/ov.conf
```

Use an environment variable or startup option to select another file:

```bash
export OPENVIKING_CONFIG_FILE=/path/to/ov.conf
openviking-server --config /path/to/ov.conf
```

The server reads the file at startup. Restart the server after changing models, retrieval, storage, or `server` settings, then run `openviking-server doctor`.

`${NAME}` in the file is replaced with the value of environment variable `NAME` when the file is read. If a referenced variable is not set, startup stops with an error that lists the variable names and their config keys; the error never includes values. `$NAME` without braces is left unchanged, and `${NAME:-default}` is not supported, so it is also left unchanged.

Studio's **Server configuration** page offers **Save and restart** for a single-worker `openviking-server` process. The existing ROOT-only `GET /api/v1/admin/configuration?source=file` includes restart capability and instance identity. Only ROOT can request a restart (`POST /api/v1/admin/restart`, body `{"revision":"<saved file revision>"}`). The server validates the current file and its revision, returns HTTP 202, drains active requests, stops its managed Bot, then replaces itself using the original interpreter, arguments, environment and working directory. Studio waits for a new service instance before reporting success. **Save configuration** alone continues to save without restarting.

Multi-worker or embedded ASGI applications report restart as unsupported; restart these through the deployment platform. Startup can still fail because of external dependencies even after schema validation. If the address, port or ROOT credential changes, update Studio's connection settings to reconnect. Account and cluster overrides continue to take precedence over file defaults.

Configurations containing environment references are read-only in the Studio form. Use file mode to edit the original text; quoted/unquoted references, escapes and formatting are saved as submitted. Windows `%VAR%` references and dollar/percent literals (including `\u0024` and `\u0025`) also use file mode to avoid introducing new references during form serialization.

## Configuration Structure

This outline shows common top-level groups, not a runnable configuration. For a first deployment, start with the [minimal example](#minimal-example) and supply your models and credentials. Merge later snippets into the same `ov.conf`.

```json
{
  "embedding": {},
  "vlm": {},
  "query_planner": {},
  "rerank": {},
  "rules": {},
  "retrieval": {},
  "storage": {},
  "server": {},
  "memory": {},
  "parsers": {},
  "encryption": {},
  "log": {},
  "telemetry": {}
}
```

Optional sections use their defaults when omitted. Unknown fields in `ov.conf` and persisted account settings are ignored for upgrade compatibility, except in the `gateway` section. Known fields still validate types and values. Misspelled field names are also ignored, but the server logs a warning listing every field it did not apply.

## Top-Level Settings

| Setting | Type / values | Default | Purpose |
|---|---|---|---|
| `default_account` | string | `"default"` | Default account for the service context |
| `default_user` | string | `"default"` | Default user for the service context |
| `enable_default_resources` | boolean | `true` | Supply omitted local Embedding/VectorDB and preset default Account directories; see [resource configuration](../guides/01-configuration.md) |
| `embedding` | object | built-in local dense model | Dense, sparse, and hybrid embedding; defaults to `local` / `bge-small-zh-v1.5-f16` |
| `vlm` | object | empty config | Content understanding, summaries, and memory extraction; configure a working model before using these capabilities |
| `query_planner` | object / `null` | `null` | Model for retrieval intent analysis and recall rewriting. Falls back to `vlm` when omitted or empty; recall rewrite in `auto` mode requires a configured cluster `query_planner` or an account-level `query_planner` or `vlm` override |
| `rerank` | object | disabled | Retrieval result reranking |
| `rules` | object | empty config | Optional dedicated models for rule compilation and applicability matching |
| `retrieval` | object | see below | Ranking and intent-analysis behavior |
| `grep` | object | built-in defaults | Text search engine |
| `glob` | object | built-in defaults | Path glob engine |
| `storage` | object | local | Workspace, file system, and vector database |
| `queue_workers` | object | see below | Runtime concurrency for QueueFS consumer workers |
| `server` | object | local development | HTTP, authentication, uploads, and observability |
| `memory` | object | see below | Memory and skill extraction on session commit |
| `parsers` | object | parser defaults | PDF, code, image, audio, video, and text parsing |
| `semantic` | object | built-in defaults | Abstract and overview generation limits |
| `parser_api` | object | disabled | Third-party file parser API |
| `compile_api` | object | disabled | External Compile task API |
| `connector` | object | disabled | External Connector ingestion service |
| `encryption` | object | disabled | File and secret encryption |
| `git` | object | local | Version backend: `local` or `s3` |
| `log` | object | console | Log level, format, and file output |
| `telemetry` | object | disabled | OpenTelemetry tracing |
| `oauth` | object | disabled | MCP OAuth 2.1 |
| `gateway` | object | disabled | OpenViking Gateway, the model API gateway that adds OpenViking memory to API-key clients. Unknown keys in this section are errors. See the [configuration reference](../gateway/13-configuration.md#configuration-reference) |
| `prompts` | object | built-in templates | Custom prompt template directory |
| `ingest` | object | built-in defaults | Conversation-log ingestion |
| `output_language_override` | string | `""` | Force summary/memory language; empty means auto-detect |
| `allow_private_networks` | boolean | `false` | Allow fetching private-network resources |

`auto_generate_l0`, `auto_generate_l1`, `default_search_mode`, and `default_search_limit` are deprecated compatibility fields. They are accepted when loading older configuration files but have no runtime effect.

## Model Settings

API-based `embedding`, `vlm`, `query_planner`, and `rerank` configurations reuse some field names, but each module has its own schema. Use only fields supported by the applicable module below.

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "<your-ark-api-key>",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-0-code-preview-260215",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "<your-ark-api-key>",
    "temperature": 0,
    "max_retries": 3,
    "thinking": false
  },
  "query_planner": {
    "provider": "volcengine",
    "model": "doubao-seed-2-0-code-preview-260215",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "<your-ark-api-key>",
    "thinking": false
  },
  "rerank": {
    "provider": "vikingdb",
    "ak": "<your-volcengine-ak>",
    "sk": "<your-volcengine-sk>",
    "host": "api-vikingdb.vikingdb.cn-beijing.volces.com",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028",
    "threshold": 0.1,
    "max_input_tokens": 0
  }
}
```

| Field / path | Applies to | Purpose |
|---|---|---|
| `provider`, `model`, `api_base`, `api_key` | Embedding, VLM, Query Planner, Rerank | Model service, endpoint, and credential |
| `api_version` | Embedding, VLM, Query Planner | API version for providers such as Azure |
| `extra_headers` | Embedding, VLM, Query Planner, Rerank | Additional request headers |
| `extra_request_body` | VLM, Query Planner | Additional completion request fields |
| `extra_body` | `embedding.dense` / `sparse` / `hybrid` | Additional embedding request fields |
| `timeout` | VLM, Query Planner, Rerank | Per-request timeout in seconds |
| `embedding.max_retries`, `vlm.max_retries`, `query_planner.max_retries` | Embedding, VLM, Query Planner | Retry count; Rerank has no `max_retries` field |

### `embedding.dense`

| Field | Type / values | Purpose |
|---|---|---|
| `provider` | `openai`, `volcengine`, `azure`, `ollama`, `local`, etc. | Dense embedding service |
| `dimension` | integer, `> 0` | Vector dimension; must match model output and existing collections |
| `input` | `"text"` / `"multimodal"` | Input type |
| `encoding_format` | `"float"` / `"base64"` | OpenAI-compatible vector encoding |

Changing the model or `dimension` can make existing vector collections incompatible and may require migration or reindexing.

### `rules`

Optional models and lifecycle settings for compiled Rules:

```json
{
  "rules": {
    "jev_rule_matcher": {
      "provider": "typesafe",
      "api_key": "${JEV_API_KEY}"
    },
    "compiler": {
      "provider": "openai",
      "model": "gpt-4o"
    },
    "compiler_context_window": 0
  }
}
```

| Field | Type / values | Default | Purpose |
|---|---|---|---|
| `jev_rule_matcher` | Jev Noul config / `null` | `null` | Jev Noul matcher for Scenario filtering and Rule applicability |
| `compiler` | VLM config / `null` | `null` | Dedicated Rule compiler |
| `compiler_context_window` | `0` or integer `>= 2048` | `0` | Compiler context window; `0` auto-detects with a conservative fallback |
| `scenario_irrelevance_threshold` | number, `0.5`-`1.0` | `0.9` | Skip a Scenario only at or above this irrelevance probability |
| `archived_retention_days` | integer, `>= 1` | `30` | Days before archived Rules are permanently removed |
| `archived_cleanup_interval_seconds` | integer, `>= 60` | `2592000` | Archived-Rule cleanup interval |
| `archived_cleanup_enabled` | boolean | `true` | Enable periodic archived-Rule cleanup |

Rule compilation always calls the dedicated compiler, or the account VLM fallback,
with `thinking=true`, overriding its configured default. Use a model that supports
thinking mode, or compilation may fail.

#### `rules.jev_rule_matcher`

This block configures the independent Jev System One judgments used for Scenario
filtering and Rule applicability. It does not configure retrieval reranking.

| Field | Type / values | Default | Purpose |
|---|---|---|---|
| `provider` | `typesafe`, `vercel`, `openrouter`, `custom` | `typesafe` | Select endpoint and model defaults |
| `api_key` | string | required | API key for the selected provider |
| `api_base` | URL / `null` | provider default | Complete System One request URL; an explicit value is used unchanged |
| `model` | string / `null` | provider default | Model name or endpoint ID; required for `custom` |
| `timeout` | number | `30` | HTTP request timeout in seconds |
| `extra_headers` | object / `null` | `null` | Additional HTTP request headers |
| `log_payloads` | boolean | `false` | Log safe request and response summaries when `log.level=DEBUG`; task, Rule and response content are omitted |

| Provider | Default request URL | Default model | Notes |
|---|---|---|---|
| `typesafe` | `https://api.typesafe.ai/v1/systemone` | `jev-latest` | Direct TypeSafe access |
| `vercel` | `https://ai-gateway.vercel.sh/typesafe/v1/systemone` | `typesafe-ai/jev` | Vercel AI Gateway TypeSafe-compatible API |
| `openrouter` | `https://openrouter.ai/api/v1/systemone` | `jev-latest` | OpenRouter System One API |
| `custom` | none | none | Requires both `api_base` and `model` |

`api_base` and `model` override provider defaults independently. An explicit
`api_base` is the complete POST URL and is never modified, including for `custom`.
`extra_headers` extends provider headers and can override a provider default.
Rule matching always uses independent Noul judgments, so it has no `mode`,
`threshold`, or `max_input_tokens` setting. Configure Scenario filtering with
`rules.scenario_irrelevance_threshold`; Rule applicability uses the threshold supplied
as `rule_probability_threshold` in the Rule search request (default `0.65`).

Rule status is `active`, `paused`, or `archived`. `PAUSE` suspends retrieval without
expiry; `ARCHIVE` starts retention from `archived_at`. `RESTORE` reactivates a paused
Rule. Compilation considers active and paused Rules; archived Rules are logically
deleted, are not compiler candidates, and cannot be restored through Rule compilation.
`ARCHIVE` requires explicit deletion, discard, or recycle-bin intent in the user's
instruction; non-deletion deactivation requests use `PAUSE`.

Rules live directly in `memories/rules/<scenario_id>/`: `abstract.md` stores Scenario
metadata and `<atomic_id>.md` stores each Rule. See
[Rules (Beta)](../concepts/17-rule-scenarios.md) for the storage format.

When `jev_rule_matcher` is unconfigured, unavailable, fails, or returns invalid
results, Scenario and Rule judgments pass the candidates without calling a VLM.
Scenario diagnostics record `decision=pass`.
Rules return `judge=pass`, a warning, and score `1.0` to pass the threshold; this score
is not a model-estimated applicability probability. Agents still check applicability
and exceptions against task facts. Compilation falls back from `compiler` to the
account VLM. The former `rule_matcher` setting has been removed and is no longer read.

Rule `applies_when` may be empty and defaults to an empty string. Empty means
applicable in every situation unless `exception` holds. Candidates with neither an
applicability condition nor an exception receive probability `1.0` directly.
The Compiler prefers faithful, non-empty, decidable conditions derived from source
objects, operations, prerequisites, and scenarios. It must not invent triggers or
discard source restrictions. Empty does not mean unknown or inapplicable.

### `rerank`

| Field | Type / values | Default | Purpose |
|---|---|---|---|
| `provider` | `vikingdb`, `cohere`, `openai`, `litellm`, `jev` / `null` | `null` | Rerank service; inferred from credentials when omitted |
| `api_url` | string / `null` | `null` | Jev only: complete request URL, used unchanged and taking precedence over `api_base`; `null` retains the existing suffix behavior |
| `model` | string / `null` | `null` | OpenAI-compatible, LiteLLM, or Jev rerank model |
| `mode` | `noul`, `choice`, or `null` | `noul` | Jev rerank mode; `null` also uses `noul` |
| `threshold` | number | `0.1` | Minimum rerank score considered relevant; filters only model rerank scores, never vector scores, and a request `score_threshold` overrides it |
| `max_input_tokens` | integer; `0` or `>= 128` | `0` | Maximum estimated tokens per query-document pair; `0` disables truncation |
| `log_payloads` | boolean | `false` | Jev only: log safe request and response summaries when `log.level=DEBUG`; query, document and response content are omitted |

Rerank has no separate `enabled` field. It becomes available when the required provider credentials are configured.

`jev` supports direct TypeSafe access (`https://api.typesafe.ai/v1/systemone`, model `jev-latest`) and Vercel AI Gateway's TypeSafe-compatible endpoint (`https://ai-gateway.vercel.sh/typesafe/v1/systemone`, model `typesafe-ai/jev`) through the existing `api_base` and `model` fields; both speak the same protocol. For rerank, `api_base` may be either the service root or the complete System One URL; `/v1/systemone` is appended when absent. Its default `noul` mode scores each candidate independently. The optional `choice` mode compares all candidates and returns relative probabilities; set `threshold` to `0` when using it. Setting `provider` explicitly requires the credentials that provider needs: `ak` and `sk` for `vikingdb`, `api_key` for `cohere` and `jev`, `api_key` and `api_base` for `openai`, `model` for `litellm`. An incomplete block is rejected when the configuration loads.

For other System One-compatible paths, such as OpenRouter Decisions, explicitly
set `"provider": "jev"` and use
`"api_url": "https://openrouter.ai/api/alpha/decisions"` with the desired model.
This avoids appending `/v1/systemone` to that endpoint.

## Retrieval Settings

```json
{
  "retrieval": {
    "enable_intent": true,
    "apply_rerank_to_context": false
  }
}
```

### `retrieval`

| Field | Type / values | Default | Purpose |
|---|---|---|---|
| `enable_intent` | boolean | `true` | Run intent analysis/query planning when `session_id` is present |
| `apply_rerank_to_context` | boolean | `false` | Rerank `search(mode="context")` candidates with the configured `rerank` model |

Search and Find requests default to `limit: 10`; override the limit on each API or SDK request. `retrieval.enable_intent` controls LLM query planning for session-aware Search, while result reranking is enabled only when `rerank` has a usable provider configuration. Context mode recalls with Find's vector scores; with `retrieval.apply_rerank_to_context` and a usable `rerank`, it also reranks its merged candidates once against the original query and its expansions before quotas and the token budget apply, which adds one rerank call per request.

## Storage Settings

```json
{
  "storage": {
    "workspace": "./data",
    "skip_process_lock": false,
    "agfs": {
      "backend": "local"
    },
    "vectordb": {
      "backend": "local"
    },
    "parse_output": {
      "mode": "agfs"
    }
  },
  "parsers": {
    "download_temp_dir": "/data/openviking/parser-tmp"
  }
}
```

### `storage`

| Field | Type / common values | Default | Purpose |
|---|---|---|---|
| `workspace` | path | `"./data"` | OpenViking workspace |
| `agfs.backend` | `local`, `memory`, `s3` | `local` | File and metadata backend |
| `cache.instances` | object | required when a cache consumer is enabled | Named CacheRuntime providers; must include `default` |
| `agfs.cachefs.instance` | instance name | `"default"` | Runtime used when `cachefs.backend="cache"` |
| `agfs.queuefs.instance` | instance name | `"default"` | Runtime used when `queuefs.backend="cache"` |
| `agfs.pathlock.provider` | `filesystem`, `memory`, `sqlite`, `postgres`, `cache` | `filesystem` | Path lock storage; `postgres` uses PostgreSQL directly, `cache` uses Redis |
| `agfs.pathlock.instance` | instance name | `"default"` | Runtime used when `pathlock.provider="cache"`; it must use Redis |
| `agfs.pathlock.sqlite_path` | absolute local file path | `{workspace}/_system/pathlock/pathlock.db` for `sqlite` | Shared SQLite lock database; optional override |
| `agfs.pathlock.postgres_dsn_env` | environment variable name / `null` | `null` | Required for `postgres`; names the server environment variable containing the PostgreSQL DSN |
| `vectordb.backend` | `local`, `cuvs`, `http`, `volcengine`, `vikingdb`, `opengauss`, `pgvector` | `local` | Vector database backend; see [pgvector setup](../guides/25-pgvector.md) |
| `vectordb.dimension` | integer | follows Embedding | Vector collection dimension |
| `parse_output.mode` | `agfs`, `local` | `agfs` | Backend for intermediate parser artifacts |
| `parse_output.local_root` | path or `null` | system temp directory | Root directory used by local parser artifacts |
| `skip_process_lock` | boolean | `false` | Skip the workspace process lock; use only when accepting concurrent-write risk |
| `watch_store.provider` | `file`, `mysql`, `postgres` | `file` | Watch metadata and run occupancy; relational providers share persistent rows |
| `task_notifications.provider` | `local`, `redis` | `local` | Task/Work wakeup transport; persisted Task/Work state remains authoritative |
| `task_notifications.cache_instance` | instance name | `"default"` | Existing Redis entry in top-level `cache.instances` used by the Redis transport |
| `task_notifications.publish_timeout_ms` | positive integer | `10000` | Total time limit for one background publish attempt, including connection/discovery |
| `task_notifications.hint_ttl_ms` | positive integer | `30000` | Maximum hint age including queueing and retries |

To wake Task/Work waiters across processes, merge
`"task_notifications": {"provider": "redis", "cache_instance": "default"}`
into `storage`. Connection, authentication and TLS settings come from the selected
Redis cache instance. Participating processes must share the same `service_name`,
Redis service and durable Task/Work store. Redis Pub/Sub channels are not isolated
by Redis database number; use different service names for independent deployments.
Task notifications support `standalone` and `sentinel` modes. Selecting a Redis
cache instance with `mode=cluster` for notifications is rejected during configuration
validation because redis-py 6.4.0's async Cluster client has no `pubsub()` API.
Other Redis features can still use Cluster instances,
including when the notification transport is `local`.

Notifications are best-effort hints published after successful persistence.
Waiters subscribe before reading state and recheck the store when notified.
Polling remains active if Redis is unavailable or messages are lost. The transport
does not provide scheduling, locks, leader election or reliable message delivery,
and does not make a process-local storage backend safe to share.

Publishing retains the selected Redis instance's connection and command
timeouts; `command_timeout_ms` defaults to `5000` and must be positive.
A separate subscription connection waits indefinitely for
messages without periodic idle reads. Connecting and confirming SUBSCRIBE have
a total deadline of `connect_timeout_ms + command_timeout_ms`; disconnects
trigger reconnection, and shutdown cancels the waiting read.
The publish attempt limit is independent of those socket timeouts and
of the 250 ms startup/shutdown wait budgets. Failed publishing backs off from
100 ms to 1 s while retaining the current hint and the bounded queue; hints may
be dropped when expired, when the queue is full, or at shutdown. Receiving a
hint looks up the Task and owner indexes without hashing or scanning other Tasks.

PostgreSQL Watch storage requires `openviking[postgres]` and the provisioned
`openviking/service/sql/001_watch_tasks_postgres.sql` schema. Configure
`storage.watch_store.params` with connection fields and a shared
`credential_encryption_key` (base64-encoded 32 bytes). It is independent of
Task/Work, Account, PathLock and vector storage. See
[Watch store configuration](../guides/01-configuration.md#watch-store) for the
complete example, TLS settings and deployment requirements.

For same-machine path locking on a local disk without recursive business-directory scans, set
`storage.agfs.pathlock` to `{"provider":"sqlite"}`. The database defaults to
`{storage.workspace}/_system/pathlock/pathlock.db`, resolved to an absolute path
from the final workspace when initializing the runtime binding. An explicit absolute
`sqlite_path` takes precedence. The database parent directory is created automatically.
Omitting `sqlite_path` or setting it to `null` also uses this default when constructing
`RAGFSBindingClient(config_path=..., config={"service_name": ...})` directly.
Every participating process must access the same actual local database file,
with the same top-level `service_name` and lock expiry setting. Containers on the
same host must share that local file; identical paths in separate container
filesystems refer to independent databases and do not coordinate locks.
SQLite stores authoritative lock tokens and atomically checks Exact/Tree conflicts
using its path index. Blocking database work runs off the async executor.
SQLite waits up to 100 ms per attempt for transient database writer contention,
including when the logical lock wait timeout is zero. The provider retries only
Busy, with three total attempts and 1 ms / 4 ms backoff. Database waits can total
about 300 ms, plus 5 ms backoff and execution/scheduling overhead. Exhausted
retries still report Busy to the manager; logical lock Conflict is not retried. WAL uses
`synchronous=FULL` to preserve committed lock tokens after a crash, at the cost of
additional synchronization I/O compared with `NORMAL`.
Lease heartbeats refresh owned paths in one SQLite transaction (bounded batches
for large leases). `stale_locks_removed` includes tokens recovered by committed
atomic SQLite/PostgreSQL/Redis acquisitions; failed transactions do not increment the count.

SQLite acquisitions completely delete expired tokens belonging to other owners
that conflict with the request: the target path, ancestor Tree locks, and all
descendants of a requested Tree lock. Cleanup and acquisition share one transaction,
so a previous owner cannot revive these tokens by refreshing them after takeover.
Opportunistic global cleanup is limited to 256 tokens per acquisition; conflicting
cleanup can exceed that limit and costs more for large expired subtrees.

Do not place the database on EFS, NFS, or SMB. SQLite WAL requires participants
on the same machine and is not supported on network filesystems; frequent lock
updates also add synchronization I/O. If `storage.workspace` is on EFS, the
default database path is on EFS too. Moving it to each container's local disk
creates independent lock authorities and cannot coordinate replicas.

#### PostgreSQL PathLock

For multiple containers or hosts sharing EFS, use PostgreSQL PathLock or shared Redis PathLock.
PostgreSQL coordinates participating processes directly without Redis or a top-level
`cache` configuration. Merge this minimal fragment into your server's `ov.conf`:

```json
{
  "service_name": "production",
  "storage": {
    "agfs": {
      "pathlock": {
        "provider": "postgres",
        "postgres_dsn_env": "OV_POSTGRES_DSN",
        "lock_expire_secs": 30.0
      }
    }
  }
}
```

Set the DSN in every server and worker environment before startup:

```sh
export OV_POSTGRES_DSN='host=pg.example.com port=5432 dbname=openviking user=openviking password=YOUR_PASSWORD sslmode=require'
```

Use PostgreSQL 13+ with UTF8 server encoding. All participants protecting the same
files must use the same writable primary, database, top-level `service_name`, provider,
and expiry duration. Different service names create independent lock namespaces;
read replicas cannot coordinate lock operations. No PostgreSQL extension is required.
`lock_expire_secs` must be at least `1.0` second and defaults to `30.0`.

`postgres_dsn_env` is a nonempty environment variable name, not the DSN itself.
Both PostgreSQL URLs and key/value DSNs are accepted. Credentials are read at
initialization; restart every server and worker after rotating them.
For remote connections, use `sslmode=require`; the native TLS connector verifies
the certificate and hostname using the system trust store. Use `sslmode=disable`
only for a disposable local test database.

On first startup, the provider creates `public.ov_pathlock_tokens`,
`public.path_prefix_2048(text)`, and lookup, expiry, and subtree indexes.
The initialization role needs CONNECT to the database and USAGE/CREATE on the
`public` schema. The runtime role needs SELECT, INSERT, UPDATE, DELETE on the
table and EXECUTE on the helper. A migration role can pre-provision these objects
and grant runtime permissions before startup. Pre-provision the helper with:

```sql
CREATE FUNCTION public.path_prefix_2048(text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS 'SELECT pg_catalog.substring(pg_catalog.convert_to($1, ''UTF8''), 1, 2048)';
```

Initialization creates the helper only when absent; an existing helper must use
this definition. Upgrading the earlier `(namespace,path)` primary key requires
the table owner and all old provider instances to be stopped. Index creation
is transactional and subject to DDL timeouts; pre-provision indexes for large tables.
Source installations must rebuild the Python native binding when upgrading its
PostgreSQL support. Rust integrations enable `ragfs/postgres`.

To verify coordination, start two processes with the same settings. Hold a Tree
lease in one and request an Exact lease below that root in the other; the second
acquisition must conflict until release or expiry takeover. PostgreSQL can lock
nonexistent logical paths without creating business directories. Explicit-path
snapshot commits use the runtime provider's handle mode to select Tree locks for
missing PostgreSQL targets; see [snapshot semantics](../guides/15-snapshot.md).
The primary's clock determines lock timestamps and expiry; batches commit in full
or roll back, and holders renew and release independently.

Operations within one namespace are serialized; measure acquisition and renewal
at the intended concurrency. Prevent split brain and account for committed-lock
loss during failover with asynchronous replication. PathLock does not provide
storage-side fencing after lease loss or change CachedFileSystem's single-writer
requirement, local vector storage's process lock, or other backend concurrency limits.

| Symptom | Check |
| --- | --- |
| Unknown `postgres` provider | Rebuild or upgrade the native binding |
| Missing DSN | Export the configured variable in every server and worker environment |
| Schema initialization fails | Check UTF8 encoding, permissions, object ownership, and migration duration |
| Participants do not conflict | Check primary, database, service name, provider, and expiry settings |
| Database `Busy` | Check database contention and load; distinguish it from a logical path conflict |

#### Redis PathLock

For Redis coordination,
set `storage.agfs.pathlock.provider="cache"` and select a Redis entry from
`cache.instances` with `storage.agfs.pathlock.instance`.
All replicas must use the same Redis deployment, top-level `service_name`, and
lock expiry setting. See the [shared Redis configuration example](../guides/01-configuration.md).
With either PathLock provider, shared QueueFS must also use a backend suitable for that deployment, such as
`storage.agfs.queuefs.backend="cache"`; changing PathLock alone does not change
the default SQLite queue backend.

#### Provider switches and upgrades

Stop all participating processes and renewal tasks before switching providers:
Filesystem, SQLite, PostgreSQL, and Redis maintain independent lock authorities.
Do not mix providers for processes writing the same files. Do not delete the SQLite database,
WAL, or SHM files while participants are running. Crashed owners' tokens become
eligible for takeover after `lock_expire_secs` (default 30 seconds). This setting
does not change the workspace process lock or other backend concurrency constraints.

Holder-lease upgrades also require stopping all lock participants, including queue
workers, before deploying the new native binding. The SQLite provider adds a
`holders` column automatically. New code reads legacy owner tokens, but old
processes cannot maintain holder records; do not mix versions against the same
database, filesystem locks, or Redis namespace. Retain durable queued handoffs.
Each lease renews and releases its own holder. Native adoption transfers only a
live source holder. A missing or expired source, a historic payload without a
holder, or a provider change requires recovery through `adopt_or_reacquire`,
which validates account and coverage and acquires a fresh holder under the
payload's original owner after a full conflict check.
Replaying a payload through recovery may create multiple holders, so consumers must make
business writes idempotent. With a crashed sole holder, foreign acquisitions wait
until its configured expiry; the recovery helper can recover its delivery after expiry.

Remote backends also require endpoint, bucket/collection, credentials, and timeout fields. See [Configuration](../guides/01-configuration.md#storage) for complete examples.

`parse_output.mode=local` avoids writing parser intermediates to shared AGFS.
The same worker must commit the required bytes to the formal resource tree before
enqueueing downstream work. Artifacts are temporary and are removed after the
content commit; provision `local_root` with enough space for concurrent imports.

### `parsers`

| Field | Type / common values | Default | Purpose |
|---|---|---|---|
| `download_temp_dir` | path or `null` | system temp directory | Temporary directory for built-in parser downloads, Git checkouts, and archive extraction |

When configured, parsers create temporary directories with prefixes such as `ov_git_` and `ov_zip_` below this directory. When unset, the system temporary directory is used.

## Queue Worker Settings

### `queue_workers.external_parse`

| Field | Type | Default | Description |
|---|---|---:|---|
| `max_concurrent` | integer | `4` | Number of complete ExternalParse jobs consumed concurrently; must be greater than `0`; requires a server restart after changes |

This setting controls queue-job concurrency. It is separate from `vlm.media.max_concurrent`, which limits audio/video VLM calls, and does not limit individual Understanding API HTTP requests.

### `queue_workers.add_resource`

| Field | Type | Default | Description |
|---|---|---:|---|
| `max_concurrent` | integer | `4` | Number of complete AddResource jobs consumed concurrently; must be greater than `0`; requires a server restart after changes |

`max_concurrent` controls independent AddResource jobs. File-level work within each job uses an internal bounded concurrency limit.

### `queue_workers.reindex`

| Field | Type | Default | Description |
|---|---|---:|---|
| `max_concurrent` | integer | `4` | Number of complete Reindex root jobs consumed concurrently; must be greater than `0`; requires a server restart after changes |

This setting limits independent asynchronous reindex requests. URI-overlapping requests remain protected by path locks, while VLM and embedding work continue to use their respective concurrency limits.

### `queue_workers.session_commit`

| Field | Type | Default | Description |
|---|---|---:|---|
| `max_concurrent` | integer | `8` | Number of SessionCommit jobs consumed concurrently; must be greater than `0`; requires a server restart after changes |

### `queue_workers.external_task`

| Field | Type | Default | Description |
|---|---|---:|---|
| `max_concurrent` | integer | `10` | Number of external asynchronous tasks consumed concurrently; must be greater than `0`; requires a server restart after changes |

## Logging configuration

`log` controls Python, Rust, and C++ output in the standalone server. The default
level is `INFO` so fallbacks and retries remain visible; business progress uses
`DEBUG`. Third-party logs retain their original level semantics. Bootstrap startup
results and failure diagnostics print directly to stdout/stderr and remain visible
even with a high log threshold or file output.

| Field | Type / values | Default | Purpose |
| --- | --- | --- | --- |
| `level` | `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL` | `INFO` | Output threshold; case-insensitive, with `WARN` and `FATAL` aliases |
| `format` | Common format string | See below | The same header across Python, Rust, and C++ |
| `output` | `stdout`, `stderr`, `file`, or a file path | `stdout` | `file` writes to `storage.workspace/log/openviking.log` |
| `rotation` | boolean | `true` | Rotate Python file output and ask Rust to reopen the file |
| `rotation_days` | integer | `3` | Number of rotated files retained by Python |
| `rotation_interval` | `midnight`, `H`, `D`, `W0`–`W6` | `midnight` | Python rotation interval; the C++ file sink does not participate in rotation |

The exact common `format` value is:

```text
%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s
```

Timestamps use UTC milliseconds. Messages and appended strings use JSON escaping,
one event occupies one line, and output has no terminal colors. Missing correlation
fields appear as `-`. The former built-in format,
`%(asctime)s - %(name)s - %(levelname)s - %(message)s`, is normalized on load;
other custom formats and unknown levels fail configuration validation.

Native output changes require a server restart; reconfiguring Python does not update
native components. Rust has no `CRITICAL` level, so that threshold still maps to
`ERROR` and emitted events remain `ERROR`. The existing
`server.observability.usage_audit` settings manage usage and HTTP request records;
security-operation audit persistence remains a separate feature backlog. SDK imports do not take ownership of
the host root logger. See the [logging policy](https://github.com/volcengine/OpenViking/blob/main/docs/repository/LOGGING.md) for content rules.

## Usage/Audit PostgreSQL Settings

`server.observability.usage_audit.backend` accepts `sqlite` (default) and `postgres`.
PostgreSQL shares Token, retrieval, context-write and HTTP audit projections across
server instances, preserving the Console API and viewer timezone behavior.

```json
{
  "server": {
    "observability": {
      "usage_audit": {
        "backend": "postgres",
        "postgres": {
          "host": "localhost",
          "port": 5432,
          "user": "openviking_runtime",
          "password": "<password>",
          "database": "openviking",
          "schema": "openviking_usage_audit",
          "maxsize": 10,
          "connect_timeout": 10,
          "lock_timeout_ms": 1000,
          "sslmode": "prefer"
        }
      }
    }
  }
}
```

Install `openviking[postgres]`. An administrator must provision
`openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql` once.
Startup validates the schema; it never creates or migrates tables. For a custom
schema, replace the schema name throughout the SQL script. Names must be lowercase
SQL identifiers of 1–63 characters. The runtime role needs schema `USAGE`,
table `SELECT/INSERT/UPDATE/DELETE`, and sequence `USAGE/SELECT`.
Connection settings also accept `sslrootcert`, `sslcert`, and `sslkey`; DSNs are
not accepted. Set `verify-ca` or `verify-full` according to production TLS requirements.

The schema is now v2. For a preview v1 schema, stop all writers, have an administrator
run `openviking/observability/usage_audit/sql/002_usage_audit_deletion_fence.sql`,
then restart all instances with the new code; do not mix old writers.
`lock_timeout_ms` defaults to `1000` (range `1..60000`) and bounds each database lock
wait in write/delete transactions. Timeout rolls back the batch; the best-effort
worker drops that batch. Deletion persists account/user generation fences to reject
older events queued on other instances. Events admitted for that scope before a
remote writer refreshes its generation are also conservatively dropped. Each write
refreshes the generation; subsequently admitted events, including recreated identity
IDs, can be stored normally. This decision does not depend on machine clocks.

Retention settings match SQLite; `0` disables the corresponding limit. Changing
backends does not migrate historical data. Events still use an in-process queue,
without restart recovery or exactly-once delivery. This setting only shares
Usage/Audit projections; configure other storage and distributed locks separately.
See the [module guide](https://github.com/volcengine/OpenViking/blob/main/openviking/observability/usage_audit/README.md).

## Compile API Settings

| Field | Type | Default | Description |
|---|---|---:|---|
| `base_url` | string | `""` | External service base URL, including `http://` or `https://`; a non-empty value enables external Compile |
| `gateway_token` | string | `""` | Optional service credential used by OV to call the Compile Gateway |
| `http_timeout_seconds` | number | `10` | Timeout for one HTTP request |
| `poll_interval_ms` | integer | `30000` | External task polling interval |

When `base_url` is configured, OV sends the current user's OV API key in `X-API-Key`. It sends `X-Gateway-Token` only when `gateway_token` is configured.

## HTTP Server Settings

```json
{
  "server": {
    "host": "127.0.0.1",
    "port": 1933,
    "workers": 1,
    "executor_threads": 64,
    "auth_mode": "dev",
    "cors_origins": ["http://localhost:5173"],
    "profile_enabled": false,
    "temp_upload": {
      "default_mode": "local"
    }
  }
}
```

### `server`

| Field | Type / values | Default | Purpose |
|---|---|---|---|
| `host` | IP / hostname | `"127.0.0.1"` | Listen address |
| `port` | integer | `1933` | Listen port |
| `workers` | integer | `1` | Worker process count |
| `executor_threads` | non-negative integer | `64` | Maximum threads in each worker process's default asyncio executor; `0` uses Python's default sizing policy |
| `timeout_keep_alive` | integer (seconds) | `5` | Idle HTTP keep-alive timeout; raise it above the upstream's idle-connection lifetime |
| `auth_mode` | `dev`, `api_key`, `trusted` / `null` | `null` | Auth mode; null is inferred from `root_api_key` |
| `root_api_key` | string / `null` | `null` | Root key; setting it defaults auth to `api_key` |
| `cors_origins` | string[] | `["*"]` | Allowed origins |
| `profile_enabled` | boolean | `false` | Allow performance profiles |
| `with_bot` | boolean | `false` | Enable the VikingBot API proxy |
| `bot_api_url` | URL | `http://localhost:18790` | VikingBot OpenAPI endpoint |
| `public_base_url` | URL / `null` | `null` | Externally visible base URL |
| `upload_signed_ttl_seconds` | integer | `600` | Signed upload and download URL lifetime |
| `temp_upload.default_mode` | `"local"` / `"shared"` | `"local"` | Temporary upload storage |

### Encryption and API Key Hashing

File encryption and API key hashing are configured in the top-level `encryption` section, not under `server`:

```json
{
  "encryption": {
    "enabled": false,
    "api_key_hashing": {
      "enabled": false
    }
  }
}
```

| Field | Type / values | Default | Purpose |
|---|---|---|---|
| `encryption.enabled` | boolean | `false` | Enable file-level AES encryption |
| `encryption.api_key_hashing.enabled` | boolean | `false` | Store API keys with Argon2id |

See [Encryption](../guides/08-encryption.md) for provider and key-management settings.

### Authentication Modes

| Value | Use case |
|---|---|
| `dev` | Local-only development without API keys |
| `api_key` | Validate root/user/admin keys |
| `trusted` | Trust an upstream gateway to inject account/user identity |

## Memory Settings

```json
{
  "memory": {
    "custom_templates_dir": "",
    "experimental_memory_switch": false,
    "eager_prefetch": true,
    "prefetch_search_topn": 5,
    "extraction_enabled": true,
    "session_skill_extraction_enabled": false,
    "link_enabled": false
  }
}
```

### `memory`

| Field | Type / values | Default | Purpose |
|---|---|---|---|
| `custom_templates_dir` | path | `""` | Custom memory template directory; a matching `memory_type` overrides the loaded template |
| `experimental_memory_switch` | boolean | `false` | Enable experimental templates |
| `eager_prefetch` | boolean | `true` | Search and read memories before extraction |
| `prefetch_search_topn` | integer, `>= 1` | `5` | Results read during prefetch |
| `extraction_enabled` | boolean | `true` | Extract long-term memories on session commit |
| `session_skill_extraction_enabled` | boolean | `false` | Also extract reusable skills |
| `link_enabled` | boolean | `false` | Generate and resolve memory links |

Automatic commits require a separate policy; enabling memory extraction does not make sessions commit automatically. See `memory.session_auto_commit` in [Configuration](../guides/01-configuration.md) and the [Sessions API](../api/05-sessions.md). For template loading order and when changes take effect, see the [Prompt Guide](../guides/10-prompt-guide.md).

## Parser Settings

Parsers live under `parsers`:

```json
{
  "parsers": {
    "pdf": {},
    "code": {
      "code_summary_mode": "ast",
      "extract_functions": true,
      "extract_classes": true,
      "max_token_limit": 50000
    },
    "image": {},
    "audio": {},
    "video": {},
    "markdown": {},
    "anydoc": {
      "enabled": true
    },
    "html": {},
    "text": {},
    "directory": {
      "preserve_structure": true,
      "max_files": null,
      "max_depth": 10,
      "max_concurrent": 4
    },
    "feishu": {
      "domain": "https://open.feishu.cn",
      "max_rows_per_sheet": 1000,
      "max_records_per_table": 1000,
      "download_images": true
    },
    "webfeed": {}
  }
}
```

`parsers.directory.max_files` defaults to `null`, meaning no file-count limit.
Set it to a positive integer to limit the number of files per directory import.

`parsers.directory.max_concurrent` is shared by all directory imports in the
server event loop. With the default value `4`, one directory can run four
Understanding jobs concurrently, while multiple concurrent directories still
run at most four in total.

`max_files` and `max_depth` apply when Understanding directory routing is enabled.
Each `DirectoryParser` scan applies these limits independently before submitting its
own Understanding requests. A nested ZIP starts a new directory scan and does not
share the outer scan's file-count or depth budget.
When Understanding is disabled, native OpenViking directory parsing does not apply
these two limits.

When a local directory is added through the client, the complete directory ZIP is
subject to the `/resources/temp_upload` size limit. After extraction,
`DirectoryParser` does not impose a common per-file byte limit. Each selected file
follows the limits and upload behavior of its assigned built-in parser or
Understanding API backend.

| Setting | Purpose |
|---|---|
| `pdf` | PDF text, image, and layout parsing |
| `code` | Repository file types, ignore rules, and network safety |
| `image` | Image understanding and OCR |
| `audio`, `video` | Audio/video parsing |
| `markdown`, `html`, `text` | Text document chunking |
| `anydoc` | Office and EPUB conversion; `enabled=false` rejects those formats |
| `directory` | Directory scanning and ignore rules |
| `feishu` | Feishu/Lark access and parsing |
| `webfeed` | Sitemap, RSS, and Atom ingestion |

Provider-, parser-, storage-, and encryption-specific fields are documented in [Configuration](../guides/01-configuration.md).

## Minimal Example

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "<your-ark-api-key>",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-0-code-preview-260215",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "<your-ark-api-key>",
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

## Startup GC freeze

`server.gc_freeze_on_startup` defaults to `true`. The server collects and freezes surviving initialization objects immediately before the application lifespan begins serving requests. Automatic GC and its thresholds are unchanged; new allocations still participate in collection. The server unfreezes on lifespan exit, including exceptional exit, before closing runtime resources. Set this option to `false` to disable startup freezing.

GC freezing is process-global. If another enabled lifespan owns the freeze or frozen objects already exist, the server logs a warning and skips startup freezing while continuing startup. A skipped lifespan does not unfreeze the existing generation on exit. Do not combine it with external code that freezes or unfreezes GC while the owning lifespan is active. Frozen cycles, including transient startup objects, can retain objects until shutdown; their retained memory has not been quantified. Five-minute read-only measurements do not establish long-term memory safety or write/background-work behavior. Validate those workloads and restart with this option disabled to roll back.
