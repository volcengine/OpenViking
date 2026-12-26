---
description: "Use OpenViking for persistent context in Hermes Agent."
---

# Hermes

> **Recommended: connect through [OpenViking Context API](gateway/overview.md).** Turn the plugin below off, point the model base URL at the gateway, and use a gateway key instead of the provider key. The gateway then recalls context for each new user message and saves the conversation. The [upstream](gateway/studio-management.md#upstreams) needs its own provider API key, so a subscription login cannot be used. Settings are in [Connect clients](gateway/connect-clients.md#openclaw-and-hermes), with [Get started with OpenViking Context API](gateway/overview.md) for a first key; [Gateway or plugin?](gateway/overview.md#gateway-or-plugin) covers which fits better. The official page is [openviking.ai/gateway](https://openviking.ai/gateway).

Use OpenViking for persistent context in [Hermes Agent](https://hermes-agent.nousresearch.com/).

## Get started

Run these commands in the Hermes profile you want to use:

```bash
hermes plugins install openviking --enable
hermes memory setup openviking
hermes
```

Accept the dependency prompts during installation. If your Hermes release still
includes OpenViking, skip the install command. That release uses its built-in
copy and does not provide Quick Local.

Hermes uses conversation history to follow the current chat. OpenViking keeps useful context for later chats. Shared context is not linked to a sender.

Choose **Personal Agent** to recall shared context and the current sender's context while keeping your conversation history settings. Choose **Shared Agent** to share history within each group or thread and recall all senders' context under the same OpenViking user. Shared Agent asks for confirmation.

Then choose a connection in **Hermes's own setup menu**:

- **OpenViking Managed Service** lets you choose **Volcengine** or **BytePlus**.
  Volcengine uses a fixed service URL and an API key from its
  [managed service](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=agent-integrations_05-hermes).
  For BytePlus, enter your OpenViking API key.
  See [BytePlus setup](../operate/deployment/cloud-providers.md).
- **Custom** connects using a service URL and credentials. It can also reuse
  a saved `ovcli.conf`.
- **Quick Local** installs a local server and embedding model. It reuses your
  supported Hermes language model for context extraction, which can use a remote API.

Older plugin versions use **OpenViking Service (VolcEngine Cloud)** for
Volcengine and **Custom** for BytePlus.

Setup also writes an HTTP MCP connection under `mcp_servers.openviking` in the profile's `config.yaml`. It asks before replacing an existing entry. API keys are referenced from the profile's `.env`, not copied into YAML; if a key exists only in `ovcli.conf`, setup asks you to move it to `.env`.

Automatic recall and capture run in a Node.js bridge, the npm package `@openviking/hermes-plugin` at the plugin's own version. Hermes offers to install it with the plugin, and setup installs Node.js and the bridge when they are missing or outdated; the runtime downloads neither. Without them, the plugin warns once and skips these automatic operations, while HTTP MCP tools remain usable.

## Automatic context and identity

The plugin maps Hermes callbacks to the shared OpenViking flow. `prefetch` supplies `<openviking-context>` before a model call; `sync_turn` captures the turn. The first prompt includes profile context, and a sender's first appearance adds its peer profile. Hermes still manages its own conversation history and compression, and the plugin continues to mirror Hermes's native context additions, replacements, and removals.

User messages from chat platforms carry `<platform>.<sender>` as their peer; assistant messages carry the configured agent peer. CLI turns carry no peer. With `recall_scope: peer`, recall includes shared user context and the current sender's context; `shared` and an unset scope search across peers. Peers organize context within an OpenViking user, rather than authorizing access between users.

The server commits at **20,000 pending tokens** by default and according to its idle policy. The plugin also commits at session end and before compression; reset, branch, and resume transitions end the old session and start the new one. Idle commits require `memory.session_auto_commit.enabled=true` on the server. Captured context becomes available for recall after extraction finishes.

Retryable writes go to a profile-specific offline queue under `$HERMES_HOME/openviking/`. Delivery is at least once; a lost acknowledgement can cause duplicates when a write is retried. Cron, subagent, and flush contexts can recall, but skip automatic capture, commits, and native context mirroring. Their MCP tools remain available, including write tools; these explicit calls are separate from automatic capture.

## Inline images

Set `capture_images: true` under `memory.openviking` in the Hermes profile to include inline PNG, JPEG, GIF and WebP data URLs in captured user messages with retained text (server v0.6.0+). This is off by default. Hermes falls back to cleaned text alone if the transcript text differs. File paths, web URLs and image-only turns are skipped. Each message can include four distinct images up to 4 MiB each, with 8 MiB total per capture pass.

Only enable this for images you can share with your server. Text filters cannot redact pixels. The offline retry queue can hold image bytes and the server can retain them in the user's memory bucket.

## Tools

The server supplies all tools over HTTP MCP with names such as `mcp__openviking__search`, `mcp__openviking__remember`, `mcp__openviking__add_skill`, and `mcp__openviking__session_history`. Tool calls use the configured agent peer across platforms, while automatic actor-scoped recall uses the current sender. The plugin does not maintain its own tool catalog or delete restrictions: the server's permissions and tool schemas apply.

The old client-side packaging of local files and directories is gone. For a remote server, use a remote URL or the server's upload flow; passing a client-local path alone does not upload it.

## Quick Local

Quick Local retains its local server setup, startup, restart, and package management. The server keeps running after Hermes exits; ordinary chat uses the installed version without checking for updates. The wizard adds its HTTP `/mcp` connection and stores the dedicated `OPENVIKING_QUICK_LOCAL_API_KEY` in the profile's `.env`.

Writes made while the local server starts can be queued and replayed at the next session start. A CLI session opened before the server is ready may have no OpenViking tools: run `/reload-mcp` once it is ready. If Quick Local changes its port because the old one is occupied, rerun setup to update the MCP URL.

See the [plugin guide](https://hermes-agent.nousresearch.com/docs/plugins/openviking) for supported models, server controls, and runtime upgrades.

## Check status

```bash
hermes memory status
```

`available` means the provider is configured. It does not confirm server
health or successful context extraction.

## Update and migrate to 3.0 {#upgrade-notes}

```bash
hermes plugins update openviking
hermes memory setup openviking
```

**Run setup once after upgrading, including for Quick Local.** It adds the MCP connection that replaces the plugin's old tools. Without this step the new plugin has no OpenViking tools and adds a setup notice to its context. Restart Hermes or the gateway after setup. Connection settings and existing server data are preserved.

- Replace `viking_*` names in prompts and skills with `mcp__openviking__*`; browse the server's tool list for exact names and arguments. The server now exposes its full catalog, including writes in cron and subagent contexts.
- Automatic capture now includes the plugin's own tool calls and results. Submission thresholds are enforced by the server instead of client polling.
- `recall_full_read_limit`, `recall_resources`, `recall_request_timeout_seconds`, and `recall_max_injected_chars`, plus the old leaf-result score boost, are retired.
- Automatic recall sends the same request as the other OpenViking plugins. It draws on events, entities, preferences, experiences, resources, and skills. Case and trajectory memories, which a server writes only with agent evolution enabled, are no longer injected automatically; the `search` tool still finds them.
- An unset `recall_scope` now means `shared`, with no actor peer on recall; it previously used the agent actor without an explicit scope.
- The plugin recovers old pending-commit markers for one migration version, filtered by connection, then removes the recovered markers.

To update a Quick Local server, rerun setup and select Quick Local. When a Hermes update removes its older bundled provider, it attempts to install the catalog plugin for profiles already using OpenViking; if that fails, run the install command above. The 3.0 behavior described here belongs to the catalog plugin, not the old bundled provider.

## More information

- [Plugin guide](https://hermes-agent.nousresearch.com/docs/plugins/openviking)
- [Capability reference](plugin-development.md)
- [Server deployment](../operate/deployment/self-hosted.md)
- [API keys](../operate/security/authentication.md)
