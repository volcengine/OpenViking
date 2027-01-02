---
description: Safe upgrade checklist and recent action-required migration notes for OpenViking Server, Gateway, SDKs, and agent plugins.
---

# Upgrade and Migration Guide

Use this guide for safe upgrade procedures and recent action-required migration items. For full per-release changelogs and older version history, see [GitHub Releases](https://github.com/volcengine/OpenViking/releases). For enterprise `ovadmin` / Operator upgrades, see [Private Deployment](private-deployment.md).

## Safe Upgrade Checklist

Follow this order before upgrading any self-hosted deployment:

1. **Quiesce writes and drain background queues:** Pause external writers, watches, and batch imports, then wait for queues to drain:
   ```bash
   ov system wait
   ov status
   ```
2. **Create a restorable backup:** Export tenant data with `ov backup` (see [Backup & Restore](../storage/backup-and-restore.md)) and snapshot your workspace volume, external databases, `ov.conf`, and local encryption keys.
3. **Review release notes:** Check the target version on [GitHub Releases](https://github.com/volcengine/OpenViking/releases) and the migration items below for config or minimum plugin requirements.
4. **Upgrade server and clients:**
   ```bash
   # Python / CLI
   pip install --upgrade openviking openviking-sdk
   npm install -g @openviking/cli

   # Docker (keeps existing /app/.openviking volume)
   docker stop openviking && docker pull ghcr.io/volcengine/openviking:latest && docker rm openviking
   # Re-run docker run with your existing mount and flags
   ```
5. **Validate health and data:** Run `openviking-server doctor`, verify `GET /health` and `GET /ready`, spot-check reads and retrieval across accounts, and upgrade agent plugins separately where noted.

## Recent Action-Required Migrations

### Snapshot GC scheduling {#snapshot-gc-scheduling}

- `git.snapshot.gc.scheduler` is ignored. With Git and GC enabled (both default), the server uses the configured Expiry store or creates `_system/expiry/expiry.db` under the workspace. Even if no other feature uses Expiry, the scheduler role starts a publisher (a separate process by default), and a queue worker must be running.
- If you embed the service without launching a separate publisher, set `expiry.publisher_separate_process: false` and run the `scheduler` and `queue_worker` roles.
- For multi-host deployments, configure shared Redis and upgrade all publishers and queue workers before resuming snapshot deletes. Existing Expiry jobs continue when the store, namespace, and shard count stay the same.
- Pending `local` timers do not survive a restart. To finish outstanding collections before upgrading, pause snapshot deletes and let those collections complete. Otherwise, the deleted snapshots remain hidden, but their objects can occupy space until that account's next GC.

### Upgrading Compile with HTTP Task Service {#compile-http-task-service}

When `storage.meta_store.provider="http"`, upgrade in this order. Older Task Service instances may reject requests containing `sync_status` with HTTP 422 or leave the latest task status at `queued`.

1. **Check remote storage.** Task Service must store and return `last_task_id` and `last_task_status` in configurations and `meta.token_usage` in run records. For SQL backends, follow the service's upgrade instructions to add missing columns. Unrecorded values in existing configurations can remain `NULL`. No historical backfill is required.
2. **Upgrade all Task Service instances.** `POST /api/v1/inner/tasks/compile/runs/update` must accept the boolean `sync_status` (default `true`). When a successful update includes `status`, sync it only if the run's `task_id` matches the configuration's `last_task_id`. With `false`, update only the run.
3. **Upgrade OpenViking and verify.** Run a saved Compile configuration. Check that its `last_task_id` identifies that run and that `last_task_status` matches the run's final status.

### Working Memory Default-Off Migration {#working-memory-migration}

Working Memory now defaults to `working_memory.enabled=false` (commits still archive raw messages and extract long-term memories, skipping only archive `overview` and checkpoint summaries):

- **Saved policies and in-flight queues**: Legacy serialization omitted `WM=true`, so persisted policies missing that field now evaluate to `false` (re-enable explicitly in Studio or via policy API if needed). New queue snapshots carry `memory_policy_version: 1`; unversioned legacy snapshots still complete with `WM=true`, so drain queues before upgrading if zero post-upgrade summary generation is required.
- **Upgrade agent plugins separately**: Upgrading the Python package does not update host-installed plugins. Update and restart each plugin before moving conversations to native host history (legacy takeover plugins are unsupported; Pi and OpenClaw require server confirmation `effective_enable_working_memory: true` before relying on summaries).
- **History APIs, export, and rollback**: Under WM-off, `GET /sessions/{id}/archives/{archive_id}` returns raw `messages` with `overview: ""`. For legacy OV-managed conversations whose host lacks a full transcript, stop writes and use the [session history export tool](https://github.com/volcengine/OpenViking/blob/main/examples/session-history-export/README.md). Re-enabling WM applies to future commits only; retain backups before rolling back.

### Other Recent Breaking Changes

| Area | Impact & Required Action |
| --- | --- |
| **Compile schedule time zone** | Daily and weekly schedules now use UTC instead of Beijing time (UTC+8). Hourly intervals are unchanged. The server automatically converts active schedules to preserve their trigger times. For schedules paused before the upgrade, the server cannot determine the original time zone. To resume, convert the schedule to UTC and explicitly submit `update_schedule`. For weekly schedules, adjust `weekday` if the conversion crosses midnight. Resubmitting the old schedule unchanged delays execution by eight hours. |
| **Volcengine KMS `key_file`** | `encryption.volcengine_kms.key_file` is now honored by both Server and Gateway. Move any existing `~/.openviking/openviking-volcengine-root-key.enc` to the configured path before upgrading or startup will fail. |
| **Watch API semantics** | Re-importing with `watch_interval > 0` no longer updates/resumes an existing Watch (`409 Conflict`). Use `PATCH /api/v1/watches/{task_id}` or delete and recreate; manage shared Connector targets by `task_id`. |
| **OpenViking Context API (formerly OpenViking Gateway)** | The address prefix is now `/context`; `/gateway` will be removed soon, so switch clients to `/context`. Proxies that route by path must forward `/context`, which upload and download links now use. Keys, commands and config names are unchanged. |
| **OpenViking Context API settings** | `session_ttl_seconds` (default `86400`) replaces `session_ttl_days`; turns write immediately after reply (update alerts for `capture_issues: {"failed": n}`); omitting `disabled_tools` enables all tools; file logs rotate hourly (`requests.jsonl.YYYY-MM-DD_HH`). |
| **OpenViking Context API management key** | Affects `api_key`-mode installs that enabled the Context API on v0.5.1–v0.6.0 without a management key. Model traffic and issued keys keep working, but editing or testing upstreams, fetching their models, editing context profiles and importing VLM settings return `403 management_key_not_configured`. Set `gateway.management_key` or `OPENVIKING_GATEWAY_MANAGEMENT_KEY` (32+ characters) and restart. Then review existing upstreams and profiles: any account user could change them before, and records carry no author. |
| **LangChain / LangGraph** | Removed `openviking.integrations.langchain` from the server package. Install `langchain-openviking` and import from `langchain_openviking` (use `with_openviking_memory(..., history_factory=...)` with host history). |
| **Coding plugins & Pi 0.4.0** | Claude Code and Codex plugins merged into `examples/agent-hook-plugin` v1.0 (re-trust hooks in Codex); workspace peers default to `git` (`peer.source: "cwd"` restores directory derivation); Pi 0.4.0 switches to `openviking_*` server MCP tools and rejects Root keys. |

## Related Documentation

- [Self-Hosted Deployment](self-hosted.md) and [Private Deployment](private-deployment.md)
- [Backup & Restore Runbook](../storage/backup-and-restore.md)
- [Encryption & Public Access](../security/encryption-and-proxy.md)
