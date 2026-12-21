---
description: HTTP API reference for creating, listing, getting, and deleting personal views, and the header that selects a view on business requests.
---

# Views API

Manage the current user's view definitions and select a view on business requests. See [Views](../../features/views.md) for concepts, mount rules, and what each kind of operation allows in a view.

- **Prerequisite**: The server account store must be SQLite. With other backends, these endpoints and the view header return `400 INVALID_ARGUMENT`.
- **Permission and scope**: Any authenticated user, managing only their own views. Management requests do not need `X-OpenViking-View`.
- **Conventions**: All endpoints return the standard response format defined in [HTTP API & SDK Conventions](overview.md). Definition fields use capitalized names (`Name`, `Mounts`, `From`, and so on), matching YAML definition files.

## Selecting a view

Business requests select a view with a header:

| Header | Description |
|---|---|
| `X-OpenViking-View` | View name. At most one per request; without it, native rules apply |

- An unknown view or a repeated header returns `400 INVALID_ARGUMENT`.
- `/api/v1/admin`, whole-account backup and restore, and related endpoints return `403 PERMISSION_DENIED` whenever a view is selected. Compile, Watch, Snapshot, and the dedicated Skill APIs require a view that mounts all four of your roots at their original paths. See [Views · What a view allows](../../features/views.md#what-a-view-allows) for the full rules.

## View management

### Create a view

`POST /api/v1/views` · Permission: authenticated user

Creates a view, or atomically replaces the whole definition of a view with the same name. Before saving, the server checks source directories, source authorizations, and write permissions. To subscribe to someone else's directory, pass the source user's API key in `source_keys`.

**Request parameters**

| Parameter | Location | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `view` | Body | object | Yes | - | View definition |
| `view.Name` | Body | string | Yes | - | View name matching `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$` |
| `view.Description` | Body | string | No | `null` | Description |
| `view.Mounts` | Body | array | Yes | - | Mount list; may be `[]` |
| `view.Mounts[].From` | Body | string | Yes | - | Source directory URI |
| `view.Mounts[].To` | Body | string | No | Same as `From` | Path inside the view |
| `view.Mounts[].Account` | Body | string | No | Current account | Source account; cross-account sources must be under `viking://resources` |
| `view.Mounts[].Access` | Body | string | No | `"inherit"` | `"inherit"`, `"ro"`, or `"rw"`; `"rw"` requires write permission at creation and is not allowed for external sources |
| `source_keys` | Body | array | No | `[]` | API keys of source users, one per source user; never echoed in the response |

**Request example**

```bash
curl -X POST http://localhost:1933/api/v1/views \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <api-key>" \
  -d '{
    "view": {
      "Name": "desk",
      "Description": "Research material",
      "Mounts": [
        {"From": "viking://user"},
        {"From": "viking://resources/research", "To": "viking://docs", "Access": "ro"}
      ]
    },
    "source_keys": []
  }'
```

**Response example**

```json
{
  "status": "ok",
  "result": {
    "Name": "desk",
    "Description": "Research material",
    "Mounts": [
      {"From": "viking://user", "To": "viking://user", "Account": "acme", "Access": "inherit"},
      {"From": "viking://resources/research", "To": "viking://docs", "Account": "acme", "Access": "ro"}
    ]
  }
}
```

**Response fields**: The definition with defaults filled in; an omitted `Description` is `null`. Common errors:

| Error | Cause |
|---|---|
| `400 INVALID_ARGUMENT` | Invalid name, repeated field, `null` in a mount field, mounting `viking://`, `To` paths that repeat or nest, a source that is not a directory, incompatible cross-account embedding models, or a non-SQLite account store |
| `400 INVALID_URI` | `From` or `To` is not a valid Viking URI |
| `403 PERMISSION_DENIED` | Missing or invalid source authorization, a cross-account source outside `viking://resources`, `"rw"` on an external source, or no write permission on the source |

**SDK**: Python `create_view(view, source_keys=[...])` (not yet available in the TypeScript and Go SDKs)

### List views

`GET /api/v1/views` · Permission: authenticated user

Lists the current user's view names in ascending order.

**Request parameters**: None.

**Request example**

```bash
curl -X GET http://localhost:1933/api/v1/views \
  -H "Authorization: Bearer <api-key>"
```

**Response example**

```json
{"status": "ok", "result": ["desk", "project-a"]}
```

**Response fields**: An array of view names; `[]` when there are none.
**SDK**: Python `list_views()`

### Get a view

`GET /api/v1/views/{name}` · Permission: authenticated user

Reads the full definition of one of the current user's views.

**Request parameters**

| Parameter | Location | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | string | Yes | - | View name |

**Request example**

```bash
curl -X GET http://localhost:1933/api/v1/views/desk \
  -H "Authorization: Bearer <api-key>"
```

**Response example**

```json
{
  "status": "ok",
  "result": {
    "Name": "desk",
    "Description": "Research material",
    "Mounts": [
      {"From": "viking://user", "To": "viking://user", "Account": "acme", "Access": "inherit"}
    ]
  }
}
```

**Response fields**: The same definition returned on creation. An invalid name returns `400 INVALID_ARGUMENT`; a missing view returns `404 NOT_FOUND`.
**SDK**: Python `get_view(name)`

### Delete a view

`DELETE /api/v1/views/{name}` · Permission: authenticated user

Deletes one of the current user's view definitions. Source directories and data are unchanged.

**Request parameters**

| Parameter | Location | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | string | Yes | - | View name |

**Request example**

```bash
curl -X DELETE http://localhost:1933/api/v1/views/desk \
  -H "Authorization: Bearer <api-key>"
```

**Response example**

```json
{"status": "ok", "result": "desk"}
```

**Response fields**: The deleted view name. An invalid name returns `400 INVALID_ARGUMENT`; a missing view returns `404 NOT_FOUND`.
**SDK**: Python `delete_view(name)`

## Related documents

- [Views](../../features/views.md)
- [HTTP API & SDK Conventions](overview.md)
- [Client configuration](../config/client.md)
- [CLI reference](../cli/ov.md)
