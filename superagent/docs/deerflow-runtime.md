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
| `OV_SUPERAGENT_DEERFLOW_MODEL` | Initial DeerFlow model alias (matching `models[].name` in `config.yaml`) | First model in `config.yaml` |
| `OV_SUPERAGENT_DEERFLOW_EFFORT` | Initial reasoning effort (`minimal`, `low`, `medium`, `high`, or empty) | `''` (model default) |
| `OV_SUPERAGENT_DEERFLOW_SUBAGENTS` | Enable DeerFlow's built-in subagent delegation inside turns (`true`/`false`) | `false` |

Switch to DeerFlow in chat with `/runtime deerflow` or `/model deerflow:<model-name>`.

## How the driver runs it

- **Preflight**: resolves the Python interpreter (`DEERFLOW_PYTHON` or the `#!` line of `DEERFLOW_BIN`) and checks that `deerflow.client` and `langgraph.checkpoint.sqlite` import cleanly.
- **Launch & OpenViking isolation (`ovIsolation: 'config-home'`)**: before spawning `deerflow-bridge.py`, `prepareDeerflowConfigDir` writes daemon-owned copies of `config.yaml` and `extensions_config.json` into the process's private temporary directory without modifying the owner's files:
  - `config.yaml` forces `memory.enabled: false`, `memory.injection_enabled: false`, and `hitl_approval.enabled: false`, keeping OpenViking SuperAgent as the single memory owner and preventing interactive approval stalls.
  - `extensions_config.json` strips any user-configured OpenViking MCP servers or middlewares and mounts SuperAgent's `personal_agent` stdio MCP server (`tool_name_prefix: false`) with the instance's `--authority` token.
  - Inside the bridge, `memory.enabled` and `hitl_approval.enabled` are disabled again as defense in depth, and any surviving OpenViking MCP server is reported via `openVikingLoaded`.
- **Policy & unattended mode**: `SuperAgentBridgeMiddleware` (`wrap_model_call`) appends SuperAgent's assembled conversation policy (`SOUL.md` + channel rules) to the system message and strips `ask_clarification` from the tool list so unattended runs communicate through the Core's messaging tools.
- **Sessions & resume**: each instance stores LangGraph checkpoints in `<dataDir>/deerflow/checkpoints.db` and `DEER_FLOW_HOME` under `<dataDir>/deerflow/home`. `deerflow.session.resume` checks the SQLite checkpointer for the stored `thread_id`, returning `-32002` when missing (so the engine opens a fresh session with catch-up) and reporting `empty: true` when no user/assistant messages exist yet.
- **Models & reasoning effort**: `deerflow.models.list` calls `DeerFlowClient.list_models()` and maps each model's `reasoning.effort.values` contract to `/model` and `/effort`. Changing settings takes effect on the next turn without restarting the bridge process.
- **Mid-turn steering (`activeInput: 'steer'`)**: a `deerflow.turn.send` (`mode: 'steer'`) arriving during an active turn enqueues into the live turn's steer queue. Before the next model inference step, `SuperAgentBridgeMiddleware.before_model` drains queued steers, injects them as `HumanMessage` items into the active graph state, and emits `steer.taken`. Any steer still unread when a turn finishes or cancels emits `steer.dropped` before `turn.ended` so the engine deterministically requeues it into the next turn.
- **In-place cancellation (`turnCancel: 'in-place'`)**: `deerflow.turn.cancel` sets the turn's cancellation event, stops the active `client.stream()` generator cleanly while preserving completed checkpoints, and resolves once the worker exits.

## Known limitations

- Dedicated worker execution (`capabilities.worker`) is currently `false` (matching Copilot and Factory Droid); subagent delegation inside a DeerFlow turn can optionally be enabled via `OV_SUPERAGENT_DEERFLOW_SUBAGENTS=true`.
- When running DeerFlow with a remote sandbox provider (such as BytePlus veFaaS), ensure sandbox credentials are present in the daemon environment or `~/.ov-superagent/secrets.env`.
