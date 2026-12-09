# Developing the Hermes integration

The provider translates Hermes callbacks into the shared flow:

| Hermes callback | Shared stage |
| --- | --- |
| `initialize` | background `start` |
| `on_turn_start` | remember sender in a ContextVar |
| `prefetch` | synchronous `prompt` |
| `sync_turn` | synchronous `turnEnd`, or usage-only `toolResult` for skill-only turns, already on Hermes's ordered worker |
| `on_pre_compress` | `compactSoon` |
| `on_session_end` | `end` |
| compression switch | new `start` with `resumed: compact` |
| reset/branch/resume switch | old `end`, new `start` |

`_flow.py` resolves Hermes's Node executable without installing, constructs a fixed environment, and invokes the bridge's `run.mjs <event>` from `node_modules/@openviking/hermes-plugin` with a JSON payload on stdin. The process returns context on stdout and is killed/reaped on timeout. `node/host.mjs` declares counterpart peers, no transcript, first-prompt profile injection, explicit session-history arguments, and no detached writes. `node/decode.mjs` carries canonical OpenAI messages into the shared capture formatter, preserving tool calls/results and stable transcript prefix hashes.

With usage tracking enabled, the host pairs `assistant.tool_calls` with `tool.tool_call_id` in the completed turn and reports delivered `mcp__openviking__*` content through the shared usage helper. This uses the same session, turn ID, peer and state as automatic recall, so repeated tools and recall overlap count once. Capture-disabled and non-primary turns still report delivery; skill-only turns use an internal `usage` event mapped to `toolResult`, which sends no capture messages or commits. Tracking requires Hermes to supply the canonical messages to `sync_turn`; the provider does not intercept HTTP MCP traffic or install a Hermes core hook.

`__init__.py` retains profile and connection resolution, Quick Local startup, legacy pending-marker recovery and native memory mirroring. `get_tool_schemas()` is an empty implementation required by Hermes's abstract provider interface. Tools are discovered over HTTP MCP through the profile's configuration. Runtime never writes that configuration.

`quick_local.py`, `local_server.py`, `local_packages.py` and `cli.py` remain byte-identical through this migration. Their lifecycle tests stay intact.

## Node bridge

`node/` is the source of the npm package `@openviking/hermes-plugin`: `run.mjs`, `host.mjs`, `decode.mjs` and the closure of `examples/agent-hook-plugin/lib` they import, copied into `node/shared/` by `examples/memory-plugin-shared/sync.mjs` at pack time and never committed. Hermes installs the plugin directory from git, so the bridge reaches users through `package.json`, which pins the package at the plugin's own version. One commit bumps `plugin.yaml`, `pyproject.toml`, that pin and `node/package.json` together; `.github/scripts/check-plugin-version-bumps.sh` fails when they differ, and `plugin-npm-release.yml` publishes the new version after merge.

Local development and CI use this checkout's bridge instead of the registry. From the repository root:

```bash
node examples/memory-plugin-shared/sync.mjs
(cd examples/hermes-plugin && npm install --no-save ./node)
node --test examples/hermes-plugin/node/*.test.mjs
```

`npm install --no-save` links `node_modules/@openviking/hermes-plugin` to `node/` and writes neither `package.json` nor a lock file. Rerun the sync after changing the library. The process entry lives in `flow/entry.mjs`; its `child_process` imports do not enter the in-process flow used by other hosts.

## Python and host validation

Use a real Hermes checkout and an interpreter with its test dependencies. Native mirror tests require the committed-entry `previous_content` contract from Hermes PRs #118903/#120003. From this repository:

```bash
PYTHONPATH=/path/to/hermes-agent /path/to/hermes-test-python -m pytest \
  examples/hermes-plugin/tests --confcutdir=examples/hermes-plugin/tests -q
```

The external-provider fixture installs into temporary profile directories and uses Hermes discovery. Tests cover bounded subprocesses, profile/environment isolation, callback translation, marker recovery, setup and MCP placeholders, native mirroring, and local-server lifecycle. Node fixtures cover peer attribution, unchanged session IDs, non-primary write exclusions, structured OpenAI tools and cursor behavior.

The repository's `scripts/check-hermes-plugin-install.py` checks actual installation from git, including `package.json`; it does not install the bridge. `scripts/check-hermes-quick-local.py` copies the plugin with the linked bridge and exercises setup, server lifecycle, capture and host MCP calls in isolated profiles. Unit fixtures do not substitute for these checks or a real model-backed conversation.

## Host facts verified during convergence

The installed Hermes runtime wraps prefetch results in `<memory-context>`. Its delegate toolset resolver preserves configured MCP toolsets by default even when a child asks for a narrower terminal toolset. The public `tools.mcp_tool_loop.reconnect_mcp_server(name)` exists, and re-reads remote configuration when rebuilding an existing or parked connection. It returns false for a server that has never connected; `/reload-mcp` remains the documented recovery action. Python package metadata does not declare a Node dependency, so pip-only installations cannot assume one is available.

A real OpenViking MCP application with trusted authentication accepts a root key plus account/user identity headers and lists `search`; a missing key or missing trusted identity is rejected. Complete conversational and Quick Local acceptance results belong in the rollout handoff, with unavailable external prerequisites stated explicitly.
