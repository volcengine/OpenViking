---
description: Use a view to narrow an agent's context to part of your own space, or to extend it to directories across users and accounts.
---

# Views

A **view** mounts several OpenViking source directories under one `viking://` root and organizes them as a virtual directory tree. A view changes only what an agent can see in OpenViking. It does not move any data. See the [Views API](../reference/api/views.md) for the management endpoints. Once a client selects a view, requests can reach or act on only the view's directory tree.

## Use Cases

| Use case | Approach |
| --- | --- |
| Let an agent work on a single project | Mount only the project directory, such as `viking://resources/project-a` |
| Give an agent read-only reference material | Mount the material and set its access to read only |
| Organize material under shorter paths | Give the source directory a new path in the view, such as `viking://docs` |
| Use material from another user on your team or from another team | Mount the corresponding directory in the view |

## Prerequisites

- The server uses SQLite for account storage (`storage.meta_store.provider` is `sqlite` in the [server configuration](../reference/config/server.md)). Other backends currently reject view management and access (support is planned).
- Connect the CLI as described in the [Quickstart](../getting-started/quickstart.md).
- To mount someone else's directory in a view, you also need the source user's API key.

## Walkthrough

### Write a View Definition

Suppose you need a view called `coding-view` that lets an agent see the following three directories:

```
viking://
├── user/      ← your own viking://user
├── docs/      ← viking://resources/our-docs in your account, read and write
└── related/   ← viking://resources/core-sdk in the alice_team account, read only
```

Write a YAML file that declares the view's name, description and mounts. The example above corresponds to the following `coding-view.yaml`:

```yaml
Name: coding-view
Description: My engineering view
Mounts:
  - From: viking://user
  - From: viking://resources/our-docs
    To: viking://docs
    Access: rw
  - From: viking://resources/core-sdk
    Account: alice_team
    To: viking://related
```

Each entry in `Mounts` mounts a source directory (`From`) at a path in the view (`To`). Omit `To` to keep the original path.

| Field | Required | Description |
| --- | --- | --- |
| `Name` | Yes | View name matching `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$` |
| `Description` | No | Description of the view |
| `Mounts[].From` | Yes | Source directory |
| `Mounts[].To` | No | Path in the view. Defaults to `From` |
| `Mounts[].Account` | No | Source account. Defaults to your account |
| `Mounts[].Access` | No | `inherit` (follows the source permissions), `ro` (read only) or `rw` (read and write). See the defaults under mountable sources below |

Definition rules:

- Neither `From` nor `To` can be `viking://`. Mount the four roots (`user`, `agent`, `resources`, `system`) separately.
- Each `To` must be unique and cannot contain another `To`.
- You can mount the same source at several paths, so `From` can repeat.
- `Access` sets the upper limit on reads and writes. The current permissions on the source still apply.
- Omit optional fields you don't need. They cannot be set to `null`.

Mountable sources:

| `From` source | Allowed `Access` | Requirement at creation |
| --- | --- | --- |
| Your own directories, and `viking://resources` and its subdirectories in your account | `inherit` (default), `ro`, `rw` | With `rw`, you need write access to the source directory |
| Private directories of another user in your account, such as `viking://user/<user_id>/...` | `ro` only (default) | Provide that user's API key |
| `viking://resources` and its subdirectories in another account | `ro` only (default) | Provide the API key of a source account administrator. Both accounts must use compatible embedding models |

The last two sources are read only. An explicit `inherit` returns `400 INVALID_ARGUMENT`, and `rw` returns `403 PERMISSION_DENIED`.

### Create and Manage the View

This example mounts a directory from the `alice_team` account, so it needs the API key of an administrator of that account. Assume the key is stored in the environment variable `ALICE_ADMIN_API_KEY`.

```bash
ov view create -f coding-view.yaml --source-key env:ALICE_ADMIN_API_KEY
ov view list
ov view get coding-view
```

Pass `--source-key` once per source user, even if you mount several directories from the same user. Specify the environment variable name after `env:` to keep the key out of the definition file. You can also use `--source-key -` to read one line from standard input.

After editing the YAML file, run `ov view create` again with all the required API keys. The view with the same name is replaced as a whole. If validation fails, the existing definition stays in place. If a source user rotates their API key, access to the corresponding directory returns `403`. Recreate the view with the new API key to restore access.

`ov view delete <view-name>` deletes only the view. The source data behind its mounts is not deleted.

### Use the View

Once a view is selected, paths in requests resolve against the view's directory tree. In the CLI, select a view with `--view`:

```bash
ov --view coding-view ls viking://
ov --view coding-view grep init_client -u viking://related
ov --view coding-view find "SDK integration"
ov --view coding-view write viking://docs/plan.md --mode create --content "SDK integration plan"
```

`ls viking://` returns only `viking://docs`, `viking://related` and `viking://user`. Paths outside the view, such as `viking://resources`, return `403 PERMISSION_DENIED`. `grep` and `find` return paths in the view, such as `viking://related/client.py`, which you can read in the same view. The last command creates `plan.md` under `viking://resources/our-docs` in your account. Writing to `viking://related/plan.md` instead returns `403 PERMISSION_DENIED`.

Besides adding `--view` to each command, you can set a default view for the CLI or select a view in other clients:

- **CLI default view**: Set `"view": "coding-view"` in [`ovcli.conf`](../reference/config/client.md) so commands no longer need `--view`. You can still override it with `--view` for one command. Remove the setting or set it to `null` to clear the default.
- **HTTP and MCP**: Add `X-OpenViking-View: coding-view` to the request.
- **Python SDK**: Use `client.with_options(view="coding-view")` to create a client with the view selected, and `client.with_options(view=None)` for a client with no view selected.

For example, to search from the view root over HTTP:

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "X-API-Key: <api-key>" \
  -H "X-OpenViking-View: coding-view" \
  -H "Content-Type: application/json" \
  -d '{"query":"SDK integration","target_uri":"viking://"}'
```

## Operation Scope

### Work in Mounted Directories

| Operation | How to choose a directory |
| --- | --- |
| List directories, read files, get summaries, use `write` or MCP `edit` | You can use the new path in the view. Writes also require a mount that allows writes and write access to the source |
| [Retrieval](../reference/api/retrieval.md) | `find` and `search` in list mode can search across mounts. Context retrieval (`mode="context"`) searches only your own directories mounted at their original paths without `ro`. Views do not support tag filters |
| `grep` and `glob` | Specify one starting path in a view. It can be a common parent of multiple mounts. `ov grep` requires `-u` with a path below the root. HTTP, Python SDK and MCP `grep`, as well as all forms of `glob`, can start at `viking://` |
| One-time resource imports (`watch_interval=0`), `mkdir`, `cp`, `mv`, `rm`, batch writes and [directory OVPack operations](../reference/api/ovpack.md) | Mount all involved directories under your own identity at their original paths without `ro`. Export and download require read access. The other operations require write access to the destination, and `rm` also requires `manage` access. Running these operations on a renamed mount returns `403 PERMISSION_DENIED` |

The server checks paths against the current view when you check [task](../reference/api/system-and-ops.md) progress, list tasks or cancel one. For example, if you specified only a parent directory when importing a resource, keep that parent mounted at its original path without `ro` when switching views.

To find or invoke [MCP tools](../reference/api/live-context-and-mcp.md), mount the corresponding MCP Server directory (`viking://~/tools/<server>` or `viking://agent/tools/<server>`) at its original path with the default `Access: inherit`. Reading a Live Context document returns `403` if the view omits the server bound to the document. Use `raw=true` or paginated reads to skip the tool call.

### Operations That Require All Four Roots

The operations in the table below require the view to contain **at least** all four roots of your own space (`user`, `agent`, `resources`, `system`). Specify only `From` in each entry to keep the original path and the default `Access: inherit`. A subdirectory, a renamed mount or a mount with `ro` cannot stand in for a root.

```yaml
Name: my-workspace-view
Mounts:
  - From: viking://user
  - From: viking://agent
  - From: viking://resources
  - From: viking://system
  ...
```

| API | When the requirement applies |
| --- | --- |
| [Rules API](../reference/api/rules.md) | `POST /api/v1/compile` and endpoints under `/api/v1/compile/` require all four roots. Searching for applicable rules with `POST /api/v1/rules/search` has no such requirement |
| [Resources & Watches API](../reference/api/resources.md) | Managing watches or importing a resource with `watch_interval > 0` requires all four roots |
| [Skills API](../reference/api/skills.md) | Includes installing skills through HTTP or MCP and validating them with `POST /api/v1/skills/validate`. In `coding-view` you can still read a visible `SKILL.md`, use `find` to search for skills or preview skills with `list_only=true` |
| [Snapshots API](../reference/api/snapshots.md) | `USER` and `ADMIN` must specify a path and can have other mounts alongside the four roots. Only local `ROOT` can omit the scope for `commit`, `log`, `restore` or `show`. In that case, the view must contain only these four roots. Commits still apply `.ovgitignore` |

Mounts beyond the four roots keep their own path and access restrictions.

### Operations Not Supported in Views

Use a client with no view selected for these operations. The usual permissions for each API still apply.

- Call [endpoints under `/api/v1/admin`](../reference/api/admin.md).
- As `ADMIN` or `ROOT`, read, replace or delete `.ovgitignore` through `/api/v1/snapshot/ignore`.
- [Back up or restore accounts](../reference/api/ovpack.md), download backups, view their manifests or fetch individual parts.

## Related Documentation

- [Views API](../reference/api/views.md)
- [CLI Reference](../reference/cli/ov.md#ov-view)
- [Access Control and Knowledge Sharing](access-control.md)
