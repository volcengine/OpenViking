# GitHub Copilot

Give GitHub Copilot in VS Code, and the Copilot app or Copilot CLI that share its harness, long-term memory across sessions. After installation Copilot receives the user profile at session start, recalls relevant memories before each prompt, writes new turns back to OpenViking as they finish, and commits the session when it ends. OpenViking's MCP tools are also available for explicit search and reading.

> VS Code has two hook surfaces: the current Copilot harness uses the camelCase events described here, and the deprecated Local harness uses a different PascalCase contract. This integration targets the Copilot harness only. Do not install both.

## Install

Prerequisites: Node.js 18+, and Copilot in one of these forms:

- VS Code can select the Copilot harness (the session's Session Target offers Copilot).
- Copilot CLI is installed (`copilot` on `PATH`), or `~/.copilot` already exists.

Run the installer and select **GitHub Copilot** when it asks which agents to set up:

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

Or name it directly:

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --harness copilot
```

For a managed connection select **OpenViking Managed Service** and then the provider; for a local server select **Self-hosted / local** (`http://127.0.0.1:1933`); for a remote self-hosted server select **Custom URL**. If a connection is already saved, that option is named **Custom URL / keep current**.

Restart Copilot or start a new Agent session afterwards. The installer detects `copilot`, `~/.copilot`, or the VS Code Copilot extension.

## What gets installed

The installer assembles the runtime under `~/.openviking/agent-integrations/copilot/` and writes:

- `~/.copilot/hooks/openviking-copilot.json`: lifecycle hooks.
- `~/.copilot/mcp-config.json`: a stdio MCP server named `openviking`.
- `~/.copilot/skills/`: the `openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`, and `ov-memory-doctor` skills.

`COPILOT_HOME` moves all three. The MCP file is the native user configuration that VS Code's current Copilot harness reads, so the CLI, the app, and VS Code share one entry.

## Verify

1. Start a new Copilot **Agent** session in VS Code (Ask mode does not call tools on its own).
2. Open MCP Servers in Agent Customizations and confirm that `openviking` is running and its tools are listed.
3. Enter: `Call the openviking health tool, then list viking://~/ and paste the result verbatim`. The tools returning `OpenViking is healthy` and directories such as `memories`, `resources`, and `skills` means the connection works.
4. Tell it a test preference and end the session normally. After memory extraction finishes, start a new session in the same workspace and ask about it.

Diagnostics:

```bash
node ~/.openviking/agent-integrations/copilot/scripts/ov-memory-doctor.mjs copilot
```

## How it works

- **sessionStart** injects the user profile, preference directories, and skill catalog, and replays anything the offline queue is holding.
- **userPromptSubmitted** recalls relevant memories and puts them in `additionalContext` as an `<openviking-context>` block, which the host appends to the prompt.
- **preToolUse** denies `view`, `create`, and `edit` calls that treat a `viking://` URI as a local path and points the model at the OpenViking MCP tools. `bash` and `powershell` commands are not blocked, so `ov` commands and literal URIs still work.
- **agentStop** reads new turns incrementally from `transcriptPath` and writes them to the OpenViking session; every 8 text-bearing messages (`commitTurnThreshold`) it commits.
- **preCompact** and **sessionEnd** catch up the tail and commit everything not yet committed.
- Sessions are stored in OpenViking as `cp-<session id>`. Hooks and MCP read the same `~/.openviking/ovcli.conf` credentials, with settings under `plugin.copilot`.

## Behaviour that follows from the host

**When the last answer reaches disk.** At `agentStop`, the turn's last `assistant.message` is sometimes not on disk yet; `sessionEnd` can also run before the harness's final flush. The integration waits for the log to stop growing before the `sessionEnd` read (up to 600 ms), which usually catches the last answer. If the host flushes more slowly, that message is picked up on the next turn or the next resume. In the worst case the last assistant text before closing a session is lost.

**Per-turn recall has one channel.** `sessionStart` can inject context, but only once per session; `userPromptSubmitted`'s `additionalContext` is the channel that works for every turn. `postToolUse`'s `additionalContext` only follows a tool result, and this integration does not use it.

**No subagent capture.** The host emits `subagentStart` / `subagentStop`, but the shared dispatcher has no subagent stage, so subagent conversations are not captured separately.

**Conflict with the deprecated Local harness.** If `~/.copilot/hooks/openviking.json` exists (where the VS Code Local hooks install), the Copilot harness reads it too and runs a second set of hooks. The installer warns about it; remove the file once you have confirmed it is not needed.

## Upgrade and uninstall

Re-run the install command to upgrade. To uninstall:

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness copilot
```

Uninstall removes the hook file, the `openviking` entry in `mcp-config.json`, the installed skills, and the runtime directory. Other MCP servers, hooks, and user settings are preserved.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| `openviking` is missing from the tool list | Check that `~/.copilot/mcp-config.json` contains an enabled `openviking` entry; restart Copilot or start a new session. |
| No recall on a turn | Confirm that `~/.copilot/hooks/openviking-copilot.json` is loaded (Agent Customizations → Hooks) and that `OPENVIKING_AUTO_RECALL` is not set to 0. |
| Recall returns 401 | The key in `~/.openviking/ovcli.conf` is invalid, or a remote/container session did not inherit the environment variables. |
| `viking://` is still read as a file | The session may be running the deprecated Local harness; switch back to the Copilot harness, or install the matching `vscode` host. |
| Detailed diagnostics are needed | Set `OPENVIKING_DEBUG=1` in Copilot's environment and inspect `~/.openviking/logs/copilot-hooks.log`. |

## See also

- [Capability reference](./16-capability-reference.md)
- [Authentication](../guides/04-authentication.md)
- [Source: examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- [Verified contract and transcript shape](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/copilot/DESIGN.md)
- [Copilot hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference)
