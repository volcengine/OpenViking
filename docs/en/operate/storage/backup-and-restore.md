---
description: Maintenance-window runbook for OVPack v3 account backup, verified download, and isolated restore drills.
---

# Backup and Restore Runbook (OVPack)

Standard production runbook for backing up one OpenViking account with OVPack v3 and verifying it in an isolated restore target. For archive format, scope rules, and CLI flags, see [OVPack Import and Export](../../features/ovpack.md) and [OVPack API](../../reference/api/ovpack.md).

> **Order of steps**: Quiesce writes → Drain queues → Check consistency → Generate server archive → Resume source writes → Download & verify SHA-256 → Restore drill on isolated target (writes only pause during steps 1–3).

## 1. Prepare and Drain Queues

- Use the source account's **`ADMIN` key** (`ROOT` cannot call tenant pack APIs in `api_key` mode; keep the same identity for download). Back up account registries, `ov.conf`, and encryption root keys separately (OVPack holds plaintext business data only).
- Pause all writers across **every instance** (watches, scheduled reindex, session commits, SDK/CLI writes) while **keeping workers running** to drain in-flight tasks:

```bash
ov system wait
ov observer queue
ov task list --status pending
ov task list --status running
```

Proceed only when pending/running counts are zero and no failed tasks remain (abort and resume service if the window deadline expires).

## 2. Check Source Consistency

Verify shared and personal index subtrees (switch to each user's key for personal subtrees; keep `ADMIN` for backup and download):

```bash
ov system consistency viking://resources/my-project
OPENVIKING_CLI_CONFIG_FILE=./source-alice.ovcli.conf \
  ov system consistency viking://user/alice/memories
```

Require `ok=true` with no missing records. Repair missing vectors with `ov reindex <uri> --mode vectors_only --force`, then re-drain and re-check.

## 3. Generate Server Archive and Resume Writes

Submit an asynchronous sharded backup with dense vectors (`--wait false` omits local output path) and poll until `status=completed` and `error=null`:

```bash
ov backup --include-vectors --max-part-size 256MB --wait false
export OV_PACK_TASK_ID='<returned-task-id>'
ov task status "$OV_PACK_TASK_ID"
```

Once completed with all `parts` present, **resume source writes immediately** (discard the archive if source writes occurred during generation).

## 4. Download and Verify SHA-256

Download `manifest.json` and every part using the **same submitting identity within 24 hours** and verify SHA-256 hashes (do not rerun `ov backup` to download):

```bash
curl -fsS "$OV_BASE_URL/api/v1/tasks/$OV_PACK_TASK_ID" \
  -H "X-API-Key: $OV_API_KEY" > ./task-status.json

# Download manifest.download_path and each parts[].download_path (e.g. curl --limit-rate 20000000)
# Verify every downloaded file against its expected sha256 using shasum -a 256
```

## 5. Run Isolated Restore Drill

Prepare an isolated target account/instance with a matching embedding config, confirm only initial empty scope directories exist, and restore asynchronously with `--vector-mode require` (fails fast instead of silently recomputing):

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking \
  --on-conflict overwrite --vector-mode require --wait false

OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf ov task status '<restore-task-id>'
```

After `status=completed`:
1. Re-register target users with the original `user_id` values (restore does not recreate accounts or API keys).
2. Spot-check file content, tags, retrieval results, and run `ov system consistency` under each user's new key (`ok=true`).

## Troubleshooting

| Symptom | Action |
| --- | --- |
| Drain timeout or unfinished tasks | Abort backup, clear backlog, reschedule window |
| Source modified during archive | Discard archive, re-quiesce, and restart from step 1 |
| Download returns `412` / `404` | `412`: task still running; `404`: check caller identity or 24 h retention expiry |
| SHA-256 mismatch | Re-download part within retention window; discard corrupt file |
| Isolated restore fails or times out | Keep target offline, confirm server stopped, reset target and retry |

## Related Documentation

- [OVPack Import and Export](../../features/ovpack.md) · [OVPack and Assets API](../../reference/api/ovpack.md) · [Upgrade Guide](../deployment/upgrade.md)
