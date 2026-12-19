# Qoder runtime

`qoder` runs the agent on the Qoder CLI through the shared runtime engine
(`packages/daemon/src/runtime/engine.mjs`): one `qoderclicn --sdk` process per
instance, driven over the CLI's own NDJSON daemon protocol by
`packages/daemon/src/runtime/drivers/qoder.mjs`. No SDK package is a dependency;
the driver speaks the protocol the SDK's daemon client speaks. The CLI is not
bundled: install it and sign in once.

| Service | CLI | Config home | Personal access token |
|---|---|---|---|
| Qoder CN (default) | `qoderclicn` | `QODERCN_CONFIG_DIR` (default `~/.qoder-cn`) | `QODERCN_PERSONAL_ACCESS_TOKEN` |
| Qoder Global | `qodercli` | `QODER_CONFIG_DIR` (default `~/.qoder`) | `QODER_PERSONAL_ACCESS_TOKEN` |

Select the service with `OV_SUPERAGENT_QODER_SITE=cn` (default) or `global`. The
two share the daemon protocol; the site chooses the executable name and the
environment variable that pins the config home, and the other site's token
variable is accepted as a fallback. A CN install never falls through to the
Global CLI, and the reverse: the two have separate logins and separate
transcript trees.

## Preparation

Install the CLI for the site you chose and sign in once (`qoderclicn`, or
`qodercli` for Global). The daemon reuses that login (`auth: {type: 'qodercli'}`)
through the config home the CLI itself would use. For an unattended host, a
personal access token replaces the local login: put it in
`~/.ov-superagent/secrets.env` or the daemon environment, never in
`config.json`, and the initialize request carries
`auth: {type: 'accessToken', accessToken}` instead. `QODERCN_CONFIG_DIR` /
`QODER_CONFIG_DIR` decides which CLI login is reused.

The minimum accepted CLI version is 1.0.0; 1.1.104 is the version this
integration was measured against. The version probe only refuses an old CLI: the
daemon handshake decides compatibility.

## How the driver runs it

- `preflight` runs `<cli> --version`; the child environment is the shared
  runtime environment (bundled lark-cli, Slack CLI and ripgrep on `PATH`, the
  instance's OpenViking variables) plus `QODER_AGENT_SDK_DAEMON=1`,
  `QODER_AGENT_SDK_ENTRYPOINT=sdk-ts` and the protocol version, with the host's
  `NODE_OPTIONS` dropped so it cannot reach the CLI.
- `launch` starts one daemon: `<cli> --sdk`. Everything else is a frame on its
  stdio, one JSON object per line.
- `daemon.initialize` (`daemon_protocol_version: 2`, `capabilities:
  ['multi_session_v2']`, the auth payload) answers with the daemon's own
  version. `daemon.open_session` then starts the session's worker from
  `worker_args`, which is the argv a plain `qoderclicn --print
  --input-format stream-json` run would take:
  `--permission-mode bypassPermissions` (no terminal can answer a prompt),
  `--disallowed-tools AskUserQuestion`, `--setting-sources ''` and
  `--disable-builtin-skills` (the owner's instruction files, plugins and skills
  stay out), `--strict-mcp-config` with a generated `--mcp-config` file holding
  `personal_agent` plus explicitly configured ordinary MCP servers (OpenViking
  entries are filtered), and `--session-id <id>` or `--resume <id>`. A
  `system`/`init` frame that still names an OpenViking plugin is recorded as an
  isolation regression.
- The session's first `initialize` control request appends the assembled policy
  to Qoder's own preset (`appendSystemPrompt`) and asks for the model catalogue.
- One user message is answered by one `result`: a run. A message written while
  a run is going joins it — the worker reads it before its next model request
  and answers both with one result (`activeInput: steer`, measured on 1.1.104)
  — and the daemon says which message it took with a `command_lifecycle` frame
  (`queued`, then `started` when a run reads it, or `cancelled` when it is taken
  back). The driver marks the steer taken at the first `started` for its uuid.
  A message that arrives after the run's last request is answered by a run of
  its own that follows: the turn stays open, takes each run's usage, and ends
  only when no run is going and nothing of it is still queued.
- `stop` sends the session's `interrupt` control request and waits for both the
  turn's result and confirmation that unread messages were withdrawn. A result
  arriving before the interrupt response does not clear the queue. The process
  and session stay in place after successful cancellation; failed or timed-out
  cleanup retires the process.
  `interrupt` answers with the `still_queued` message ids the turn never read,
  and the driver takes each of those back for the next turn and tells the worker
  to forget it (`cancel_async_message`) — left alone, the worker runs them as a
  turn of their own, whose output would land after the input was thought settled.
  `/model` sends `set_model` to the live session. `daemon.get_models` answers the
  account's catalogue, and `available_models_update` keeps it current. When
  another runtime is active, the `/runtime` settings card discovers Qoder's
  catalogue through a short-lived `qoderclicn --sdk` probe (using an ephemeral
  `--no-session-persistence` session when `daemon.get_models` is empty before
  session initialization) and closes it immediately. Qoder has
  no separate effort option, so `/effort` is not offered; thinking levels belong
  to the model.
- Transcripts live in `<config home>/projects/<encoded cwd>/<session id>.jsonl`,
  so a resume is only found from the same workspace. Resuming an id with no
  transcript fails at `open_session` with a clear "找不到源会话 transcript"
  error, and the engine relaunches with a fresh session rather than reporting a
  broken instance.
- A reverse request for a person's decision (`can_use_tool`) is answered with an
  error and recorded as `interaction_declined`: nothing here can ask a human.

## Configuration

| Variable | Meaning |
|---|---|
| `QODER_BIN` | CLI executable; default `qoderclicn` for CN, `qodercli` for Global |
| `QODERCLI_PATH` | Alternative to `QODER_BIN`; `QODER_BIN` wins |
| `OV_SUPERAGENT_QODER_SITE` | `cn` (default) or `global` |
| `QODERCN_CONFIG_DIR` / `QODER_CONFIG_DIR` | CLI config home whose login is reused; only the selected site's variable is read |
| `QODERCN_PERSONAL_ACCESS_TOKEN` / `QODER_PERSONAL_ACCESS_TOKEN` | Personal access token (secret) |
| `OV_SUPERAGENT_QODER_MCP_CONFIG` | Optional JSON file with `mcpServers`; ordinary servers are imported, OpenViking servers are filtered by name or definition, and `personal_agent` remains Core-owned. The source file is never rewritten. Omit it to keep only the Core MCP server. |

In `config.json`, an instance selects the runtime with `"model": "qoder"`, or
the runtime and its model with `"model": "qoder:auto"` (`/model` changes it at
runtime);
`primaryRuntime` and `fallbackRuntime` also accept `qoder` (aliases `qodercli`,
`qoderclicn`, `qcn`). `/runtime` offers Qoder once the selected site's CLI
resolves, and the setup wizard additionally requires a login or a token. Being
signed out is not probed for availability at switch time: the runtime starts and
reports its own authentication error.

Managed installations forward the site, CLI path, config homes and MCP file
through the deployment manifest's `env` object. For example:

```json
"env": {
  "OV_SUPERAGENT_QODER_SITE": "global",
  "QODER_BIN": "/opt/qoder/bin/qodercli",
  "QODER_CONFIG_DIR": "/srv/qoder/global"
}
```

These settings survive managed restarts. Tokens belong in `secrets.env` or the
launch environment; token keys in manifest `env` are ignored. The launch
environment takes precedence over the manifest and secrets file.

Ordinary MCP servers configured in Qoder's own settings are not discovered
automatically. To use them in the router, set
`OV_SUPERAGENT_QODER_MCP_CONFIG` to a JSON file containing `mcpServers`.
OpenViking entries are filtered; without this option only Core is loaded.

## Workers

With the workers scheduler, Qoder tasks run through `WorkerExecutor`, using one
`<cli> --print --output-format stream-json` process per turn. They share the
runtime's CLI resolution, selected site, login and result-error handling; no SDK
package is needed. The task's model and worker policy are applied on each turn.

Each task runs in its own directory with `--session-id <task session>` on its
first turn and `--resume <native session>` thereafter. Transcripts in the selected
config home's `projects/` tree support later rounds and handover to another
runtime. A missing transcript starts a new session from the persisted task
record. Qoder cannot resume another task's session from a different working
directory, so a task that follows another starts from its brief rather than a
fork of that session.

Workers receive only their task-authorized `personal_agent` server; the router's
optional ordinary MCP file is not imported. Owner settings, built-in skills and
`AskUserQuestion` remain disabled. New inputs reach a running worker through
`task_check` or its next turn. Stopping a task terminates its process tree; no
process remains between turns.

## Troubleshooting

| Symptom | Check |
|---|---|
| Qoder is not offered | `qoderclicn --version` works for the daemon user, or `QODER_BIN` names the executable |
| Version probe warning in logs | The probe failing does not block startup, but a CLI older than 1.0.0 is refused |
| Authentication failure | Sign in with the CLI once, or set the personal access token; confirm `QODERCN_CONFIG_DIR` points at that login |
| `ov_plugin_loaded` in activity | The Qoder release no longer honors `--setting-sources ''` and `--disable-builtin-skills`; treat it as an isolation regression |
| Model list is empty | The daemon has not answered `get_models` yet; it belongs to the signed-in account |
| A resume starts a fresh session instead | The transcript is gone, or the workspace changed: Qoder sessions are found per `cwd` |

Logs: `ovsa logs <instance>`. The driver logs `qoder_control_response_failed`,
`qoder_turn_cancel_failed` and `qoder_line_error`.

## Tests

```bash
node --test packages/daemon/test/qoder-driver.test.mjs
node --test packages/daemon/test/worker-executor.test.mjs packages/daemon/test/worker-handover.test.mjs
node --test packages/daemon/test/runtime-availability.test.mjs
node --test packages/cli/test/detect.test.mjs
```

For a real check, install and sign in to the CLI, start the instance on `qoder`
and send one line in a direct chat; `/status` shows `Runtime qoder`, the resolved
model and the session. `/model <id>` applies without a restart, and a restart
resumes the same session.
