# Qoder runtime

`qoder` runs the agent on Qoder's Agent SDK. The SDK starts the Qoder CLI as a
daemon and speaks its session protocol; OpenViking SuperAgent never scrapes CLI
output. The CN SDK ships with OpenViking SuperAgent as a pinned dependency; the
CLI and the Global SDK are installed and licensed separately by the operator.

| Service | SDK package | CLI | Config home | Personal access token |
|---|---|---|---|---|
| Qoder CN (default) | `@qodercn-ai/qodercn-agent-sdk` | `qoderclicn` | `QODERCN_CONFIG_DIR` (default `~/.qoder-cn`) | `QODERCN_PERSONAL_ACCESS_TOKEN` |
| Qoder Global | `@qoder-ai/qoder-agent-sdk` | `qodercli` | `QODER_CONFIG_DIR` (default `~/.qoder`) | `QODER_PERSONAL_ACCESS_TOKEN` |

Select the service with `OV_SUPERAGENT_QODER_SITE=cn` (default) or `global`.
The two speak the same API; the site chooses the SDK package, the CLI name and
the environment variable that pins the config home. The other site's token
variable is accepted as a fallback.

## Preparation

1. Install the CLI and sign in once (`qoderclicn` for CN, `qodercli` for
   Global). The daemon reuses that login through `qodercliAuth()`.
2. The CN SDK is installed with OpenViking SuperAgent. To use another copy (the
   Global SDK, a different build, or a source checkout without dependencies),
   set `QODER_SDK_PATH` to its package directory (or to a `node_modules` root
   that contains it). Release installs run `npm ci --omit=dev --ignore-scripts`,
   so the SDK's own postinstall download never runs and never fetches a CLI;
   keep `QODER_SKIP_DOWNLOAD=1` if you install the SDK yourself and install the
   CLI separately.

For unattended hosts a personal access token can replace the local login. Put
it in `~/.ov-superagent/secrets.env` (or the daemon environment), never in
`config.json`. `QODERCN_CONFIG_DIR` / `QODER_CONFIG_DIR` pins which CLI login is
reused; without it the CLI's normal home applies.

The minimum accepted CLI version is 1.0.0; 1.1.103 is the version this
integration was verified against. The SDK handshake still decides full
compatibility.

## How the daemon runs it

- `startDaemon({ launchMode: 'process', pathToQoderCLIExecutable, auth, env })`
  starts one CLI daemon for the instance. `QODER_BIN` (or `QODERCLI_PATH`) names
  the executable; a bare name is resolved on `PATH`. When unset, CN selects `qoderclicn`
  and Global selects `qodercli`; neither silently falls back to the other site.
  The daemon hands the SDK a sanitized
  child environment with the bundled lark-cli, Slack CLI and ripgrep directories
  on `PATH`, and the instance's OpenViking variables applied.
- Each session is one long-lived `query()` with an async input channel. The
  system prompt is Qoder's `qodercli` preset plus the assembled session policy;
  `settingSources`, `plugins` and `skills` are empty (`qoderIsolationOptions`),
  so user and OpenViking plugins do not load. A session init message that still
  names an OpenViking plugin is logged as `ov_plugin_loaded` and recorded as an
  activity.
- The `personal_agent` MCP server is attached over stdio, `permissionMode` is
  `bypassPermissions` (no terminal can answer a prompt) and `AskUserQuestion` is
  disallowed.
- Input arriving during a turn is steered into that turn. `stop` soft-cancels
  with `interrupt()` and settles from the CLI's `result`; a hard interrupt closes
  the query and reopens it with `resume`, keeping the session. `/new` and
  session rotation open a fresh session, or resume the retained one.
- The model catalogue comes from the live SDK (`available_models_update` and
  `getAvailableModels()`), including each model's thinking levels. Qoder has no
  separate effort option, so `/effort` is not offered; the levels belong to the
  model.
- Session id, policy hash and the last synced inbound sequence are persisted in
  the instance store, so a restart resumes the same Qoder session when nothing
  that shapes the policy changed.

## Workers

With the workers scheduler, a task on `qoder` runs one
`qoderclicn --print --output-format stream-json` turn per task turn,
resuming the task's own session with `--resume`. A worker needs only the CLI,
not the SDK; the daemon resolves it the same way (`QODER_BIN`,
`QODERCLI_PATH`, then the selected site's `qoderclicn` or `qodercli` on `PATH`).

- The launch repeats the SDK session's isolation on the CLI:
  `--setting-sources ""` loads no user or project settings, so neither the
  owner's OpenViking plugin nor an MCP server of theirs joins the turn;
  `--strict-mcp-config` with `--mcp-config` leaves only the turn's
  `personal_agent`; and the worker policy arrives as an
  `--append-system-prompt-file`. Permissions are bypassed
  (`--dangerously-skip-permissions`) and `AskUserQuestion` is disallowed: no
  terminal can answer it.
- The CLI keeps the session as
  `<QODERCN_CONFIG_DIR or ~/.qoder-cn>/projects/<working directory>/<id>.jsonl`
  (`QODER_CONFIG_DIR` / `~/.qoder` for Global), which is what a round resumes
  and what a handover to another runtime reads (Claude Code's JSONL format).
- `--resume` searches only the current working directory's project, so a task
  that follows one on Qoder cannot continue the parent's session: it starts
  from the summary in its brief, as an Antigravity one does.
- New task inputs reach a running Qoder worker when it calls `task_check`, or
  on its next turn; the CLI gets no task-input hook.

## Configuration

| Variable | Meaning |
|---|---|
| `QODER_BIN` | CLI executable; default `qoderclicn` for CN, `qodercli` for Global |
| `QODERCLI_PATH` | Alternative to `QODER_BIN`; `QODER_BIN` wins |
| `QODER_SDK_PATH` | SDK package directory or `node_modules` root; unset uses the default import |
| `QODERCN_CONFIG_DIR` / `QODER_CONFIG_DIR` | CLI config home whose login is reused; only the selected site's variable is read |
| `QODERCN_PERSONAL_ACCESS_TOKEN` / `QODER_PERSONAL_ACCESS_TOKEN` | Personal access token (secret) |
| `OV_SUPERAGENT_QODER_SITE` | `cn` (default) or `global` |
| `OV_SUPERAGENT_QODER_MODEL` | Initial model id; `/model` changes it at runtime |

In `config.json`, an instance selects the runtime with `"model": "qoder"`;
`primaryRuntime` and `fallbackRuntime` also accept `qoder`. `/runtime` offers
Qoder only when both the SDK resolves and the CLI executable is found. A signed-in
CLI is not probed for availability: the runtime starts and reports its own
authentication error.

## Troubleshooting

| Symptom | Check |
|---|---|
| Qoder is not offered | The SDK resolves (`QODER_SDK_PATH` or default import) and the CLI is on `PATH` or named by `QODER_BIN` |
| `Qoder Agent SDK is not available` | Install the package or point `QODER_SDK_PATH` at it |
| Version probe warning in logs | `qoderclicn --version` works for the daemon user; the probe failing does not block startup, but an old version is refused |
| Authentication failure | Sign in with the CLI once, or set the personal access token; confirm `QODERCN_CONFIG_DIR` points at that login |
| `ov_plugin_loaded` in activity | The Qoder release no longer honors empty `settingSources`/`plugins`/`skills`; treat it as an isolation regression |
| Model list is empty | The session has not received its model catalogue yet; it arrives with the session init/update |

Logs: `ov-superagent logs <instance>`; the adapter logs `qoder_version_probe_failed`,
`qoder_cli_stderr`, `ov_plugin_loaded` and turn settlement errors.

## Tests

Unit tests drive the adapter against a fake SDK, and the worker (a fake CLI):

```bash
node --test packages/daemon/test/qoder.test.mjs
node --test packages/daemon/test/worker-executor.test.mjs
node --test packages/daemon/test/runtime-availability.test.mjs
```

For a real check, start the daemon with the SDK and CLI configured and send one
line in a direct chat; `/status` shows `Runtime qoder`, the resolved model and
the session. The workspace should contain whatever the turn was asked to write.
