# MiniMax Code host contract

Established facts for the MiniMax Code host (`mcode`, npm `@minimax-ai/code`), as observed in live runs, and what each means for the `mcode` adapter (`host.mjs`, `decode.mjs` and `hooks.json` beside this file).

**Verified against**: MiniMax Code **0.8.9** (`mcode --version`), Linux x64, Node.js 22, 2026-12-18.

**Method**: no MiniMax login and no MiniMax API key. `mcode` was installed from npm into a scratch prefix and always started through `env -i` with a scratch `HOME`, `MINIMAX_DATA_DIR` and `TMPDIR`. The model was a local stub speaking Anthropic Messages, registered with `mcode provider add`; a directive in the prompt picked its answer (text, a tool call, a thinking block). Every user hook was a recording script that saved its stdin, environment, cwd and a copy of the file `transcript_path` named, re-checked that file 1, 3 and 8 s later, and could answer a canned envelope or sleep. Headless runs used `mcode exec`; interactive runs drove the TUI in tmux (prompts, `/compact`, `/clear`, `/exit`, Ctrl+C, `mcode --continue`). A second run installed this adapter with the installer into the scratch home against a recording OpenViking stub, with programmatic tool calling (PTC) on and off, through an automatic compaction, across re-installs and against a slow server. The cases in `fixtures/` are copies of these recordings with paths and session ids rewritten.

Legend: **verified** = observed in a run · *bundle* = read from the 0.8.9 JavaScript bundle, not observed.

## 1. Installation

| Item | Fact |
| --- | --- |
| Data root | `$MINIMAX_DATA_DIR`, default `~/.minimax`; hooks, MCP config, skills and sessions all move with it (**verified**) |
| User hooks `hooks.json` | fire in `mcode exec` and the TUI **only with top-level `"enabled": true`**; with `false` or the key missing no user hook fires (**verified**). The installer sets it and records the earlier value for the uninstall |
| `mcp.json` (`{"mcpServers":{…}}`) | a server with `command` / `args` and no `type` loads as stdio (**verified**) |
| `skills/<name>/SKILL.md` | listed in the model's skill catalog (**verified**) |
| Platforms | Linux and Windows verified (§10), macOS untested |

Hook file shape: `{"enabled":true,"hooks":{"<Event>":[{"matcher":"…","hooks":[{"type":"command","command":"…","timeout":10}]}]}}`; the command runs through a shell.

**Matcher** (**verified**; rule per the *bundle*): `|`- or `,`-separated plain names are compared exactly and case-sensitively; anything else is a regex; absent or `*` matches everything; an **empty string matches nothing**. Tool names are lowercase (`Read` never matches), so `hooks.json` uses `read|glob|grep|edit|write|bash`, exactly the tools the guard acts on.

## 2. Events

| Event | Fact | Adapter |
| --- | --- | --- |
| `SessionStart` | fires lazily, right before the session's first `UserPromptSubmit`; `source` is `startup`, `resume` (`--continue`, `--session`), `compact` (first prompt after `/compact`) or `clear` (first prompt after `/clear`, under a **new** session id) | `resumed` = `compact` / `resume`; `startup` and `clear` open a session |
| `UserPromptSubmit` | once per prompt; `prompt` is the typed text | prompt stage |
| `PreToolUse` | for every tool, MCP tools, subagent tools and tools a PTC `run_code` program calls | URI guard |
| `Stop` | once per prompt, after the turn's last write to the transcript | turnEnd |
| `PreCompact` | `/compact` fires `trigger:"manual"`; an automatic compaction fires `trigger:"auto"` mid-turn | compactSoon |
| `SessionEnd` | **only** `reason:"clear"` was seen; the *bundle* adds `archive`, `logout`, `idle_timeout`, `resume_other`. **Never** on `/exit`, Ctrl+C or the end of `mcode exec` | end |
| `PostToolUse`, `PostCompact`, `SubagentStart/Stop` | fire | not registered (§6) |

An automatic compaction runs inside a turn: `UserPromptSubmit`, `PreCompact(auto)`, `SessionStart(compact)`, the model request, `Stop`. Changing the `SessionStart` command string in `hooks.json` (a re-install of a new version) makes a running session fire `SessionStart(startup)` again at its next prompt; rewriting identical content does not.

## 3. Input and environment

Payloads are snake_case (**verified**): every event has `hook_event_name`, `session_id` (`mvs_<32 hex>`), `transcript_path`, `cwd`; plus `source` (SessionStart), `prompt` and `turn_id` (UserPromptSubmit), `tool_name` / `tool_input` / `tool_use_id` (PreToolUse), `stop_hook_active` / `last_assistant_message` (Stop), `trigger` (PreCompact), `reason` (SessionEnd).

Tool inputs (**verified**): `read` `{path, …}`, `write` `{path, content}`, **`edit` `{file_path, old_string, new_string, replace_all}`**, `grep` `{pattern, path?, …}`, `glob` `{pattern, path?, …}`, `bash` `{command, …}`. MCP tools are `mcp__<server>__<tool>`. The shared guard already treats `path` and `file_path` as path keys, so `tool()` maps nothing.

**Environment** (**verified**): a hook gets an allowlist (`HOME`, `PATH`, `TMPDIR`, `TERM`, `LANG`, `PWD`, `SHELL`, `USER`, `MINIMAX_*`, `CLAUDE_PROJECT_DIR`, …), not MiniMax Code's environment. `OPENVIKING_*` set in the launching shell never reach a hook, so every setting comes from `~/.openviking/ovcli.conf` (`plugin.mcode` for per-host ones, including `debug`). The adapter therefore sets `replayLimit: 2` itself. An MCP server inherits the full environment.

## 4. Output

Claude Code's `hookSpecificOutput` on stdout (**verified**):

- `SessionStart` / `UserPromptSubmit` `additionalContext` reaches the model **inside the user's prompt message**, ahead of the typed text, as one `<plugin-hook-context>…</plugin-hook-context>` block, and is stored in the transcript's user record the same way.
- `PreToolUse` deny: the call does not run and the model gets an `is_error` tool result with the reason; inside PTC `run_code` the program gets `PTC_TOOL_BLOCKED` and the reason reaches the model.
- `PreToolUse` notice (`additionalContext`, no decision): the call runs and the text is appended to the tool result as a separate `<plugin-hook-context>` text block. Inside PTC it is put into the `run_code` result's text instead (plain at its head, and JSON-escaped inside the program's output).

`emit` answers `additionalContext` on `session-start` and `user-prompt-submit`, the deny or notice envelope from the guard (with no event), and nothing otherwise. The deny reason names the MCP tool as the model sees it, `mcp__openviking__read(…)`.

## 5. Time limits: every write runs inside the hook

- A handler is killed at its `timeout` (**verified**); the *bundle* caps every handler at 15 s and **`SessionEnd` at 3 s** whatever it asks for (**verified**).
- The transcript only reliably exists while a hook runs: `mcode exec` deletes it when the run ends, `/compact` rewrites it about 220 ms after `PreCompact` returns, and after `/clear` or `/exit` it was deleted in some runs. So there is no `detachEvents`: a detached worker would read a file that is gone or rewritten.
- Budgets: `session-start`, `user-prompt-submit`, `stop`, `pre-compact` 7 s under a 10 s timeout; `session-end` 2 s under 3 s. The rest is node start-up, the session lock and the state write. MiniMax Code awaits each event's handlers, so the lock is free unless a killed hook left it; a `SessionEnd` that then waits past 3 s is killed and the commit falls to the server's auto-commit.

## 6. Transcript and `decode`

| Fact (**verified**) | What `decode` does |
| --- | --- |
| `transcript_path` is `$TMPDIR/minimax-plugin-hooks/transcripts/<32 hex>.compatible.jsonl`, named from the session id (`--continue` reuses it). Empty at `SessionStart` and the first `UserPromptSubmit`; at `Stop` it holds the whole turn, final answer included | no `locate`, no payload fallback, not `transcript: "optional"` |
| Claude Code style records `{uuid, parentUuid, sessionId, timestamp, type, message}`; `type` is `user`, `assistant` or `system` | each record's `timestamp` becomes `created_at` |
| The whole file is re-projected from MiniMax Code's history on every write, compaction and resume. uuid is `projection-<index>-<16 hex>`: the index moves, the hash (*bundle*: sha256 of session id, role, timestamp, call id) is the same for the same message in every projection | the turn id is the hash part of the uuid (else the uuid); `resumeTurns` sends what the cursor has not acknowledged |
| `/compact` rewrites the file to one `system` record (`subtype:"compactionSummary"`); an automatic compaction keeps the in-flight prompt and adds more `system` records | `system` records are skipped; `compactionDropsTranscript: true`, so `PreCompact` sends the last assistant message |
| A user prompt's text is `<system-reminder>…</system-reminder>`, then (where a start/prompt hook answered) `<plugin-hook-context>…</plugin-hook-context>`, then the typed prompt | the leading wrapper, up to the first `</plugin-hook-context>`, is removed (`indexOf`, linear); the reminder goes with the shared sanitizer |
| An assistant message is one record with `text` and `tool_use {id, name, input}` blocks. Thinking is a `text` block whose text is the block's JSON (`{"type":"thinking",…}`) | text and `tool_use` kept; thinking JSON text blocks dropped |
| Each tool result is a `user` record with one `tool_result {tool_use_id, content, is_error}` block; a non-PTC notice is a text block that is wholly `<plugin-hook-context>…` | sent as an assistant turn of its own (`tool_result` part named after its call); the whole-notice block is dropped |
| Subagent hooks name `$MINIMAX_DATA_DIR/v2/sessions/…/display.jsonl`, **a file that does not exist**; the result is the `task` call's tool result in the parent's transcript | `SubagentStop` not registered; the result is captured with the parent's turn |
| The file keeps the newest records that fit in 8 MiB (*bundle*) | — |

Facts deliberately not set: `compactionDropsProfile` (MiniMax Code fires `SessionStart(compact)`, whose answer carries the profile), `resumeDropsStart` (a resume keeps the earlier prompt messages), `profileAt: "firstPrompt"` (the `SessionStart` answer reaches the model).

## 7. MCP and skills

`tools/call` params are `{name, arguments}` with **no `_meta`** (**verified**), so the proxy cannot tell which session called it: `historySession: "explicit"`. Installed skills appear in the catalog as `<name>: <description>`.

## 8. Not supported and known limits

- **Subagent capture**: no readable child transcript (§6).
- **A commit at every exit**: `SessionEnd` fires only on `/clear` (§2). Elsewhere the turns are already captured by `Stop` and the commit is the server's auto-commit policy.
- **PTC notice**: in PTC mode a URI guard notice for a shell command is stored in the tool result by MiniMax Code and is captured with it.
- **Not observed**: `SessionEnd` reasons other than `clear`, a transcript past 8 MiB, two messages of one role in the same millisecond (they would share a hash and the second would be taken for the first).

## 9. Alternative: a local plugin

MiniMax Code also loads a local plugin from `$MINIMAX_DATA_DIR/plugins/<dir>/` (`.claude-plugin/plugin.json`, `hooks/hooks.json`, `.mcp.json`, `skills/`), enabled by default and independent of the user hooks file's `enabled` (**verified**). Its hooks get Claude Code payloads (`Read` with `file_path`, `Agent`, `prompt_id`), and `CLAUDE_PLUGIN_ROOT` points at a content-hashed copy rather than the plugin directory; its MCP server gets no plugin-root variable. This adapter keeps the documented user-hooks route, which needs no package (the marketplace takes no hook packages); a local plugin is a possible follow-up needing its own payload handling.

## 10. Windows

Read from the 0.8.9 *bundle*, then observed on `windows-2025` (2026-12-18): a real `mcode exec` turn with the plugin installed by `install.ps1`, in a profile named `Jane O'Doe 张三`, with and without Git, from PowerShell 5.1 and 7. Every hook process was a `node.exe` started by `cmd.exe /d /s /c ""<node>" "%USERPROFILE%/…/hook.mjs" <event> mcode"`; the profile read, the recall reaching the model and the capture at Stop arrived with CJK text intact. Not observed there: the TUI, compaction, SessionEnd.

- A handler's `commandWindows` replaces `command` on win32; `args` and `shell` make it `HOOK_HANDLER_UNSUPPORTED`, and other keys such as `env` are ignored. The installer writes `command` only: the file is per machine.
- The command runs with Node's `shell: true`: `%ComSpec% /d /s /c "<command>"` (verbatim arguments, hidden window, cwd the session directory), stdin and stdout UTF-8. A timeout kills the tree with `taskkill /T /F`.
- The environment allowlist includes `USERPROFILE`, `PATH`, `PATHEXT`, `SystemRoot`, `ComSpec`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP`; `OPENVIKING_*` never arrives, as on Linux. MCP servers start through cross-spawn with the full environment, so the `{command, args, env}` entry is unchanged.

Rendered form (`lib/install/registrations.mjs`, style `cmd`), node pinned, each path double-quoted with forward slashes, a path under the profile through `%USERPROFILE%`:

`"C:/Program Files/nodejs/node.exe" "%USERPROFILE%/.openviking/agent-integrations/mcode/scripts/hook.mjs" session-start mcode`

`/s` strips only the outer quotes; inside each quoted path `& | < > ^ ( )`, spaces and CJK are literal, and `%USERPROFILE%` expands once, so a profile such as `Jane O'Doe 张三` needs no escaping. A written path holding `%`, `!` (delayed expansion) or `"` is refused (`UnsafePathError`).
