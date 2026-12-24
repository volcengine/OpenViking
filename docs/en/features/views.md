---
description: Use a view to choose which directories an agent can see. Share only what it needs, and add material from other users or teams.
---

# Views

A **view** controls which directories an agent can see. You pick the directories, and they form a separate `viking://` tree. An agent that uses the view can access only those directories. A view doesn't copy or move data, so the agent always reads the latest content of the source directories.

Use a view to:

- Keep an agent focused on one project, with everything else out of sight.
- Let an agent consult material from a colleague or another team without changing it.
- Make some of your own directories read-only, so an agent can't change them by mistake.

## Prerequisites

- The CLI is connected as described in the [Quickstart](../getting-started/quickstart.md).
- The server stores account data in SQLite: `storage.meta_store.provider` is `sqlite` in the [server configuration](../reference/config/server.md). Other backends don't support views yet.

## Example: Gather Material for a Checkout Feature

Alice is on the mobile team and uses a coding agent to build the checkout feature of an app. The agent should be able to edit the project docs, and to consult the backend team's payment API docs and the designs of her colleague Bob. She creates a view called `checkout-view`:

```
viking://
└── resources/
    ├── checkout-app/       ← her team's project docs, read and write
    ├── payment-api/        ← API docs of the backend team (account backend-team), read-only
    └── checkout-design/    ← designs from her colleague Bob (user bob), read-only
```

### 1. Write the Definition

List the directories in `checkout-view.json`. `From` is the source directory, and `To` is its path in the view:

```json
{
  "Name": "checkout-view",
  "Description": "Build the app checkout feature",
  "Mounts": [
    {
      "From": "viking://resources/checkout-app"
    },
    {
      "From": "viking://resources/payment-api",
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
| `Mounts[].To` | No | Path in the view. Defaults to `From` |
| `Mounts[].Account` | No | Account that owns the source directory. Defaults to your account |
| `Mounts[].Access` | No | `ro` for read-only, `rw` for read and write. Your own directories keep their existing permissions by default. Other people's directories are always read-only |

### 2. Create the View

Adding someone else's directory requires their authorization. A user in your account provides their own API key. For another account, an administrator of that account provides theirs. Suppose Alice has stored the two keys in the environment variables `BACKEND_ADMIN_KEY` and `BOB_KEY`:

```bash
ov view create -f checkout-view.json \
  --source-key env:BACKEND_ADMIN_KEY \
  --source-key env:BOB_KEY
```

The keys are used only to verify authorization when you create the view, and are not stored. The view keeps working if their owners later rotate the keys.

### 3. Use the View

Add `--view` to a command. Paths then refer to the view's directory tree:

```bash
ov --view checkout-view ls viking://resources
ov --view checkout-view find "how to issue a refund" -u viking://
ov --view checkout-view write viking://resources/checkout-app/refund-plan.md \
  --mode create --content "Refund flow plan"
```

`ls` lists only the three directories above, and `find` searches only those three. The new file is written to `viking://resources/checkout-app` in Alice's team. Accessing any other path, or writing to a read-only directory, returns `403 PERMISSION_DENIED`.

To select a view in other clients:

| Client | How to select the view |
| --- | --- |
| CLI default view | Set `"view": "checkout-view"` in [`ovcli.conf`](../reference/config/client.md). You can still use `--view` to pick another view for one command |
| HTTP and MCP | Add the header `X-OpenViking-View: checkout-view` |
| Python SDK | `client.with_options(view="checkout-view")` |

### 4. Update or Delete the View

Edit the definition file and run `ov view create` again to replace the whole view of the same name. If creation fails, the existing view stays unchanged.

```bash
ov view list
ov view get checkout-view
ov view delete checkout-view
```

Deleting a view doesn't delete any data in the source directories.

## Directory Rules

**Your own directories**

- You can add any directory. Without `To`, it keeps its original path.
- A directory in `resources` can move to another path under `resources`. All others must keep their original path.
- `viking://` can't stand for every directory. List the top-level directories you need, such as `viking://user` and `viking://resources`.

**Other people's directories**

- You can add `viking://user/<user_id>` of another user in your account, `viking://resources` of another account, or any subdirectory of these.
- They must go under `viking://resources/` or your own `viking://user/<user_id>/resources/`, and can't reuse the name of an existing directory.
- Access returns `403` once the owner revokes permission, the user is deleted, or the administrator who authorized it is no longer an administrator.
- For a directory from another account, both accounts must use compatible embedding models.

If a definition is invalid, the error shows where. For example, `Mounts[1].To: ...` refers to the `To` field of the second directory.

## What Works in a View

Whether a feature works depends on whether the view includes the directories it needs:

| Feature | The view must include |
| --- | --- |
| Browse, read and search | The directories you access |
| Write and edit files | The directories you change, not read-only |
| Other file operations, such as creating directories, copying, moving, deleting, importing and snapshots | Your own directories at their original paths. Those that change can't be read-only |
| Sessions and memory extraction | Your whole personal space `viking://user/<user_id>`, not read-only |
| Compile | Every top-level directory, not read-only |

Other features, such as skills and rules, follow the same principle. If a directory is missing, the request returns `403` and the error names it.

Without a target directory, `find` and `search` cover only the part of their default scope that is in the view. To search everything in the view, specify `viking://`.

### Keep Every Feature and Add Someone Else's Directory

If you don't want to restrict the agent and only want to add more material, list every top-level directory:

```json
{
  "Name": "full-access-view",
  "Mounts": [
    { "From": "viking://user" },
    { "From": "viking://agent" },
    { "From": "viking://resources" },
    { "From": "viking://system" },
    { "From": "viking://buckets" },
    { "From": "viking://resources/payment-api", "Account": "backend-team" }
  ]
}
```

### Limitations

- Endpoints that act on a whole account or server don't support views, including account administration, account backup and restore, and VikingBot. Use them with no view selected.
- Searches in a view can't filter by tag.
- Compile works only on your own directories. It doesn't read other people's directories in the view.

## Related Documentation

- [Views API](../reference/api/views.md)
- [CLI Reference](../reference/cli/ov.md#ov-view)
- [Access Control and Knowledge Sharing](access-control.md)
