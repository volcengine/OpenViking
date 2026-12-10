# OVPack Backup and Restore Runbook

Use this runbook to back up one account during a maintenance window and rehearse
restore in an isolated target. It uses existing OVPack v3 commands and APIs.
For package scope, field lists, and API details, see the
[OVPack guide](./09-ovpack.md) and [Pack API](../api/14-ovpack.md).

The sequence is: stop new writes, drain accepted work, keep data unchanged during
server archive generation, resume writes after the archive task completes, then
download and test restore. The write pause includes draining and archive
generation; its duration depends on the workload.

## 1. Prepare the maintenance window

Record the source account, all participating instances and workers, operator,
server/CLI version, embedding configuration, backup destination, drain deadline,
and the deployment-specific stop/resume procedures. Assign an owner to resume
service if the operation fails or the operator disconnects.

- Use the source account's ADMIN identity. In API-key mode the global root key
  cannot call tenant-scoped pack APIs. Keep the submitting identity available
  through download.
- Check CLI support with `ov backup --help`, `ov task status --help`, and
  `ov restore --help`. Prepare `curl`, `jq`, and `shasum` for the download below.
- Reserve server temporary/artifact storage and local backup space. Dense data,
  file size, compression, and temporary files all affect capacity. The 256 MB
  part setting is not a process memory bound; a large file can occupy its own
  larger part.
- `--type account` includes users, roles, groups, memberships, and frozen-file settings.
  Back up content separately with the default `--type data`.
  Back up API-key registries, service
  configuration, and other required infrastructure separately. OVPack contains supported
  resources, user content (including sessions), and agent content, not a whole
  instance backup. Exported content is plaintext even with storage encryption.
- Use an empty local destination. Store operational evidence separately from the
  bundle directory, without credentials.

Configure `ov` for the source using the usual client configuration. For HTTP
examples, set `OV_BASE_URL` to the source URL without a trailing slash and
`OV_API_KEY` to that account's admin key through your credential mechanism.

```bash
export OV_BASE_URL=http://localhost:1933
mkdir -p ./backup-evidence ./backups/openviking
```

## 2. Stop new writes and drain accepted work

Use the deployment's maintenance controls to stop application writes and new
mutating submissions across **every instance**. Pause watch/connector producers,
scheduled reindex, session commits, import/restore, and direct SDK/CLI/storage
writers. Pause management writes to users, roles, memberships, and frozen settings.
Also stop read-triggered scalar/counter updates or other maintenance
that changes the data being backed up.

Keep workers available to finish previously accepted work, including semantic
and embedding descendants and delayed retries. Do not stop workers first or
reject those descendants while waiting for them to finish.

OVPack has no automatic account freeze command. If the deployment cannot isolate
all writers for one account, pause all relevant writers for the maintenance
window. Leave a service instance available for the backup API.

Inspect queues and tasks:

```bash
ov system wait
ov observer queue
ov task list --status pending
ov task list --status running
ov task list --status cancelling

curl -fsS "$OV_BASE_URL/api/v1/observer/queue?scope=account&format=json" \
  -H "X-API-Key: $OV_API_KEY" \
  --output ./backup-evidence/queue-before.json

jq '.result.status | {summary, queues}' ./backup-evidence/queue-before.json
```

`ov system wait` waits for runtime queues by default. Other active accounts can
extend that wait. For a single-account maintenance window, replace that command
with the account-scoped HTTP request below; the remaining checks still apply:

```bash
curl -fsS -X POST "$OV_BASE_URL/api/v1/system/wait" \
  -H "X-API-Key: $OV_API_KEY" -H "Content-Type: application/json" \
  -d '{"scope":"account"}' \
  --output ./backup-evidence/wait-account.json

jq '.result' ./backup-evidence/wait-account.json
```

Both wait forms cover processing queues, not every asynchronous operation.
Inspect its errors as well as account queue counts. Task listings are subject to
caller visibility and pagination; one list is not proof that every user's work
has finished. Include internal tasks where needed using the
[Tasks API](../api/17-tasks.md), and obtain confirmation from all worker owners.
Account queue counters cover pending/running non-Inline work; synchronous/Inline
writes, retries, and external writers need separate confirmation.

Proceed only when accepted writes and descendants have finished, queues have no
pending/in-progress account work, no deferred retry can resume writing, and no
unresolved failure remains. Keep the maintenance controls in place afterward.
On deadline expiry or a failed drain, do not start a backup; resolve the work or
end the maintenance window using the recorded resume procedure.

## 3. Check the source before backup

Run consistency checks on supported indexed subtrees, repeating for the relevant
resource, user, and agent paths in the account inventory:

```bash
ov system consistency viking://resources/my-project
```

An ADMIN's normal consistency requests cannot access another user's
`viking://user/<uid>` subtree. For each such subtree, switch to that user's
source client configuration and key, for example:

```bash
OPENVIKING_CLI_CONFIG_FILE=./source-alice.ovcli.conf \
  ov system consistency viking://user/alice/memories
```

Repeat for the relevant users and paths. Keep backup/download operations on the
original admin identity; their account-wide authority does not grant the same
access to ordinary consistency requests.

Require `ok=true` and inspect errors/missing records. Non-indexed paths follow
namespace policy. If records are missing or vectors are known to be stale,
repair the affected subtree before backup, then repeat draining and checks:

```bash
ov reindex viking://resources/my-project --mode vectors_only --force
```

Reindex mutates data and may call the embedding provider. Use
`semantic_and_vectors` only when semantic sidecars also need regeneration; it
changes those sidecars. Review [reindex behavior](../api/12-content.md) before
repairing business data.

Current consistency checks detect missing records, not stale vector sources.
If source correspondence is required, use the deployment's verified audit
procedure while writes remain paused: compare record `md5` with final stored L2
file bytes and L0/L1 `.abstract.md`/`.overview.md` UTF-8 bytes. Record unsupported
or missing fingerprints as a failed audit. There is no built-in CLI command that
proves this mapping for every record category.

Do not certify vector freshness solely from `ok=true`, or certify all custom
business fields from a v3 backup: v3 exports a portable scalar allowlist. If
required fields are outside that list, arrange a separate validated export
before treating this backup as sufficient.

## 4. Generate the server archive

For a synchronous data multipart download:

```bash
ov backup ./backups/data --include-vectors --max-part-size 256MB
```

This produces `data/manifest.json` and OVPack parts containing data and vectors.
Back up identity metadata separately with `ov backup ./backups/account.ovpack --type account`.
The same pause and audit steps apply. Restore the data bundle with
`ov restore ./backups/data --on-conflict overwrite`.

While identity and content writers are paused, submit the data backup asynchronously:

```bash
mkdir -p ./backups
ov backup --include-vectors --max-part-size 256MB --wait false
```

Omit the local output path with `--wait false`. Save the returned task ID in the
maintenance record, then set it for subsequent examples:

```bash
export OV_PACK_TASK_ID='<returned-task-id>'
ov task status "$OV_PACK_TASK_ID"

curl -fsS "$OV_BASE_URL/api/v1/tasks/$OV_PACK_TASK_ID" \
  -H "X-API-Key: $OV_API_KEY" \
  --output ./backup-evidence/task-status.json

jq '.result | {task_id, status, error, result}' \
  ./backup-evidence/task-status.json
```

Repeat status requests at a reasonable interval. `pending`, `running`, and
`cancelling` are not completion; `failed` or `cancelled` means this attempt
cannot be accepted. Stopping polling does not cancel a server task.

Before resuming writes, require task `status=completed`, no task error, and
multipart result metadata containing the manifest and all parts:

```bash
jq -e '
  .result.status == "completed" and .result.error == null and
  .result.result.kind == "openviking.ovpack.bundle" and
  .result.result.manifest.download_path != null and
  (.result.result.parts | length) == .result.result.total_parts
' ./backup-evidence/task-status.json
```

Do not resume on a task ID, an available partial file, or queue emptiness alone.
If any writer changed source data during generation, reject the attempt even if
the archive task completes.

## 5. Resume source writes, then download

Once step 4 succeeds, record the archive completion time and resume the paused
writers/producers using the deployment procedure. Check normal writes and reads.
Keep the completed task metadata: it identifies the already generated archive.
Client download must not extend the write pause.

Download as the same submitting identity within **24 hours of completion**.
The sequential example uses curl's client limit of 20,000,000 bytes/s and verifies
the downloaded manifest/parts against task-result hashes. Run from the directory
used above; a failed command stops the script.

```bash
set -e
jq '.result.result' ./backup-evidence/task-status.json \
  > ./backup-evidence/archive-result.json

manifest_path=$(jq -er '.manifest.download_path' ./backup-evidence/archive-result.json)
manifest_hash=$(jq -er '.manifest.sha256' ./backup-evidence/archive-result.json)
curl -fsS --limit-rate 20000000 "$OV_BASE_URL$manifest_path" \
  -H "X-API-Key: $OV_API_KEY" --output ./backups/openviking/manifest.json
printf '%s  %s\n' "$manifest_hash" ./backups/openviking/manifest.json \
  | shasum -a 256 -c -

jq -r '.parts[] | [.part_index, .download_path, .sha256] | @tsv' \
  ./backup-evidence/archive-result.json > ./backup-evidence/parts.tsv
while IFS="$(printf '\t')" read -r part_index download_path expected_hash; do
  part_file=$(printf './backups/openviking/part-%04d.ovpack' "$part_index")
  curl -fsS --limit-rate 20000000 "$OV_BASE_URL$download_path" \
    -H "X-API-Key: $OV_API_KEY" --output "$part_file"
  printf '%s  %s\n' "$expected_hash" "$part_file" | shasum -a 256 -c -
done < ./backup-evidence/parts.tsv
```

For the ordinary synchronous CLI workflow, `--max-download-mbps` defaults to
20 MB/s (`0` is unlimited). That workflow waits through download; the asynchronous
flow above separates the archive completion point. Do not submit a second
`ov backup` merely to download the first task. This runbook adds no server
throughput limiter; monitor archive CPU, RSS, temporary disk, and shared-storage
load during generation.

## 6. Rehearse restore in an isolated target

Prepare a separate target account/instance with compatible embedding
configuration and a dedicated target admin client config. Follow the
[account initialization instructions](./09-ovpack.md#full-backup-and-restore).
Account initialization creates scope roots, so `fail` can reject even a fresh
account. Confirm the target contains only disposable initial content before
using `overwrite`:

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking --on-conflict overwrite --vector-mode require
```

The synchronous example is suitable for small restores that finish within the
configured HTTP timeout (default 60 seconds). Multipart upload timeouts are
calculated separately; they do not extend the final synchronous restore POST.
For large bundles, submit asynchronously instead:

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking --on-conflict overwrite --vector-mode require \
  --wait false

export OV_RESTORE_TASK_ID='<returned-restore-task-id>'
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov task status "$OV_RESTORE_TASK_ID"
```

Use the same target admin identity to poll until `status=completed` with no task
error before validating or reopening target writes. `pending`, `running`, or
`cancelling` is not success. If a synchronous request times out, the server may
still be writing: confirm the operation has stopped through deployment
monitoring/control before retrying, reinitializing the target, or resuming
writes. A client timeout alone is not cancellation.

Use `restore`, not `import`, for account backup packages. `require` rejects
incompatible/missing vectors instead of silently re-embedding. The restore does
not provide an atomic replacement guarantee for an existing business account.
Keep target writers paused; a failed restore may leave partial data.

Account restore requires the same account ID on the target, including for ROOT.
Use a separate instance with the same account ID for an isolated rehearsal.
Serialize account restores across all operators, synchronous calls and tasks;
there is no provider-wide restore mutex. Keep identity writers paused.
After a failure, submit a fresh request with the same package and omit on_conflict;
the new attempt rereads state and recomputes the remaining differences.
Account restore restores missing users, roles, memberships, and frozen settings;
verify these records. Newly restored users have no API key: generate target keys
before checking their subtrees. Existing keys survive; source keys are not
restored. Data-only backups need manual user registration or an account OVPack.
Account backup rejects pending-deletion users. Account restore checks current account
state after complete package/JSONL validation and before registry writes, using
direct keyset batch reads (bypassing Redis). SQL providers default to 1,000 rows
per batch and one concurrent maintenance read per store instance; connections
are released between batches. Configure `maintenance_batch_size` and
`maintenance_concurrency` in `server.account_store.params` (inside its `mysql`
mapping for RedisMySQL). Each worker has its own limiter; download bandwidth
limits do not pace these queries. The complete metadata is still assembled in
memory. Keep identity writers paused as well:
these reads and the content restore have no shared transaction.
Account restore applies frozen settings after identities. Registry writes use
batches of at most 100 rows, with a 100ms asynchronous pause after each successful commit.
Frozen-file changes also commit atomically in batches of at most 100 records.
Restore removes all obsolete frozen settings before adding missing ones; each
batch uses one file registry read/write or one SQL transaction.
Retain the OVPack bundle and its checksums together.

Check restored file/sidecar bytes, manifest file and record counts, representative
portable scalars/tags, vector availability, and retrieval using known queries.
Run `ov system consistency` on the restored indexed subtrees. For another user's
subtree, use that target user's new key and client configuration, not the restore
admin's configuration:

```bash
OPENVIKING_CLI_CONFIG_FILE=./target-alice.ovcli.conf \
  ov system consistency viking://user/alice/memories
```

Repeat for the relevant users and paths, and test reads with their new keys.
If byte-identical dense preservation is required, compare
normalized float32 dense values through a verified backend audit; successful
retrieval alone does not prove equality.

Mark the backup accepted only after download validation and
the required restore checks succeed.

## Failure handling and handover

| Failure | Operator action |
| --- | --- |
| Drain deadline, unresolved work, missing participant | Do not start backup; resolve work or resume service and reschedule |
| Missing index, incompatible/hybrid vectors, required scalar absent | Repair or arrange a separate export; do not silently omit required data |
| Source changed during archive generation | Reject the archive; stop new writers again and repeat the full procedure |
| Archive task failed, cancelled, or operator lost connection | Check task state before resuming; terminate active export through supported task controls or deployment procedures and confirm it has stopped |
| Download returns `412` | Task is not complete; check status, do not mark the backup accepted |
| Download returns `404` | Check submitting identity and retention; an expired archive requires a new maintenance-window backup |
| Download interrupted or checksum mismatch | Retry download of the same completed artifact within retention; discard unverified local files |
| Restore request times out | Keep target writers paused; confirm server work has stopped before retrying or reinitializing |
| Isolated restore fails | Keep the target out of service; confirm restore work has stopped, then discard/reinitialize the disposable target before another attempt |

Cancellation permissions depend on task ownership; ROOT cannot cancel tasks.
Never assume a polling timeout stopped the exporter. If service must resume
before a running export is terminated, mark that attempt invalid and prevent its
later result from being accepted.

Hand over account/version/configuration identifiers, writer-pause confirmations,
drain evidence, task ID and completion metadata, checksums, backup location,
restore results, unresolved limitations, drain/archive/total pause duration,
peak RSS, and temporary disk usage. Do not include credentials in the record.
