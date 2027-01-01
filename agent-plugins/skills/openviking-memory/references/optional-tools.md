# Optional OpenViking MCP tools

Tools listed here are not part of the core set: whether they exist depends on
the server version and hosting mode. Only read the sections for tools that
actually appear in this session's registered tool list, and never call one
that is absent — SKILL.md's core loop works without any of them.

Availability summary:

| Tool | Server requirement | Managed cloud service |
|---|---|---|
| `rm`, `mv` | Current open-source server | Check the registered tools. Older deployments may only offer `forget` for deletion |
| `tree` | ≥ 0.4.14 | after the cloud rolls to 0.4.14 |
| `write`, `edit` | ≥ 0.4.14 | after the cloud rolls to 0.4.14 |
| `list_watches`, `cancel_watch` | Legacy deployments only, if registered | not exposed |

## `tree(uri, level_limit?)`

Directory tree of a `viking://` scope, deeper than one `list` level. Use it to
orient inside an unfamiliar scope before deciding what to `read`; prefer
`list` for a single known directory — it is cheaper.

## `write(uri, content, mode?)` and `edit(uri, ...)`

Exact-document persistence at a known URI, complementing `remember` (which
lets the server file extracted memories on its own):

- `write` replaces, appends to, or creates a file. Creating requires the
  parent directory to exist.
- `edit` performs targeted string replacement inside an existing file. Prefer
  `edit` over rewriting whole files, and re-`read` the file first if your copy
  of its content might be stale.

Use them for notes you author under `viking://~/` (your own user root) or
`viking://resources/`. A file, URL, or repo the user hands you goes through
`add_resource`, and a skill through `add_skill`: `write` skips parsing and
installation. When neither tool is registered, fall back to `remember` as
SKILL.md describes.

## `rm(uri, recursive=false)` and `mv(from_uri, to_uri)`

`rm` follows the caller’s filesystem permissions. `mv` accepts only paths
below resource and memory roots. For installed skills, follow the
`openviking-skills` deletion steps to verify the exact installation.

- Verify the exact URI with a read-only tool if needed. Show the user the URI
  and deletion scope. Only call `rm` (or `forget` on older servers) after
  approval. Both delete immediately. Set `recursive=true` only with explicit
  approval to delete the entire subtree. Never retry automatically.
- To move or rename an item, pass the full destination URI, including the
  final name, as `to_uri`. Like `ov mv`, this merges directories and overwrites
  files at matching paths.

## Legacy watch tools

On older deployments, `list_watches()` lists auto-refresh subscriptions and
`cancel_watch(to_uri)` stops one by its target URI. Use these tools only if
registered and cancel only the specific watch the user requested.
