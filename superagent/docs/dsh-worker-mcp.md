# Extra MCP tools for DSH workers

For the DSH shared host, create `dsh/worker-mcp.json` under the instance data directory (the directory containing its state database):

```json
{
  "mcpServers": {
    "my_tools": {
      "command": "/absolute/path/to/mcp-server",
      "args": ["--stdio"]
    },
    "remote_tools": {
      "transport": "streamable-http",
      "url": "https://example.com/mcp"
    }
  }
}
```

Replace the examples with your own servers. Use an absolute executable path on Windows too; a JavaScript entry needs Node as the command and the entry path in args. Native DSH MCP options such as env, cwd, headers and timeouts are accepted. Treat this file as trusted operator configuration; keep credentials private.

Finish active tasks and restart the instance after changing the file. The host reads one snapshot at startup. A missing file means no extra servers. Invalid configuration or a server startup failure fails setup instead of silently omitting tools.

By default only Worker sessions and their native subagents load these servers. Router can opt into individual servers using `ovsa dsh plugin set router`; it never inherits the Worker selection. Tools appear as `mcp__my_tools__<tool>`; native MCP tool-list refreshes stay within the selected session scope. Connections are disposed with their owning sessions.

The name `personal_agent` is reserved for OVSA's role-authorized Core bridge. Extra MCP servers cannot replace that bridge. This setting controls DSH tool exposure; it is not an OS sandbox and does not configure other runtimes. Do not add the same servers to a shared/global DSH profile.
