---
description: HTTP API reference for creating, listing, getting and deleting personal views.
---

# Views API

Manage the current user's views. Each view has a name, an optional description and a list of mounts.

- **Availability**: Account storage must use SQLite. With other backends, managing or selecting a view returns `400 INVALID_ARGUMENT`.
- **Authentication**: Authenticated users can manage and use only the views they create. The examples use the personal API key for `user_1` in the `effect_team` account.
- **View selection**: Send `X-OpenViking-View: experiment` with requests to read, write or search. An invalid name, an unknown view or a repeated header returns `400 INVALID_ARGUMENT`. View management requests do not need this header.
- **Conventions**: Responses follow the standard JSON envelope in [HTTP API & SDK Conventions](overview.md). See [Views](../../features/views.md) for mount examples and supported operations, and the [CLI Reference](../cli/ov.md#ov-view) for commands.

## View Management

### Create a View

`POST /api/v1/views` · Auth: Authenticated user

Create a view or replace a view with the same name. The server validates all mounts before replacing the entire definition in one operation. If validation fails, the existing definition stays in place.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `view` | Body | object | Yes | - | View definition. Field names are case sensitive |
| `view.Name` | Body | string | Yes | - | View name matching `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$` |
| `view.Description` | Body | string | No | `null` | Description. Accepts an explicit `null` |
| `view.Mounts` | Body | array | Yes | - | List of mounts. `[]` creates an empty view |
| `view.Mounts[].From` | Body | string | Yes | - | Source directory URI |
| `view.Mounts[].To` | Body | string | No | Same as `From` | Directory URI in the view |
| `view.Mounts[].Account` | Body | string | No | Current account | Account containing the source directory |
| `view.Mounts[].Access` | Body | string | No | `"inherit"` | Access limit. `"inherit"` follows source permissions, `"ro"` allows reads only and `"rw"` requires write access at creation |
| `source_keys` | Body | array | No | `[]` | API keys, one per source user. Keys never appear in the response |

**Mount rules**

- Neither `From` nor `To` can be `viking://`. You can mount the same source directory more than once. Each `To` must be unique and cannot contain another mount. Omit optional mount fields to use their defaults. Mount fields reject explicit `null` values.
- For a private directory belonging to another user in the same account, include that user's API key in `source_keys`. For another account, supply the source account administrator's API key. Only `viking://resources` and its subdirectories are available across accounts, and both accounts must use compatible embedding models. Both types of mounts are read only.

This example assumes `viking://resources/exp-docs` exists in `effect_team`.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/views \
  -H "X-API-Key: <api-key>" \
  -H "Content-Type: application/json" \
  -d '{
    "view": {
      "Name": "experiment",
      "Mounts": [{"From": "viking://resources/exp-docs"}]
    }
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "Name": "experiment",
    "Description": null,
    "Mounts": [
      {
        "From": "viking://resources/exp-docs",
        "To": "viking://resources/exp-docs",
        "Account": "effect_team",
        "Access": "inherit"
      }
    ]
  }
}
```

**Response fields**: `result` contains the view definition with defaults filled in.

| Error code | Description |
|---|---|
| `400 INVALID_ARGUMENT` | Invalid name, fields or mount configuration, or incompatible embedding models across accounts |
| `400 INVALID_URI` | Invalid URI format in `From` or `To` |
| `403 PERMISSION_DENIED` | Missing or invalid API key for a source user, a directory outside the allowed scope for another account, or insufficient write access |

**SDK**: Python `client.create_view(view, source_keys=[...])`.

### List Views

`GET /api/v1/views` · Auth: Authenticated user

List all views created by the current user, sorted by name.

**Parameters**: None.

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/views \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": ["experiment"]
}
```

**Response fields**: `result` is an array of view names, or `[]` if there are none.
**SDK**: Python `client.list_views()`.

### Get a View

`GET /api/v1/views/{name}` · Auth: Authenticated user

Get the current user's view definition by name.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | string | Yes | - | View name |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/views/experiment \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "Name": "experiment",
    "Description": null,
    "Mounts": [
      {
        "From": "viking://resources/exp-docs",
        "To": "viking://resources/exp-docs",
        "Account": "effect_team",
        "Access": "inherit"
      }
    ]
  }
}
```

**Response fields**: `result` contains the same definition returned at creation. An invalid name returns `400 INVALID_ARGUMENT`. A missing view returns `404 NOT_FOUND`.
**SDK**: Python `client.get_view(name)`.

### Delete a View

`DELETE /api/v1/views/{name}` · Auth: Authenticated user

Delete the current user's view definition. Source directories and files remain in place.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Path | string | Yes | - | View name |

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/views/experiment \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": "experiment"
}
```

**Response fields**: `result` is the deleted view name. An invalid name returns `400 INVALID_ARGUMENT`. A missing view returns `404 NOT_FOUND`.
**SDK**: Python `client.delete_view(name)`.

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [Views](../../features/views.md)
- [CLI Reference](../cli/ov.md#ov-view)
