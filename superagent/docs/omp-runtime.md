# OMP runtime

OMP (`@oh-my-pi/pi-coding-agent`) runs as a first-class runtime alongside Pi. The daemon still owns prompts, turns, delivery, task accounting and session recovery. A bundled launcher translates OMP's CLI and stream dialect to the Pi contract used by the daemon, and an OMP extension registers the daemon's Core tools directly. OMP is verified with `stepfun/step-5`; other providers and models use the same runtime contract but need their own authentication.

## Requirements

- **Bun** on `PATH`, then OMP **19.1.1** on `PATH`. Install Bun with `curl -fsSL https://bun.com/install | bash` (or `npm install -g bun`), then install OMP with `npm install -g @oh-my-pi/pi-coding-agent@19.1.1`. The `omp` executable has a `#!/usr/bin/env bun` shebang; without Bun it fails with `No such file or directory`. This integration checks the exact OMP version at startup.
- POSIX shell and Python 3 on macOS, Linux or WSL2. The launcher uses `flock`; native Windows is not supported by this adapter.
- An authenticated OMP provider. Run `omp` and `/login`, or configure the provider in `~/.omp/agent/models.yml`.

OMP's configuration and sessions default to `~/.omp/agent`. `PI_CODING_AGENT_DIR` overrides that directory, matching OMP's own environment variable.

`ov-superagent setup` detects the bundled launcher and offers OMP when its version and model catalogue are usable. Model discovery runs `omp models --json --no-extensions`; it does not call a model or evaluate ambient extensions. Other, explicitly approved extensions remain available to interactive OMP sessions through the launcher's filtered extension list.

## Selecting OMP

Use `/runtime omp` in a direct chat, set `OV_SUPERAGENT_PRIMARY_RUNTIME=omp`, or choose OMP in setup. Worker defaults can be changed from the Runtime settings card's worker row. OMP has independent model and effort settings (`omp_model`, `omp_effort`), so changing OMP does not overwrite Pi's selection.

Environment overrides:

| Variable | Meaning |
|---|---|
| `OMP_BIN` | Absolute path or command name of a compatible launcher. The default is the bundled `packages/daemon/scripts/omp-launch`. |
| `OMP_BINARY` | The real OMP executable invoked by the bundled shim. Default: `omp`. |
| `OV_SUPERAGENT_OMP_MODEL` | Initial OMP model, for example `stepfun/step-5`. |
| `OV_SUPERAGENT_OMP_EFFORT` | Initial OMP effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |

An explicit `OMP_BIN` is authoritative. It must accept the Pi-compatible launcher interface, including `--version`, `models --json`, `--mode rpc`, `--mode json`, `--extension`, `--session-dir`, `--thinking`, `-ne` and `-r <session-path>`.

## Sessions and workers

RPC mode reports its own session id and file path in the `get_state` response; JSON mode reports the id in its session frame. The worker records that id instead of the daemon task uuid, and later rounds resolve the matching file under `<dataDir>/workers/<task-id>/`. A follow-up task starts from a copy of the parent OMP session and resumes it with `-r <path>`; a missing or larger-than-4-MiB parent starts without that history. A reported missing session moves the task to a fresh session rather than failing it.

The bundled shim tracks successful OMP checkpoints in a per-daemon registry at `~/.ov-superagent/omp-session-map` (override with `OMP_SESSION_REGISTRY_DIR`), created with mode `0700`; each record is written with mode `0600` under a lock covering its read-modify-write. Shared `pi-sessions` are never scanned for implicit resume. A runtime-reported session path that does not exist yet is retried on a later frame, never replaced with an older file from the directory. Failed or interrupted turns clear the registry, so a retry passes `--fresh-session` and starts a new session without `-r`. Native checkpoints and existing fork copies larger than 4 MiB, empty, missing their session header, or containing truncated/invalid JSONL records follow the same fresh-start path. A structurally corrupt checkpoint is recorded as `corrupt` for the round and is never passed to `-r`. The size and structural checks apply to both automatic shim resume and explicit worker resume.

Protocol-v2 chunks must carry a nonempty string `chunkId`, integer `index` and `count` with `0 <= index < count`, and string base64 `data`. Optional `byteLength` must be a nonnegative integer and match the reassembled payload. Invalid, conflicting, duplicate, incomplete or oversized sequences are dropped without emitting a partial frame; later valid frames continue to flow. Worker stdout has a cumulative 20,000,000-byte parsing budget. Output beyond it is drained but not parsed, and the turn fails with an explicit output-limit error instead of returning an earlier answer as success.

A completed `prompt_result` settles the turn immediately only when `sessionSettled` is true or omitted for an older OMP. When it is false, the shim holds the result until `session_settled`, so background tasks, subagents, queued input and peer messages can still write into the active turn. A local prompt answered with `agentInvoked:false` settles without a `prompt_result`.

The shim waits up to 10 seconds for OMP's RPC protocol negotiation. A slower or unresponsive startup falls back to protocol v1; prompt forwarding is never blocked by negotiation. Its diagnostic log is created and appended with mode `0600`, and excludes command arguments, prompts and upstream error bodies.

OMP transcripts use the Pi JSONL reader. Handover therefore includes the worker's inputs, replies and tool-call summaries when a task changes runtime.

Worker shell commands receive a 300-second default timeout and a 3600-second maximum, enforced by the OMP extension and stated in worker policy. A workers router retains its shorter scheduler cap.

## Extension isolation

OMP workers pass `-ne` and a path-only discovery probe before extension loading. The probe uses OMP 19.1.1's settings, path-discovery and package-root APIs without importing or evaluating extensions. It preserves configured extensions, ambient user/project extensions and installed plugins while filtering OpenViking-owned extension/plugin names from the OMP tree. The daemon's own bridge and Pi compatibility extension remain explicit `--extension` arguments. Discovery failures stop the launch rather than silently running with every owner extension disabled. Discovery results are cached for the two most recently used workspace/environment keys, with concurrent callers sharing one probe.

Core tool schemas are registered with OMP's native validators. Unsupported `anyOf`, `oneOf`, `allOf` and `$ref` constructs fail tool registration instead of being widened to an unconstrained schema; a partial tool surface prevents bridge readiness. Schema-valued `additionalProperties` retain their value validation for both propertyless records and mixed objects.

## Version compatibility

The adapter is verified against OMP 19.1.1. Upgrading OMP is a reviewed change: re-probe CLI flags, RPC negotiation (`ready`, `negotiate_protocol` v2, `set_host_tools`, `open_session`), tool registration, session frames, `prompt_result`, and `session_settled` before changing `OMP_VERSION` in `packages/daemon/src/omp.mjs`.

## Verification

From `packages/daemon`, with the release Node:

```sh
node --test test/omp.test.mjs test/omp-bridge.test.mjs \
  test/omp-shim-session.test.mjs test/omp-isolation.test.mjs \
  test/runtime-availability.test.mjs test/settings-models.test.mjs \
  test/worker-executor.test.mjs test/worker-handover.test.mjs test/pi.test.mjs
```

`omp-isolation.test.mjs` exercises the installed OMP 19.1.1 and Bun with isolated temporary configuration. It sends no prompts and calls no model APIs; it skips only when that runtime is not installed. Availability probes run asynchronously: the daemon refreshes them in the background, commands read the last completed result, and shutdown cancels an unfinished probe. Successful probes are cached for 30 seconds and failed probes retry after one second.

The CLI detection cases run with:

```sh
cd packages/cli
node --test test/omp-runtime.test.mjs test/detect.test.mjs
```
