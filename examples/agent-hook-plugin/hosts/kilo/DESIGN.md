# Kilo Code host contract

Verified with Kilo CLI 7.10.0 on Linux (x64), using an isolated home, an OpenAI-compatible loopback model and synthetic OpenViking HTTP and MCP responses. The callback names follow the [Kilo plugin API](https://kilo.ai/docs/automate/extending/plugins). The editor extension, other operating systems and older CLI versions are unverified.

## Installation and transport

Kilo loads the default `{ id, server }` export from a JavaScript module in `$XDG_CONFIG_HOME/kilo/plugin/` (default `~/.config/kilo/plugin/`). This module forwards to the installed `hosts/kilo/plugin.mjs`. It runs inside Kilo and can import the shared flow directly. Only the stdio MCP proxy needs a separate Node process. Kilo discovers the five bundled skills in its global `skills/` directory.

The asynchronous `config` callback mutates Kilo's in-memory configuration before MCP startup. Kilo inherits the caller's environment when it runs the proxy. The plugin adds its client name, recall scope and the peer resolved from `directory` (the actual project path, even when `worktree` is `/`). The proxy reads credentials itself. A user-defined `mcp.openviking` takes precedence.

## Observed lifecycle

| Callback or event | Data and behavior |
| --- | --- |
| `session.created` | `properties.info` carries the session ID and optional `parentID`. A continued session skips this event. Read `client.session.get` once to recover its parent and run the shared start stage on resume. |
| `chat.message` | `input.sessionID` and `output.message.id` identify a prompt. Kilo can omit `input.messageID`. Attach context to the first real text part's metadata. |
| `experimental.chat.messages.transform` | Kilo includes the stored metadata on subsequent model steps and on resume. Prefix the text only in the model request and consume the marker there. The SDK transcript still has the original text. |
| `tool.execute.before` and `tool.execute.after` | The model sees `openviking_<name>`. Kilo reads mutated `output.args` before execution and `output.output` afterwards. The shared tool handler supplies an omitted history session. |
| `session.idle` | Read `client.session.messages({ path: { id } })`. Each item in `data` has `info` and `parts`. Capture original text and finished tools, resuming from `info.id`. |
| `experimental.session.compacting` | Flush before summarization. The next idle still sees the full transcript, including a synthetic compaction request and an assistant summary. Skip both. The next prompt receives a fresh profile and history note. |
| `session.deleted` and `dispose` | The session or SDK may already be gone. Wait for queued idle work and commit captured turns. A hard kill can prevent either callback. |

Kilo can dispatch an event without awaiting it. Each session queues SDK reads and flow calls together so a late read cannot lose a race with shutdown. The SDK reads use the configured timeouts. Kilo 7.10.0 exposed no per-hook deadline during these checks. Failed reads leave the capture cursor intact. The shared queue handles failed server writes.

## Rechecking a release

- Install with `--source dev --harness kilo`, then check `kilo debug skill` and `kilo mcp list`. Use a test project and a fresh Kilo home.
- Run `kilo run` followed by `kilo run -c`. Check that both requests search the same session, the model sees the profile, and the second capture includes only new turns.
- Use `kilo serve` on loopback with three prompts and a manual `POST /session/:id/summarize` before the third. Check session history arguments, one commit before compaction, and a second commit after the last turn at disposal.
- Return 503 for message writes, delete the test session and restore the endpoint before starting a new session. Expect the original turn IDs to replay before the queued commit.
