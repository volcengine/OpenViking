# Kimi Code host contract

Verified against Kimi Code CLI 0.43.1 and, for capture and the hook events below, a live
2.8.1 session; Node.js 18+. The 2.9.0 contract changes below are based on the upstream
Kimi Code source changes and the 2.10.0 recheck reported in
[OpenViking #9243](https://github.com/volcengine/OpenViking/issues/9243).

The 2.9.0 section below distinguishes the upstream host contract from the behavior the
OpenViking adapter currently relies on. A host capability listed here does not by
itself mean the adapter uses it.

- Kimi loads a native plugin from its managed plugin directory. The installer
  assembles that directory; this source directory is not itself a complete
  runnable plugin.
- Hook stdin is snake-case JSON. The adapter consumes the verified
  `session_id`, `cwd`, `prompt`, `tool_name`, `tool_input`, and SessionStart's
  `source` fields only; `UserPromptSubmit.prompt` may be a string or an array of
  content parts.
- `UserPromptSubmit` accepts raw text on stdout; the current adapter uses that output
  for recall. Other lifecycle hooks are silent in the adapter except `PreToolUse`,
  which returns only Kimi's `permissionDecision` JSON shape when it denies a call.
- The stable transcript is the session's `agents/main/wire.jsonl`, located via
  `session_index.jsonl`. `turn.ended` closes interrupted or tool-only turns.
  If log rotation removes the acknowledged cursor, capture restarts from the
  current file and the bounded acknowledgement set suppresses duplicates.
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
  `tool_name`, in wire order. In a recorded 2.8.1 session (wire protocol 1.5)
  every `tool.call` carried `turnId`, every output was a string, a cancelled
  tool's result was the error `Interrupted by user`, and the plugin's MCP tools
  were named `mcp__plugin-openviking-memory_openviking__<tool>`; calls and
  results go out as `mcp__openviking__<tool>`, the name the server recognises.
  A compaction appends `context.apply_compaction` and leaves earlier records in
  place; it can fire in the middle of a turn, so PreCompact leaves the last
  assistant message to the next capture, which sends it whole.

The capture, commit and recall flow is `lib/flow/`; `host.mjs` maps Kimi's
events and payload/output shapes and locates the wire log, `decode.mjs` decodes it.

## Kimi Code 2.9.0 host changes

The following contract changes were introduced in Kimi Code 2.9.0. They are based on the
upstream Kimi Code changes referenced below; the 2.10.0 recheck in #9243 found no
regression. These are host capabilities; the current adapter behavior is listed
separately below.

- `SessionStart` can return `hookSpecificOutput.additionalContext`. Kimi delivers it
  as a hidden injection-origin reminder; a resumed session triggers `SessionStart`
  with `source: "resume"`.
- `Stop` payloads include `response_text` (the final assistant text, or `null`),
  `transcript_path` (the flushed `agents/main/wire.jsonl` path), and
  `stop_hook_active` (whether this Stop is a continuation). Kimi ignores a Stop
  hook's block output on a continuation to avoid loops.
- `hookSpecificOutput` is event-scoped: `additionalContext` is supported on
  `SessionStart` and `UserPromptSubmit`, `updatedInput` on `PreToolUse`,
  `updatedToolOutput` on `PostToolUse`, and `permissionDecision` on blockable events.
- When multiple hooks match, blocking wins, the last valid `updatedInput` or
  `updatedToolOutput` wins, and `additionalContext` values are concatenated in order.
  Malformed rewrites are rejected instead of being silently ignored: `PreToolUse`
  blocks the call, and `PostToolUse` keeps the original result and emits a warning.
- `PreToolUse` now runs in the host's native validation phase. `updatedInput` is a
  complete replacement: Kimi revalidates and prepares it, then runs path and plan
  guards and permission approval on the rewritten input.
- On a cancelled turn, Kimi sends `SIGTERM` to a running `UserPromptSubmit` hook,
  escalates to `SIGKILL` after a short grace period, and discards its result. The separate
  `Interrupt` event behavior is unchanged.

## Current adapter behavior

- `UserPromptSubmit` still returns plain stdout text rather than
  `hookSpecificOutput.additionalContext`.
- `PreToolUse` still returns only `permissionDecision` for a denial and does not emit
  `updatedInput`.
- `SessionStart` consumes `payload.source === "resume"` to mark resumed sessions, but
  does not emit `additionalContext`.
- Capture locates `agents/main/wire.jsonl` by session id and does not use
  `Stop.transcript_path`, `Stop.response_text`, or `Stop.stop_hook_active`; it does not
  consume `updatedToolOutput`.
- A Stop sends the new turns. Interrupt, SessionEnd and PreCompact (unless
  `autoCommitOnCompact` is off) also commit what was captured since the last
  commit; the token-threshold and idle commits are OpenViking's.
- Stop, PreCompact, and SessionEnd capture may detach, and their OpenViking requests share a 25-second budget. Interrupt stays
  synchronous and all of its OpenViking requests share a two-second budget; a
  commit that no longer fits is queued and replayed later.
- Kimi fires Stop only after a completed turn and Interrupt only after a
  cancelled one; `kimi -p` fires neither Stop nor SessionEnd, so a prompt-mode
  run is not captured.
- The native plugin manifest owns hooks and MCP. Installation does not edit
  legacy `config.toml` or `mcp.json` files.

Adopting the remaining 2.9.0 capabilities would be a separate runtime change.

## Version boundaries

- Kimi Code 2.8.1 is the live-tested baseline for the earlier hook behavior.
- Kimi Code 2.9.0 introduces the host changes above.
- The 2.10.0 recheck in #9243 found no regression in that host contract.

The hook event set itself is unchanged; the differences are payload and output fields
plus the moved `PreToolUse` execution stage.

Versioned host references:

- [Kimi Code 2.9.0 external-hook reference](https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.9.0/docs/en/customization/hooks.md)
- [Kimi Code external-hook structured output and PreToolUse validation](https://github.com/MoonshotAI/kimi-code/pull/5509)
  (`df012634`)
- [Kimi Code UserPromptSubmit cancellation](https://github.com/MoonshotAI/kimi-code/pull/5244)
  (`63338e9d`)
- [native plugin manifest and manager](https://github.com/MoonshotAI/kimi-code/tree/%40moonshot-ai/kimi-code%400.43.1/packages/agent-core-v2/src/app/plugin)
- [hook event models](https://github.com/MoonshotAI/kimi-code/tree/%40moonshot-ai/kimi-code%400.43.1/packages/agent-core-v2/src/features/externalHooks)
