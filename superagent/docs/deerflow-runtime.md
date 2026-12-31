# DeerFlow runtime

`deerflow` runs OpenViking SuperAgent on [DeerFlow](https://github.com/bytedance/deer-flow) through the shared runtime engine (`packages/daemon/src/runtime/engine.mjs`): one long-lived Python bridge (`packages/daemon/src/deerflow-bridge.py`) driving DeerFlow's embedded `DeerFlowClient` over NDJSON JSON-RPC 2.0 on stdio (`packages/daemon/src/runtime/drivers/deerflow.mjs`).

No separate DeerFlow Gateway server is required. Sessions persist in a per-instance SQLite LangGraph checkpointer so restarts and `/runtime` switches resume cleanly.

## Prerequisites

1. Install DeerFlow (`deerflow-harness` and `langgraph-checkpoint-sqlite`) in a Python environment on the host (for example, a DeerFlow repository `.venv` created via `uv sync`, or a `uv tool` / `pipx` install exposing `deerflow` on `PATH`).
2. Prepare a working DeerFlow `config.yaml` with at least one model and its provider API key environment variables (loaded from the shell environment or `~/.ov-superagent/secrets.env`).

## Configuration

| Environment variable | Purpose | Default |
|---|---|---|
| `DEERFLOW_PYTHON` | Explicit path to the Python interpreter with `deerflow-harness` installed (takes precedence over `DEERFLOW_BIN`) | Resolved from `DEERFLOW_BIN` shebang |
| `DEERFLOW_BIN` | Path or command name for the `deerflow` CLI (its `#!` shebang locates the virtualenv Python) | `deerflow` |
| `DEERFLOW_CONFIG` / `DEER_FLOW_CONFIG_PATH` | Source DeerFlow `config.yaml` | `<workspace>/config.yaml` |
| `DEERFLOW_EXTENSIONS_CONFIG` / `DEER_FLOW_EXTENSIONS_CONFIG_PATH` | Source `extensions_config.json` (non-OpenViking MCP servers are preserved) | Sibling `extensions_config.json` next to `config.yaml` |
| `OV_SUPERAGENT_DEERFLOW_EFFORT` | Initial reasoning effort (`minimal`, `low`, `medium`, `high`, or empty) | `''` (model default) |
| `OV_SUPERAGENT_DEERFLOW_SUBAGENTS` | Enable DeerFlow's built-in subagent delegation inside turns (`true`/`false`) | `false` |
| `OV_SUPERAGENT_DEERFLOW_RECURSION_LIMIT` | LangGraph `recursion_limit` per turn (clamped by `max_recursion_limit` in `config.yaml`) | `1000` |
| `DF_BASH_SANDBOX` | `1` runs the workspace `bash` tool in a bubblewrap sandbox (set it under `env` in `~/.ov-superagent/config.json`, or in the shell that runs `ovsa`; `secrets.env` is not read for it) | unset (no sandbox) |

The model is a DeerFlow model alias (`models[].name` in `config.yaml`); without one, the first model in `config.yaml` runs. Name it in the instance with `"model": "deerflow:<model-name>"`, or switch to DeerFlow in chat with `/runtime deerflow` or `/model deerflow:<model-name>`.

## How the driver runs it

- **Preflight**: resolves the Python interpreter (`DEERFLOW_PYTHON` or the `#!` line of `DEERFLOW_BIN`) and checks that `deerflow.client` and `langgraph.checkpoint.sqlite` import cleanly.
- **Launch & OpenViking isolation (`ovIsolation: 'config-home'`)**: before spawning `deerflow-bridge.py`, `prepareDeerflowConfigDir` writes daemon-owned copies of `config.yaml` and `extensions_config.json` into the process's private temporary directory without modifying the owner's files:
  - `config.yaml` forces `memory.enabled: false`, `memory.injection_enabled: false`, and `hitl_approval.enabled: false`, keeping OpenViking SuperAgent as the single memory owner and preventing interactive approval stalls.
  - `extensions_config.json` strips any user-configured OpenViking MCP servers or middlewares and mounts SuperAgent's `personal_agent` stdio MCP server (`tool_name_prefix: false`) with the instance's `--authority` token.
  - Inside the bridge, `memory.enabled` and `hitl_approval.enabled` are disabled again as defense in depth, and any surviving OpenViking MCP server is reported via `openVikingLoaded`.
- **Policy & unattended mode**: `SuperAgentBridgeMiddleware` (`wrap_model_call`) installs SuperAgent's assembled conversation policy (`SOUL.md` + channel rules) as the primary system message (preserving DeerFlow's `<skill_system>` block only when skills are configured) and strips `ask_clarification` from the tool list so unattended runs communicate through the Core's messaging tools.
- **Workspace & media mounts + shell execution**: `prepareDeerflowConfigDir` (and the bridge as defense in depth) mounts both the SuperAgent `workspace` (`/mnt/superagent-workspace`, read-write) and the daemon media directory (`/mnt/superagent-media`, read-only) into `sandbox.mounts`, and `wrap_tool_call` rewrites `get_message_media` attachment paths (both plain-text and JSON) and host file paths into those mount prefixes. When `LocalSandboxProvider` disables DeerFlow's host `bash_tool`, `SuperAgentBridgeMiddleware` exposes a cancellable `bash` tool that translates `/mnt/superagent-media` and `/mnt/superagent-workspace` inside commands and reports non-zero exit codes as failed tool results (`failed: true`, `exitCode`). When an isolated container/cloud sandbox (such as Docker or veFaaS) is configured, DeerFlow's own sandbox `bash_tool` is left untouched while its `deerflow_tool_meta.exit_code` is still mapped to `tool.ended`.
- **Workspace `bash` access**: by default that `bash` tool runs as the daemon's user with its environment, so `lark-cli` and other installed CLIs work. Anyone who can talk to the agent can then have it read that user's files and the environment, including model API keys.
- **Optional `bash` sandbox** (`DF_BASH_SANDBOX=1`): each command runs under [bubblewrap](https://github.com/containers/bubblewrap). It sees the workspace (read-write, also its `HOME`), the media directory (read-only), the system directories (read-only) and a private `/tmp`; the rest of the host's files and processes are hidden, and the daemon's environment, including model API keys, is not passed on. The network is shared. Background processes end with the command.
  - Without a working `bwrap` (not installed, macOS, or a host that forbids user namespaces) `bash` returns an error instead of running unsandboxed; the other tools keep working.
  - `lark-cli` and other CLIs that need credentials from the owner's home do not work in it, so the agent cannot create Lark documents from `bash`. Messaging is unaffected, since it goes through Core's tools.
  - Everything in the workspace is still readable: keep a `config.yaml` with literal API keys elsewhere and point `DEERFLOW_CONFIG` at it.
- **Images**: set `supports_vision: true` on the model in `config.yaml`. Without it DeerFlow replaces the images that `get_message_media` returns with a placeholder and does not offer `view_image`. `view_image` only opens paths under `/mnt/user-data`, so the bridge copies an attachment from `/mnt/superagent-media` into the thread's workspace before the call, with an extension that matches its contents. With a remote sandbox (such as veFaaS or E2B) that copy would not be visible, so `view_image` cannot open attachments there; `get_message_media` still returns them.
- **Provider failure propagation**: DeerFlow's built-in `LLMErrorHandlingMiddleware` normally converts provider outages (such as HTTP 429) into synthetic fallback `AIMessage` responses. The bridge intercepts `deerflow_error_fallback` messages and raw model exceptions, surfacing structured `{ status, code }` metadata on `turn.ended` so SuperAgent's `FailurePolicy` triggers automatic fallback cleanly.
- **Sessions & resume**: each instance stores LangGraph checkpoints in `<dataDir>/deerflow/checkpoints.db` and `DEER_FLOW_HOME` under `<dataDir>/deerflow/home`. `deerflow.session.resume` checks the SQLite checkpointer for the stored `thread_id`, returning `-32002` when missing (so the engine opens a fresh session with catch-up) and reporting `empty: true` when no user/assistant messages exist yet.
- **Models & reasoning effort**: `deerflow.models.list` calls `DeerFlowClient.list_models()` and maps each model's `reasoning.effort.values` contract to `/model` and `/effort`. Changing settings takes effect on the next turn without restarting the bridge process; models that reject reasoning effort automatically fall back to default effort on `open`, `resume`, and `applySettings`.
- **Mid-turn steering (`activeInput: 'steer'`)**: a `deerflow.turn.send` (`mode: 'steer'`) arriving during an active turn enqueues into the live turn's steer queue. Before the next model inference step, `SuperAgentBridgeMiddleware.before_model` drains queued steers, injects them as `HumanMessage` items into the active graph state, and emits `steer.taken`. Any steer still unread when a turn finishes or cancels emits `steer.dropped` before `turn.ended` so the engine deterministically requeues it into the next turn.
- **In-place cancellation (`turnCancel: 'in-place'`)**: `deerflow.turn.cancel` sets the session's cancellation event, terminates any running local workspace command, stops the active `client.stream()` generator cleanly while preserving completed checkpoints, and resolves promptly even if an abandoned turn is parked inside a held external tool call.

## Known limitations

- Dedicated worker execution (`capabilities.worker`) is currently `false` (matching Copilot and Factory Droid); subagent delegation inside a DeerFlow turn can optionally be enabled via `OV_SUPERAGENT_DEERFLOW_SUBAGENTS=true`.
- When running DeerFlow with a remote sandbox provider (such as BytePlus veFaaS), ensure sandbox credentials are present in the daemon environment or `~/.ov-superagent/secrets.env`.
