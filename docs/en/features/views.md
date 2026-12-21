---
description: Give an agent a chosen set of visible directories (a view), rename or make them read-only, subscribe to directories others authorize, and see which operations a view allows.
---

# Views

A **view** is a named set of directory mounts that a user defines for themselves. When a client selects a view, its requests only see the mounted directories. A mount can show a directory under a different path, restrict it to read-only, or subscribe to a directory that another user or account has authorized. Views change visibility only and copy no data; every access still checks the live permissions of the source directory.

See the [Views API](../reference/api/views.md) for the HTTP contract and the [CLI reference](../reference/cli/ov.md#ov-view) for commands.

## When to use a view

| Scenario | Approach |
| --- | --- |
| Keep an agent on one project | Mount only the project directory, such as `viking://resources/project-a` |
| Give an agent read-only reference material | Mount the material with `Access: ro` |
| Organize material under shorter paths | Use `To` to mount a source at a new path, such as `viking://docs` |
| Use a colleague's or another team's material | Subscribe to a directory they authorize (read-only) |
| Let an agent use the full workspace | Mount your four roots at their original paths, optionally plus sibling shared directories |

## Prerequisites

- The server's account store is SQLite (`account_store.provider = "sqlite"`). Other backends reject view management and view selection; requests without a view are unaffected.
- A CLI connection set up as in the [Quickstart](../getting-started/quickstart.md). Subscriptions also need the source user's API key (see below).

## 1. Write a definition

Save the following as `desk.yaml` and replace the sources with existing directories:

```yaml
Name: desk
Description: Research material
Mounts:
  - From: viking://user
  - From: viking://resources/research
    To: viking://docs
    Access: ro
```

| Field | Required | Description |
| --- | --- | --- |
| `Name` | Yes | View name matching `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$` |
| `Description` | No | Free-form description |
| `Mounts[].From` | Yes | Source directory |
| `Mounts[].To` | No | Path inside the view; defaults to `From` |
| `Mounts[].Account` | No | Source account; defaults to the current account |
| `Mounts[].Access` | No | `inherit` (default, follows source permissions), `ro` (read-only), or `rw` (requires write permission at creation) |

Mount rules:

- `viking://` itself cannot be mounted; mount the four roots (`user`, `agent`, `resources`, `system`) separately.
- `To` paths must not repeat or contain each other. One source can be mounted at several paths.
- `Mounts: []` is valid; selecting it shows an empty root.
- Definitions can also be written in JSON.

## 2. Create and use a view

```bash
ov view create -f desk.yaml
ov view list
ov view get desk

ov --view desk ls viking://docs
ov --view desk read viking://docs/notes.md
```

- Creating a view with an existing name atomically replaces the whole definition. Deleting a view removes only the definition and leaves source data untouched: `ov view delete desk`.
- For long-term use, set `"view": "desk"` in [`ovcli.conf`](../reference/config/client.md). Override it per command with `--view`; remove the field or set it to `null` to clear the selection.
- In the Python SDK, `client.with_options(view="desk")` derives a client with the view selected, and `with_options(view=None)` clears it. HTTP and MCP send `X-OpenViking-View: desk` on each business request.
- Selecting a view that does not exist returns `400 INVALID_ARGUMENT`. Managing views does not require selecting one.

## 3. Subscribe to authorized directories

| Source | Definition | Authorization | Limits |
| --- | --- | --- | --- |
| Another user's private directory in the same account | `From: viking://user/<user_id>/...` | That user's API key | Read-only |
| Shared material in another account | Set `Account`; `From` under `viking://resources/...` | The source account admin's API key | Read-only; both accounts need compatible embedding models |

Pass source credentials separately with `--source-key`, never inside the definition. Pass one key per source user:

```bash
read -r -s BOB_KEY && export BOB_KEY
ov view create -f team.yaml --source-key env:BOB_KEY
unset BOB_KEY
```

`--source-key -` reads one line from standard input. After a source user rotates their API key, recreate the view with all current authorizations.

## What a view allows

With a view selected, operations follow one of three rules. Requests without a view always follow native rules.

### Path-based operations

Everyday reads and writes check the mount and permissions of each actual path:

- `read`, `stat`, `ls`, `tree`, `abstract`, and `overview` work on any visible path.
- `write` and MCP `edit` also require a mount that is not `ro` or external, and a source directory that is currently writable.
- `grep` and `glob` accept one starting URI and can search across mounts from a virtual parent. For `ov grep`, specify a non-root URI with `-u`. The HTTP API, Python SDK, and MCP accept `viking://` for `grep`. All four interfaces accept it for `glob`.
- `find` and list-mode `search` return and rank visible paths; context retrieval (`mode="context"`) recalls only from visible native directories. Tag filters are not supported in a view.
- One-time resource imports (`watch_interval=0`), `mv` within a project, batch writes, directory-level OVPack export and import, and directory package downloads work when every involved path (including implicit targets) keeps its original path and identity and meets the native permission for that operation: export and download need read access, while import, move, and write targets need write access. An explicit `ro` mount does not meet this condition even at the original path, so these operations are rejected.
- Ordinary task progress (`/api/v1/tasks`) is visible according to the paths the task touches.
- MCP tools are scoped by native MCP Server directory (`viking://~/tools/<server>` or `viking://agent/tools/<server>`). Mounting a server directory natively lets the view discover (`list`/`find`), invoke (explicit URI or short name), and read Live Context nodes bound to that server; default `list`/`find` only return available servers without failing on unmounted roots, while unmounted servers return `403` without calling upstream. MCP Server management (`add`/`remove`/`sync`) keeps its existing root-level permissions.

### Full native workspace required

Compile, Watch, Snapshot, and the dedicated Skill APIs act on the whole workspace. The selected view must mount all four of your roots at their original paths. Sibling shared directories may be added, but operations on a specific shared path are still checked against its mount and permissions.

- Subdirectories, read-only mounts, renamed mounts, or other sources cannot stand in for any root.
- Skill installation (HTTP and MCP), the text-only `POST /api/v1/skills/validate`, and resource imports with `watch_interval > 0` follow the same rule.
- Rejection happens before any task is created or queued, any upload is consumed, or anything is written.

A partial view can still read a visible `SKILL.md`, find skills through general `find`/`search`, or preview skill input with `list_only=true`.

### No view allowed

Every endpoint under `/api/v1/admin` (including personal settings), whole-account backup and restore, and downloads, manifests, and parts of whole-account or full backups accept only requests without a view. They return `403 PERMISSION_DENIED` even if the view has all four roots or the backup was created by a client without a view. Admins can still work with ordinary material through a view.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Creating or selecting a view returns `400 INVALID_ARGUMENT` | The account store is SQLite, the name is valid, and mount paths do not repeat or nest |
| Creating a view returns `403 PERMISSION_DENIED` | A subscription lacks source authorization, a cross-account source is outside `viking://resources`, or an external source uses `rw` |
| A path is readable but not writable | The mount is `ro`, or the source directory lacks live write permission |
| Compile, Watch, Skill, or similar APIs return 403 | The view does not mount all four roots at their original paths; use a full-workspace view |
| Admin APIs return 403 in a view | Use a client without a view: remove `view` from `ovcli.conf`, or call `with_options(view=None)` in Python |

## Related documents

- [Views API](../reference/api/views.md)
- [CLI reference](../reference/cli/ov.md)
- [Client configuration](../reference/config/client.md)
- [Access control and sharing](access-control.md)
- [Tenants, users, and peers](tenancy-and-peers.md)
