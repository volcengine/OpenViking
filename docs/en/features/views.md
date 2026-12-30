---
description: Use a view to choose which directories an agent can see. Expose only what it needs, or mount material from other users or teams.
---

# Views

A **view** controls which directories an agent can see. You pick the directories, and OpenViking arranges them into a virtual directory tree without moving any data. An agent that uses the view can access only those directories, and always reads their latest content.

Use a view to:

- Keep an agent focused on one project, with everything else out of sight.
- Let an agent consult material from another user or account without changing it.
- Make some of your own directories read-only, so an agent can't change them by mistake.

## Prerequisites

- The CLI is connected as described in the [Quickstart](../getting-started/quickstart.md).
- The server stores account data in SQLite: `storage.meta_store.provider` is `sqlite` in the [server configuration](../reference/config/server.md). Other backends don't support views yet.
- The server uses the `api_key` or `trusted` [authentication mode](../operate/security/authentication.md). Other modes don't support views yet.

## Example: Gather Material for a Checkout Feature

Alice is on the mobile team and uses a coding agent to build the checkout feature of an app. The agent should be able to edit the project docs, and to consult the designs of her colleague Bob and the backend team's payment API docs. She creates a view called `alice-view`:

```
viking://
└── resources/
    ├── checkout-app/       ← her team's project docs, read and write
    ├── payment-api/        ← API docs of the backend team (account backend-team), read-only
    └── checkout-design/    ← designs from her colleague Bob (user bob, in the same account as Alice), read-only
```

### 1. Write the Definition

List the directories to mount in `alice-view.json`. `From` is the source directory, and `To` is its path in the view:

```json
{
  "Name": "alice-view",
  "Description": "Build the app checkout feature",
  "Mounts": [
    {
      "From": "viking://resources/checkout-app",
      "To": "viking://resources/checkout-app",
      "Access": "rw"
    },
    {
      "From": "viking://resources/payment-api",
      "To": "viking://resources/payment-api",
      "Account": "backend-team"
    },
    {
      "From": "viking://user/bob/resources/checkout-design",
      "To": "viking://resources/checkout-design"
    }
  ]
}
```

| Field | Required | Description |
| --- | --- | --- |
| `Name` | Yes | View name. Use letters, digits, `_`, `.` and `-` |
| `Description` | No | What the view is for |
| `Mounts[].From` | Yes | Source directory |
| `Mounts[].To` | Yes | Path in the view. Can be the same as `From` |
| `Mounts[].Account` | No | Account that owns the source directory. Defaults to your account |
| `Mounts[].Access` | No | `ro` for read-only, `rw` for read and write. Your own directories keep their existing permissions by default. Other people's directories are always read-only |

### 2. Create the View

Mounting someone else's directory requires their authorization. A user in your account provides their own API key. For another account, an administrator of that account provides theirs. Suppose Alice has stored the two keys in the environment variables `BACKEND_ADMIN_KEY` and `BOB_KEY`:

```bash
ov view create -f alice-view.json \
  --source-key-env BACKEND_ADMIN_KEY \
  --source-key-env BOB_KEY
```

The keys are used only to verify authorization when you create the view, and are not stored. The view keeps working if their owners later rotate the keys.

> If a definition is invalid, the error shows where. For example, `Mounts[1].To: ...` refers to the `To` field of the second directory.

### 3. Use the View

Add `--view` to a command. Paths then refer to the view's directory tree:

```bash
ov --view alice-view ls viking://resources
ov --view alice-view find "how to issue a refund" -u viking://
ov --view alice-view write viking://resources/checkout-app/refund-plan.md \
  --mode create --content "Refund flow plan"
```

`ls` lists only the three directories above, and `find` searches only those three. The new file is written to `viking://resources/checkout-app` in Alice's team. Accessing any other path, or writing to a read-only directory, returns `403 PERMISSION_DENIED`.

You can also select a view in these ways:

| Client | How to select the view |
| --- | --- |
| CLI default view | Set `"view": "alice-view"` in [`ovcli.conf`](../reference/config/client.md). You can still use `--view` to pick another view for one command |
| HTTP and MCP | Add the header `X-OpenViking-View: alice-view` |
| Python SDK | `client.with_options(view="alice-view")` |

### 4. Update or Delete the View

Edit the definition file and run `ov view create` again to replace the whole view of the same name. If creation fails, the existing view stays unchanged.

```bash
ov view list
ov view get alice-view
ov view delete alice-view
```

Deleting a view doesn't delete any data in the source directories.

## Directory Rules

**Your own directories**

- You can mount any directory. It keeps its original path when `To` is the same as `From`.
- A directory in `resources` can move to another path under `resources`. Directories outside `resources` must keep their original path, with the same `From` and `To`.
- Set both `From` and `To` to `viking://` to mount all your top-level directories.

**Other people's directories**

- You can mount `viking://user/<user_id>` of another user in your account, `viking://resources` of another account, or any subdirectory of these.
- Mounting another user's whole personal space also includes its `privacy` directory. If you don't need it, mount only the subdirectories you use.
- They must go under `viking://resources/` or your own `viking://user/<user_id>/resources/`.
- Access returns `403` once the user who authorized it is deleted, or the administrator who authorized it is no longer an administrator.
- For a directory from another account, both accounts must use compatible embedding models.

**Mount points**

For a directory that moved, or that belongs to someone else, the result depends on `To`:

- If `To` is an existing directory, the view shows only the mounted content and hides the original directory. Without the view, the original directory is visible as usual.
- If `To` is an existing file, creation fails.
- If `To` doesn't exist, the path appears only in the view. No real directory is created.

In the view, you can't operate on such a mount point, or a directory that contains it, as a whole. For example, you can't copy, export, move, delete or compile it.

> A directory that moved, or that belongs to someone else, has an empty summary. The subdirectories and files inside it aren't affected.

## What Works in a View

Whether a native OpenViking feature works in a view depends on whether the view includes the directories it needs:

| Feature | The view must include |
| --- | --- |
| Browse, read and search | The directories you access |
| Write and edit files | The directories you change, not read-only |
| Other file operations, such as creating directories, copying, moving, deleting, importing and snapshots | Your own directories at their original paths. Those that change can't be read-only |
| Sessions and memory extraction | Your personal space `viking://user/<user_id>`, not read-only |
| Compile | Every top-level directory. Running and saving need them not read-only |

- Other features, such as skills and rules, follow the same principle. If a directory is missing, the request returns `403` and the error names it.
- Without a target directory, `find` and `search` cover only the part of their default scope that is in the view.
- If you don't want to restrict the agent and only want to add someone else's material, declare the view like this:

```json
{
  "Name": "full-access-view",
  "Mounts": [
    {
      "From": "viking://",
      "To": "viking://"
    },
    {
      "From": "viking://resources/payment-api",
      "To": "viking://resources/payment-api",
      "Account": "backend-team"
    }
  ]
}
```

### Limitations

- Endpoints that can act on a whole account or server don't support views yet, including account administration, account backup and restore, and VikingBot. Use them with no view selected.
- Searches in a view can't filter by tag yet.
- Reading a [Live Context](./live-context.md) file from another person's directory returns only its content. It doesn't call the tool.

## Related Documentation

- [Views API](../reference/api/views.md)
- [CLI Reference](../reference/cli/ov.md#ov-view)
- [Access Control and Knowledge Sharing](access-control.md)
