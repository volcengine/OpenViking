# OpenViking context for Hermes

OpenViking adds durable context to Hermes: automatic conversation capture, relevant context before each turn, and the OpenViking server's MCP tools. Hermes's native memory writes are mirrored into OpenViking by default. Set `memory.openviking.mirror_native_memory` to `false` to keep native edits local.

Install this directory with Hermes and run its setup wizard:

```bash
hermes plugins install /path/to/OpenViking/examples/hermes-plugin
hermes memory setup
```

Select OpenViking. The wizard supports a managed service, your own server, an existing OpenViking CLI profile, or Quick Local. Automatic capture and recall run in a small Node bridge, the npm package `@openviking/hermes-plugin` at the exact version this plugin's `package.json` pins. Hermes offers to install it when you install the plugin; the wizard installs it too when it is missing or outdated, using Hermes's Node and npm. Hermes releases without plugin Node dependency support (0.21.x) cannot do either; there the wizard prints the `npm install` command to run in the plugin directory. The wizard then adds `mcp_servers.openviking` to the active profile's `config.yaml`. An existing entry is replaced only after confirmation. Restart Hermes or use `/reload-mcp` after configuring tools.

Setup gives remote MCP servers `trust: untrusted`; their tools follow Hermes's approval policy, including in cron and delegated agents. Plain HTTP loopback servers, including Quick Local, retain `trust: full`. For an existing remote entry, rerun setup and confirm replacement, or add the field before restarting or using `/reload-mcp`:

```yaml
mcp_servers:
  openviking:
    url: https://your-openviking-server/mcp
    trust: untrusted
    # Keep the headers configured for this connection.
```

## Upgrading to 3.0.0

**Run `hermes memory setup` once after upgrading**, including Quick Local installations. This installs the Node bridge that automatic capture and recall now need and connects the server's tools; without it neither works. The plugin adds a visible setup reminder to its system prompt and logs it once. Runtime never rewrites your MCP configuration.

- Tool names change from `viking_*` to `mcp__openviking__*`. The server supplies the complete catalog, including `search`, `read`, `remember`, `rm`, `mv` and `write`. Check `tools/list` for the available names. Older servers may expose `forget` instead of `rm`. They are available in cron and delegated agents too; the automatic-capture restriction on those contexts does not restrict tools. Hermes's MCP include/exclude settings remain available to users.
- Local file/directory packing from the old `viking_add_resource` tool is removed. Remote servers cannot receive local uploads through that removed plugin tool.
- Automatic capture now uses the shared OpenViking flow and includes results from OpenViking tools, like other supported hosts.
- Commits use the server's session policy: 20,000 pending tokens by default, plus the shared idle timeout. Session end and pre-compression request a commit. Idle extraction requires `memory.session_auto_commit.enabled` on the server.
- An unset `recall_scope` now means `shared` (all peers). Previously it implicitly used the configured assistant actor without an explicit scope.
- `recall_full_read_limit`, `recall_resources`, `recall_request_timeout_seconds` and `recall_max_injected_chars`, together with leaf-hit ranking bonuses, are retired. Shared flow owns retrieval and formatting.
- Automatic recall sends the same request as the other OpenViking plugins. It draws on events, entities, preferences, experiences, resources and skills. Case and trajectory memories, which a server writes only with agent evolution enabled, are no longer injected automatically; the `search` tool still finds them.
- Old pending-session markers are recovered for one release by directly committing through their matching connection. Markers for other connections or live owners remain untouched.

## Peers and sessions

Hermes session IDs are used unchanged. Gateway user turns carry `<platform>.<sender>`; assistant turns carry the configured `agent`. CLI turns have no peer. `recall_scope: peer` reads as the current sender; `shared` and an unset scope read without an actor peer. Missing sender identity never falls back to the process directory or another profile.

Automatic writes skip cron, subagent and flush contexts; recall remains available. Compression resets profile injection. Hermes orders end-of-turn writes; the plugin does not detach another writer. Native memory mirroring retains its exact-entry replacement and removal behavior.

## Quick Local

Quick Local retains its private OpenViking runtime, local embedding model, persisted Hermes model connection, and profile-local data. The runtime starts or restarts the server as needed. Data and configuration live under `$HERMES_HOME/openviking/`; the server log is `$HERMES_HOME/logs/openviking-server.log`.

```bash
hermes openviking local status
hermes openviking local start
hermes openviking local stop
hermes openviking local restart
```

New instances prefer ports 1934–1953; existing instances may keep 1933. The server survives Hermes exit. Setup stores its root key in the profile `.env` as `OPENVIKING_QUICK_LOCAL_API_KEY`; MCP contains only that variable's placeholder. Switching to another deployment removes the dedicated variable. If a foreign listener forces a port change, rerun setup to refresh the MCP URL.

Turns captured while the local server starts are queued for replay at the next session start or compaction restart. MCP discovery can finish before a cold local server is ready; if tools are absent, run `/reload-mcp` after the server becomes available.

Automatic context needs Node and the bridge. If either is missing, or the bridge version differs from the plugin's, the plugin logs one warning naming `hermes memory setup openviking` and skips automatic capture/recall; HTTP MCP tools continue to work. Setup that cannot install the bridge says so and still saves the connection and tools. Each Node process is killed and reaped within seven seconds, below Hermes's eight-second prefetch cap.

See [CONFIGURATION.md](CONFIGURATION.md) for settings and credentials and [DEVELOPMENT.md](DEVELOPMENT.md) for architecture and validation.
