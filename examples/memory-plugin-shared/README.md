# Memory Plugin Shared Tooling

This directory holds the memory-plugin installer, the sync script, release tooling tests and the shared test suites. The shared library itself is [`examples/agent-hook-plugin/lib`](../agent-hook-plugin/lib). For contributor guidance, see the [Agent plugin development and maintenance standard](../../docs/en/agent-integrations/18-plugin-development.md) ([中文](../../docs/zh/agent-integrations/18-plugin-development.md)).

## Contents

- `install.sh`: the installer for every harness on macOS and Linux, a launcher for `installer/`: it makes sure Node.js 18 or later is available (offering to install it, see [Missing Dependencies](../../docs/en/agents/overview.md#missing-dependencies)), then runs the engine beside it, or downloads `installer.zip` when there is none (piped from curl). Its header comment lists the hosts it contacts and the files it writes; `--help` lists every option and environment variable.
- `bootstrap.sh`: served at `https://openviking.ai/install` and `https://openviking.net/install`; downloads `install.sh` and runs it with the arguments it was given.
- `install.ps1`: the Windows entry (Beta), served at `https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1` and the same path on `docs.openviking.net`. It makes sure Node.js 22 or later is available (offering to install it), downloads `installer.zip` and runs `installer/install.mjs` with the arguments it was given. Its header lists what it does and the environment variables it reads.
- `bootstrap.ps1`: the PowerShell twin of `bootstrap.sh`, served at `https://openviking.ai/install.ps1` and `https://openviking.net/install.ps1`; downloads `install.ps1` and runs it in the same session with the arguments it was given.
- `installer/`: the Node.js installer engine both launchers run, published as `installer.zip`. `lib/install/` holds more of its JavaScript (the JSONC editor, the hooks/MCP config merge, the Kimi Code plugin assembly, skill ownership), which never run from a hook. Run it from a checkout on Windows with `node examples\memory-plugin-shared\installer\install.mjs`.
- `sync.mjs`: copies the modules of `examples/agent-hook-plugin/lib` each in-process plugin imports into that plugin's generated `shared/` copy. Run `node examples/memory-plugin-shared/sync.mjs` once in a fresh checkout before running those plugins' tests.
- `import-history.mjs`: replays recent Claude Code or Codex sessions from this machine into OpenViking; `--help` lists the options.
- `host-table.mjs`: prints the host table of the capability reference from the host modules (`node host-table.mjs --lang en|zh`).
- Tests: `flow.test.mjs` (the flow), `hosts.test.mjs` (every host module), `hook-entry.test.mjs`, the library's unit tests, the installer tests (`install-*.test.mjs`), and `release-marketplace.test.mjs` for the release scripts under `.github/scripts/`. `testing/support.mjs` holds their helpers.

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.

# Without prompts:
curl -fsSL https://openviking.ai/install | bash -s -- --yes --harness claude,codex --url <server-url> --api-key <api-key>

# Uninstall (without --yes and --harness it asks which ones):
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness claude,codex
```

On Windows, in PowerShell:

```powershell
irm https://openviking.ai/install.ps1 | iex

# Without prompts:
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --harness claude,codex --url <server-url> --api-key <api-key>

# Uninstall (without --yes and --harness it asks which ones):
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness claude,codex

# From cmd, keeping the installer's exit code:
powershell -NoProfile -Command "irm https://openviking.ai/install.ps1 | iex; exit $LASTEXITCODE"
# The same from PowerShell, a CI step or bash (single quotes keep $LASTEXITCODE for the inner PowerShell):
powershell -NoProfile -Command 'irm https://openviking.ai/install.ps1 | iex; exit $LASTEXITCODE'
```
