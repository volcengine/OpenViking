# OVPack Consistent Snapshot Proposal

Status: design draft, not implemented. This document proposes a maintenance-window
snapshot protocol; it does not change current OVPack behavior or introduce new
CLI commands.

## Goal and scope

Produce a logical snapshot of one account's supported content trees with original
files, semantic sidecars, all supported business scalar fields, and actual dense
vectors. Restore into an isolated target and verify that content, scalar values,
and vector records correspond to the same frozen state.

The first version permits a write pause throughout draining and server-side
archive generation. It makes no promise of a short pause. Reads may continue only
when they do not mutate fields included in the snapshot.

Use the scope of [OVPack backup/restore](../guides/09-ovpack.md): resources,
all users' content within the account, and agent content. Session files included
through the user namespace remain content. Account registration, API-key
registries, service configuration, task execution state, queues, internal control
files, historical file versions, and physical ANN indexes are outside this
snapshot. User-stored configuration files remain part of the content scope.

The initial vector contract is pure dense. Sparse/hybrid data needs a separate
format and restore contract; reject it in strict snapshot mode rather than
silently dropping values. Separate account snapshots do not constitute one
instance-wide snapshot at a common instant.

## Current implementation and gaps

Current OVPack v3 already provides single-file and multipart packages, streamed
index JSONL and float32 dense output with incremental SHA256, and package
validation. These mechanisms can be reused.

| Existing boundary | Required addition |
| --- | --- |
| `storage/ovpack/index.py` exports a portable scalar allowlist | Schema-driven export of all supported business fields with explicit types and restore rules |
| `storage/index_consistency.py` checks expected URI/level records exist | Validate the source fingerprint against the actual packaged content |
| `storage/queuefs/queue_manager.py` exposes queue status and account work counts | Admission control and an account-wide drain proof covering every writer and descendant task |
| `service/pack_service.py` delegates account backup to OVPack operations | Coordinate maintenance, freeze, validation, publication, and release |
| `storage/ovpack/operations.py` builds archives and manifests | Publish a completed snapshot only while the freeze remains valid |

These are implementation touchpoints, not claims that the proposed coordinator
or barrier already exists. Archive checksums prove package integrity; they do not
prove cross-component consistency at collection time. An empty queue or a
successful current `wait_complete()` call is insufficient to establish this
protocol.

## Maintenance protocol

The account has three proposed states:

```text
OPEN -> DRAINING -> FROZEN -> OPEN
          |           |
          +-- abort --+------> OPEN, without a completed snapshot
```

### 1. Stop admitting new mutations

Enter `DRAINING` at a shared account boundary. Stop new writes and new mutating
task submissions, including watch polling and reindex scheduling. Mutating API
requests should receive an explicit maintenance response with retry guidance;
they must not appear successfully accepted when no work was recorded.

Work accepted before this transition must retain permission to finish, including
its semantic, embedding, and other descendant work. Propagate the admission
identity through task creation and retries. Blocking those descendants during
draining would leave the coordinator waiting for work it has itself prevented.

Make admission and registration of active work atomic with respect to the state
transition. A request that checked `OPEN` before the transition must not start an
untracked mutation afterward. New work cannot impersonate previously admitted
work.

### 2. Drain accepted work

Wait for synchronous writes, queued work, executing workers, deferred retries,
descendant tasks, and storage writes awaiting visibility or acknowledgement.
Require terminal success or an explicitly resolved disposition for affected
work. An unresolved failure that can leave content and index out of sync aborts
the snapshot; “finished with errors” is not a successful drain.

Use account task/work tracking and acknowledgements from all participating
instances. Queue length alone omits dequeued work, retries, and tasks that will
enqueue more work. Drain completion and transition to `FROZEN` must share the
admission boundary so no producer can enter between the final check and freeze.

On timeout, cancellation, or a missing participant, stop the attempt and release
maintenance through the recovery path. Repair failed work separately, then start
a new snapshot attempt.

### 3. Freeze all snapshot mutations

In `FROZEN`, block every path that changes the selected account's files, semantic
sidecars, business scalars, or vectors. The coverage inventory must include:

- API/SDK/CLI writes, local apply/import/restore, move and delete.
- Semantic generation, embedding upsert/delete, reindex and watch work.
- Scalar/tag/ACL updates when those fields belong to the snapshot contract.
- Session writes and any read-triggered counters, TTL/GC, or maintenance work
  that changes snapshotted fields.

All service instances must use the same barrier. A process-local lock or an HTTP
gateway pause alone does not stop workers or other instances. Storage clients
outside OpenViking that bypass the barrier are not covered; deployments must
exclude those writers during the maintenance window.

For an integrated implementation, use shared recoverable state, a lease, and an
ownership generation/fencing token. The coordinator renews the lease and checks
ownership during export. Final publication must be conditional on the current
state, owner, and generation being valid. Checking a local lease timestamp before
publishing is insufficient: a stale exporter must never publish after lease loss
or a replacement coordinator has reopened writes.

Define coordinator crash recovery and release explicitly. A failed exporter
cannot release another attempt's barrier. Lease loss invalidates the attempt
even if the exporter has not yet noticed it; reopening writes requires recovery
that prevents stale participants from continuing authorized mutations.

### 4. Export, validate, publish, and release

Read all snapshot data under the valid freeze. Finalize immutable archive files
and verify contents, counts, schema, dense metadata, and source correspondence.
Only then publish the completed manifest/result under the conditional ownership
check. Temporary parts and per-part manifests are not a completed account
snapshot.

The proposed completion metadata records snapshot ID, account/scope, schema and
field policies, dense dtype/dimension/model metadata, counts and checksums,
freeze generation, and validation outcome. Barrier metadata is diagnostic
evidence, not an authorization credential for restore.

On validation failure, disk/storage failure, timeout, cancellation, or lease
loss, leave no result consumable as a completed snapshot. Mark or remove partial
artifacts, record the failure, and release the barrier if still owned. Cleanup
failure must not convert an incomplete snapshot into success or strand writes
without a recovery route.

Resume writes once the complete immutable server archive has been published.
Client download proceeds afterward and must not extend the write pause. A failed
download can retry the same immutable artifact subject to its retention policy;
it does not invalidate an already completed server snapshot.

## Content and vector source validation

Freeze prevents changes during export. Source validation detects stale vectors
that already existed before freezing. Both are required.

Use the producer's fingerprint definition on the **actual packaged bytes**:

| Record | Bytes used for source validation |
| --- | --- |
| File L2 | Final stored file body, after normalization or rewriting |
| Directory L0 | Packaged `.abstract.md` encoded as UTF-8 |
| Directory L1 | Packaged `.overview.md` encoded as UTF-8 |

`utils/content_hash.py` defines `content_md5` for final stored file bytes.
`storage/queuefs/semantic_executor.py` supplies file fingerprints and fingerprints
the L0/L1 text separately. Confirm every supported producer follows these rules
before enabling strict snapshots for that record category. Non-indexed paths
follow explicit namespace policy; do not demand vectors for every file.

Missing expected records, missing/mismatched fingerprints, duplicate logical
records, missing dense values, or invalid dimensions/counts must fail clearly.
Categories whose source mapping cannot yet be verified remain unsupported in
strict mode. Do not substitute a freshly computed fingerprint into an old record
and call it consistent.

MD5 here is a content-equality hint, not a security digest or a transaction
version. It validates the record's declared source; it cannot independently prove
what input a model actually consumed. Package SHA256 remains a separate integrity
check. Repairs and re-embedding happen outside the failed snapshot attempt.

## Field and format contract

Discover fields from collection schema and actual backend records. Export all
supported business scalars with their types, preserving null versus absence,
empty values, numeric precision, and supported time representations. Unsupported
or non-lossless field representations must fail, not disappear silently.

Record source identities for mapping, but rebuild URI, record ID, account, and
owner identities from an authorized target mapping. Archived ACL or permission
data must follow an explicit policy validated for the target; it cannot establish
target authority. Define each timestamp, counter, and runtime field's restore
policy rather than treating every backend scalar as a business field.

The schema and full-field semantics require an explicit new format version or
mandatory capability contract that older readers reject. Do not label such
packages ordinary v3 if an older importer could report success while losing
fields. Preserve existing v3 import support. Exact field encodings and the new
version number remain implementation decisions requiring review.

Strict restore validates the complete package before applying it to an isolated
target, rebuilds authorized identities, and restores the stored dense values.
Incompatible embedding metadata fails without silently calling a model.
Recomputation is a separate migration mode. Successful snapshot generation does
not promise atomic overwrite restore or crash recovery of an existing account;
those application guarantees need separate work.

## Operational cost

Reuse sequential part generation, index streaming, and incremental checksums.
Audit enumeration, manifests, and work lists for size-dependent memory growth as
well. Current whole-file reads remain a maximum-file-size constraint; a 256 MiB
part threshold is neither a strict RSS bound nor a strict final archive size.

Keep the existing CLI download limit (`--max-download-mbps`, default 20 MB/s,
decimal MB; `0` means unlimited). This proposal adds no server throughput
limiter. Download pacing does not pace server file reads, vector scans, or archive
generation; measure their effect on read latency and shared storage during
acceptance. Additional server load controls require measured need and a separate
decision.

Measure drain time, frozen/export time, total write pause, peak RSS, temporary
disk, maximum file size, data counts, dimensions, throughput, and concurrent read
latency. Capacity claims apply only to tested workloads. Validate small fixtures
first, then 100,000 and 10,000,000 records when suitable infrastructure is
available; do not extrapolate a small run into a capacity guarantee.

## Acceptance and rollout

| Scenario | Required result |
| --- | --- |
| Custom scalars, null/empty values, timestamps | Field-by-field equality under the declared restore policy |
| Isolated dense round trip | Identical file/sidecar bytes and normalized dense bytes in the declared dtype; same logical record set and per-level counts |
| New body with old vector, missing fingerprint/index, duplicate record | Explicit failure, no completed snapshot |
| Accepted task creates semantic/embedding descendants after draining starts | Descendants finish; unrelated new mutations remain blocked |
| Dequeued work, delayed retry, unresolved failure | Freeze cannot begin prematurely |
| Multiple instances and direct mutation entrypoints | Every participating writer observes the same account barrier; other accounts continue |
| Lease loss or coordinator crash, including just before publication | Stale exporter cannot publish; barrier recovers without releasing another owner's attempt |
| Cancellation, disk failure, cleanup failure | Incomplete artifacts cannot be restored as a completed snapshot; maintenance has a recovery path |
| Read that updates a snapshotted counter | Mutation is blocked or excluded by an explicit field policy |
| Slow or failed client download after publication | Writes have resumed; immutable server snapshot remains valid |
| Old v3 package / new unsupported version | Existing v3 remains readable; unsupported semantics are rejected |

Implement in this order:

1. Finalize field policies and supported source fingerprints; add strict small
   fixture validation.
2. Establish a verified maintenance-window workflow covering every deployed
   writer. If account isolation cannot be demonstrated, pause all relevant
   writers. Manual maintenance alone does not add the missing export validation.
3. Integrate shared account admission, descendant tracking, drain, freeze, lease
   recovery, and conditional publication with OVPack export.
4. Run isolated restore, failure/concurrency acceptance, and measured scale tests.

Nonstop snapshots, unified version journals/MVCC, incremental backup/PITR, and
atomic account replacement are separate later proposals. Streaming and multipart
archives do not replace the consistency protocol described here.
