---
description: Production maintenance-window runbook for backing up an OpenViking account with OVPack v3, downloading verified parts, and rehearsing isolated restores.
---

# Backup and Restore Runbook (OVPack)

Use this runbook to back up a single OpenViking account during a maintenance window and rehearse restore into an isolated target using OVPack v3. For package scope, manifest fields, and API payloads, see [OVPack Import & Export](../../guides/features/ovpack.md) and [Snapshots & OVPack API](../../reference/api/snapshots-and-ovpack.md).

**Workflow order:** stop new writes → drain accepted work → verify consistency → generate server archive → resume writes → download & verify checksums → rehearse isolated restore. Only draining and archive generation require a write pause.

## 1. Prepare the Maintenance Window

Record the source account, all server/worker instances, operator, server/CLI versions, embedding config, destination path, drain deadline, and stop/resume procedures. Assign a backup owner to resume traffic if the operator disconnects.

- **Identity:** Use the source account's `ADMIN` key (`ROOT` cannot call tenant-scoped pack APIs in API-key mode). Keep the same submitting identity active through download.
- **Tools & capacity:** Confirm `ov backup --help`, `ov task status --help`, `ov restore --help`, `curl`, `jq`, and `shasum`. Reserve server temporary disk and local backup space (the `256MB` part size is not a RAM ceiling; a single large file can create a larger part).
- **Backup scope:** OVPack backs up supported resources, user content (including sessions), and agent content—**not** account registrations, API key registries, `ov.conf`, or external infrastructure (back those up separately). Exported bundles are **plaintext** even when storage encryption is enabled.
- **Directories:** Use an empty local bundle directory and keep operational evidence outside it (never record credentials).

```bash
export OV_BASE_URL=http://localhost:1933
# Set OV_API_KEY via your secret manager to the source account's ADMIN key
mkdir -p ./backup-evidence ./backups/openviking
```

## 2. Stop New Writes and Drain Accepted Work

Stop all mutating clients across **every instance** (watch/connector producers, scheduled reindex, session commits, import/restore, direct SDK/CLI writers, and read-triggered counter updates). Keep workers running so already-accepted semantic/embedding descendants and delayed retries finish—never stop workers first.

OVPack has no built-in account freeze command; if you cannot isolate writers for one account, pause all relevant writers while keeping an API node reachable for backup calls.

Check queues and tasks:

```bash
# For single-account maintenance, prefer account-scoped HTTP wait over global `ov system wait`
curl -fsS -X POST "$OV_BASE_URL/api/v1/system/wait" \
  -H "X-API-Key: $OV_API_KEY" -H "Content-Type: application/json" \
  -d '{"scope":"account"}' \
  --output ./backup-evidence/wait-account.json
jq '.result' ./backup-evidence/wait-account.json

ov observer queue
ov task list --status pending
ov task list --status running
ov task list --status cancelling

curl -fsS "$OV_BASE_URL/api/v1/observer/queue?scope=account&format=json" \
  -H "X-API-Key: $OV_API_KEY" \
  --output ./backup-evidence/queue-before.json
jq '.result.status | {summary, queues}' ./backup-evidence/queue-before.json
```

Queue waits do not cover synchronous/inline writes or every internal task—cross-check internal tasks via [System & Operations API](../../reference/api/system-and-ops.md) and confirm with all worker owners. Proceed only when pending/in-progress work is zero with no deferred retries or unresolved failures. If the drain deadline expires, abort and resume service rather than backing up dirty state.

## 3. Check Source Consistency

Run consistency checks across indexed resource, user, and agent subtrees. Because an `ADMIN`'s normal consistency call cannot inspect another user's `viking://user/<uid>` subtree, run user subtree checks with each user's source config while keeping backup/download on the `ADMIN` identity:

```bash
ov system consistency viking://resources/my-project

OPENVIKING_CLI_CONFIG_FILE=./source-alice.ovcli.conf \
  ov system consistency viking://user/alice/memories
```

Require `ok=true` with no missing records. If records are missing or vectors are known stale, repair before backup and re-drain (see [Resources & Content API](../../reference/api/resources-and-content.md) before using `semantic_and_vectors`):

```bash
ov reindex viking://resources/my-project --mode vectors_only --force
```

Note that `ok=true` detects missing records, not stale vector sources, and OVPack v3 exports a portable scalar allowlist. If strict vector-source correspondence or custom non-allowlisted scalars are required, run your deployment's verified audit/export before treating this bundle as complete.

## 4. Generate the Server Archive

Submit an asynchronous multipart backup with dense vectors (omit local output path with `--wait false`):

```bash
ov backup --include-vectors --max-part-size 256MB --wait false
```

Record the returned task ID and poll until completion (`pending`/`running`/`cancelling` are incomplete; `failed`/`cancelled` cannot be accepted; stopping polling does not cancel the server task):

```bash
export OV_PACK_TASK_ID='<returned-task-id>'
ov task status "$OV_PACK_TASK_ID"

curl -fsS "$OV_BASE_URL/api/v1/tasks/$OV_PACK_TASK_ID" \
  -H "X-API-Key: $OV_API_KEY" \
  --output ./backup-evidence/task-status.json

jq -e '
  .result.status == "completed" and .result.error == null and
  .result.result.kind == "openviking.ovpack.bundle" and
  .result.result.manifest.download_path != null and
  (.result.result.parts | length) == .result.result.total_parts
' ./backup-evidence/task-status.json
```

Do not resume writes based only on a task ID, partial files, or an empty queue. If any writer modified source data during generation, discard the attempt even if the task completes.

## 5. Resume Source Writes, Then Download

Once step 4 passes, record completion time and resume paused writers immediately so client download does not extend the write pause.

Download as the **same submitting identity within 24 hours of completion** and verify every SHA-256 hash against the task result (do not run a second `ov backup` just to download):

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

In synchronous CLI mode, `--max-download-mbps` defaults to `20` MB/s (`0` = unlimited). Monitor server CPU, RSS, temporary disk, and shared storage I/O during archive generation.

## 6. Rehearse Restore in an Isolated Target

Provision a separate target account/instance with compatible embedding settings and a dedicated target `ADMIN` CLI config (`./restore.ovcli.conf`). Because account initialization creates scope roots, verify the target holds only disposable initial state before passing `--on-conflict overwrite`.

Use `ov restore` (not `ov import`) with `--vector-mode require` so incompatible or missing vectors fail loudly instead of silently re-embedding:

```bash
# Small bundles (finishes within HTTP timeout, default 60s):
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking --on-conflict overwrite --vector-mode require

# Large bundles (asynchronous):
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking --on-conflict overwrite --vector-mode require \
  --wait false

export OV_RESTORE_TASK_ID='<returned-restore-task-id>'
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov task status "$OV_RESTORE_TASK_ID"
```

Keep target writers paused until `status=completed` with no error. If a synchronous restore times out, the server may still be writing—confirm it has stopped before retrying or resetting the target.

After restore completes:

1. **Re-register target users** with the original `user_id` values (restored user directories do not create user accounts or restore source API keys).
2. **Verify data and indexes:** Check file/sidecar bytes, manifest counts, portable scalars/tags, known semantic queries, and `ov system consistency` across resource and per-user subtrees (using each target user's new key):
   ```bash
   OPENVIKING_CLI_CONFIG_FILE=./target-alice.ovcli.conf \
     ov system consistency viking://user/alice/memories
   ```

Mark the backup accepted only after download verification and isolated restore checks succeed.

## Failure Handling and Handover

| Failure | Operator action |
| --- | --- |
| Drain deadline exceeded or unresolved work | Do not start backup; resolve work or resume service and reschedule |
| Missing index, incompatible vectors, missing custom scalar | Repair or arrange a separate export; never silently omit required data |
| Source modified during archive generation | Reject archive; re-pause writes and restart from step 2 |
| Archive task failed, cancelled, or operator disconnected | Check task state before resuming; terminate active export via task controls and confirm stop (`ROOT` cannot cancel tenant tasks) |
| Download returns `412` | Archive task not complete; re-check status |
| Download returns `404` | Check submitting identity or 24-hour retention expiry; expired archives require a fresh backup |
| Download interrupted or SHA-256 mismatch | Re-download within retention; discard unverified local files |
| Restore times out or fails on isolated target | Keep target offline; confirm restore stopped, then wipe/reinitialize disposable target before retrying |

Hand over account/version/config identifiers, writer-pause confirmations, drain evidence, task IDs, completion metadata, checksums, backup location, restore results, pause durations, peak RSS, and temp disk usage—with all credentials redacted.
