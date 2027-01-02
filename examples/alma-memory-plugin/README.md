# OpenViking Memory Plugin for Alma

Cross-machine shared memory for [Alma](https://alma.now), backed directly by the [OpenViking](https://github.com/volcengine/OpenViking) REST API.

## Features

- **Zero-duplication auth**: Reads your existing `~/.openviking/ovcli.conf` (`url`, `api_key`, optional `account`, `user`, `actor_peer_id`, `extra_headers`) directly — no secrets stored in Alma settings.
- **Automatic per-turn recall** (`chat.message.willSend` + `chat.system.transform`): Concurrently fetches your `profile.md` (cached for 10 min) and semantically relevant memories via `/api/v1/search/find`, injecting an `<openviking-context>` block into `systemPrompt` without polluting user message bubbles. Fails open on timeout or network error.
- **Automatic conversation capture & commit** (`chat.message.didReceive` + `thread.activated` + `app.willQuit`): Appends completed `(user, assistant)` turns to OpenViking session `alma-<threadId>` asynchronously and commits dirty sessions on thread switch or app quit.
- **Native AI tools**:
  - `search` — semantic search across OpenViking memories and resources
  - `read` — read full content of any `viking://` URI
  - `remember` — persist an important fact/preference/decision immediately and commit
  - `status` — inspect OpenViking connectivity, resolved user space, and pending sessions
- **Command palette action**: `Check OpenViking Connection` (`openviking-memory.status`).

## Prerequisites

Configure `~/.openviking/ovcli.conf` (shared with OpenViking CLI and other agent integrations):

```json
{
  "url": "http://127.0.0.1:1933",
  "api_key": "<your-api-key>"
}
```

## Configuration

Available under **Settings → Plugins → OpenViking Memory**:

| Setting | Default | Description |
| --- | --- | --- |
| `openviking.configPath` | `~/.openviking/ovcli.conf` | Path to OpenViking CLI config JSON |
| `openviking.autoRecall` | `true` | Inject relevant memories into `systemPrompt` before each turn |
| `openviking.autoCapture` | `true` | Capture completed turns into OpenViking sessions |
| `openviking.autoCommit` | `true` | Commit dirty sessions on thread switch and quit |
| `openviking.recallLimit` | `6` | Max memories injected per turn (`1–20`) |
| `openviking.minScore` | `0.35` | Minimum relevance score (`0–1`) |
| `openviking.recallTimeoutMs` | `3000` | Timeout in ms for per-turn recall |
| `openviking.sessionPrefix` | `alma` | Prefix for OpenViking session IDs |

> Tip: When using OpenViking across multiple machines, you can disable Alma's built-in local memory extraction under **Settings → Memory** to avoid duplicate memory systems.

## License

MIT
