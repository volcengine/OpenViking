# Kimi Code host contract

Minimum supported host: **Kimi Code CLI 2.9.0**. Older builds are not supported:
the adapter relies on the hook output and payload fields 2.9.0 added. The plugin
itself still needs Node.js 18+.

Verification record:

- The earlier contract was verified against Kimi Code CLI 0.43.1 and, for capture and
  the hook events below, a live 2.8.1 session (wire protocol 1.5).
- The 2.9.0 additions below — structured `additionalContext` on `SessionStart`,
  `Stop`'s `transcript_path`, `response_text` and `stop_hook_active`, and the wire flush
  before `Stop` — were checked against the 2.9.0 source and the changes that introduced
  them (PR #5509, PR #5762). Live 2.9.0 verification then covered plugin installation
  with no diagnostics and a real session using local fake model and OpenViking endpoints:
  structured context reached the model, Stop captured the final response and tool output,
  and `session_history` execution and capture carried the same `updatedInput`. The resume
  and compaction event sequence and headless mode were not re-verified live.

## Installation and payloads

- Kimi loads a native plugin from its managed plugin directory. The installer
  assembles that directory; this source directory is not itself a complete
  runnable plugin.
- Hook stdin is snake-case JSON. The adapter consumes the verified
  `session_id`, `cwd`, `prompt`, `transcript_path`, `tool_name`, and `tool_input`
  fields only; `UserPromptSubmit.prompt` may be a string or an array of content parts.
- `SessionStart` and `UserPromptSubmit` take their context as
  `hookSpecificOutput.additionalContext` in a JSON answer
  (`{"hookSpecificOutput":{"hookEventName":"SessionStart"|"UserPromptSubmit","additionalContext":"…"}}`).
  The text reaches the model but is not shown as a visible hook message. The answer
  carries no `decision`. Other lifecycle hooks are silent; `PreToolUse` returns
  Kimi's `permissionDecision` shape for a denial and `updatedInput` for a call the
  plugin completes.

## Pre-tool calls

- One `PreToolUse` entry serves both the URI guard and the `session_history`
  default. Its matcher is anchored to `Read`, `Glob`, `Grep` and the plugin's
  own `session_history` tool, `mcp__plugin-openviking-memory_openviking__session_history`,
  so no other MCP tool reaches the entry. The command is the shared
  `scripts/hook.mjs pre-tool-use kimicode`; `scripts/uri-guard.mjs` stays in the
  runtime for other hosts and the installer's checks, but Kimi no longer
  registers it.
- A `Read`, `Glob` or `Grep` whose path is a `viking://` URI is denied with
  Kimi's `permissionDecision` shape, as before. Shell tools are not matched.
- A `session_history` call with no `session`, or a blank one, is answered with
  `hookSpecificOutput.updatedInput`: the whole argument object the shared flow
  built, with `session` set to this session's OpenViking id (`kc-<session_id>`).
  The call's other arguments (`action`, `query`, `offset`, `id`) are carried over
  unchanged; the adapter never edits the object itself. A call that already names
  a session gets no answer, so Kimi runs it as the model wrote it.
- With the session filled here, the session-history note tells the model that
  `session` defaults to this session instead of asking it to pass one.
- The wire log keeps the model's own `tool.call.args`. When a PreToolUse answer
  completes a call, what it actually ran with is recorded beside the session
  state under that `tool_call_id`, and `decode` applies it to the captured
  `tool_use` when the turn is read; a later note for the same call wins. A call
  without such a note keeps the wire's arguments, so a rewrite that never
  reached the tool is not captured as one that did. Recording is best effort: a
  note that cannot be written changes nothing about the answer or the call.

## Injection and the transcript

- SessionStart's injected context is recorded with `origin.kind = injection`;
  UserPromptSubmit's context is still filed as a user-message part with
  `meta.source: "user prompt submit hook"`. Capture skips both, so the model's
  injected context is never captured as the user's words.
- The stable transcript is the session's `agents/main/wire.jsonl`. `Stop` hands over
  `transcript_path` after flushing the wire log, and the adapter reads that path
  directly. An event without a path (and every other event) is located by
  `session_id` through `session_index.jsonl`, with a scan of
  `sessions/<cwd-key>/<id>/agents/main/wire.jsonl` as the fallback. The session id
  stays the OpenViking session identity; the path is only where the turns are read.
  `turn.ended` closes interrupted or tool-only turns. If log rotation removes the
  acknowledged cursor, capture restarts from the current file and the bounded
  acknowledgement set suppresses duplicates.
- `Stop` also carries `response_text` and `stop_hook_active`. Neither is used: the
  wire log already holds the turn, and the capture path has no fallback to the
  reply text.
- The user's words are the text of a `user` message whose origin kind is
  `user`, without the parts Kimi tags `meta.source: "user prompt submit hook"`
  (a hook's output) or `"skill activation"` (an activated skill's body), so a
  skill invoked with `/skill:<name> <args>` is captured as the command typed.
  Messages of origin kind `injection` are host reminders and are skipped.
- Capture reads `context.append_loop_event` records: `content.part` text,
  `tool.call` (`toolCallId`, `name`, `args`, `turnId`; the `stepUuid` of a step
  that carries a `turnId` stands in when it is missing) and `tool.result`
  (`toolCallId`, `result.output` as a string or content parts,
  `result.isError`). A result has no `turnId` and joins the turn of the call it
  answers; one whose call was never seen is dropped, as is any record missing
  those fields. Each turn sends one assistant message: its text, then each call
  as a `running` tool part with `tool_input` and each result as a `completed`
  or `error` tool part with the output's text, paired by `tool_id` and
  `tool_name`, in wire order. In a recorded 2.8.1 session every `tool.call`
  carried `turnId`, every output was a string, a cancelled tool's result was the
  error `Interrupted by user`, and the plugin's MCP tools were named
  `mcp__plugin-openviking-memory_openviking__<tool>`; calls and results go out as
  `mcp__openviking__<tool>`, the name the server recognises. A compaction appends
  `context.apply_compaction` and leaves earlier records in place; it can fire in
  the middle of a turn, so PreCompact leaves the last assistant message to the
  next capture, which sends it whole.

## Profile, resume and compaction

- The profile and the session-history note go out with `SessionStart`, whose answer
  reaches the model.
- A resume replaces what the session start answered with, so the profile and the
  note are sent again on `SessionStart(source: "resume")` even when the profile is
  unchanged.
- A compaction drops the profile the session started with. `PreCompact` is a write
  event whose answer never reaches the model, so it marks the profile stale and the
  next prompt sends it again; the session-history note left waiting goes out with
  the same prompt.

## Commits and budgets

- A Stop sends the new turns. Interrupt, SessionEnd and PreCompact (unless
  `autoCommitOnCompact` is off) also commit what was captured since the last
  commit; the token-threshold and idle commits are OpenViking's.
- Stop, PreCompact, and SessionEnd capture may detach, and their OpenViking requests share a 25-second budget. Interrupt stays
  synchronous and all of its OpenViking requests share a two-second budget; a
  commit that no longer fits is queued and replayed later.
- Kimi fires Stop only after a completed turn and Interrupt only after a
  cancelled one; `kimi -p` fires neither Stop nor SessionEnd, so a prompt-mode
  run is not captured. This was observed on 2.8.1 and **has not been re-checked on
  2.9.0**; the 2.9.0 Stop changes do not by themselves make headless runs complete.
- The native plugin manifest owns hooks and MCP. Installation does not edit
  legacy `config.toml` or `mcp.json` files.

The capture, commit and recall flow is `lib/flow/`; `host.mjs` maps Kimi's
events and payload/output shapes and locates the wire log, `decode.mjs` decodes it.

Versioned host references:

- [native plugin manifest and manager](https://github.com/MoonshotAI/kimi-code/tree/%40moonshot-ai/kimi-code%400.43.1/packages/agent-core-v2/src/app/plugin)
- [hook event models](https://github.com/MoonshotAI/kimi-code/tree/%40moonshot-ai/kimi-code%400.43.1/packages/agent-core-v2/src/features/externalHooks)
- `SessionStart` / `UserPromptSubmit` context injection and the new `Stop` fields:
  Kimi Code 2.9.0 source (PR #5509, PR #5762)
