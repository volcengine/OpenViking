---
description: Register Streamable HTTP MCP servers, mount tools as searchable Live Context nodes under viking://, sync catalog revisions, and arrange nodes with CLI, Context as Code, and Studio.
---

# Live Context

**Live Context** binds a remote MCP tool and preset arguments to a searchable Markdown node under `viking://resources/...`. Agents discover the node through ordinary semantic retrieval and read it in full; OpenViking resolves credentials, calls the upstream MCP tool at read time, and returns the node descriptor followed by `## Live Result`.

- **Pre-mount as Live Context** for frequent queries with stable arguments (project status, pending queues, health metrics) so agents do not need upstream URLs, credentials, or tool schemas.
- **Use dynamic discovery** (`find_mcp_tools` + `invoke_mcp_tool`) for infrequent queries whose arguments vary per question, or for write-capable tools.

For full REST, SDK, and credential-extraction contracts, see [Live Context and MCP API](../reference/api/live-context-and-mcp.md). For connecting MCP clients to OpenViking itself, see [MCP Clients](../agents/mcp.md).

## Core Model and Security Boundaries

```text
Remote Streamable HTTP MCP Server
        |  ov mcps validate / add / sync
        v
Tool Catalog: viking://~/tools/<server>/<tool>.json
          or  viking://agent/tools/<server>/<tool>.json
        |  ov mcps mount + preset arguments
        v
Live Node: viking://resources/<project>/<node>.md
        |  complete read (offset=0, limit=-1)
        v
OpenViking resolves credentials -> calls upstream Tool -> appends ## Live Result
```

Requirements and guardrails:
- **Streamable HTTP only**: Only Streamable HTTP MCP servers are supported. Plain HTTP does not encrypt transport — assess exposure risks for credentials and tool payloads.
- **Naming**: Server names allow `[A-Za-z0-9_-]` up to 64 characters; tool names must be valid OpenViking filenames.
- **Managed roots**: `viking://~/tools` (user-private) and `viking://agent/tools` (account-shared) are managed directories. Ordinary content writes (including batch writes) and `mkdir`, `rm`, `cp`, or `mv` cannot modify them; use `ov mcps`.
- **Shared MCP management**: Users may register shared MCP servers, but only the creator or an account administrator can sync or remove them. Other users can discover and invoke them. This rule applies whether resource ACL is enabled or disabled.
- **Credentials**: Headers and URL query credentials are extracted into the caller's Privacy space; each caller of a shared MCP configures their own credentials. Pass secrets via environment variables and never commit them.
- **No automatic retries**: Live reads and `invoke` calls may trigger external effects, so OpenViking does not automatically retry calls with unknown outcomes (the `retry` block in descriptors is reserved metadata).
- **Schema validation**: Preset mount arguments are validated against the tool's `inputSchema`. Never edit mounted Markdown files directly — mounts are also tracked by account in the workspace SQLite database `_system/live_context/live_context_nodes.db`.

## Quick Walkthrough with the Sample MCP Server

Verify the full loop locally by mounting a `project_status` tool, changing its backing data from `3` to `1`, and reading the same URI again without remounting.

### Prerequisites

- OpenViking service and CLI supporting live context (`ov mcps --help`, `ov health`, `ov mcps list`). In `api_key` mode, use a User or Admin key with write access to `viking://resources/` (a Root key cannot perform data operations).
- Python 3.10+ and [uv](https://docs.astral.sh/uv/getting-started/installation/). If OpenViking runs remotely or in a container, expose a reachable Streamable HTTP URL instead of `127.0.0.1`.

### 1. Start the sample server, validate, and register

Download the [live context sample package](/quickstart/live-context-demo-v1.zip) and start the local MCP server (serves `http://127.0.0.1:8765/mcp`; pass `--port 18765` if 8765 is busy):

```bash
unzip live-context-demo-v1.zip
cd live-context-demo
uv run live-context-demo.py
```

In a second terminal in the same directory, validate discovery, register the server, and mount the node:

```bash
ov mcps validate '{"mcpServers":{"onboarding-live-v1":{"url":"http://127.0.0.1:8765/mcp"}}}'
ov mcps add '{"mcpServers":{"onboarding-live-v1":{"url":"http://127.0.0.1:8765/mcp"}}}' --wait
ov mcps show onboarding-live-v1

ov mcps mount \
  viking://~/tools/onboarding-live-v1/project_status.json \
  viking://resources/onboarding-live-context-v1/status.md \
  --title "Lighthouse pending feedback" \
  --description "Query the current pending feedback count for the Lighthouse demo project." \
  --args '{"project":"Lighthouse"}' \
  --wait

ov mcps mounts --mcp onboarding-live-v1
```

### 2. Search, read, update upstream data, and re-read

```bash
# Find by business question without knowing the upstream tool name
ov find "How many pending feedback items does Lighthouse have now?" \
  --uri viking://resources/onboarding-live-context-v1

# Complete read triggers the upstream tool -> returns pending_feedback: 3
ov read viking://resources/onboarding-live-context-v1/status.md

# Update the backing file and read the exact same URI -> returns pending_feedback: 1
printf '%s\n' '{"pending_feedback":1}' > status.json
ov read viking://resources/onboarding-live-context-v1/status.md
```

"Live" means every complete read queries the upstream on demand; data does not push automatically and previously generated agent answers do not refresh themselves.

When finished, remove the demo server and its associated live context nodes together:

```bash
ov mcps remove onboarding-live-v1 --unmount
```

## Managing Servers, Sync, and Mounts (`ov mcps`)

### Private vs account-shared spaces

By default, `ov mcps add` registers into `viking://~/tools` (private). Pass `-p viking://agent/tools` to share across the account. Construct JSON with environment variables so tokens stay out of shell history or files:

```bash
MCP_TOKEN='replace-me'
ov mcps add -p viking://agent/tools --wait "$(jq -cn \
  --arg token "$MCP_TOKEN" \
  '{mcpServers:{weather:{url:"https://mcp.example.com/mcp",headers:{Authorization:("Bearer " + $token)}}}}')"
```

Space resolution rules:
- Without `-p`, `ov mcps list` and `ov mcps find` merge private and shared spaces.
- Without `-p`, `show`, `status`, `sync`, and `remove` prefer the private server and fall back to the shared server only when the private name does not exist (errors on a private server do not fall back). Passing `-p` explicitly disables fallback.
- `ov mcps mounts` always queries both spaces, including with `--mcp <name>`; `-p/--uri` filters by live context node URI or directory, not by tools root. Mounts remain queryable after their MCP is unregistered.

### Synchronizing upstream changes

When an upstream MCP server changes its tools, sync its catalog (`--wait` waits for indexing):

```bash
ov mcps sync -p viking://agent/tools weather --wait
ov mcps mounts --status REVIEW,INVALID,REMOVED,UNKNOWN
```

`revision` tracks the full upstream tool definition, while `input_revision` hashes the tool name and `inputSchema` (description-only changes refresh the catalog without flagging mounts). `sync` never deletes affected live nodes automatically; resolve flagged mounts explicitly:

| Mount status | Meaning | Action |
| --- | --- | --- |
| `VALID` | `input_revision` matches the catalog | No action needed |
| `REVIEW` | `input_revision` changed, but preset args still match the schema | Review semantics and remount to confirm |
| `INVALID` | New schema rejects preset args | Update args and remount |
| `REMOVED` | Tool disappeared upstream | Rebind to a replacement or `ov mcps unmount` |
| `UNKNOWN` | Local catalog definition unavailable | Inspect server registration and re-sync |

### Removing a server

`ov mcps remove <name> [-p <tools-root>]` refuses removal with `CONFLICT` when associated mounts exist. Add `--unmount` to remove all associated live context nodes and mount records before removing the server. Same-named MCPs in other spaces are unaffected.

```bash
ov mcps remove -p viking://agent/tools weather --unmount
```

## Read Semantics and Dynamic Agent Discovery

Live execution runs **only on a complete read** (`offset=0, limit=-1` in REST/CLI, or default MCP `read`):

- **Side-effect-free browsing**: `find`, `search`, `list`, `tree`, paginated reads, and raw reads (`read?raw=true` / `read(raw=true)`) return stored descriptors only and **never** call the upstream tool.
- **Read-only guard**: Tools without annotations are treated as read-only. Tools explicitly marked `readOnlyHint: false` or `destructiveHint: true` are rejected by `read` (returning the mounted URI and arguments so the caller can invoke them explicitly).
- **Direct CLI/MCP dynamic tools**: The CLI provides `ov mcps find "<query>"` and `ov mcps invoke <tool-uri> --args '{...}'`. The OpenViking MCP endpoint exposes `find_mcp_tools(query, limit=10)` and `invoke_mcp_tool(tool_uri, arguments={}, timeout_seconds=None)` (default timeout 60s) without exposing control-plane registration or mounting.

## Declarative Arrangement: Context as Code and Studio

### Python SDK and `ContextArranger`

Python, Go, and TypeScript SDKs expose MCP registration, discovery, invocation, single/batch mount (`batch_mount_mcp_tools` / `batch_unmount_mcp_tools`), and sync. Python also provides declarative **Context as Code (CaC)** via `ContextArranger`:

```python
import os
from openviking_sdk import ContextArranger, SyncHTTPClient

client = SyncHTTPClient(
    url=os.environ.get("OPENVIKING_URL", "http://127.0.0.1:1933"),
    api_key=os.environ.get("OPENVIKING_API_KEY"),
)
client.initialize()

arranger = ContextArranger(
    client,
    name="weather-live-context",
    root_uri="viking://resources/arrange",
)
arranger.live_context(
    "beijing-weather.md",
    tool_uri="viking://agent/tools/weather/current.json",
    title="Beijing Weather",
    arguments={"city": "Beijing"},
    tags=["domain=weather"],
)
arranger.file(
    "weather-guide.md",
    content="# Weather guide\n\nUse beijing-weather.md to query the current Beijing weather.\n",
    tags=["domain=weather"],
)
raise SystemExit(arranger.main())
```

Run the generated CLI workflow:

```bash
python arrange.py plan --output json
python arrange.py apply --dry-run
python arrange.py apply --wait
python arrange.py apply --prune --wait
```

`ContextArranger` rules:
- `file(path, content, tags=...)` declares a static text file, including Markdown; `live_context(...)` declares an MCP live node. One arrangement can manage both types.
- Static files are written with their complete declared content and updated when content or tags change. Manual edits to stored content also appear as `UPDATE` in `plan`.
- `plan` computes `CREATE`, `UPDATE`, `DELETE`, `UNCHANGED` (hidden unless `--show-unchanged`), and `CONFLICT` (target exists but is not owned by this arrangement).
- `apply` creates and updates only, marking removals as `PENDING DELETE`; pass `--prune` explicitly to delete nodes owned by this arrangement (`ov-cac-owner`, `ov-cac-kind`, and fingerprint tags).
- `root_uri` may be under shared `viking://resources` or canonical private `viking://user/<user_id>/resources`. Never reuse the same arrangement name across overlapping roots with different declarations.

One `ContextArranger` manages only its owner-tagged static files and live nodes below `root_uri`. Changing between a static file and a live node at the same URI is a conflict; delete the original resource before declaring the new type.

### Studio Arranger

The **Arranger** page in OpenViking Studio shares the same APIs and mount database:
- Browse/search synchronized tools, fill preset args from `inputSchema`, create/update/remove live nodes, and inspect tool-to-node links in a context graph.
- Preflight target paths before mutation, keep up to 20 recent paths per connection/identity, and automatically update mounts when renaming, moving, or copying directories.
- Status badges color-code health from the local Tool Catalog (green = valid, amber = review, red = invalid/removed, gray = unknown) and auto-refresh directory/mount metadata every 15 seconds (refresh live tool results manually).

## Troubleshooting

| Symptom | Common cause | Action |
| --- | --- | --- |
| `validate` or `add` fails | Non-Streamable HTTP server, unreachable URL (e.g. `127.0.0.1` from a container), or bad headers | Check reachability from the OpenViking server and retry `ov mcps validate` |
| `ov find` misses a mounted node | Background indexing incomplete or wrong `--uri` scope | Confirm mount via `ov mcps mounts`, wait for indexing (`--wait`), and verify scope |
| `ov read` returns only the descriptor | Paginated read or `raw=true` | Use a complete read (`ov read <uri>`) without pagination |
| `ov read` reports tool is not read-only | Tool declares `readOnlyHint: false` or `destructiveHint: true` | Call explicitly via `ov mcps invoke` or MCP `invoke_mcp_tool` |
| CaC reports `CONFLICT` or skips delete | Existing node owned elsewhere, or `--prune` omitted | Pick another URI / migrate deliberately; run `apply --prune` after checking `PENDING DELETE` |

## Related Documentation

- [Live Context and MCP API](../reference/api/live-context-and-mcp.md) — full REST endpoints, SDK methods, and credential handling
- [MCP Clients](../agents/mcp.md) — connecting external agents to OpenViking's MCP endpoint
- [Agent Onboarding](../agents/onboarding.md) — letting an agent discover and read live nodes
- [CLI Setup](../getting-started/cli.md) & [Web Studio](../getting-started/studio.md) — installing `ov` CLI and opening Studio
