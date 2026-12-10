# Background index repair

Background repair records failures and explicit degraded results from the existing
semantic and embedding pipeline, then retries supported work against the same
content fingerprints. It does not scan historical content for missing indexes.

## Configure recording and dispatch

Failure recording and automatic embedding repair are enabled by default.
Semantic repair has a separate opt-in switch:

```json
{
  "index_repair": {
    "record_failures": true,
    "enabled": true,
    "semantic_repair_enabled": false,
    "dispatch_interval_seconds": 5,
    "retry_base_seconds": 30,
    "retry_max_seconds": 3600,
    "lease_seconds": 120,
    "heartbeat_seconds": 30
  },
  "storage": {
    "repair_store": {
      "provider": "sqlite",
      "params": {}
    }
  }
}
```

SQLite defaults to `<storage.workspace>/index_repair/repair.db`. RepairStore is
independent of TaskStore. To disable both recording and dispatch, set
`record_failures` and `enabled` to `false`.

Set `enabled=true` to dispatch embedding repairs. Also set
`semantic_repair_enabled=true` to dispatch supported semantic repairs. Each
instance processes one repair at a time; the dispatch interval must be at least
5 seconds. Retries use durable exponential backoff with jitter. Model calls
retain the existing provider retry settings.

For multiple hosts, use `storage.repair_store.provider=postgres` or `mysql` with
the corresponding SQL connection parameters. Instances sharing file storage must
share the repair database, service name and path-lock coordination.
Do not share SQLite files between hosts.

## Inspect the backlog

`GET /api/v1/system/index-repair/summary` requires ADMIN or ROOT through the
existing authenticated administrator API. It returns recording/dispatch flags
and counts with the oldest timestamp per status, scoped to the request account.
It does not return source bodies, URIs or credentials.

Statuses are `pending`, `inflight`, `retry_wait`, `blocked` and `obsolete`.
A successful repair is deleted after source, contract, output and downstream
verification under the current attempt's conditional update. Completing a Task
or finding a vector record alone is not sufficient.

## Supported scope and recovery

Resource file embeddings, directory L0/L1 embeddings, file semantics with their
necessary parent aggregation, and directory aggregation can be repaired when the
original input hashes and necessary dependency evidence are available.
Semantic work with `vectorize=false` repairs and verifies sidecars without
embedding calls.

Repairs use existing RAGFS/VikingFS path locks and require no native binding change.
File repair compares original content hashes; embedding repair also compares the
actual embedding input and model/vector configuration. Deleting and rebuilding
the same URI with equal content remains repairable. Changed or deleted inputs
make the old repair obsolete. Directory semantic repair captures complete source
membership and descendant summary hashes under the original tree lease. Missing
original fingerprints or dependency evidence are recorded as blocked.
Vector writes preserve current metadata, including tags and access controls.

Manual abstracts and preset summaries are preserved. FILE_ONLY system content,
privacy and internal sources are excluded. Memory repair and skill semantic
repair remain blocked; skill embedding has not received end-to-end validation.
Model, preprocessing, vector-space or collection contract changes block the old
attempt. There is no configuration-change wakeup or public retry/pause/resume API.
A new real processing failure can create a new requirement snapshot.

Semantic outputs are persisted as content-addressed JSON under the account's
protected `_system/index_repair` directory; SQL holds references and hashes.
Retries reuse verified outputs and already-written vectors. A crash before
output persistence can require another model call.

Crashes around checkpoint publication or final cleanup can leave orphan artifact
directories; there is no automatic orphan scanner. External writes bypassing
path-lock coordination, remote vector backends and production latency require
separate validation.
