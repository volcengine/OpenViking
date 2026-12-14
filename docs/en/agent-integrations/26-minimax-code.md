# MiniMax Code

Give MiniMax Code (`mcode` / `@minimax-ai/code`) OpenViking context across projects and sessions. After installation, OpenViking Hooks inject relevant context (memories, resources and skills) at session start and when you submit a prompt, then capture new conversation turns after the response. MCP is available for explicit memory search, reading, and management.

## Install

Prerequisites: macOS or Linux, Node.js 18+, and MiniMax Code CLI (`mcode`). The installer guides you through the OpenViking connection settings; select **MiniMax Code** when it asks which agents to set up. It is preselected when `mcode` is on `PATH` or `~/.minimax` (or `$MINIMAX_DATA_DIR`) exists.

For a managed connection, select **OpenViking Managed Service**, then:

- **Volcengine:** enter your service API key. The installer supplies the URL.
- **BytePlus:** enter your API key. See [BytePlus setup](../guides/27-byteplus-setup.md).

Older installers use **Custom URL** for BytePlus.

Select **Self-hosted / local** for a server on this machine (`http://127.0.0.1:1933`). For a remote self-hosted server, select **Custom URL** and enter its URL. If a connection is already saved, this option is named **Custom URL / keep current**.

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

Start a new MiniMax Code session after installation.

Once installed, start a new MiniMax Code session and ask it to follow https://docs.openviking.ai/agents/en/onboarding.md. It checks the connection and walks you through the first use; see [One-click setup](../getting-started/07-agent-onboarding.md).

## What gets installed

MiniMax Code reads user Hooks from `$MINIMAX_DATA_DIR/hooks.json` (default `~/.minimax/hooks.json`) and MCP servers from `$MINIMAX_DATA_DIR/mcp.json`. The installer merges the OpenViking entries into those files and sets `enabled: true` on the hooks file:

- Lifecycle hooks and the URI guard.
- `mcpServers.openviking`: the OpenViking MCP server as a stdio proxy (tools such as `search`, `read`, `remember`, `add_skill`).
- `$MINIMAX_DATA_DIR/skills/`: the `openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`, and `ov-memory-doctor` skills. A skill you edited, or an existing unmanaged directory of the same name, is preserved on upgrade and uninstall.

The hooks and the MCP proxy run from the runtime under `~/.openviking/agent-integrations/mcode/`.

Hooks and MCP read the same credentials from `~/.openviking/ovcli.conf`. `OPENVIKING_URL` and `OPENVIKING_API_KEY` override that file, and per-plugin settings live under `plugin.mcode` (see [Plugin Settings](../configuration/02-client.md#plugin-settings)). Sessions are stored in OpenViking as `mc-<session id>`.

## Verify

1. Run `node ~/.openviking/agent-integrations/mcode/scripts/ov-memory-doctor.mjs` and check that the report has no ✗.
2. Start a new MiniMax Code session and confirm that the `openviking` MCP server is connected.
3. Tell MiniMax Code a test preference. After memory extraction completes, start a new session in the same workspace and ask about it.

## Host-specific behaviour

MiniMax Code registers `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`, `SessionEnd`, `SubagentStop`, and a `PreToolUse` URI guard on `read|glob|grep`. Everything else works as on every shared-flow host; see the [Capability Reference](./16-capability-reference.md#shared-baseline).

- **A hook handler is killed after 10 seconds**, and `SessionEnd` handlers share 3 seconds. The adapter keeps every request budget under that limit.
- **A hook process inherits a filtered environment**, so every `OPENVIKING_*` setting travels through a file rather than the process environment.
- Capture reads the Claude Code compatible projection at `transcript_path` (`*.compatible.jsonl`). When that file is missing, it falls back to the prompt and reply carried by the hook payloads.
- Session start replays at most 2 offline-queue entries so a full queue cannot spend the whole hook budget.
- Subagent stops are captured into their own OpenViking sessions.
- The MiniMax Code marketplace intake does not accept Hook packages, so this integration installs through the local hooks and MCP files above.

## Upgrade and uninstall

Re-run the install command to upgrade. To uninstall, run:

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness mcode
```

Uninstall removes only the OpenViking hooks, the `openviking` MCP server, the skills it installed, and the runtime files. Other configuration is preserved.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| Hooks do not run | The user hooks file is missing `enabled: true`, or the entries are stale. Re-run the installer and start a new session. |
| MCP tools do not appear | Check `$MINIMAX_DATA_DIR/mcp.json` for the `openviking` server, then start a new session. |
| A turn is captured twice | An older installation left duplicate hook entries. Uninstall, then reinstall. |
| MCP does not connect | Check the URL/API key in `~/.openviking/ovcli.conf`, then start a new session. |
| Detailed diagnostics are needed | Start MiniMax Code with `OPENVIKING_DEBUG=1` and inspect `~/.openviking/logs/mcode-hooks.log`. |

## See also

- [Capability Reference](./16-capability-reference.md)
- [Authentication](../guides/04-authentication.md)
- [Source: examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
