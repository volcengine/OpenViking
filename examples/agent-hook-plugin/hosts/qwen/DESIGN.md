# Qwen Code host contract

Established facts for the Qwen Code host, and the design of the `qwen` adapter that implements them (`host.mjs` and `decode.mjs` beside this file).

**Verified against**: Qwen Code **0.28.7** (npm `@qwen-code/qwen-code`, `version: "0.28.7"` on every transcript record), Linux (Debian bookworm, Node 26), 2026-12-04.

**Method**: a throwaway probe extension (every hook appended its stdin, argv and environment to a JSONL file and answered with a marker; one skill; one stdio MCP server that logged its start and messages), run offline against a scripted OpenAI-compatible stub model that recorded every request, so what reached the model could be read back. The finished adapter was then installed with `install.sh --harness qwen` and run end to end against a recording mock OpenViking (run 6).

| Run | Command | Purpose |
| --- | --- | --- |
| 1 | `qwen extensions install <probe> --consent`, then `qwen --yolo '<prompt>'` (shell, `read_file` on a `viking://` URI, a local `read_file`, an MCP call) | payloads, output envelopes, transcript, MCP naming |
| 2 | `qwen --yolo -c '<prompt>'` (three times) | resume, transcript append, start context on resume |
| 3 | interactive TUI in a pty: two prompts, `/compress`, a prompt, `/clear`, a prompt, `/quit` | `PreCompact`, `SessionEnd`, `/clear` |
| 4 | a hand-written extension directory (no `extensions install`) with hooks, an MCP server and a skill | what the installer writes |
| 5 | `qwen --yolo '<prompt>'` with an `agent` tool call | subagent hooks and transcript |
| 6 | `install.sh --harness qwen` from the checkout, then runs 1–3 with the real adapter against a mock OpenViking | the adapter end to end |
| 7 | interactive TUI: two prompts, a `/compress` that succeeds, an `@file` prompt, `/quit` (probe extension, then the real adapter) | `SessionStart(compact)`, `submitted_prompt` |

Legend: **verified** = observed in a run above · *bundle-read* = read from the shipped bundle (`chunks/*.js`), not reproduced.

---

## 1. Versions and platforms

| Item | Value |
| --- | --- |
| Host | Qwen Code 0.28.7, binary `qwen` |
| Config root | `~/.qwen`, overridden by `QWEN_HOME` (*bundle-read*: `Storage.getGlobalQwenDir`) |
| Verified OS | Linux; macOS and Windows untested |
| Node runtime | Hook commands run through a shell and inherit the user's `PATH`; the installer writes the absolute `node` it ran with |

## 2. Installation

Qwen Code loads every directory under `$QWEN_HOME/extensions/` that holds a `qwen-extension.json` (**verified**, run 4): no `qwen extensions install`, no install metadata and no enablement entry are needed (enablement defaults to on). The installer therefore writes `$QWEN_HOME/extensions/openviking-memory/` whole, as it does Antigravity's plugin directory:

| File | Content |
| --- | --- |
| `qwen-extension.json` | `name`, `version`, and `mcpServers.openviking`: the absolute `node` and `servers/mcp-proxy.mjs` of the runtime under `~/.openviking/agent-integrations/qwen/` |
| `hooks/hooks.json` | the hooks of `hosts/qwen/hooks.json`, each command rendered with absolute, shell-quoted paths and an `OPENVIKING_INTEGRATION_ID` tag |
| `skills/` | the plugin's skills; Qwen Code lists them as the extension's (**verified**, run 4) |

Qwen substitutes `${CLAUDE_PLUGIN_ROOT}` in an extension's hook commands and `${extensionPath}` in its MCP server arguments, but not `${extensionPath}` in hook commands (*bundle-read*: `substituteHookVariables`). The rendered commands use neither.

A user who registered an OpenViking MCP server in `$QWEN_HOME/settings.json` keeps it as the only one: the installer then writes no `mcpServers` into the extension.

## 3. Events

| Qwen event | Stage | Status |
| --- | --- | --- |
| `SessionStart` | `start` | **verified**; `source` is `startup`, `resume` (`-c` / `--resume`), `clear` (after `/clear`, under a new `session_id`) or `compact` (after a compression that succeeded, run 7) |
| `UserPromptSubmit` | `prompt` | **verified** |
| `PreToolUse` | `toolCall` (through `scripts/uri-guard.mjs`) | **verified** |
| `Stop` | `turnEnd` | **verified**; the transcript holds the whole turn when it fires |
| `PreCompact` | `compactSoon` | **verified** on `/compress` (`trigger: "manual"`); Qwen fires it before it asks for the summary, also for automatic compression (*bundle-read*) |
| `SessionEnd` | `end` | **verified** on `/quit` (`reason: "prompt_input_exit"`) and `/clear` (`reason: "clear"`). **A headless `qwen -p` run never fires it**: there the server's auto-commit policy is what commits |

Not registered: `PostToolUse`, `PostCompact`, `SubagentStart` / `SubagentStop` and the rest of Qwen's 23 events have no stage. The slash command is `/compress`; `/compact` is an unknown command in 0.28.7.

## 4. Input

Every payload is one JSON object on stdin with `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `timestamp` and `permission_mode` (**verified**). `UserPromptSubmit` adds `prompt`, what the model gets (an `@file` prompt carries the file's contents after `--- Content from referenced files ---`), and `submitted_prompt`, what the user typed (**verified**, run 7); `read` takes `submitted_prompt` and falls back to `prompt`; `PreToolUse` adds `tool_name`, `tool_input`, `tool_use_id`; `Stop` adds `stop_hook_active` and `last_assistant_message`; `SessionStart` adds `source` and `model`; `SessionEnd` adds `reason`; `PreCompact` adds `trigger` and `custom_instructions`.

`transcript_path` is `$QWEN_HOME/projects/<cwd with every non-alphanumeric character replaced by ->/chats/<session_id>.jsonl`. It is `""` when chat recording is turned off; capture then has nothing to read.

## 5. Output

Qwen reads `hookSpecificOutput` (**verified**, every marker reached the model):

- `SessionStart` → `additionalContext` is appended to the system instruction inside `<qwen:session-start-context>` and rebuilt into every request.
- `UserPromptSubmit` → `additionalContext` is a separate part of the user message, `<qwen:user-prompt-submit-context>`.
- `PreToolUse` → `permissionDecision: "deny"` with `permissionDecisionReason` (the reason is the tool's error output to the model); `additionalContext` without a decision is appended to the tool's output; `updatedInput` replaces the call's arguments (**verified** for an MCP call, run 6).

An empty stdout means no opinion. Exit codes: 2 blocks (stderr to the model); any other failure is shown to the user and the call goes on, so a broken `PreToolUse` hook fails open (*bundle-read*).

## 6. Time limits

`timeout` is in seconds; the default for a command hook is 60 (*bundle-read*). Hooks that detach answer at once and their worker outlives the hook; captures sent by a detached `Stop` worker after a headless run exited arrived (**verified**, run 6).

## 7. Subagents

The `agent` tool's subagent writes its own transcript under `projects/<cwd>/subagents/<session_id>/`; the parent transcript holds only the tool call and its result (**verified**, run 5). `SubagentStart` / `SubagentStop` carry `agent_id` (**verified**); hook events fired from inside a subagent carry it as well, with the parent's `session_id` and `transcript_path` (*bundle-read*: `createBaseInput`), so `read` skips them. A second `Stop` without `agent_id` was seen after a turn that ran a subagent; whether it came from the subagent or from Qwen's background memory extraction was not isolated, and the cursor makes it a no-op either way. Subagents are not captured: `SubagentStop` names the subagent's transcript, so capturing them into child sessions as Claude Code does is possible later.

## 8. Transcript

One JSON record per line, append-only across resume (`-c` reuses the session id and file) and compression (**verified**). Each record has `uuid`, `parentUuid`, `sessionId`, `timestamp`, `type` and, for the conversation, `message`, a Gemini `Content` (`role` `user` / `model`, `parts`):

| `type` | Read as |
| --- | --- |
| `user` | the prompt: `systemPayload.displayText` (the hook context is a part of its own and is not read); records whose `provenance` is not `real_user` were written by a runtime and are skipped |
| `assistant` | text parts (thought parts skipped) and `functionCall { id, name, args }` |
| `tool_result` | `functionResponse { id, name, response: { output } \| { error } }`, an assistant turn of its own |
| `system` | skipped: telemetry, snapshots, slash commands |

A turn's id is its record's uuid, a durable cursor. The `SessionStart` context lives in the system instruction. A resumed process builds it again with only the `SessionStart(resume)` answer in it, so a resume sends the profile again (`resumeDropsStart`). A compression that succeeds fires `SessionStart(compact)`, and a non-empty answer replaces the start context (*bundle-read*: `lastSessionStartContext=compactAdditionalContext`); `read` reports it as `resumed: "compact"`, so the flow answers with the profile and the session-history note (**verified**, run 7: the request after `/compress` carried both). Assistant records hold the text `(empty content)` for a tool-result round with no text (*bundle-read*); the decoder skips it.

## 9. MCP

Stdio servers from `qwen-extension.json` start in the project directory and inherit the environment, plus `QWEN_CODE_SESSION_ID` (**verified**). The model sees a tool as `mcp__<server>__<tool>`, so the URI guard's examples name `mcp__openviking__read(...)`. An MCP call's `_meta` holds only a `progressToken`; `session_history` gets its session from `PreToolUse` → `updatedInput` instead (`mcp__openviking__session_history` is in the guard's matcher).

## 10. URI guard

The `PreToolUse` matcher is anchored (`^(read_file|write_file|edit|glob|list_directory|grep_search|run_shell_command|mcp__openviking__session_history)$`): Qwen tries exact names first, then an unanchored regular expression. `host.tool` maps Qwen's names onto the shared hint names (`read_file` → `read`, `grep_search` → `grep`, `run_shell_command` → `bash`, …), so a shell command gets the notice and a file tool the deny.

## 11. Not verified

- macOS and Windows; the installer is bash, so Windows is not supported.
- Automatic compression (only `/compress` was run); Qwen fires the same `PreCompact` and `SessionStart(compact)` for it (*bundle-read*).
- Rewinding a conversation: the transcript is a tree (`parentUuid`), and the decoder reads it in file order, so turns of an abandoned branch that were not yet captured would be.
- `qwen --acp` and IDE companions.
