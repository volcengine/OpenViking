---
description: Safe upgrade checklist and recent action-required migration notes for OpenViking Server, Gateway, SDKs, and agent plugins.
---

# Upgrade and Migration Guide

Use this guide for safe upgrade procedures and recent action-required migration items. For full per-release changelogs and older version history, see [GitHub Releases](https://github.com/volcengine/OpenViking/releases). For enterprise `ovadmin` / Operator upgrades, see [Enterprise Private Deployment](private-deployment.md).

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

### Shared expiry scheduling {#shared-expiry}

Session idle commits, Compile schedules, and snapshot GC now share `expiry`. Existing `expiry.cache.instance` and `expiry.sqlite` settings are still read. Keep the same Redis instance or SQLite file, expiry service name, and shard count to resume existing durable tasks. See [server configuration](../../reference/config/server.md#shared-expiry-store).

The server silently ignores `memory.session_auto_commit.idle_backend`, `memory.session_auto_commit.check_interval_seconds`, `memory.session_auto_commit.scan_rate_limit_files_per_second`, `compile_api.scheduler_backend`, and `git.snapshot.gc.scheduler`. Their presence does not prevent startup. The three feature switches and business policies keep their meanings.

- **Old local Session scanner:** This includes deployments with auto-commit enabled and no explicit idle backend. Quiesce the old processes and backfill idle registrations for sessions that have pending content and an active idle timeout, using their original deadlines. New code does not scan old session files at startup. Without backfill, a quiet session may never commit. Verify that restarting without another message archives a pending session once.
- **Old local snapshot GC:** In-process timers waiting out a grace period do not survive restart. Drain outstanding reclamation before stopping the old service, or arrange a post-upgrade GC for affected accounts after the original grace periods. An existing deletion alone does not register a timer in the new store.
- **Rollout:** Upgrade all processes sharing a workspace together. Git GC is enabled by default, so even with Session and Compile scheduling off it needs a writable local expiry database or shared Redis. Preserve the old configuration and backups; reconcile in-flight work before rolling back.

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
| **Volcengine KMS `key_file`** | `encryption.volcengine_kms.key_file` is now honored by both Server and Gateway. Move any existing `~/.openviking/openviking-volcengine-root-key.enc` to the configured path before upgrading or startup will fail. |
| **Watch API semantics** | Re-importing with `watch_interval > 0` no longer updates/resumes an existing Watch (`409 Conflict`). Use `PATCH /api/v1/watches/{task_id}` or delete and recreate; manage shared Connector targets by `task_id`. |
| **OpenViking Context API (formerly OpenViking Gateway)** | The address prefix is now `/context`; `/gateway` will be removed soon, so switch clients to `/context`. Proxies that route by path must forward `/context`, which upload and download links now use. Keys, commands and config names are unchanged. |
| **OpenViking Context API settings** | `session_ttl_seconds` (default `86400`) replaces `session_ttl_days`; turns write immediately after reply (update alerts for `capture_issues: {"failed": n}`); omitting `disabled_tools` enables all tools; file logs rotate hourly (`requests.jsonl.YYYY-MM-DD_HH`). |
| **OpenViking Context API management key** | Affects `api_key`-mode installs that enabled the Context API on v0.5.1–v0.6.0 without a management key. Model traffic and issued keys keep working, but editing or testing upstreams, fetching their models, editing context profiles and importing VLM settings return `403 management_key_not_configured`. Set `gateway.management_key` or `OPENVIKING_GATEWAY_MANAGEMENT_KEY` (32+ characters) and restart. Then review existing upstreams and profiles: any account user could change them before, and records carry no author. |
| **LangChain / LangGraph** | Removed `openviking.integrations.langchain` from the server package. Install `langchain-openviking` and import from `langchain_openviking` (use `with_openviking_memory(..., history_factory=...)` with host history). |
| **Coding plugins & Pi 0.4.0** | Claude Code and Codex plugins merged into `examples/agent-hook-plugin` v1.0 (re-trust hooks in Codex); workspace peers default to `git` (`peer.source: "cwd"` restores directory derivation); Pi 0.4.0 switches to `openviking_*` server MCP tools and rejects Root keys. |

## Related Documentation

- [Self-Hosted Deployment](self-hosted.md) and [Enterprise Private Deployment](private-deployment.md)
- [Backup & Restore Runbook](../storage/backup-and-restore.md)
- [Encryption & Public Access](../security/encryption-and-proxy.md)
