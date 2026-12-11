---
description: Safe upgrade checklist, breaking changes, and required migration actions when upgrading OpenViking Server, Gateway, SDKs, and agent plugins.
---

# Upgrade and Migration Guide

Use this guide to plan safe upgrades and check action-required breaking changes across OpenViking Server, Gateway, SDKs, and agent plugins. For complete per-release notes, see [GitHub Releases](https://github.com/volcengine/OpenViking/releases). For enterprise `ovadmin` / Operator upgrades, see [Enterprise Private Deployment](private-deployment.md).

## Safe Upgrade Checklist

Follow this order before upgrading any self-hosted deployment:

1. **Quiesce writes and drain background queues:** Pause external writers, scheduled watches, and batch imports, then wait for queues to drain:
   ```bash
   ov system wait
   ov status
   ```
2. **Create a restorable backup:** Export tenant data with `ov backup` (see [Backup & Restore](../storage/backup-and-restore.md)) and snapshot your workspace volume, external databases, `ov.conf`, and any local encryption keys. Never apply historical workspace-clearing steps to unrelated upgrades.
3. **Audit breaking changes and config deprecations:** Review the migration items below and the target release notes on GitHub Releases for renamed config keys, removed endpoints/commands, and minimum plugin versions.
4. **Upgrade server and clients:**
   ```bash
   # Python installation
   pip install --upgrade openviking openviking-sdk
   npm install -g @openviking/cli

   # Docker installation (keeps existing /app/.openviking volume)
   docker stop openviking
   docker pull ghcr.io/volcengine/openviking:latest
   docker rm openviking
   # Re-run docker run with your existing mount and flags
   ```
5. **Validate health and data:** Run `openviking-server doctor`, verify `GET /health` and `GET /ready`, test reads and retrieval across existing accounts, and upgrade agent plugins separately where noted.

## Action-Required Changes (Unreleased)

### Server, Storage, and APIs

#### Legacy 0.3.x session migration removed (breaking)

- Removed the legacy migration implementation, `ov admin migrate` (including `--cleanup`), and matching Python, TypeScript, and Go SDK methods.
- `POST /api/v1/admin/migrate` remains reserved and returns `400 / INVALID_ARGUMENT` without creating a task.
- **Action:** Deployments still holding 0.3.x `viking://agent/...` or `viking://session/...` data must migrate and clean up on **v0.4.5** before upgrading further. Already-migrated sessions are unaffected.

#### Volcengine KMS `key_file` now honored (action required)

- `encryption.volcengine_kms.key_file` now takes effect for both Server and Gateway (earlier releases ignored it and always used `~/.openviking/openviking-volcengine-root-key.enc`).
- **Action:** If you configured a custom `key_file`, move the existing `~/.openviking/openviking-volcengine-root-key.enc` file to that path before upgrading. Startup fails if the configured file is missing while the default file exists.

#### Watch API semantics changed (breaking)

- Re-importing with `watch_interval > 0` no longer updates or reactivates an existing Watch. Paused native Watches keep exclusive target ownership and return `409 Conflict` on incompatible reuse.
- Connector Watches may share targets, so retries are not idempotent and create independent Watches; URI lookups matching multiple Watches return `409`. One-off Connector imports (`watch_interval <= 0`) leave existing Watches untouched.
- **Action:** Replace re-import update scripts with `PATCH /api/v1/watches/{task_id}` (set `is_active: true` to resume), or delete the old Watch first. Manage shared Connector targets by `task_id` (see [Resources & Content API](../../reference/api/resources-and-content.md)).

#### Working Memory defaults off (behavior change)

- Session commits still archive raw messages and extract long-term memories, but no longer generate Working Memory (WM) / checkpoint summaries by default.
- Previously saved policies that omitted `WM=true` under the old serializer now resolve to `false`. Use the new per-commit `enable_working_memory` boolean to opt in selectively without replacing other policy fields.
- **Action:** Upgrade installed agent plugins separately—automatic archive injection and takeover now default off so the host manages history/compaction (VikingBot continues explicitly requesting WM). See [Memory & Sessions](../../guides/features/memory-and-sessions.md).

#### Policy booleans and external peer identity

- String `"false"` memory-policy switches now disable extraction properly; legacy boolean-like strings emit deprecation warnings—migrate to native JSON booleans.
- Mixed-script log-ingestion identities now use lossless `ext-<base64>` IDs, reserving the `ext-` namespace (colliding ASCII identities are encoded too). Legacy lossy peer directories are not auto-read and require operator-confirmed ownership before migrating.

### OpenViking Gateway

| Area | Change | Required Action |
| --- | --- | --- |
| Session TTL | `session_ttl_seconds` (min `3600`, default **`86400` / 1 day**) replaces `session_ttl_days` (was 30 days; Helm chart no longer sets 7 days) | Replace `session_ttl_days` with `session_ttl_seconds`; raise above `86400` if conversations idle longer than a day |
| Turn saving & commits | Completed turns write immediately after reply (no 10-min delay or retries); failures mark `capture_status: "failed"` + `capture_reason` and backfill next turn. Removes `retrying`/`paused`/`lost`, `kind: capture`, `capture_retry_at`, `capture_concurrency`, `capture_delivery_records`. `keep_recent_messages` is now an exact count; `openviking_auto_commit: true` delegates to server (`memory.session_auto_commit.enabled: true`) | Update monitoring/alerting for `capture_issues: {"failed": n}`. During shared-storage rolling upgrades, old replicas forward new-replica conversations without memory until replaced; downgrading requires fresh gateway storage |
| Default tools & headers | Accounts without a saved `default` profile (and management API calls omitting `disabled_tools`) now enable **all** OpenViking tools including `forget` and `set_acl`. `X-OpenViking-Context` can only narrow exclusions (`gateway_tools` cannot re-enable) | Set `default_profile.disabled_tools` or save a `default` profile to keep prior tool restrictions |
| File request logs | `file` sink rotates hourly (`request_log_rotation_interval_hours`, keeping 168 files via `request_log_backup_count`) named `requests.jsonl.YYYY-MM-DD_HH` (UTC); `request_log_max_bytes` is ignored | Update log collector globs and delete legacy `requests.jsonl.1`–`.4` files manually |

New optional Gateway features also include a standalone Helm chart (`deploy/helm/openviking-gateway`), Redis storage, `X-OpenViking-Upstream-URL`, 75s keep-alive, 15s SSE heartbeats, startup retries on public binds, and rejecting 402/403 keys. See [Gateway Operations](../../guides/gateway/operations.md) and [Studio Management](../../guides/gateway/studio-management.md).

### SDKs and Agent Plugins

#### LangChain and LangGraph imports (breaking)

- `openviking.integrations.langchain` has been removed from the server package with no compatibility stub.
- **Action:** Install `langchain-openviking` (or `pip install "langchain-openviking[langgraph]"`) and rewrite imports from `openviking.integrations.langchain` to `langchain_openviking`. In LangGraph Store, non-semantic `search()` and `list_namespaces()` now propagate backend permission/availability errors (explicitly missing roots still return empty). See [Agent Frameworks](../../guides/agents/frameworks.md).

#### Coding-agent plugins merged & peer derivation (breaking)

- Claude Code and Codex plugins now ship as v1.0.0 from `examples/agent-hook-plugin`. **Codex prompts to re-trust hooks** after upgrade (recall and capture pause until trusted).
- OpenCode 1.x is dropped (upgrade to OpenCode 2 or pin `@openviking/opencode-plugin@2026.11.26`). `@openviking/dsh-memory-plugin` 1.0 requires DSH `0.1.7-rc.2+` (older DSH must pin `@0`).
- Mid-session commits now use server auto-commit (**requires server 0.4.13+**); `commitTokenThreshold` defaults to `100000` (was `20000`), `commitIdleSeconds` (`1800`) is added, and `commitTurnThreshold` / `commitKeepRecentCount` are removed.
- Workspace peers now default to `peer.source: "git"` (normalized `origin` URL or repo root; non-git directories receive no peer unless `.openviking/config.json` sets `{"version": 1, "peer": {"id": "my-project"}}`). Set `peer.source: "cwd"` or `OPENVIKING_PEER_SOURCE=cwd` to retain directory-based peers.

#### Pi extension 0.4.0 tool surface (breaking)

- Replaces the 7 hand-written `viking_*` REST tools with server MCP tools prefixed `openviking_` (for example `viking_search` → `openviking_search`) with no alias period.
- **Action:** Rename exact entries in `--tools` / `--exclude-tools`, replace `read(level="abstract"|"overview")` with `openviking_search(mode="context", detail="overview")`, and switch from Root API keys (rejected with `403` on `/mcp`, registering zero tools) to a User or Admin key. See [Pi extension upgrade notes](https://github.com/volcengine/OpenViking/blob/main/examples/pi-coding-agent-extension/README.md#upgrading-from-03x).

## Notable Historical Upgrade Gates

| Gate | Requirement |
| --- | --- |
| Docker images with `/app/data` | Older containers resolved `./data` outside `/app/.openviking`; copy `/app/data` into `~/.openviking/data` before removing the old container |
| `.openviking.pid` → `.openviking.lock` | On embedded vector backends, stop all older server processes before starting a version that uses `.openviking.lock` |
| Legacy console port `8020` (`v0.3.18+`) | Update reverse proxies and bookmarks to Web Studio at `/studio` on port `1933` |
| Redis `command_timeout_ms: 0` | Explicit `0` is rejected across Server, RAGFS, and Gateway; replace with a positive value such as `5000` |
| API key hashing (`v0.3.13+`) | `encryption.api_key_hashing.enabled` defaults to `false`; enable explicitly if Argon2id hashing is required |

## Related Documentation

- [Self-Hosted Deployment](self-hosted.md) and [Enterprise Private Deployment](private-deployment.md)
- [Backup & Restore Runbook](../storage/backup-and-restore.md)
- [Encryption & Public Access](../security/encryption-and-proxy.md)
