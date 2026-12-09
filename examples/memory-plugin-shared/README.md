# Memory Plugin Shared Tooling

This directory holds the memory-plugin installer, the sync script, release tooling tests and the shared test suites. The shared library itself is [`examples/agent-hook-plugin/lib`](../agent-hook-plugin/lib). For contributor guidance, see the [Agent plugin development and maintenance standard](../../docs/en/agent-integrations/18-plugin-development.md) ([中文](../../docs/zh/agent-integrations/18-plugin-development.md)).

## Contents

- `install.sh`: the installer for every harness on macOS and Linux, a launcher for `installer/`: it finds Node.js and runs the engine beside it, or downloads `installer.zip` when there is none (piped from curl). Its header comment lists the hosts it contacts and the files it writes; `--help` lists every option and environment variable.
- `bootstrap.sh`: served at `https://openviking.ai/install` and `https://openviking.net/install`; downloads `install.sh` and runs it with the arguments it was given.
- `install.ps1`: the Windows entry (Beta), served at `https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1` and the same path on `docs.openviking.net`. It makes sure Node.js 22 or later is available (offering to install it), downloads `installer.zip` and runs `installer/install.mjs` with the arguments it was given. Its header lists what it does and the environment variables it reads.
- `installer/`: the Node.js installer engine both launchers run, published as `installer.zip`. `lib/install/` holds more of its JavaScript (the JSONC editor, the hooks/MCP config merge, the Kimi Code plugin assembly, skill ownership), which never run from a hook. Run it from a checkout on Windows with `node examples\memory-plugin-shared\installer\install.mjs`.
- `sync.mjs`: copies the modules of `examples/agent-hook-plugin/lib` each in-process plugin imports into that plugin's generated `shared/` copy. Run `node examples/memory-plugin-shared/sync.mjs` once in a fresh checkout before running those plugins' tests.
- `import-history.mjs`: replays recent Claude Code or Codex sessions from this machine into OpenViking; `--help` lists the options.
- `host-table.mjs`: prints the host table of the capability reference from the host modules (`node host-table.mjs --lang en|zh`).
- Tests: `flow.test.mjs` (the flow), `hosts.test.mjs` (every host module), `hook-entry.test.mjs`, the library's unit tests, the installer tests (`install-*.test.mjs`), and `release-marketplace.test.mjs` for the release scripts under `.github/scripts/`. `testing/support.mjs` holds their helpers.

## URI content usage tracking

`recallTrackUsage` defaults to `false`. To enable it for shared hook hosts, OpenCode, DSH or pi, set it in `ovcli.conf`:

```json
{"plugin":{"recallTrackUsage":true}}
```

`OPENVIKING_RECALL_TRACK_USAGE=true` enables the same option; an explicit `false` overrides the file setting. OpenClaw uses `recallTrackUsage` in its plugin configuration, Hermes uses `recall_track_usage` (also accepts the camel-case name), and Magpie accepts its native Options or `plugin.magpie` setting.

Despite the historical `recall` prefix, this switch covers every OpenViking model-delivery channel: recalled content, profile and directory/skill summaries, retained archive content, experience hints, and successful tool results containing URI content. URI-only pointers, empty or withheld results, unrelated URI references inside documents, and content removed by the final output budget are excluded. Attribution stays with the retained source fragment; a digest reports only its cited sources.

Plugins use the existing `POST /api/v1/content/batch_set_tags` endpoint with `tags: ["use_count+=1"]`, `mode: "append"` and `recursive: false`, at most 50 URIs per request. The endpoint retains its normal write-permission requirement and non-atomic tag arithmetic. Read-only resources appear in `failed`; successful items with `tags_updated: false` are classified as skipped. Shared hooks, Hermes and OpenClaw expose these outcomes through their usage logs; Magpie currently has no separate usage-report log. Metadata updates retain content and vectors, and no index is created for unindexed targets.

Session archive roots and their abstract/overview sidecars share tags stored in the archive's existing `.meta.json`; counting does not create a vector index. Other unindexed targets retain their existing skipped behavior.

Reporting is best effort, uses a one-second HTTP timeout, and never blocks a successful model/tool result on a telemetry failure. A URI is attempted once per known user turn; failed or uncertain requests are not retried. Hosts whose tools expose no user-turn identity use the tool-call identity, so separate calls can contribute separate counts. Historical prompt replay does not trigger a second report; OpenCode retains deduplication for the history still present in its context. Counts describe plugin delivery, not whether the model adopted or cited the information.

Run the real TraeX end-to-end example from the repository root:

```bash
PYTHONPATH=. .venv/bin/python scripts/check-uri-usage-e2e.py
```

It requires a logged-in `traex` (or `traecli`), Node.js, and the repository's Python dependencies. It starts this checkout's real OpenViking HTTP/MCP server with isolated data, temporarily configures the actual Codex-format prompt Hook and MCP proxy, and runs the real Agent three times. Each run reads a resource and archive twice; markers that are absent from the prompt must appear in the Agent's answer. The check asserts `use_count` is `0` by default, `1` after enabling tracking, and `2` on the next Agent invocation. OpenViking embedding/summary models use deterministic fixtures, so this checks delivery and counting rather than retrieval quality.

The printed artifact directory holds `evidence.json`, real Agent `*.events.jsonl`, plugin logs, and HTTP `requests.jsonl`. The temporary service stops on completion; no personal CLI or OpenViking configuration is changed. This automation uses `--dangerously-bypass-hook-trust` to run the reviewed temporary Hook.

Inspect a stored count with `ov attrs '<uri>'`. Automatic index refreshes preserve `use_count`; an explicit `set-tags --mode replace` or `--mode clear` may reset it. Turning the switch off prevents new reports and retains existing counts.

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.

# Without prompts:
curl -fsSL https://openviking.ai/install | bash -s -- --yes --harness claude,codex --url <server-url> --api-key <api-key>
```

On Windows, in PowerShell:

```powershell
irm https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1 | iex

# Without prompts:
& ([scriptblock]::Create((irm https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1))) --yes --harness claude,codex --url <server-url> --api-key <api-key>

# From cmd, keeping the installer's exit code:
powershell -NoProfile -Command "irm https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1 | iex; exit $LASTEXITCODE"
# The same from PowerShell, a CI step or bash (single quotes keep $LASTEXITCODE for the inner PowerShell):
powershell -NoProfile -Command 'irm https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1 | iex; exit $LASTEXITCODE'
```
