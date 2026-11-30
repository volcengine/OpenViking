# OMP runtime

OMP (`oh-my-pi`) runs as a first-class runtime alongside Pi. The daemon still owns prompts, turns, delivery, task accounting and session recovery. A bundled launcher translates OMP's CLI and stream dialect to the Pi contract used by the daemon, and an OMP extension registers the daemon's Core tools directly.

## Requirements

- OMP **19.1.1** on `PATH`. This integration checks the exact version at startup.
- POSIX shell and Python 3 on macOS, Linux or WSL2. The launcher uses `flock`; native Windows is not supported by this adapter.
- An authenticated OMP provider. Run `omp` and `/login`, or configure the provider in `~/.omp/agent/models.json`.

OMP's configuration and sessions default to `~/.omp/agent`. `PI_CODING_AGENT_DIR` overrides that directory, matching OMP's own environment variable.

`ov-superagent setup` detects the bundled launcher and offers OMP when its version and model catalogue are usable. Model discovery runs `omp models --json`; it does not call a model.

## Selecting OMP

Use `/runtime omp` in a direct chat, set `OV_SUPERAGENT_PRIMARY_RUNTIME=omp`, or choose OMP in setup. For worker tasks, use `/workers runtime omp`. OMP has independent model and effort settings (`omp_model`, `omp_effort`), so changing OMP does not overwrite Pi's selection.

Environment overrides:

| Variable | Meaning |
|---|---|
| `OMP_BIN` | Absolute path or command name of a compatible launcher. The default is the bundled `packages/daemon/scripts/omp-launch`. |
| `OMP_BINARY` | The real OMP executable invoked by the bundled shim. Default: `omp`. |
| `OV_SUPERAGENT_OMP_MODEL` | Initial OMP model, for example `stepfun/step-5-preview`. |
| `OV_SUPERAGENT_OMP_EFFORT` | Initial OMP effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |

An explicit `OMP_BIN` is authoritative. It must accept the Pi-compatible launcher interface, including `--version`, `models --json`, `--mode rpc`, `--mode json`, `--extension`, `--session-dir`, `--thinking`, `-ne` and `-r <session-path>`.

## Sessions and workers

OMP reports its own session id in its first session frame. The worker records that id instead of the daemon task uuid, and later rounds resolve the matching file under `<dataDir>/workers/<task-id>/`. A follow-up task starts from a copy of the parent OMP session and resumes it with `-r <path>`; a missing or larger-than-4-MiB parent starts without that history. A reported missing session moves the task to a fresh session rather than failing it.

OMP transcripts use the Pi JSONL reader. Handover therefore includes the worker's inputs, replies and tool-call summaries when a task changes runtime.

Worker shell commands receive a 300-second default timeout and a 3600-second maximum, enforced by the OMP extension and stated in worker policy. A workers router retains its shorter scheduler cap.

## Version compatibility

The adapter is verified against OMP 19.1.1. Upgrading OMP is a reviewed change: re-probe CLI flags, RPC negotiation (`ready`, `negotiate_protocol` v2, `set_host_tools`, `open_session`), tool registration, session frames, `prompt_result`, and `session_settled` before changing `OMP_VERSION` in `packages/daemon/src/omp.mjs`.

## Verification

From `packages/daemon`, with the release Node:

```sh
node --test test/omp.test.mjs test/omp-bridge.test.mjs \
  test/settings-models.test.mjs test/worker-executor.test.mjs \
  test/worker-handover.test.mjs test/pi.test.mjs
```

The CLI detection cases run with:

```sh
cd packages/cli
node --test test/omp-runtime.test.mjs test/detect.test.mjs
```
