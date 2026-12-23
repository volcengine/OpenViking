---
description: "Use OpenViking as QwenPaw’s long-term memory backend, choose a commit policy, and verify recall across chats."
---

# QwenPaw

With [QwenPaw’s OpenViking memory plugin](https://github.com/agentscope-ai/QwenPaw/tree/main/plugins/memory/openviking), your agent can recall relevant memories automatically in a new chat or look them up on request with `memory_search`.

The plugin sends conversation text and search queries to the OpenViking service you specify over its REST API. Use a trusted endpoint.

## Prerequisites

- [QwenPaw](https://github.com/agentscope-ai/QwenPaw) `2.3.0b3` or later for plugin version `1.0.1`.
- An OpenViking service reachable from QwenPaw. If you host it yourself, follow the [quickstart](../getting-started/quickstart.md) to configure an embedding model and a VLM for memory extraction.
- An [OpenViking API key](../operate/security/authentication.md) for the intended user. Do not use your model provider’s API key.

## Install the plugin

In the QwenPaw console, search for **OpenViking Memory** under **Official Plugins**. Install it and make sure it is enabled.

Alternatively, run this command in the environment where QwenPaw runs to install a specific version:

```bash
qwenpaw plugin install https://download.qwenpaw.agentscope.io/files/plugins/memory/memory-openviking/memory-openviking-1.0.1.zip
```

To install from source, see the [QwenPaw plugin README](https://github.com/agentscope-ai/QwenPaw/blob/main/plugins/memory/openviking/README.md).

## Connect to OpenViking

1. Open **Configuration** for your agent and set **Long-term Memory Management Backend** to **OpenViking**.
2. Under **OpenViking Memory Configuration**, enter the **Server Endpoint** and the OpenViking user key in **Tenant API Key**.
3. Under **Auto Memory Search**, leave **Enable automatic recall** on. Choose a **Commit Policy** and save. For the first test, select **Commit every completed turn**.

If both services run directly on the same machine, the endpoint is usually `http://127.0.0.1:1933`.
If they share a Docker Compose network and the service is named `openviking`, use `http://openviking:1933`.

Automatic recall retrieves relevant memories before the model responds. Turning it off does not stop background writes or disable `memory_search`.
Each chat has its own session, but agents using the same OpenViking user identity may share long-term memories.

## Choose a commit policy

After each completed turn, the plugin appends new user and assistant text to the OpenViking session in the background. The policy determines **when those messages are committed**.

| Commit policy | When messages are committed | Best for |
| --- | --- | --- |
| Let OpenViking commit automatically (`auto`, default) | The server batches messages based on session activity, such as message count or idle time. | Everyday conversations with fewer commit requests. |
| Commit every completed turn (`every_turn`) | After each successful append, the plugin immediately requests a commit of all pending messages in the session. | Short chats and testing recall across chats. |

With `auto`, a session can trigger a commit when it exceeds 20 messages, not 20 turns. A commit triggered by message count leaves the last four messages in the active session for a later commit.
Automatic commits are at least 60 seconds apart.

The 300-second idle timeout only takes effect if the server enables `memory.session_auto_commit.enabled`. An idle commit archives all pending messages. See the [server configuration](../reference/config/server.md).

**A successful commit does not mean the memory is searchable yet.** A commit archives messages and starts [memory extraction](../features/memory-and-sessions.md) in the background. Extraction takes time, and not every message becomes a long-term memory.

## Verify recall across chats

### Save a test memory

Use the same agent and OpenViking user throughout. Select `every_turn`, enable automatic recall, and tell the agent:

> I maintain the Blue Spruce temperature gauge. Its device ID is LS-4827, and I check it every Wednesday.

Wait for the agent to reply and allow time for memory extraction. If the [OpenViking CLI](../reference/cli/ov.md) uses the same service and user identity, you can check whether the memory is searchable:

```bash
ov find "Blue Spruce temperature gauge" --uri viking://~/memories --read-content
```

### Test automatic recall

In QwenPaw, **start a new chat** and ask without giving away the answers:

> Without using tools, what is the device ID of the Blue Spruce temperature gauge, and what day do I check it?

Look for `LS-4827` and “Wednesday” in the answer. Check that the agent did not call `memory_search` on this turn.

### Test tool search

Disable automatic recall, save, and start another new chat:

> Use `memory_search` to look up the device ID and inspection day for the Blue Spruce temperature gauge.

Approve the search if QwenPaw prompts you. Expand the tool call and check the **tool output** for both facts. Restore your preferred recall setting and commit policy after the test.

## Troubleshooting

- **Connection failed**: Check the endpoint from the environment where QwenPaw runs. Inside a container, `127.0.0.1` points to that container.
- **Authentication failed**: Check that you entered the intended user’s OpenViking key and that writes and searches use the same identity.
- **No results in a new chat**: A short chat may not have triggered a commit under `auto`. Switch to `every_turn` and send a new fact. If the messages are already archived, check the server’s extraction tasks and model calls. A successful `/health` check alone does not confirm extraction.
