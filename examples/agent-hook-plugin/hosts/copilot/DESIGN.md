# GitHub Copilot CLI host contract

Established facts for the GitHub Copilot host, per the CLI's own help text (`copilot help hooks|mcp|sessions|skills|config|environment`), the bundled SDK types (`copilot-sdk/types.d.ts`), the docs (the hooks reference `docs.github.com/en/copilot/reference/hooks-configuration`, the VS Code hooks docs `code.visualstudio.com/docs/copilot/customization/hooks`) and observed sessions, plus the design of the `copilot` adapter that implements them (`host.mjs` and `decode.mjs` beside this file).

**Verified against**: Copilot CLI **1.0.119** (npm `@github/copilot`, build `ca4468e6599`), linux-x64, 2026-12-03. An earlier record of 1.0.118 (PR #8773, not merged) found the same events, payloads and transcript records.

**Method**: no Copilot login and no GitHub token. Every run used a scratch `HOME` / `COPILOT_HOME` and the CLI's signed-out provider mode: `COPILOT_OFFLINE=true` with `COPILOT_PROVIDER_BASE_URL` pointing at a local stub OpenAI-compatible server that answers canned text and tool calls. In runs 1–6 the hooks were a recording script (stdin, env, transcript size over time) that answered marker strings, and one stdio MCP server was a dummy; in runs 8–10 they were this plugin's, as the installer writes them. The real conversation logs and hook payloads of these runs are the fixtures beside this file.

| Run | Command | Purpose |
| --- | --- | --- |
| 1 | `copilot -p '<prompt>'` | events, payloads, env, `additionalContext` channels, flush timing |
| 2 | `-p` with a tool call (`view`), an MCP call, a denied `view` | tool records, MCP naming, top-level deny |
| 3 | `--resume <id> -p '<prompt>'` | resume: same id, same file |
| 4 | TUI over a pty: prompts, a `task` subagent, `/compact`, `/exit` | TUI events, subagent leakage, compaction |
| 5 | `--acp`, two `session/prompt` calls | ACP session ends |
| 6 | TUI over a pty: prompt, `/compact`, prompt; the sessionStart hook answers a marker | whether compaction drops the sessionStart context |
| 7 | the adapter's own `scripts/hook.mjs` / `scripts/uri-guard.mjs` fed run 1–3 payloads and logs, against a mock OpenViking (no CLI) | read, locate, capture, commit, guard |
| 8 | `install.sh --harness copilot --source dev` into a scratch `HOME` and a separate `COPILOT_HOME`, a recording mock OpenViking, then the real CLI: 18 `-p` runs (plain, `view` of a local file and of a `viking://` URI, `bash`, `grep`, `--resume`), 6 TUI sessions over a pty (3 prompts each, one with `/compact`), a probe `preToolUse` hook file beside ours; then `--uninstall` | the installed plugin end to end |
| 9 | as run 8, re-installed with a resume fact that covered the profile only: a fresh `-p` run, `--resume` of it twice, a TUI session with `/compact` between prompts; the stub provider's requests recorded | a resume sends the profile again; fresh and `/compact` sessions unchanged |
| 10 | as run 8, re-installed with `resumeDropsStart`, the shell hints and matcher `view\|create\|edit\|grep\|glob\|bash\|powershell`: `-p` runs of a `bash` command carrying a `viking://` URI, a plain `bash` command and a `viking://` `view`; a fresh `-p` run and `--resume` of it twice; a TUI session with `/compact` between prompts; the stub provider's requests recorded; then `--uninstall` | the shell notice reaches the model; every resume sends the profile and the note; a call's result is a turn of its own; uninstall removes the hook file |

Legend: **verified** = observed in a run above · *documented* = only in the help text, the docs or the SDK types · **pending** = not reproduced (see §10).

---

## 1. Versions and platforms

| Item | Value |
| --- | --- |
| Host | Copilot CLI 1.0.119, binary `copilot` (npm ships linux, linuxmusl, darwin and win32 builds on x64 and arm64) |
| Config root | `~/.copilot`, overridden by `COPILOT_HOME` (**verified**: hooks, MCP config and session logs all moved with it) |
| Verified OS | Linux x64. macOS untested. Windows unsupported: a `command` hook runs under PowerShell there, and the installer is bash-only |
| Other surfaces | VS Code and the GitHub Copilot app share the CLI's hook runtime and format according to GitHub's VS Code hooks docs; neither was run, nor whether they honour `COPILOT_HOME` (**pending**) |
| Node runtime | Hooks inherit the user's PATH; the installer writes the absolute node path into each command |

Changelog items that matter (*documented*): 1.0.111, context from several `userPromptSubmitted` hooks all reaches the model; 1.0.115, `sessionEnd` is skipped when a session closes before its first prompt.

## 2. Installation

| Form | Status |
| --- | --- |
| User hook files `$COPILOT_HOME/hooks/*.json` | **verified**: loaded in `-p` and the TUI with no trust prompt |
| User MCP config `$COPILOT_HOME/mcp-config.json` (`mcpServers`, read as JSONC) | **verified** |
| User skills `$COPILOT_HOME/skills/<name>/SKILL.md` | *documented*; `~/.agents/skills/` is also read when `COPILOT_HOME` is unset |
| Repo hooks `.github/hooks/*.json`, inline `hooks` in settings files | *documented*; repo hooks need folder trust |
| Native plugin (`copilot plugin install`) | **verified** in a probe, not used: a follow-up (§11) |

Hook file shape (**verified**): `{"version":1,"hooks":{"<event>":[{"type":"command","command":"…","timeoutSec":30,"matcher":"…"}]}}`. `command` serves both shells; `bash` / `powershell` set one. `matcher` is a regex that must match the whole tool name (*documented*). `disabledHooks` disables a hook by content hash (*documented*), so a changed command re-enables it.

Hooks run with cwd = the repo root, or the session cwd outside a repo, and get `COPILOT_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, `COPILOT_HOOK_DIR`, `COPILOT_HOOK_DEPTH=1`, `COPILOT_HOME`, `COPILOT_CLI=1`, `COPILOT_CLI_BINARY_VERSION` (**verified**).

## 3. Events

Event names are camelCase. The PascalCase names (`SessionStart`, `Stop`, …) are Claude-compatible aliases that deliver **snake_case** payloads; the two forms are not mixed (**verified**).

| Event | Fired? | Notes |
| --- | --- | --- |
| `sessionStart` | **verified**: `source` `new` (also `startup` *documented*), `resume` on `--resume` / `--continue` | fires lazily, with the session's first prompt; a process that only runs `/compact` fires none |
| `userPromptSubmitted` | **verified**, once per prompt, `-p` and TUI | |
| `preToolUse` | **verified** for `view`, `bash`, MCP tools, `task` | fails closed: a hook that exits non-zero denies the call; one that times out lets it run (*documented*) |
| `agentStop` | **verified**, once per prompt | |
| `preCompact` | **verified**: `/compact` fires `preCompact(trigger:"manual")` and no `agentStop` or `sessionEnd` | |
| `sessionEnd` | **verified**: `reason:"complete"` at the end of `-p`, `"user_exit"` on TUI `/exit`; **under `--acp` after every `session/prompt`**, same session id | skipped when the session closes before its first prompt (*documented*) |
| `subagentStart` / `subagentStop` | **verified** (`task` subagent) | not registered (§11) |

Inside a subagent, `userPromptSubmitted`, `agentStop` and the tool hooks fire too, with `sessionId` = the child's `agentId` plus `agentId`, `agentType` and `parentAgentId`, and `transcriptPath` = the **parent's** log (**verified**). The subagent's prompt arrives with the `subagentStart` context prepended. Hooks of one event run one after another (**verified**).

`/clear` and `/new` (close a session, start another, *documented*) were not run (**pending**).

## 4. Input (stdin JSON)

`timestamp` is epoch milliseconds. Payloads (**verified**):

| Event | Payload |
| --- | --- |
| `sessionStart` | `{sessionId, timestamp, cwd, source, initialPrompt}` |
| `userPromptSubmitted` | `{sessionId, timestamp, cwd, prompt}` |
| `preToolUse` | `{sessionId, timestamp, cwd, toolCallId, toolName, toolArgs}`; file tools `view` (`path`), `create` (`path`, `file_text`), `edit` (`path`, `old_str`, `new_str`), `grep` / `glob` (`pattern`, `paths`); shells `bash` (`command`, `description`, …) / `powershell`; MCP tools `<server>-<tool>` |
| `agentStop` | `{sessionId, timestamp, cwd, transcriptPath, stopReason:"end_turn", stop_hook_active}` (`stop_hook_active` is snake_case even here) |
| `preCompact` | `{sessionId, timestamp, cwd, transcriptPath, trigger, customInstructions}` |
| `sessionEnd` | `{sessionId, timestamp, cwd, reason}`; **no `transcriptPath`** |

The file tools' and `bash`'s argument names come from the tool definitions the CLI sent the stub (`powershell` is offered only on Windows; the guard looks for a URI in every argument but file content, so its argument names do not matter); the `preToolUse` stdin above was recorded on 1.0.119 by a probe hook (run 8), `toolArgs` an object.

**Consequences for the adapter**

1. `sessionEnd` names no transcript, so `read` hands `locate` the session id and `locate` builds `$COPILOT_HOME/session-state/<id>/events.jsonl` (§8). `agentStop` and `preCompact` name the file directly.
2. A payload with `agentId` or `parentAgentId` is a subagent's: `read` skips it, or recall would be injected into the subagent and the parent's log captured under the child's id.
3. There is no prompt id, so no `eventId`.

## 5. Output

Top-level keys, not Claude Code's `hookSpecificOutput`.

| Behaviour | Result |
| --- | --- |
| `sessionStart` `{"additionalContext"}` | **verified**: reaches the model as a separate leading user message. On `--resume` the new answer **replaces** the earlier one (runs 3, 8 and 9): see below |
| `userPromptSubmitted` `{"additionalContext"}` | **verified**: appended to the prompt as `\n\n<system_reminder>\n…\n</system_reminder>`; the log keeps it only in `transformedContent` |
| `userPromptSubmitted` `{"modifiedPrompt"}` | **verified** honoured by command hooks (the hooks reference says otherwise); not used |
| `preToolUse` `{"permissionDecision":"deny","permissionDecisionReason"}` | **verified**: the call does not run; the model reads `Denied by preToolUse hook: <reason>` |
| `preToolUse` `{"additionalContext"}` | **verified** on 1.0.119: a probe `preToolUse` hook that answered `{"additionalContext":"<marker>"}` (two separate runs), and in run 10 the adapter's notice: the call runs, and the model's next request holds, after the tool result, a user message `Additional context from preToolUse hook:\n<text>`. Used for the shell notice |
| `preToolUse` `modifiedArgs`, `"ask"` | *documented* (SDK types, hooks reference); not used |
| `postToolUse` `{"additionalContext"}` | **verified**: appended to the tool result; not used |
| `agentStop` | only `decision:"block"` + `reason` (*documented*); `{}` stops normally (**verified**) |
| `preCompact`, `sessionEnd` | output ignored (**verified**: `hook.end` recorded none) |
| Empty stdout | **verified** (run 8): the adapter prints nothing on write events and on a guard pass-through; each such `hook.end` records `success:true` with no output, and the CLI's log has no hook error |

**A resume replaces the session-start context** (**verified**, runs 3, 8, 9 and 10). Copilot puts the resume's `sessionStart` answer in place of the earlier one, so the session no longer holds the profile or the session-history note it was given. The flow otherwise sends an unchanged profile only once per session (`lib/flow/start.mjs`) and a resume note only when none was sent (`lib/flow/pointer.mjs`); the adapter sets `resumeDropsStart`, and every resume sends both again. In run 8, without the fact, the request after `--resume` held the note and no profile; in run 9, with a fact that covered the profile only, the first resume held both and the second the profile alone; in run 10 each of two resumes held both, once each, in the one leading message.

## 6. Exit codes

*documented*: `0` parses stdout as JSON; `2` is a warning, or a deny for `preToolUse` / `permissionRequest`; any other non-zero fails open, **except `preToolUse`, which fails closed**. A broken install (node moved, a syntax error) therefore denies `view`, `create`, `edit`, `grep`, `glob`, `bash` and `powershell`, the seven tools the `preToolUse` matcher names.

## 7. Time limits and async writes

`timeoutSec` defaults to 30 s, `timeout` is an alias (*documented*). No upper bound or clamping is documented. On timeout the hook is killed and the session continues (*documented*); whether the kill reaches the process group is **pending**. Every hook entry sets `timeoutSec` (30 s; 5 s for the guard).

The adapter sets `canDetach`: a write event answers at once and a detached worker (`detached: true`, a process group of its own) captures, which also gives the log time to land (§8). The worker outlives the CLI (**verified**, run 8): in 12 of 12 `-p` runs the last batch and the commit reached OpenViking after `copilot -p` had exited.

## 8. Message source (transcript)

- Path: `$COPILOT_HOME/session-state/<sessionId>/events.jsonl` (**verified**), beside `workspace.yaml`, `checkpoints/`, `files/` and `session.db`. `agentStop` / `preCompact` / `subagent*` name it as `transcriptPath`; for `sessionEnd` it is derived from the observed layout, **not a published path**.
- Format: append-only JSONL, one typed event per line, top-level `type`, `data`, `id` (uuid), `timestamp` (ISO), `parentId`, and `agentId` (null, or the subagent's id).
- Conversation events (**verified**):
  - `user.message`: `data.content` is the raw prompt; `transformedContent` adds the datetime and the `<system_reminder>` recall. A subagent's carries `source:"agent-<parentId>"`.
  - `assistant.message`: `content` and `toolRequests[]` (`toolCallId`, `name`, `arguments`; an MCP call adds `mcpServerName`, `mcpToolName`). A tool-only response has `content: ""`.
  - `tool.execution_complete`: `toolCallId`, `success`, `result.content` (what the model read, including any `postToolUse` guidance) and `result.detailedContent` (for `view`, a display diff). A denied call has `success:false`, `result` absent and `error:{message, code:"denied"}`.
- `data.turnId` restarts at `"0"` with every prompt, so it is not unique; the event `id` is.
- Everything else is not conversation: `session.*` (`start`, `resume`, `context_changed`, `model_change`, `tool_baseline`, `usage_*`, `compaction_start` / `compaction_complete` with `summaryContent`, `shutdown`), `system.message`, `instruction.update`, `hook.start` / `hook.end` (full hook input and output), `assistant.turn_start` / `turn_end`, `tool.execution_start`, `subagent.*`.
- **Subagents**: the child's `user.message` / `assistant.message` land in the parent's file with a top-level `agentId`; the parent shows the `task` call and its result.
- **Resume**: the same file, appended to after a `session.resume` event. **Compaction**: nothing is rewritten or truncated; `compaction_*` events are appended.
- **Compaction drops the sessionStart context** (**verified**, runs 6 and 8): the first request after `/compact` held the summary but not the sessionStart message, and no `sessionStart` follows a compaction. In run 8 the profile came back inside the next prompt's `<system_reminder>`, with the session-history note. The detached `preCompact` hook answered at once, so Copilot's summary request went out before the worker's commit; the log is append-only, so the capture does not depend on that order.
- **Flush timing** (**verified**): when `agentStop` starts, the current turn is **not on disk yet**; a new session's file did not exist. It landed 100–250 ms later, while the hook was still running (TUI and `-p`). At `sessionEnd` in `-p` the conversation was complete at the first poll (+73 ms).
- **What the detached capture reads** (**verified**, run 8, matching each batch to the hook-log entry that sent it):
  - `-p`: the `agentStop` worker never found the turn's reply (0 of 12 plain runs; it found only the prompt in 5, nothing in 7). The `sessionEnd` worker sent the reply, before the commit, in 12 of 12, and in all 18 `-p` runs counting the tool and resume runs.
  - TUI: each turn, tool turns included, was complete when its own `agentStop` worker read it (14 of 14 turns in 5 sessions); `/exit` then only committed.

## 9. MCP and skills

- **MCP** (**verified**): `{"mcpServers":{"<name>":{"type":"stdio"|"local","command","args","env","cwd","tools":["*"]}}}`, or `http` / `sse` with `url` and `headers`. `${HOME}` / `$HOME` expand in `env`. A user server starts with cwd = the session cwd and env including `COPILOT_AGENT_SESSION_ID`, `COPILOT_SESSION_CWD` and `COPILOT_HOME`. On a name clash the later file wins: user, then workspace, then plugin, then `--additional-mcp-config` (*documented*).
- **The model sees an MCP tool as `<server>-<tool>`**, e.g. `openviking-read` (**verified**); `permissionRequest` uses `<server>/<tool>`, allow/deny rules `<server>(<tool>)`.
- **Skills**: listed from `$COPILOT_HOME/skills` (*documented*).

## 10. Remaining unknowns

1. **End-to-end through the real CLI with the installed plugin** (runs 8–10):

   | Check | Status |
   | --- | --- |
   | sessionStart context and recall reach the model | **verified**: both in every logged model request of a fresh session |
   | `-p` turn: the final assistant text reaches OpenViking before `commit` | **verified**: 18 of 18 runs |
   | a call's result reaches OpenViking as a turn of its own | **verified** (run 10): the `bash` run's batch held the call (`running`, with its input) and then the result (`bash`, `completed`, with the output), each under its own event's uuid |
   | `matcher` limits `preToolUse` to the tools it names | **verified**: in run 8 a probe hook with the file-tool matcher ran for `view`, not for `bash`, and one without a matcher ran for both; in run 10 the guard ran for `bash` once the matcher named it |
   | a `viking://` `view` is denied with the reason shown to the model; a local `view` runs | **verified** (runs 8 and 10) |
   | a `bash` command carrying a `viking://` URI runs with the notice; a plain one gets none | **verified** (run 10): the command ran, and the next request held the notice after the tool result; a plain `echo` held nothing |
   | empty stdout accepted on every event | **verified** |
   | `preToolUse` stdin field names on 1.0.119 | **verified** |
   | `sessionEnd` locates the log through `COPILOT_HOME` | **verified**: `COPILOT_HOME` was not `~/.copilot`, and the `sessionEnd` worker sent the reply the `agentStop` worker had not seen |
   | the detached worker outlives `copilot -p` | **verified** |
   | `/compact`: `preCompact` commits; the profile goes out again with the next prompt | **verified** |
   | `--uninstall` leaves no OpenViking entry in `COPILOT_HOME` | **verified**: in run 10 the hook file is gone, `mcpServers` is empty, no skills (in run 8 an emptied hook file stayed) |
   | every resume keeps the profile and the note | **verified** (run 10): the requests after a first and a second `--resume` each hold the profile and the session-history note in the leading message, once each; a fresh session holds the profile and no note; after `/compact` the leading message is gone and the next prompt carries the profile and the note, as in runs 8 and 9 |

2. VS Code and the Copilot app: hook directory, `COPILOT_HOME`, MCP file.
3. Windows / PowerShell; process-group kill on timeout.
4. `/clear` and `/new` hook behaviour.
5. Records a real model writes (reasoning text, other `toolRequests` keys): the stub writes none.
6. No settle guarantee: if a detached `sessionEnd` worker ever read before Copilot's final write, the last turn would wait for the session to be resumed, and is lost if it never is. Not observed: in `-p` the reply always reached OpenViking through `sessionEnd` (18 of 18), and in the TUI through its own `agentStop` (14 of 14). When the log is unreadable at `sessionEnd`, nothing is committed and the server's idle commit covers what earlier events sent.

## 11. Adapter mapping and v1 scope

| Piece | Copilot |
| --- | --- |
| `host.mjs` | prefix `cp-`; `sessionStart` → start, `userPromptSubmitted` → prompt, `agentStop` → turnEnd, `preCompact` → compactSoon, `sessionEnd` → end; harness key `copilot` (`plugin.copilot.*`) |
| `decode.mjs` | §8 into the turns the flow sends |
| `hooks.json` | the five events through `scripts/hook.mjs`, plus `preToolUse` through `scripts/uri-guard.mjs` with matcher `view\|create\|edit\|grep\|glob\|bash\|powershell`; `timeoutSec` everywhere |
| `.mcp.json` | stdio `openviking` → `servers/mcp-proxy.mjs`, merged into `$COPILOT_HOME/mcp-config.json` |
| installer | config files (`$COPILOT_HOME/hooks/openviking-copilot.json`, `mcp-config.json`, `skills/`), no `copilot` binary needed; a native plugin is a follow-up |

Measured facts that shape the adapter and are not visible in the code:

- `read` skips subagent payloads (§3); the decoder skips events with a top-level `agentId`. Subagents get no recall and are not captured.
- The decoder reads only `user.message` (`content`, never `transformedContent`), `assistant.message` and `tool.execution_complete`. A response's text and tool calls are one assistant turn, and each result is an assistant turn of its own, named after its call; a call goes out `running` with its input, a result `completed` (or `error` when `success:false`) with `result.content` or `error.message`. MCP calls are named `mcp__<server>__<tool>`. A turn's id is the uuid of its one event, its `created_at` that event's timestamp.
- The late flush (§8) needs no wait in the adapter: the cursor only moves past settled turns, and no turn grows once written, so whatever was not yet on disk at `agentStop`, a whole turn or a call's result, goes out with the next `agentStop`, `preCompact` or `sessionEnd`. A result kept in its call's turn would be lost to a capture that read the call alone, since the cursor never re-reads a turn id it has passed.
- `compactionDropsProfile`: the profile is sent again with the next prompt after `/compact` (runs 6 and 8).
- `emit` answers top-level `additionalContext` on `sessionStart` / `userPromptSubmitted`, a top-level deny or, for a shell command, a top-level `additionalContext` notice from the guard, and nothing otherwise.
- `resumeDropsStart`: every resume sends the profile and the session-history note again (§5).
- Under `--acp` each prompt ends with `sessionEnd`, so each prompt commits; `reason` cannot tell ACP from `-p`.

v1 scope: no subagent capture, no native plugin, no history importer.

## 12. `session_history`

`historySession: "explicit"`: the model passes `session`, and the note names the tool as `openviking-session_history`. MCP servers receive `COPILOT_AGENT_SESSION_ID` (**verified**), but one server process outlives `/clear` and `/new`, so the id could be stale; and `preToolUse` `modifiedArgs` (the way to fill `session` in the call) is only *documented*. Either could back a default later.
