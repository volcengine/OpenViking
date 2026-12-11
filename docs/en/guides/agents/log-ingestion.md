---
description: Import historical or live local agent conversation logs into OpenViking sessions using openviking-server ingest without modifying the agent.
---

# Local Agent Log Ingestion

`openviking-server ingest` reads local agent conversation logs, imports messages into OpenViking sessions, and commits them for memory extraction. It supports one-time historical backfills and ongoing log monitoring without modifying the agent or installing a plugin.

Run it on the machine that holds the logs; it connects to a local or remote OpenViking server via the SDK.

Source: [`openviking/ingest`](https://github.com/volcengine/OpenViking/tree/main/openviking/ingest)

## Off by Default

Log ingestion is doubly disabled and must be enabled explicitly:

- The master switch `ingest.enabled` defaults to `false`.
- Each harness's `enabled` defaults to `false`, and unlisted harnesses are never scanned.
- Backfilling existing logs is a manual command supporting `--dry-run` (count only, write nothing) and `--since` (bound the time window) so you can verify scope first.

## Supported Harnesses

> Here, "harness" refers to an agent application such as Claude Code or Codex—distinct from an OpenViking tool call.

| Harness | Status | Default Log Path | Notes |
|---|---|---|---|
| `claude_code` | Supported | `~/.claude/projects/*/*.jsonl` | Append-only JSONL, byte-offset cursor |
| `codex` | Supported | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | Append-only JSONL |
| `workbuddy` | Supported | `~/.workbuddy/projects/*/*.jsonl` | Append-only JSONL; strips injected system reminders and keeps only `<user_query>` |
| `hermes` | Supported | `~/.hermes/sessions/*.jsonl` | Group-chat agent; user peer uses original username |
| `openclaw` | Supported | `~/.openclaw/agents/*/sessions/*.jsonl` | Group-chat agent; user peer uses original username |
| `opencode` | Experimental | `~/.local/share/opencode/opencode.db` | SQLite polled by `(time, id)`; legacy file store unsupported |
| `mimo` | Experimental | `~/.local/share/mimocode/mimocode.db` | SQLite polled by `(time, id)`; skips `part.synthetic` text and `agent_id != main` |
| `cursor` | Deferred | `~/Library/Application Support/Cursor/User/**/state.vscdb` | Undocumented, version-unstable KV blobs; not yet implemented |

## Enable in `ov.conf`

Export connection variables in the same shell that runs `openviking-server ingest` (the config loader expands `$VAR` references; unset variables stay literal strings). For authenticated deployments, use a tenant-bound User or Admin API key:

```bash
export OPENVIKING_URL="http://localhost:1933"
export OPENVIKING_API_KEY=""  # Local dev only; set a User/Admin key for authenticated deployments.
```

Add an `ingest` block to `ov.conf` (see [Server Configuration](../../reference/config/server.md)):

```json
{
  "ingest": {
    "enabled": true,
    "server_url": "$OPENVIKING_URL",
    "api_key": "$OPENVIKING_API_KEY",
    "account": "default",
    "user": "default",
    "harnesses": {
      "claude_code": { "enabled": true, "mode": "both" },
      "codex": { "enabled": true, "mode": "backfill" },
      "workbuddy": { "enabled": true, "mode": "both" },
      "opencode": { "enabled": false, "mode": "watch", "experimental": true },
      "mimo": { "enabled": false, "mode": "watch", "experimental": true },
      "hermes": { "enabled": false, "mode": "both", "user_field": "sender" },
      "openclaw": { "enabled": false, "mode": "both", "user_field": "sender" }
    }
  }
}
```

Key options:

- `mode`: `off` | `backfill` (one-shot import) | `watch` (incremental) | `both`.
- `paths`: override default discovery roots (multiple paths allowed).
- `user_field`: for group-chat harnesses, the log field containing the original username (used as the user `peer_id`).
- `commit`: commit policy fields (`commit_token_threshold`, `commit_idle_seconds`, `keep_recent_count`).
- Environment overrides: `OPENVIKING_INGEST_ENABLED`, `OPENVIKING_INGEST_SERVER_URL`, `OPENVIKING_INGEST_API_KEY`. When `server_url` is empty, it falls back to `OPENVIKING_URL` or `http://localhost:1933`.

## Usage

```bash
# Show registered harnesses and effective config
openviking-server ingest list-sources

# Dry run first: count sessions and messages without writing
openviking-server ingest backfill --dry-run

# Backfill one harness for sessions started on/after a date
openviking-server ingest backfill --harness claude_code --since 2026-06-01

# Backfill all enabled harnesses
openviking-server ingest backfill

# Watch for new logs and replay incrementally (blocks in foreground)
openviking-server ingest watch --harness claude_code

# Honor each harness's configured mode (backfill then watch)
openviking-server ingest run

# Inspect ingestion cursor progress
openviking-server ingest status
```

`--reset` deletes and recreates the OpenViking session before replaying (it does not delete memories already extracted from earlier imports). Normal reruns resume from the persisted cursor and reconcile interrupted batches against the server message count. Avoid concurrent replay processes or external writers to imported sessions, and do not reuse the same cursor database across different servers or users.

## `peer_id` Derivation

Every imported message carries a `peer_id` so OpenViking can profile both human and model turns:

- **Assistant turns**: `{harness}/{model}` (or `{harness}/{provider}/{model}` when provider is meaningful), e.g. `claude_code/claude-opus-4-8`.
- **User turns**: single-user coding harnesses (`claude_code`, `codex`, `opencode`) use the Git identity (`user.email` / `user.name`) of the session working repository, falling back to `ingest.user`; group-chat harnesses (`hermes`, `openclaw`) use the username from `user_field`.

Identifiers containing non-ASCII characters (such as CJK or mixed-script usernames) are encoded into a collision-free `ext-<base64>` ID. The `ext-` namespace is reserved, so an ASCII identifier that would sanitize to `ext-` is also encoded. OpenViking does not auto-alias legacy ambiguous directories from older versions—operators must verify ownership before migrating legacy peer data.

## How It Works

Each harness adapter parses native logs into normalized messages and hands them to a replayer executing `ensure_session → batch add (<= 100 per call) → commit`. Session IDs are deterministic and idempotent: `import__{harness}__{native_session_id}`. Memory extraction runs server-side only on **commit**.

- **Backfill** enumerates sessions, replays from cursor to EOF, and commits once per session.
- **Watch** uses interval polling driven by durable cursors in `~/.openviking/ingest/state.db` (byte-offset cursors for JSONL with partial-line/truncation/rotation handling; read-only WAL-aware `(time, id)` cursors for SQLite), self-healing after sleep or restart.

## Cost and Privacy

- Every commit triggers server-side LLM memory extraction. Always start with `--dry-run`, bound history with `--since`, and enable harnesses incrementally.
- Local logs may contain credentials or sensitive file contents; confirm `server_url` points to a trusted deployment before importing.
- Default ingestion keeps user/assistant text and omits tool-call inputs/outputs. Use a runtime plugin ([Coding Agents](./coding-agents.md) or [Frameworks](./frameworks.md)) when you need real-time recall and structured tool capture.

## See Also

- [Choose an Agent Integration](./overview.md)
- [Plugin Architecture & Development](./plugin-development.md)
- [Server Configuration](../../reference/config/server.md)
