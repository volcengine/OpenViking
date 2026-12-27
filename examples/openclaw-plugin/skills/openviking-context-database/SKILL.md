---
name: openviking-context-database
description: Use the OpenViking server's MCP tools from OpenClaw to search and read memory, resources, skills, and original conversation history, submit explicit memories, or import resources and skills. For plugin installation use install-openviking-memory.
metadata:
  openclaw:
    requires:
      plugin: "@openviking/openclaw-plugin"
---

# OpenViking context database

Use the tools actually registered by OpenClaw. This plugin connects to the server's MCP catalog, exposed as `openviking__<tool>`. The server owns tool schemas; do not reuse legacy plugin parameter names or invent unavailable tools.

## Tool selection

| Intent | Tool |
| --- | --- |
| Fast semantic lookup | `openviking__find` |
| Retrieval with optional session context or deeper analysis | `openviking__search` |
| Read exact search-result content | `openviking__read` |
| Browse siblings or directory structure | `openviking__list` |
| Submit an explicit fact/preference for memory extraction | `openviking__remember` |
| Search/read original conversation messages | `openviking__session_history` |
| Import documents, URLs, or repositories | `openviking__add_resource` |
| Install/update a skill | `openviking__add_skill` |

For Rule checks, follow the bundled `openviking-rule-search` skill. Use only a Python SDK or trusted HTTP client already authorized for the same server and requester. With built-in MCP alone, report the check as unavailable. Never substitute general search.

For search, use `target_uri` to scope a list-mode query. Read exact `viking://` result URIs through the server; these are not local paths. For session history, supply the explicit OpenViking session ID from the injected context. Native MCP does not fill it automatically.

`openviking__remember` accepts `messages` with `role` and `content` and submits extraction in the background. Report the returned status faithfully. A submitted task does not prove the server has created or updated a memory.

Import resources or skills only when the request calls for it; retrieval is not an import request. Plugin-local file packing/upload is gone. Use sources reachable by the server and its documented upload mechanism. Do not treat an OpenClaw machine's local path as a remote file. For deletion, select the exact URI from evidence and follow the registered server tool's schema and the user's authorization.

## Identity and automatic behavior

OpenClaw owns history and compaction. Automatic recall uses `before_prompt_build` and requires conversation access; capture uses the shared flow. The default peer is the sender, including the owner. Explicit `none` remains unscoped. `assistant` capture/recall use the agent peer, while MCP tools do not carry an agent peer. Different channels' sender IDs stay separate.

Tools are available only with a requester sender and a supported backend; CLI backends do not get this requester-scoped connection. Tool visibility also depends on host `bundle-mcp` / `group:plugins` policy and sandbox restrictions.

## Diagnose missing context

Run `openclaw openviking status --json`. Check the conversation-access grant for missing automatic recall; check requester identity and host tool policies for missing tools. Inspect Gateway logs with `OPENVIKING_DEBUG=1` when necessary. Recall traces and runtime query overrides are removed.

Normal commits are controlled by server session policy, with explicit commits at end/compaction. Idle commits require the server's `memory.session_auto_commit.enabled`. Capture is at least once; a lost acknowledgement may duplicate a message. Do not claim exact-once capture or completed extraction from a submission result.

Keep API keys and tenant credentials out of responses and reports. See [the plugin reference](../../docs/openviking-plugin-reference.md) for configuration and migration details.
