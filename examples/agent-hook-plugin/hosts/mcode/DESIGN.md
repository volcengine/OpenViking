# MiniMax Code host contract

Established facts for the MiniMax Code host (`mcode`, npm `@minimax-ai/code`), as observed in live runs, plus the design of the `mcode` adapter that implements them (`host.mjs`, `decode.mjs` and `hooks.json` beside this file).

**Verified against**: MiniMax Code **0.8.9** (`mcode --version`), Linux x64, Node.js 22, 2026-12-18.

**Method**: no MiniMax login and no MiniMax API key. `mcode` was installed from npm into a scratch prefix and always started through `env -i` with a scratch `HOME`, `MINIMAX_DATA_DIR` and `TMPDIR`. The model was a local stub speaking Anthropic Messages (streaming included), registered with `mcode provider add`; a directive in the prompt picked its answer: plain text, a `read` / `grep` / `glob` / `edit` / `write` / `bash` / `task` / MCP call, or a thinking block. Every user hook was a recording script that saved its stdin, its environment, its cwd and a copy of the file `transcript_path` named, re-checked that file 1, 3 and 8 s later from a detached child, and could answer a canned envelope or sleep. A stdio MCP server logged its environment and JSON-RPC. Headless runs used `mcode exec --no-ptc`; interactive runs drove the TUI (`mcode --no-ptc`) in tmux: prompts, `/compact`, `/clear`, `/exit`, Ctrl+C twice, `mcode --continue`. A local plugin (§12) was installed beside the user hooks in some runs. A second, end-to-end run the same day installed this adapter with the installer into the scratch home and drove it against a recording OpenViking stub: with programmatic tool calling (PTC) on, as it is by default, and off, through an automatic compaction (`compactionTriggerAt` in `config.yaml`), across re-installs, and against a slow server. The payloads and transcripts in `fixtures/` are copies of these recordings with paths and session ids rewritten.

Legend: **verified** = observed in a run · *bundle* = read from the 0.8.9 JavaScript bundle, not observed · **pending** = not reproduced (§13).

---

## 1. Versions and platforms

| Item | Value |
| --- | --- |
| Host | MiniMax Code 0.8.9, binary `mcode` (npm `@minimax-ai/code`); installed with no native-binary step and no login (**verified**) |
| Data root | `$MINIMAX_DATA_DIR`, default `~/.minimax` (**verified**: hooks, MCP config, skills, plugins and sessions all moved with it) |
| Verified OS | Linux x64. macOS untested. Windows: not offered by the installer (§11) |
| Node runtime | Hooks get the hook PATH (§4); the installer writes the absolute node path into each command |

## 2. Installation

| Form | Status |
| --- | --- |
| User hooks `$MINIMAX_DATA_DIR/hooks.json` | **verified**, in `mcode exec` and the TUI. **Only with top-level `"enabled": true`**: with `false`, or with the key missing, no user hook fires. The installer sets it and records the earlier value |
| User MCP config `$MINIMAX_DATA_DIR/mcp.json` (`{"mcpServers":{…}}`) | **verified**: a server with `command` / `args` and no `type` loads as stdio |
| User skills `$MINIMAX_DATA_DIR/skills/<name>/SKILL.md` | **verified**: listed in the model's skill catalog with no further step |
| Local plugin `$MINIMAX_DATA_DIR/plugins/<dir>/` | **verified**, not used (§12) |

Hook file shape (**verified**): `{"enabled":true,"hooks":{"<Event>":[{"matcher":"…","hooks":[{"type":"command","command":"…","timeout":10}]}]}}`. The command runs through a shell (`KEY='v' node …` sets `KEY`).

**Matcher** (**verified** for user hooks; the rule as the *bundle* has it): a matcher whose `|`- or `,`-separated pieces are all plain names is a list, each piece compared exactly and case-sensitively with the tool name; anything else is a regular expression. An absent matcher (and `*`) matches every tool. An **empty string matched nothing**, unlike Claude Code. Tool names are lowercase, so `Read` never matches. UserPromptSubmit and Stop ignore the matcher.

## 3. Events

| Event | Fired? | Notes |
| --- | --- | --- |
| `SessionStart` | **verified**: `source` `startup` (new session), `resume` (`mcode --continue`, `--session <id>`), `compact` (first prompt after `/compact`), `clear` (first prompt after `/clear`) | fires lazily, right before the session's first `UserPromptSubmit`, not at launch; the same in `exec` |
| `UserPromptSubmit` | **verified**, once per prompt | |
| `PreToolUse` / `PostToolUse` | **verified** for every tool, MCP tools, tools inside a subagent and tools a PTC `run_code` program calls included | `PostToolUse` not registered |
| `Stop` | **verified**, once per prompt, after the turn's last write to the transcript | |
| `PreCompact` / `PostCompact` | **verified**: `/compact` fires `PreCompact(trigger:"manual")`, then `PostCompact`; an automatic compaction fires `PreCompact(trigger:"auto")` mid-turn | `PostCompact` not registered |
| `SessionEnd` | **verified** only with `reason:"clear"` on `/clear`. The *bundle* adds `archive`, `logout`, `idle_timeout` (30 minutes idle) and `resume_other` | **never** on TUI `/exit`, Ctrl+C or at the end of `mcode exec` (**verified**) |
| `SubagentStart` / `SubagentStop` | **verified** (`task` tool) | not registered (§6) |

Order (**verified**): a new session runs `SessionStart(startup)`, `UserPromptSubmit`, tool hooks, `Stop`. `/compact` runs `PreCompact`, `PostCompact`, and the next prompt `SessionStart(compact)` before its `UserPromptSubmit`. `/clear` runs `SessionEnd(clear)`, and the next prompt `SessionStart(clear)` under a **new** session id (the session before `/clear` was `mvs_d3b1…`, the one after `mvs_dc4a…`). An automatic compaction runs inside a turn: `UserPromptSubmit`, `PreCompact(auto)`, `SessionStart(compact)`, the model request, `Stop`. A handler of the same event from a local plugin runs right after the user handler.

Changing the `SessionStart` handler's `command` string in `hooks.json`, as a re-install of a new version does, makes a running session fire `SessionStart(startup)` again at its next prompt, so the profile is injected once more; rewriting the file with identical content does not (**verified**).

## 4. Input (stdin JSON) and environment

Payloads are snake_case (**verified**):

| Event | Payload |
| --- | --- |
| `SessionStart` | `{source, hook_event_name, session_id, transcript_path, cwd, model, permission_mode}` |
| `UserPromptSubmit` | `{prompt, hook_event_name, session_id, turn_id, transcript_path, cwd, model, permission_mode}`; `prompt` is the text as typed, a string |
| `PreToolUse` | `{tool_name, tool_input, tool_use_id, hook_event_name, session_id, turn_id, transcript_path, cwd, model, permission_mode}`, plus `agent_id`, `agent_type` inside a subagent. For a tool a PTC `run_code` program calls, `tool_name` is the plain lowercase name and `tool_input` the normal input; `tool_use_id` is a UUID |
| `Stop` | `{stop_hook_active, last_assistant_message, hook_event_name, session_id, turn_id, transcript_path, cwd, model, permission_mode}` |
| `PreCompact` | `{trigger, hook_event_name, session_id, turn_id, transcript_path, cwd, model}`; `model` is the qualified `custom_provider:<provider>/<model>` |
| `SessionEnd` | `{reason, hook_event_name, session_id, transcript_path, cwd}` |

`session_id` is `mvs_<32 hex>`. `cwd` and the hook's own cwd are the directory MiniMax Code was started in.

Tool inputs (**verified**): `read` `{path, offset, limit, pages}`; `write` `{path, content}`; **`edit` `{file_path, old_string, new_string, replace_all}`**; `grep` `{pattern, path?, glob, ignoreCase, literal, context, limit, offset}`; `glob` `{pattern, path?, include_ignored, limit, offset}`; `bash` `{command, description, timeout_ms, run_in_background}`; `task` `{description, prompt, agent_name, model, effort, run_in_background}`. MCP tools are `mcp__<server>__<tool>`.

**Environment** (**verified**): a hook gets an allowlist, not MiniMax Code's environment: `HOME`, `PATH` (with `$MINIMAX_DATA_DIR/bin` in front), `TMPDIR`, `TERM`, `LANG`, `PWD`, `SHELL` / `USER` where set, `MINIMAX_HOOKS_DIR`, `MINIMAX_HOOKS_DATA`, `MINIMAX_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, `CODEX_PROJECT_DIR`. `OPENVIKING_*` variables in the shell that starts MiniMax Code do not reach a hook, so every setting comes from `~/.openviking/ovcli.conf`. An MCP server, by contrast, inherits MiniMax Code's whole environment, with cwd = `$HOME`.

**Consequences for the adapter**

1. `read` takes `session_id`, the string `prompt`, `transcript_path`, and `resumed` from `SessionStart.source`: `compact` and `resume` are a compaction and a resume; `startup` and `clear` open a session (§3: `/clear` opens it under a new id; were the id kept, the start would still open it, and the cursor would skip nothing, since the cleared transcript is a new file).
2. The guard understands every input above as it is: `path` and `file_path` are path keys, `grep`'s `pattern` is text and its `path` a location, `glob`'s `pattern` and `path` are both looked at, `write`'s `content` and `edit`'s strings are content, `bash`'s `command` is a shell line. `tool` maps nothing.
3. `replayLimit: 2`: `OPENVIKING_PENDING_REPLAY_LIMIT` cannot reach a hook, so the adapter caps the offline-queue replay itself, inside the session-start budget.

## 5. Output

Claude Code's `hookSpecificOutput`, on stdout (**verified**):

| Behaviour | Result |
| --- | --- |
| `SessionStart` / `UserPromptSubmit` `additionalContext` | reaches the model **inside the user's prompt message**, ahead of the typed text, as one `<plugin-hook-context>\n…\n</plugin-hook-context>` block (both answers of a first prompt in the same block), not in the system prompt. The block is also written into the transcript's user record (§8) |
| `PreToolUse` deny (`permissionDecision:"deny"`, `permissionDecisionReason`) | the call does not run, no `PostToolUse` fires, and the model gets a tool result with `is_error:true` whose content is the reason. Inside PTC `run_code` the program gets an error with code `PTC_TOOL_BLOCKED`, and the reason reaches the model in the `run_code` result |
| `PreToolUse` notice (`additionalContext`, no decision) | the call runs; the text is appended to the tool result inside `<plugin-hook-context>…</plugin-hook-context>`. Inside PTC `run_code` it is put at the head of the `run_code` result as plain text, and also kept, inside `<plugin-hook-context>…</plugin-hook-context>`, in the output the program got (in the projection JSON-escaped, within the program's JSON result) |
| Empty stdout | no opinion |

`emit` answers `additionalContext` on `session-start` and `user-prompt-submit`, the deny or notice envelope from the guard, and nothing otherwise.

## 6. Subagents

The `task` tool runs a subagent (**verified**). For user hooks, `SubagentStart` / `SubagentStop` carry the **child's** id as `session_id` and `agent_id`, and both `transcript_path` and `agent_transcript_path` name `$MINIMAX_DATA_DIR/v2/sessions/<date>/<time>-session_<base64 id>/display.jsonl`, **a file that does not exist**, at the hook or 1, 3 and 8 s later (the directory holds `messages.jsonl` in MiniMax Code's native format, `manifest.json` and `llm-call.json`). Inside the child only the tool hooks fire, with the child's id and a transcript of its own; `UserPromptSubmit` and `Stop` do not.

So there is nothing readable to capture a subagent from, and `SubagentStop` is not registered. The subagent's result is not lost: it is the `task` call's tool result in the parent's transcript (`<task_result …>` with its final text), captured with the parent's turn. The guard still runs inside a subagent, since `PreToolUse` fires there.

## 7. Time limits and synchronous writes

- A handler is killed at its `timeout` (**verified**: a `Stop` handler with `timeout: 10` sleeping 12 s was killed at about 10 s, and the turn went on). The *bundle* caps every handler at 15 s and **`SessionEnd` at 3 s** whatever it asks for (**verified**: one with `timeout: 3` sleeping 6 s was killed at about 3 s).
- A detached child (`detached: true`, stdio ignored, `unref`) survives its hook, killed or not (**verified**).

**Every write event runs inside the hook** (no `canDetach`, no `detachEvents`), because the transcript only reliably exists while the hook runs (§8): `mcode exec` deletes it as soon as the run ends (missing 1 s after `Stop`), `/compact` rewrites it about 220 ms after `PreCompact` returns, and after `/clear` or `/exit` it may be deleted right away (§8). A detached worker would read a file that is gone or already holds only the compaction summary.

Budgets (each event's requests share one deadline from the moment the flow starts): `session-start`, `user-prompt-submit`, `stop`, `pre-compact` 7 s under a 10 s hook timeout; `session-end` 2 s under 3 s. The rest is node start-up, the session lock and the state write.

- **The session lock.** A boundary event waits up to `max(5 s, budget / 2)` for it (`lib/flow/capture.mjs`). No detached worker ever holds it, and MiniMax Code awaits each event's handlers before it goes on (their answers shape the prompt, the tool call or the turn), so the plugin's hook for one event of a session has finished before the next one starts and finds the lock free. The one exception is a lock left by a hook the host killed mid-capture, which counts as held until it is 60 s old; the next event then waits up to 5 s. A synchronous `SessionEnd` that finds it held waits past its 3 s cap and is killed without a log line (**verified**); its commit is then the server's auto-commit.
- **The request floor** (`minRequestMs` 1000). A `session-end` with nothing left to send reaches its commit a few tens of milliseconds in, with well over a second of its 2 s left, so the commit is sent. One that first sends a batch commits only if a second is still left; otherwise the commit is queued offline (a request the budget did not allow counts as retryable) and goes out at the next session start. Under a slow server a commit the hook gave up on at its budget can still reach the server, and the queued replay then commits again at the next session start (**verified**).

## 8. Message source (transcript)

- **Path**: `$TMPDIR/minimax-plugin-hooks/transcripts/<32 hex>.compatible.jsonl` (**verified**), beside a `<same>.codex.jsonl`. The name is derived from the session id, so `--continue` reuses it. The adapter needs no `locate`.
- **Lifetime** (**verified**): empty (size 0) at `SessionStart` and the first `UserPromptSubmit`; holds the history at every later event; at `Stop` it already holds the whole turn, final answer included (its last record equals `last_assistant_message` in every `Stop` recorded); deleted when `mcode exec` ends and after a Ctrl+C exit of the TUI. After `/clear` (`SessionEnd`) and after `/exit` it was deleted in some runs and kept in others (a kept one is reused by `--continue`). Since all work happens inside the hook, either way is covered.
- **Records** (**verified**): Claude Code style, one per message: `{uuid, parentUuid, sessionId, timestamp, type, message:{role, content[]}}`. `type` is `user`, `assistant` or `system`. An assistant message is one record with all its blocks (`text`, `tool_use {id, name, input}`). Each tool result is a `user` record of its own with one `tool_result {tool_use_id, content:[text…], is_error}` block and a `toolUseResult` copy.
- **uuid**: `projection-<index>-<16 hex>`. The index is the message's position in the current projection; the hash is `sha256(session id, role, timestamp, tool call id for a result)` cut to 16 hex (*bundle*), so the same message keeps its hash in every projection (**verified** across every recorded `Stop` of a session; no hash repeated within a file in any recording).
- **Compaction** (**verified**, manual `/compact`): about 220 ms after `PreCompact` returned the file was rewritten to one record, `projection-0-<hash>` with `type:"system"`, `subtype:"compactionSummary"` and the summary as a JSON string; nothing before it is kept. New turns continue at index 1, 2, ….
- **Automatic compaction** (**verified**): it runs mid-turn, after `UserPromptSubmit`. The rewritten file keeps the in-flight user prompt (same hash, new index) and adds `system` records with subtypes `session_identity_reminder` and `plugin_hook_context` beside `compactionSummary`; the `SessionStart(compact)` answer reaches the model as a separate user message after the prompt. The prompt is captured once, at the turn's `Stop` (`fixtures/after-autocompact.jsonl`).
- **Resume** (**verified**): `--continue` re-projects the same file, compaction summary included, and appends.
- **Thinking** (**verified**): a thinking block is written as a `text` block whose text is the JSON of the block, `{"type":"thinking","thinking":…,"thinkingSignature":…}`; any other non-text block is JSON in a text block the same way (*bundle*). `last_assistant_message` holds the answer only.
- **Hook context** (**verified**): a user record's text is `<system-reminder>\n<agent-context>…</agent-context>\n</system-reminder>\n\n`, then, where a `SessionStart` / `UserPromptSubmit` hook answered, `<plugin-hook-context>\n…\n</plugin-hook-context>\n\n`, then the typed prompt. A `PreToolUse` notice is a separate text block `<plugin-hook-context>\n…\n</plugin-hook-context>` at the end of the `tool_result`'s content. Under PTC the `bash` notice is kept twice in the `run_code` result's one text block: as plain text at its head, and JSON-escaped, as `\n\n<plugin-hook-context>\n…\n</plugin-hook-context>`, inside the program's JSON result (`fixtures/ptc-notice.jsonl`).
- **Size** (*bundle*): the file keeps the newest records that fit in 8 MiB; a record larger than that is left out.

**What `decode` does**

1. Parses the JSONL and skips `system` records (the compaction summary, the identity reminder and the hook context an automatic compaction adds).
2. A turn's id is the uuid's hash. Two records with the same hash in one file (two messages of one role in the same millisecond) would share the key `resumeTurns` deduplicates on, so the second gets `<hash>.2`, the third `<hash>.3`, in file order. A record without the projection shape falls back to its uuid, then `<type>@<timestamp>`, then its position.
3. A `user` record with text is the user's turn. The one `<plugin-hook-context>` wrapper at its head (after the host's reminders) is removed: it holds this plugin's own `<openviking-context>` blocks, profile and recall. It ends at the first `</plugin-hook-context>` at which the `<openviking-context>` tags seen so far are balanced, so a closing tag quoted in a recalled memory does not end it (recall escapes only `<openviking-context>` tags). The reminder goes with the shared sanitizer. What the user typed after the wrapper stays, tags included.
4. A `user` record with `tool_result` blocks is an assistant turn of its own, `{type:"tool_result", tool_use_id, output, is_error}`, named after its call by the shared part builder. A text block that is wholly a `<plugin-hook-context>` block (the notice) is dropped. The guard's own notice is cut out of the remaining text in the two PTC forms (plain at the head; a `<plugin-hook-context>` block holding it, plain or JSON-escaped, with the blank line before it), recognised by the notice's fixed first and last words (`GUARD_NOTICE_PREFIX`, `GUARD_NOTICE_SUFFIX` in `lib/uri-guard.mjs`). Every other byte of the output stays, including a `<plugin-hook-context>` tag or a `viking://` URI that is file content. Every scan is `indexOf`-based and linear in the text. Sending the result as a turn of its own means a capture that read a call before its result loses nothing.
5. An `assistant` record keeps its text and `tool_use` blocks; a text block whose JSON is a `thinking` or `redacted_thinking` block is dropped, signature included. A record left with nothing is no turn.
6. Each turn carries the record's `timestamp` as `created_at`.
7. `resumeTurns` sends what the cursor has not acknowledged. A re-projection that renumbers the same messages, the rewrite after a compaction and a resume all find the earlier turns by their hashes.

`compactionDropsTranscript`: the rewrite keeps no earlier turn, so `PreCompact` sends the last assistant message instead of holding it for a later capture that would never see it.

## 9. MCP and skills

- **MCP** (**verified**): `initialize` comes from `mavis-local-runtime-mcp` 1.0.0, protocol `2025-11-25`; `tools/call` params are `{name, arguments}` with **no `_meta`**, so the proxy cannot tell which session called it. `historySession: "explicit"`: the session-history note tells the model to pass `session` itself. The model sees the tools as `mcp__openviking__<tool>`.
- **Skills** (**verified**): installed skills appear in the catalog as `<name>: <description>`.

## 10. Adapter mapping

| Piece | MiniMax Code |
| --- | --- |
| `host.mjs` | prefix `mc-`; `session-start` → start, `user-prompt-submit` → prompt, `stop` → turnEnd, `pre-compact` → compactSoon, `session-end` → end; harness key `mcode` (`plugin.mcode.*`) |
| `decode.mjs` | §8 into the turns the flow sends |
| `hooks.json` | the five events through `scripts/hook.mjs` (`timeout` 10, `SessionEnd` 3), `PreToolUse` through `scripts/uri-guard.mjs` (`timeout` 5) with matcher `read\|glob\|grep\|edit\|write\|bash` |
| installer | merges `hooks.json` and `mcp.json` under `$MINIMAX_DATA_DIR`, sets `"enabled": true`, copies the skills |

Facts set, and those deliberately not set:

- `historySession: "explicit"` (§9), `replayLimit: 2` (§4), `compactionDropsTranscript: true` (§8).
- Not `transcript: "optional"`: the file exists at every registered event and holds the whole turn at `Stop`, so there is no payload fallback and no note. A missing file is logged as `capture_missing` and acknowledges nothing.
- Not `compactionDropsProfile`: compaction does drop the earlier prompt messages and the profile in them, but MiniMax Code fires `SessionStart(compact)` before the next prompt, its answer reaches the model, and the flow sends the profile with it (`lib/flow/start.mjs`). Setting the fact would send the profile a second time with that prompt.
- Not `resumeDropsStart`: a resume keeps the earlier prompt messages (the first request after `--continue` held them), and with them the `<plugin-hook-context>` the session started with, which is part of the stored prompt message (§5); the new `SessionStart(resume)` answer goes into the new prompt beside them. An unchanged profile and an already sent note are not repeated (`lib/flow/start.mjs`, `lib/flow/pointer.mjs`).
- Not `profileAt: "firstPrompt"`: the `SessionStart` answer reaches the model.

The guard denies `read`, `write`, `edit`, `grep` and `glob` on a `viking://` path, and gives `bash` the shell notice; the matcher names exactly these six tools, the ones the guard acts on. Its `toolHints` are the shared ones with the example call named as the model sees the tool, `mcp__openviking__read(uri=…)` (§9). It works the same for calls inside PTC `run_code` (§4, §5).

## 11. Not supported

- **Subagent capture** (§6): no readable child transcript; the result is captured in the parent's turn.
- **Windows**: the installer does not offer MiniMax Code there, and nothing was run on it.
- **A commit at every exit.** `SessionEnd` fires only on `/clear` (and, per the bundle, archive, logout, 30 minutes idle and `resume_other`), never on `/exit`, Ctrl+C or at the end of `mcode exec`. There the turns are already captured by `Stop`, and the commit is the server's auto-commit policy (token threshold, idle time), which the first capture of a session sets.
- **Text the plugin adds being remembered.** Only the `<plugin-hook-context>` wrapper at the head of a prompt, a tool-result block that is wholly hook context, and the guard's own notice are removed (§8); the host's `<system-reminder>` goes with the shared sanitizer.

## 12. Alternatives

MiniMax Code also loads a local plugin from `$MINIMAX_DATA_DIR/plugins/<dir>/` with `.claude-plugin/plugin.json`, `hooks/hooks.json`, `.mcp.json` and `skills/` (**verified**). It is enabled by default (`mcode plugin list` shows `[*] <name>@local enabled`; `mcode plugin disable` turns it off), a running TUI even loads it without a restart, and its hooks fire whatever the user hooks file's `enabled` says. Its hooks get Claude Code format payloads: `Read` with `file_path`, `Agent` for the subagent tool, `prompt_id` in place of `turn_id`, the **parent** session id on `SubagentStart` / `SubagentStop` (child in `agent_id`, `transcript_path` the parent's projection, `agent_transcript_path` the same missing `display.jsonl`). `CLAUDE_PLUGIN_ROOT` (and `MINIMAX_PLUGIN_ROOT`, `PLUGIN_ROOT`) points at a content-hashed copy under `$MINIMAX_DATA_DIR/v2/plugin-hook-cache/`, not the plugin's directory, and the plugin's MCP server gets no plugin-root variable at all.

This adapter keeps the documented user-hooks route, which the MiniMax Code docs describe and which needs no package: the marketplace does not take hook packages. A local plugin package is a possible follow-up; it would need its own payload handling (Claude tool names) and an MCP command that does not rely on a plugin-root variable.

## 13. Not observed

- **`SessionEnd` reasons other than `clear`**: `archive`, `logout`, `idle_timeout` and `resume_other` come from the bundle.
- A transcript past 8 MiB, and two messages of one role in the same millisecond (the hash collision §8 guards against).
