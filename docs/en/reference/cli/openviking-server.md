---
description: Complete command, subcommand, flag, role, and environment variable reference for openviking-server and openviking-gateway.
---

# `openviking-server` CLI Reference

`openviking-server` runs the OpenViking HTTP/MCP server, interactive setup wizard, pre-flight diagnostics, and local conversation-log ingestion. For standalone Gateway deployments, OpenViking also ships the `openviking-gateway` CLI. For the `ov` client CLI, see [`ov` CLI Reference](./ov.md). For `ov.conf` fields, see [Server Configuration](../config/server.md).

## Entrypoints Overview

| Command | Purpose | Config File |
|---|---|---|
| `openviking-server [options]` | Start the OpenViking server | `ov.conf` (`--config`, `OPENVIKING_CONFIG_FILE`, `~/.openviking/ov.conf`, `/etc/openviking/ov.conf`) |
| `openviking-server init` | Interactive wizard to create or update `ov.conf` | `ov.conf` |
| `openviking-server doctor` | Offline and pre-flight health checks (no running server needed) | `ov.conf` |
| `openviking-server ingest <cmd>` | Replay local agent-harness conversation logs into OpenViking | `ov.conf` `ingest` section (or env vars) |
| `openviking-gateway [init]` | Initialize or run standalone OpenViking Gateway | `gateway.conf` (`--config`, `OPENVIKING_GATEWAY_CONFIG_FILE`, `~/.openviking/gateway.conf`, `/etc/openviking/gateway.conf`) |

`--config <path>` (or `--config=<path>`) is pre-parsed before importing `openviking` and sets `OPENVIKING_CONFIG_FILE` for `init`, `doctor`, `ingest`, and server startup alike.

## Starting the Server (`openviking-server`)

```bash
openviking-server [options]
```

If started on an interactive TTY when no `ov.conf` exists in the four-level resolution chain, `openviking-server` prompts to run `openviking-server init`. Non-interactive contexts (Docker, CI, systemd) skip the prompt and exit with status `1`.

### Server Flags

| Flag | Type / Values | Default | Description |
|---|---|---|---|
| `--config` | `<path>` | four-level chain | Path to `ov.conf` (exported to `OPENVIKING_CONFIG_FILE`) |
| `--host` | `<host>` | `ov.conf` `server.host` (`127.0.0.1`) | Bind address (passing `all` clears the host override) |
| `--port` | `<int>` | `ov.conf` `server.port` (`1933`) | Bind port |
| `--workers` | `<int>` (`>= 1`) | `ov.conf` `server.workers` (`1`) | Number of Uvicorn worker processes; all workers run identical roles |
| `--roles` | comma-separated subset of `api`, `queue_worker`, `scheduler` | `ov.conf` `server.roles` (all three) | Composable process roles (overrides `server.roles`) |
| `--with-bot`, `--bot` | flag | `ov.conf` `server.with_bot` (`false`) | Enable VikingBot proxy and spawn managed VikingBot gateway (requires `api` role) |
| `--bot-port` | `<int>` | `18790` | Listen port for the managed VikingBot gateway |
| `--enable-bot-logging` | flag | `true` when bot is enabled | Write managed VikingBot output to log files |
| `--disable-bot-logging` | flag | `false` | Disable VikingBot log files |
| `--bot-log-dir` | `<dir>` | `{storage.workspace or ~/.openviking/data}/bot/logs` | Directory for managed VikingBot log files |
| `--version` | flag | — | Print `openviking-server <version>` and exit |
| `-h`, `--help` | flag | — | Print help and exit |

### Composable Roles (`--roles`)

Split responsibilities across dedicated processes when scaling with shared storage backends:

```bash
# HTTP / MCP / Studio API tier
openviking-server --config /etc/openviking/ov.conf --roles api --workers 4

# QueueFS background worker tier
openviking-server --config /etc/openviking/ov.conf --roles queue_worker --workers 2

# Watch, Compile, Session idle, and expiry scheduler tier
openviking-server --config /etc/openviking/ov.conf --roles scheduler
```

| Role | What Runs |
|---|---|
| `api` | Business HTTP/MCP routes; Studio, OAuth, and embedded Gateway when configured |
| `queue_worker` | QueueFS consumers and distributed expiry callbacks |
| `scheduler` | Watch, Compile, Session idle, and archived-Rule cleanup scans; managed Expiry publisher when Redis expiry is enabled |

Every node exposes `/health`, `/ready`, and authenticated `/api/v1/system/{status,wait,consistency}` (plus `/metrics` when enabled). OAuth and embedded Gateway require all three roles in one process; Skill Compile with built-in VikingBot requires `api` and `queue_worker` together unless `compile_api.base_url` points to a shared Compile Runtime. See [Server Configuration](../config/server.md) for full lifecycle and drain semantics.

## Setup Wizard (`openviking-server init`)

```bash
openviking-server init [--config /path/to/ov.conf]
```

Interactively guides first-time setup and writes `ov.conf`:

- Embedding and VLM providers (including OpenAI Codex OAuth login/import)
- Optional local Ollama `query_planner` model pull and configuration
- Local storage workspace and server listen address / authentication
- Optional embedded Gateway enablement

Pressing `Ctrl+C` exits with status `130` without writing a partial file.

## Diagnostics (`openviking-server doctor`)

```bash
openviking-server doctor [--config /path/to/ov.conf]
```

Unlike `ov health` (which probes a running HTTP server), `openviking-server doctor` validates local prerequisites and configuration without requiring a running server:

| Check | What It Verifies |
|---|---|
| `Config` | File exists, `${NAME}` references resolve, JSON parses, and `ov.conf` passes server schema validation |
| `Python` | Supported Python runtime version |
| `Native Engine` | Embedded vector engine / native library availability |
| `AGFS` | RAGFS native binding availability |
| `Authentication` | Auth mode and required credential configuration |
| `Embedding` | Configured embedding provider connectivity and credentials |
| `VLM` | Configured VLM provider connectivity and credentials |
| `Ollama` | Local Ollama service reachability when configured |
| `VikingBot` | VikingBot availability and authentication when enabled |
| `Disk` | At least 1 GB free space in `storage.workspace` |

**Exit codes:** `0` when all checks pass (including warnings), `1` if any check fails.

## Log Ingestion (`openviking-server ingest`)

Client-side CLI that replays local agent-harness conversation logs into an OpenViking server using cursor checkpoints under `~/.openviking/ingest` (or `ingest.state_dir` in `ov.conf`). See [Log Ingestion](../../agents/log-ingestion.md) for harness setup.

```bash
openviking-server ingest <subcommand> [options]
```

| Subcommand | Options | Purpose |
|---|---|---|
| `list-sources` | — | Show registered harness adapters and current `ingest` config |
| `status` | `-H`, `--harness <name>` (repeatable) | Display per-session message counts and commit timestamps from the cursor store |
| `backfill` | `-H`, `--harness <name>` (repeatable)<br>`--since <ISO-date>` (e.g. `2026-06-01`)<br>`--dry-run`<br>`--reset` | One-shot replay of existing conversation logs (`--dry-run` counts without contacting the server; `--reset` recreates each OV session) |
| `watch` | `-H`, `--harness <name>` (repeatable) | Incrementally poll new/updated logs and replay them |
| `run` | — | Honor each harness's configured mode (`backfill` / `watch` / `both`) |

## Standalone Gateway (`openviking-gateway`)

Runs OpenViking Gateway as an independent process decoupled from `openviking-server` (never reads `ov.conf` or `OPENVIKING_CONFIG_FILE`).

```bash
openviking-gateway init [--config /path/to/gateway.conf]
openviking-gateway [--config /path/to/gateway.conf]
```

| Option / Subcommand | Purpose |
|---|---|
| `init` | Interactive wizard creating or updating `gateway.conf` (probes OpenViking `/health`, configures listen host/port, optionally generates an `ovgm_*` management key) |
| `--config <path>` | Override config path (exported to `OPENVIKING_GATEWAY_CONFIG_FILE`; default lookup: `~/.openviking/gateway.conf`, then `/etc/openviking/gateway.conf`) |

`openviking-gateway` accepts no other CLI flags (`--host`, `--port`, etc. are rejected with an error). Configure runtime settings in `gateway.conf` or via `OPENVIKING_GATEWAY_<FIELD>` environment variables; see [Gateway Configuration](../config/gateway.md).

## Environment Variables

| Variable | Applies To | Description |
|---|---|---|
| `OPENVIKING_CONFIG_FILE` | `openviking-server` (all subcommands) | Explicit path to `ov.conf` (overridden by `--config`) |
| `OPENVIKING_PUBLIC_BASE_URL` | `openviking-server` | Externally reachable server base URL for MCP upload/download URLs (overrides `server.public_base_url`) |
| `OPENVIKING_PROMPT_TEMPLATES_DIR` | `openviking-server` | Custom prompt templates directory override |
| `OV_RESOURCE_ID` | `openviking-server` | Deployment resource ID sent as `X-OpenViking-Resource-Id` to external `parser_api` and used by `usage_reporter` |
| `FEISHU_APP_ID`, `FEISHU_APP_SECRET` | `openviking-server` | Fallback Feishu/Lark app credentials for `parsers.feishu` |
| `OPENVIKING_INGEST_ENABLED` | `openviking-server ingest` | Enable log ingestion via environment |
| `OPENVIKING_INGEST_SERVER_URL` | `openviking-server ingest` | Target OpenViking server URL for log replay |
| `OPENVIKING_INGEST_API_KEY` | `openviking-server ingest` | API key for log replay |
| `OPENVIKING_GATEWAY_CONFIG_FILE` | `openviking-gateway` | Explicit path to `gateway.conf` (overridden by `--config`) |
| `OPENVIKING_GATEWAY_<FIELD>` | Embedded & standalone Gateway | Overrides any scalar or JSON-object field in gateway configuration |

Any `${NAME}` placeholder in `ov.conf` is expanded from the process environment at load time; missing variables fail startup with the variable name and config path.

When a resource operation has an account ID, OpenViking sends it to the configured Understanding API (`parser_api`) in `X-OpenViking-Account`. This header is independent of `OV_RESOURCE_ID` and is omitted when downloading the result ZIP.

## Related Pages

- [Server Configuration (`ov.conf`)](../config/server.md)
- [Gateway Configuration](../config/gateway.md)
- [`ov` CLI Reference](./ov.md)
- [Self-Hosted Deployment](../../operate/deployment/self-hosted.md)
- [VikingBot Guide](../../agents/vikingbot.md)
