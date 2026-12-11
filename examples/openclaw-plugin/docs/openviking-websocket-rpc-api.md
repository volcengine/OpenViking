# OpenViking MCP tools and Gateway RPC

OpenViking tools now come from the server's `/mcp` catalog. The plugin no longer registers a local `ov_*` tool set or a recall-trace HTTP API.

OpenClaw exposes server tools as `openviking__<tool>`. Their input schemas and availability depend on the connected server and the caller's tool policy. Use live discovery rather than copied legacy `tools.invoke` payloads.

## Requester context

The plugin registers a connection resolver for the server name `openviking`. OpenClaw supplies the verified requester sender ID and the resolver returns the configured server URL and headers. This connection is unavailable without a sender and on CLI backends.

A Gateway operator connection or a synthetic session key does not establish a requester identity by itself. A standalone WebSocket `tools.effective` or `tools.invoke` request is therefore not an acceptance test for this integration. Consult your OpenClaw version's Gateway RPC schema and requester delivery rules before building an RPC client.

## Verify the supported path

1. Run `openclaw openviking status --json` to check plugin configuration and server health.
2. Use an existing channel session with a real sender and a supported agent backend.
3. Inspect its effective tools for `openviking__search` and invoke it with the schema shown by the host.
4. If tools are absent, inspect `bundle-mcp` / `group:plugins` permissions, exact server tool rules, per-agent restrictions, and sandbox policy.

A health check alone does not prove the MCP connection, tool policy, or a full agent turn works. Never include API keys or resolved authentication headers in diagnostic output.

For exact conversation details, use `openviking__session_history` with the explicit OpenViking session ID from the injected context. For recall diagnostics, use Gateway debug logs; the former trace/query commands and routes have been removed.
