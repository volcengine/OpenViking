---
description: "Give MiniMax Code (`mcode` / `@minimax-ai/code`) OpenViking context across projects and sessions. After installation, OpenViking Hooks inject relevant c…"
---

# MiniMax Code

Give MiniMax Code (`mcode` / `@minimax-ai/code`) OpenViking context across projects and sessions. After installation, OpenViking Hooks inject relevant context (memories, resources and skills) at session start and when you submit a prompt, then capture new conversation turns after the response. MCP is available for explicit memory search, reading, and management.

## Install

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

:::

The installer asks which harnesses to install and for your OpenViking credentials; re-running it is safe. Select **MiniMax Code**; it is preselected when `mcode` is on `PATH` or `~/.minimax` (or `$MINIMAX_DATA_DIR`) exists.

For a managed connection, select **OpenViking Managed Service**, then:

- **Volcengine:** enter your service API key. The installer supplies the URL.
- **BytePlus:** enter your API key. See [BytePlus setup](../operate/deployment/cloud-providers.md).

Select **Self-hosted / local** for a server on this machine (`http://127.0.0.1:1933`). For a remote self-hosted server, select **Custom URL** and enter its URL. If a connection is already saved, this option is named **Custom URL / keep current**.

Once installed, start a new MiniMax Code session and ask it to follow https://docs.openviking.ai/agents/en/onboarding.md. It checks the connection and walks you through the first use; see [One-click setup](onboarding.md).

Prerequisites: Node.js 18+ (22+ on Windows), and MiniMax Code CLI (`mcode`).

## What gets installed

MiniMax Code reads user Hooks from `$MINIMAX_DATA_DIR/hooks.json` (default `~/.minimax/hooks.json`, `%USERPROFILE%\.minimax\hooks.json` on Windows) and MCP servers from `$MINIMAX_DATA_DIR/mcp.json`. The installer merges the OpenViking entries into those files and sets `enabled: true` on the hooks file, because MiniMax Code runs user hooks only then. It records the previous value; if it was `false` and the file holds other hooks, the installer warns that they run again. The files themselves get:

- Lifecycle hooks and the URI guard.
- `mcpServers.openviking`: the OpenViking MCP server as a stdio proxy (tools such as `search`, `read`, `remember`, `add_skill`).
- `$MINIMAX_DATA_DIR/skills/`: the `openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`, and `ov-memory-doctor` skills. A skill you edited, or an existing unmanaged directory of the same name, is preserved on upgrade and uninstall.

The hooks and the MCP proxy run from the runtime under `~/.openviking/agent-integrations/mcode/`. On Windows MiniMax Code runs each hook command through `cmd.exe`.

Hooks and MCP read the same credentials from `~/.openviking/ovcli.conf`, and per-plugin settings live under `plugin.mcode` (see [Plugin Settings](../reference/config/client.md#plugin-settings)). Put every setting in that file: MiniMax Code starts hook processes with a fixed allowlist of environment variables, so `OPENVIKING_URL`, `OPENVIKING_API_KEY` and the other `OPENVIKING_*` variables set in the shell that launches it do not reach the hooks. Sessions are stored in OpenViking as `mc-<session id>`.

## Verify

1. Run `node ~/.openviking/agent-integrations/mcode/scripts/ov-memory-doctor.mjs` and check that the report has no ✗.
2. Start a new MiniMax Code session and confirm that the `openviking` MCP server is connected.
3. Tell MiniMax Code a test preference. After memory extraction completes, start a new session in the same workspace and ask about it.

## Host-specific behaviour

MiniMax Code registers `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`, and `SessionEnd`, plus a `PreToolUse` URI guard on `read|glob|grep|edit|write|bash`. Everything else works as on every shared-flow host; see the [Capability Reference](plugin-development.md#shared-baseline).

- **Capture reads the conversation file MiniMax Code hands its hooks** (`transcript_path`, a Claude Code compatible `*.compatible.jsonl` in `$TMPDIR/minimax-plugin-hooks/transcripts/`). When `Stop` fires it already holds the whole turn, final answer included, so each turn is captured at its own `Stop`: your prompt, the assistant's text, each tool call and each tool result. Thinking is not captured. The recall and profile the plugin injected, which MiniMax Code stores inside your prompt as a `<plugin-hook-context>` block, and the URI guard's notices in tool results are removed before capture; the rest of a tool's output is kept as it is. With programmatic tool calling on, MiniMax Code stores the notice for a `bash` command inside the tool's output, where it is captured with it.
- **Capture runs inside the hook, never in the background.** MiniMax Code deletes that file when `mcode exec` finishes, may delete it right after `/clear` or `/exit` (in testing it was sometimes deleted and sometimes kept), and rewrites it right after a compaction, so a capture that answered first would find it gone. A hook handler is killed after its timeout (10 seconds here) and `SessionEnd` handlers after 3 seconds, so each event's OpenViking requests share a budget under that: 7 seconds, 2 seconds for `SessionEnd`.
- **When a session is committed.** `/compact` commits what was captured (`PreCompact`), and `/clear` commits the session it ends (`SessionEnd`). MiniMax Code fires no `SessionEnd` on `/exit`, Ctrl+C or at the end of `mcode exec`; those turns are already captured, and the session is committed by the server's auto-commit policy (token threshold, idle time). The same policy covers the rare `/clear` whose hook is killed before its commit, which only happens after MiniMax Code killed an earlier hook mid-capture. `/clear` starts a new session id, so the next prompt opens a new OpenViking session. Under a slow server, a `SessionEnd` commit the hook gave up on can still reach the server; the queued retry then commits again at the next session start.
- **Compaction keeps no earlier turn** in that file, so everything up to `/compact` is sent before it. MiniMax Code fires `SessionStart` again before the next prompt, and the plugin answers it with the profile and the note that the full session is in OpenViking. An automatic compaction runs in the middle of a turn, after your prompt was submitted: it keeps that prompt in the file, the `SessionStart` context reaches the model as a separate message after it, and the prompt is captured once, at the turn's `Stop`. `mcode --continue` resumes the same file; turns already captured are not sent again.
- **Subagents are not captured on their own.** MiniMax Code gives subagent hooks no readable transcript; a subagent's result is captured with the parent's turn, as the result of its `task` call.
- **A hook process inherits a filtered environment**, so every `OPENVIKING_*` setting travels through a file rather than the process environment. For the same reason session start replays at most 2 offline-queue entries.
- The model passes the session to `session_history` itself: MiniMax Code's MCP calls do not say which session they come from.
- The URI guard denies `read`, `write`, `edit`, `grep` and `glob` on a `viking://` path and points the model at the OpenViking MCP tool by the name MiniMax Code shows it (`mcp__openviking__read`, …); a `bash` command that carries a `viking://` URI runs with a notice to the model. This holds with programmatic tool calling on (the default) and off (`--no-ptc`); with it on, these tools are called inside `run_code`, where a denied call fails with `PTC_TOOL_BLOCKED` and the reason reaches the model.
- The MiniMax Code marketplace intake does not accept Hook packages, so this integration installs through the local hooks and MCP files above.

## Upgrade and uninstall

Re-run the install command to upgrade. An upgrade that changes the hook commands makes a running MiniMax Code session fire `SessionStart` again at its next prompt, so the profile is injected once more there. To uninstall, run:

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness mcode
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness mcode
```

:::

Uninstall removes only the OpenViking hook entries, the `openviking` MCP server, the skills it installed, and the runtime files. Other hooks, MCP servers and keys in `hooks.json` and `mcp.json` stay. It sets `enabled` in `hooks.json` back to what it was before the install (removing it if it was absent), unless you have set it to `false` since. `hooks.json` itself is never deleted; an uninstall on a machine where OpenViking was never installed for MiniMax Code changes neither file.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| Hooks do not run | The user hooks file is missing `enabled: true`, or the entries are stale. Re-run the installer and start a new session. |
| MCP tools do not appear | Check `$MINIMAX_DATA_DIR/mcp.json` for the `openviking` server, then start a new session. |
| A turn is captured twice | An older installation left duplicate hook entries. Uninstall, then reinstall. |
| MCP does not connect | Check the URL/API key in `~/.openviking/ovcli.conf`, then start a new session. |
| Detailed diagnostics are needed | Set `"debug": true` under `plugin.mcode` in `~/.openviking/ovcli.conf` (an `OPENVIKING_DEBUG=1` in the environment does not reach the hooks), run a turn, and inspect `~/.openviking/logs/mcode-hooks.log`. |

## See also

- [Capability Reference](plugin-development.md)
- [Authentication](../operate/security/authentication.md)
- [Source: examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- [Host contract and transcript format](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/mcode/DESIGN.md): verified with MiniMax Code 0.8.9 on Linux
