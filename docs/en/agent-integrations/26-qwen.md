# Qwen Code

Give Qwen Code OpenViking context across projects and sessions. After installation, OpenViking Hooks inject relevant context (memories, resources and skills) at session start and before each request, then capture new conversation turns after the response. MCP is available for explicit memory search, reading, and management.

This integration is verified with Qwen Code 0.28.7 on Linux.

## Install

Prerequisites: macOS or Linux, Node.js 18+, and Qwen Code. The installer guides you through the OpenViking connection settings; select **Qwen Code** when it asks which agents to set up. It is preselected when `qwen` is on `PATH` or `~/.qwen` (or `$QWEN_HOME`) exists.

For a managed connection, select **OpenViking Managed Service**, then:

- **Volcengine:** enter your service API key. The installer supplies the URL.
- **BytePlus:** enter your API key. See [BytePlus setup](../guides/27-byteplus-setup.md).

Select **Self-hosted / local** for a server on this machine (`http://127.0.0.1:1933`). For a remote self-hosted server, select **Custom URL** and enter its URL. If a connection is already saved, this option is named **Custom URL / keep current**.

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

Once installed, start a new `qwen` session and ask it to follow https://docs.openviking.ai/agents/en/onboarding.md. It checks the connection and walks you through the first use; see [One-click setup](../getting-started/07-agent-onboarding.md).

## What gets installed

The installer writes one Qwen Code extension, `$QWEN_HOME/extensions/openviking-memory/` (default `~/.qwen`):

- `hooks/hooks.json`: the lifecycle hooks and the URI guard.
- `qwen-extension.json`: the OpenViking MCP server `openviking`, a stdio proxy (tools such as `search`, `read`, `remember`, `add_skill`). Qwen Code shows its tools to the model as `mcp__openviking__<tool>`, for example `mcp__openviking__search`. If `$QWEN_HOME/settings.json` already has an OpenViking MCP server, the installer keeps it and adds none.
- `skills/`: the `openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`, and `ov-memory-doctor` skills.

The hooks and the MCP proxy run from the runtime under `~/.openviking/agent-integrations/qwen/`. The installer leaves `settings.json` untouched and does not need the `qwen` binary. `qwen extensions list` shows the extension.

Hooks and MCP read the same credentials from `~/.openviking/ovcli.conf`. `OPENVIKING_URL` and `OPENVIKING_API_KEY` override that file, and per-plugin settings live under `plugin.qwen` (see [Plugin Settings](../configuration/02-client.md#plugin-settings)). Sessions are stored in OpenViking as `qw-<session id>`.

## Verify

1. Run `node ~/.openviking/agent-integrations/qwen/scripts/ov-memory-doctor.mjs` and confirm that it reports no ✗.
2. Start a new `qwen` session and confirm that the `mcp__openviking__*` tools are available (`/mcp`).
3. Tell Qwen Code a test preference and end the session with `/quit`. After memory extraction completes, start a new session in the same workspace and ask about it.

## Host-specific behaviour

Qwen Code registers `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`, and `SessionEnd`, plus a `PreToolUse` URI guard. Capture, commits, recall, the offline queue, and everything else shared are described in the [Capability Reference](./16-capability-reference.md).

- The session-start context becomes part of the system instruction. Recall is a separate part of the prompt message. Recall searches with, and capture records, the prompt as the user typed it: recalled memories are never captured back, and an `@file` prompt does not send the file's contents as the search query.
- `Stop` captures without committing. `PreCompact` (before `/compress` and before an automatic compression) captures and commits before the summary is requested. The new start context after the compression carries the profile and a note that points the model at `session_history` for what the summary replaced. `SessionEnd` captures and commits on `/quit` and `/clear`.
- A headless run (`qwen -p` or a positional prompt) never fires `SessionEnd`: its turns are captured at `Stop`, and the server's auto-commit policy commits them.
- On a resume (`qwen -c`, `--resume`) the session id stays the same, and the plugin sends the profile and the session-history note again, because the resumed process builds its system instruction anew. `/clear` starts a new session id.
- The URI guard denies `read_file`, `write_file`, `edit`, `glob`, `list_directory`, and `grep_search` on a `viking://` URI, with an example call to the matching `mcp__openviking__<tool>`. A `run_shell_command` that carries a `viking://` URI runs, and the model gets a notice. A `session_history` call that names no session is given the current one. If the guard's hook command fails, Qwen Code lets the tool run.
- Subagents get no recall and are not captured; their call and result are part of the parent's turn.

The verified host contract and transcript format are recorded in [`hosts/qwen/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/qwen/DESIGN.md).

## Upgrade and uninstall

Re-run the install command to upgrade. To uninstall, run:

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness qwen
```

Uninstall removes the `openviking-memory` extension directory and the runtime files. An extension directory of that name that the installer did not write is left in place.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| Hooks do not run | Start a new session. If you set `QWEN_HOME`, run the installer with the same value, so the extension lands where Qwen Code reads it. Check that hooks are not turned off in `settings.json`. |
| Nothing is captured | Qwen Code's chat recording is off, so there is no transcript to read. Turn it back on. |
| The installer refuses to write the extension | `$QWEN_HOME/extensions/openviking-memory` exists and was not written by the installer. Move it aside and re-run. |
| MCP does not connect | Check the URL/API key in `~/.openviking/ovcli.conf`, then start a new session. |
| Detailed diagnostics are needed | Start Qwen Code with `OPENVIKING_DEBUG=1` and inspect `~/.openviking/logs/qwen-hooks.log`. |

Windows is not supported: the installer is a bash script.

## See also

- [Capability Reference](./16-capability-reference.md)
- [Authentication](../guides/04-authentication.md)
- [Source: examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- [Qwen Code hooks](https://qwenlm.github.io/qwen-code-docs/en/users/features/hooks/)
