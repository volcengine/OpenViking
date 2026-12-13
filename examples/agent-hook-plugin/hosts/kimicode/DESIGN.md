# Kimi Code host contract

Requires Kimi Code CLI 2.9.0+ and Node.js 18+ (22+ on Windows). The installer skips a detected older CLI and warns if its version is unknown. The [2.9.0 hook implementation](https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.9.0/packages/agent-core-v2/src/features/externalHooks/agent/agentExternalHooksService.ts) defines structured context, tool rewrites and the Stop payload.

- Kimi loads a native plugin from its managed plugin directory. The installer
  assembles that directory; this source directory is not itself a complete
  runnable plugin.
- Hook stdin is snake-case JSON. `session_id` determines the `kc-` identity.
  `UserPromptSubmit.prompt` may be a string or an array of content parts.
- `SessionStart` and `UserPromptSubmit` emit `hookSpecificOutput.additionalContext`
  for the opening profile and prompt recall. A resume keeps the original opening,
  so the plugin sends only a changed profile or one still missing.
  After `PreCompact` the next prompt retries the profile unless a new opening delivered it.
  If `SessionStart` never ran, the first prompt checks the inherited hook messages
  for the same profile before adding it.
- `PreToolUse` denies Read, Glob and Grep on Viking URIs via `permissionDecision`.
  Only this plugin's `session_history` uses `updatedInput` to supply a missing session.
  A synchronous `PostToolUse` stores the successful call's final `tool_input` by
  `tool_call_id` under a separate notes lock, independent of session uploads.
  Capture discards settled notes and expires unmatched calls after 24 hours.
  Failed, cancelled or unobserved calls
  retain the wire arguments. No tool output is rewritten.
- `Stop.transcript_path` may identify the current session's `agents/main/wire.jsonl`.
  The fallback is `session_index.jsonl` followed by a session directory scan.
  `response_text` alone lacks tool events. `turn.ended` closes interrupted or tool-only turns.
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
- Stop and Interrupt read through the matching `turn.ended` record, or the
  last completed turn if no `turn_id` was supplied. A late Stop cannot advance
  past a newer in-progress turn. Interrupt, SessionEnd and PreCompact (unless
  `autoCommitOnCompact` is off) also commit what was captured since the last
  commit; the token-threshold and idle commits are OpenViking's.
- Stop, PreCompact, and SessionEnd capture may detach, and their OpenViking requests share a 25-second budget. Interrupt stays
  synchronous and all of its OpenViking requests share a two-second budget; a
  commit that no longer fits is queued and replayed later.
- Kimi fires Stop after a completed turn and Interrupt after a cancelled one.
  On Windows with CLI 2.10.0, `kimi -p` fired Stop but no SessionEnd. An exit
  before the last capture can leave unqueued messages for a later resume.
- With a local model and OpenViking stub, the 2.10.0 CLI retained the startup
  profile on resume. Its MCP calls carried no session `_meta`. Each input
  hook saw the original arguments and the last rewrite won. The wire retained
  the original arguments. PostToolUse saw the same arguments as the MCP server.
  The 2.9.0 minimum is based on source inspection. Compaction recovery is
  covered by flow tests, pending verification in an interactive client.
- The native plugin manifest owns hooks and MCP. Installation does not edit
  legacy `config.toml` or `mcp.json` files.

The capture, commit and recall flow is `lib/flow/`; `host.mjs` maps Kimi's
events and payload/output shapes and locates the wire log, `decode.mjs` decodes it.

Versioned host references:

- [native plugin manifest and manager](https://github.com/MoonshotAI/kimi-code/tree/%40moonshot-ai/kimi-code%402.9.0/packages/agent-core-v2/src/app/plugin)
- [hook event models](https://github.com/MoonshotAI/kimi-code/tree/%40moonshot-ai/kimi-code%402.9.0/packages/agent-core-v2/src/features/externalHooks)
