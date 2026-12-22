---
description: Use a view to bring team documents, code from another team, and a colleague's notes together. Set access limits for each directory.
---

# Views

A **view** mounts several source directories under one `viking://` root. Any user can create a view. Only its creator can use and manage it. When you select a view, you see only the mounted directories and their parent paths. A view keeps no copy of the data. Writes go directly to the source directory.

## Working Across Teams

A member of the experimentation team (`effect_team`), `user_1`, needs the engineering team's SDK and a colleague's notes to write an experiment plan. A view called `coding-view` brings all three directories together.

| Material | Path in the view | Access limit |
| --- | --- | --- |
| The experimentation team's documents | `viking://exp-docs` | Read and write |
| SDK source code from the engineering team (`eng_team`) | `viking://core-sdk` | Read only |
| Personal notes from `user_2` | `viking://notes/user_2` | Read only |

Before you begin, check that the server uses SQLite for account storage (`storage.meta_store.provider` is `sqlite` in the [server configuration](../reference/config/server.md)). [Configure the CLI](../reference/config/client.md) with the personal API key for `user_1`. This example assumes that all three source directories exist and `user_1` can write to the experiment documents.

## Create a View

Save the following definition as `coding-view.yaml`.

```yaml
Name: coding-view
Description: Engineering collaboration
Mounts:
  - From: viking://resources/exp-docs
    To: viking://exp-docs
    Access: rw
  - Account: eng_team
    From: viking://resources/core-sdk
    To: viking://core-sdk
    Access: ro
  - From: viking://user/user_2/resources/exp-notes
    To: viking://notes/user_2
    Access: ro
```

Each entry in `Mounts` maps a source directory (`From`) to a path in the view (`To`). Omit `To` to keep the original path. `Account` identifies the account that holds the source directory. It defaults to the creator's account, `effect_team` in this example.

`Access` sets the upper limit on reads and writes. The default, `inherit`, follows the source permissions. `ro` allows reads only. `rw` requires write access at creation. The current permissions on the source still apply to every operation. Another user's private directories and directories from another account are always read only. Only `viking://resources` and its subdirectories can be mounted from another account. Both accounts must use compatible embedding models.

For a colleague's private directory, the server checks the source user's API key. For a directory in another account, it checks the source account administrator's API key. Set these environment variables in advance.

| Environment variable | Whose API key to use |
| --- | --- |
| `ENG_ADMIN1_API_KEY` | `admin_1`, an administrator of the source account `eng_team` |
| `USER2_API_KEY` | `user_2`, the colleague sharing the notes |

Pass `--source-key` once per source user, even if you mount several directories from the same user. Specify the environment variable name after `env:` to keep the key out of the definition file. You can also use `--source-key -` to read one line from standard input.

```bash
ov view create -f coding-view.yaml \
  --source-key env:ENG_ADMIN1_API_KEY \
  --source-key env:USER2_API_KEY
ov view list
ov view get coding-view
```

## Use a View

From now on, `user_1` needs only their own API key and the view name. Assume that the SDK directory contains `README.md` and the experiment directory has no `plan.md` yet.

```bash
ov --view coding-view ls viking://
ov --view coding-view read viking://core-sdk/README.md
ov --view coding-view find "SDK integration"
ov --view coding-view write viking://exp-docs/plan.md --mode create --content "SDK integration experiment plan"
```

`find` searches all three directories. You can read the returned paths in the same view. The last command creates `plan.md` under `viking://resources/exp-docs` in the experimentation team's account. Writing to `viking://core-sdk/plan.md` would return `403 PERMISSION_DENIED`.

For HTTP or MCP requests, add the `X-OpenViking-View` header. This example searches from the view root with the personal API key stored in `USER1_API_KEY`.

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "X-API-Key: $USER1_API_KEY" \
  -H "X-OpenViking-View: coding-view" \
  -H "Content-Type: application/json" \
  -d '{"query":"SDK integration","target_uri":"viking://"}'
```

- **CLI**. Set `"view": "coding-view"` in [`ovcli.conf`](../reference/config/client.md) to select a default view. Use `--view` to override it for one command. Remove the setting or set it to `null` to clear the default.
- **Python SDK**. Use `client.with_options(view="coding-view")` to create a client with the view selected. Use `client.with_options(view=None)` for a client with no view selected.

## Update or Delete a View

Edit the YAML file and run the same `ov view create` command again with all the required API keys. A successful request replaces the entire definition for that name. If a source user rotates their API key, access to the corresponding directory returns `403`. Update the environment variable and recreate the view to restore access.

`ov view delete coding-view` removes only the view definition. All source directories and files remain in place.

## Operation Scope

### Work in Mounted Directories

| Operation | How to choose a directory |
| --- | --- |
| List directories, read files, get summaries, use `write` or MCP `edit` | You can use the new path in the view. Writes also require a mount that allows writes and write access to the source |
| [Retrieval](../reference/api/retrieval.md) | `find` and `search` in list mode can search across mounts. Context retrieval (`mode="context"`) searches only your own directories mounted at their original paths without `ro`. Views do not support tag filters |
| `grep` and `glob` | Specify one starting path in a view. It can be a common parent of multiple mounts. `ov grep` requires `-u` with a path below the root. HTTP, Python SDK and MCP `grep`, as well as all forms of `glob`, can start at `viking://` |
| One-time resource imports (`watch_interval=0`), `mv`, batch writes and [directory OVPack operations](../reference/api/ovpack.md) | Mount all involved directories under your own identity at their original paths without `ro`. Export and download require read access. Import, move and write require write access to the destination |

The server checks paths against the current view when you check [task](../reference/api/system-and-ops.md) progress, list tasks or cancel one. For example, if you specified only a parent directory when importing a resource, keep that parent mounted at its original path without `ro` when switching views.

To find or invoke [MCP tools](../reference/api/live-context-and-mcp.md), mount the corresponding MCP Server directory (`viking://~/tools/<server>` or `viking://agent/tools/<server>`) at its original path with the default `Access: inherit`. Reading a Live Context document returns `403` if the view omits the server bound to the document. Use `raw=true` or paginated reads to skip the tool call.

### Operations That Require All Four Roots

The operations in the table below require all four root directories of your workspace. Specify only `From` in each entry to keep the original path and the default `Access: inherit`. You can also use `rw` if you have write access. A subdirectory, a renamed mount or a mount with `ro` cannot stand in for a root.

```yaml
Name: workspace
Mounts:
  - From: viking://user
  - From: viking://agent
  - From: viking://resources
  - From: viking://system
```

| API | When the requirement applies |
| --- | --- |
| [Rules API](../reference/api/rules.md) | `POST /api/v1/compile` and endpoints under `/api/v1/compile/` require all four roots. Searching for applicable rules with `POST /api/v1/rules/search` has no such requirement |
| [Resources & Watches API](../reference/api/resources.md) | Managing watches or importing a resource with `watch_interval > 0` requires all four roots |
| [Skills API](../reference/api/skills.md) | Includes installing skills through HTTP or MCP and validating them with `POST /api/v1/skills/validate`. In `coding-view` you can still read a visible `SKILL.md`, use `find` to search for skills or preview skills with `list_only=true` |
| [Snapshots API](../reference/api/snapshots.md) | `USER` and `ADMIN` must specify a path and can have other mounts alongside the four roots. Only local `ROOT` can omit the scope for `commit`, `log`, `restore` or `show`. In that case, the view must contain only these four roots. Commits still apply `.ovgitignore` |

Additional mounts retain their own path and access restrictions.

### Operations That Require Clearing the View

Use a client with no view selected for these operations. The usual permissions for each API still apply.

- Call [endpoints under `/api/v1/admin`](../reference/api/admin.md).
- As `ADMIN` or `ROOT`, read, replace or delete `.ovgitignore` through `/api/v1/snapshot/ignore`.
- [Back up or restore accounts](../reference/api/ovpack.md), download backups, view their manifests or fetch individual parts.

## Related Documentation

- [Views API](../reference/api/views.md)
- [CLI Reference](../reference/cli/ov.md#ov-view)
- [Access Control and Knowledge Sharing](access-control.md)
