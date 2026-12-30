---
description: HTTP API reference for creating, listing, getting and deleting personal views.
---

# Views API

Manage the current user's views. Each view has a name, an optional description and a list of mounts.

- **Storage backend**: Account storage must use SQLite. The authentication mode must be `api_key` or `trusted`. Otherwise, managing or selecting a view returns `400 INVALID_ARGUMENT`.
- **Availability**: Users can manage and use only the views they create.
- **View selection**: Send `X-OpenViking-View: alice-view` with requests to read, write or search. An invalid name returns `400 INVALID_ARGUMENT`, and an unknown view returns `404 NOT_FOUND`. View management requests do not need this header.
- **Conventions**: Responses follow the standard JSON envelope in [HTTP API & SDK Conventions](overview.md). See [Views](../../features/views.md) for examples, directory rules and supported features, and the [CLI Reference](../cli/ov.md#ov-view) for commands.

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
| `view.Mounts[].From` | Body | string | Yes | - | Source directory URI. `viking://` means all your top-level directories and requires `To` to be `viking://` too |
| `view.Mounts[].To` | Body | string | Yes | - | Directory URI in the view. Same as `From` to keep the original path. Another user's directory must go under your own `resources` |
| `view.Mounts[].Account` | Body | string | No | Current account | Account containing the source directory |
| `view.Mounts[].Access` | Body | string | No | `"inherit"`; `"ro"` for another user's directory | Access limit. `"inherit"` follows source permissions, `"ro"` allows reads only and `"rw"` requires write access at creation. Another user's directory can only be `"ro"` |
| `source_keys` | Body | array | No | `[]` | API keys, one per source user. Checked at creation only, never stored or returned |

This example assumes `viking://resources/checkout-app` exists in `mobile-team`.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/views \
  -H "X-API-Key: <api-key>" \
  -H "Content-Type: application/json" \
  -d '{
    "view": {
      "Name": "alice-view",
      "Mounts": [{"From": "viking://resources/checkout-app", "To": "viking://resources/checkout-app"}]
    }
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "Name": "alice-view",
    "Description": null,
    "Mounts": [
      {
        "From": "viking://resources/checkout-app",
        "To": "viking://resources/checkout-app",
        "Account": "mobile-team",
        "Access": "inherit"
      }
    ]
  }
}
```

**Response fields**: `result` contains the view definition with defaults filled in, in the same structure as `view` in the request.

If an error concerns one mount, `message` starts with its index and field, such as `Mounts[1].From: Field required`. Indexes start at 0.

| Error code | Description |
|---|---|
| `400 INVALID_ARGUMENT` | Invalid name, fields or mount configuration, a `To` that is an existing file, `"inherit"` or `"rw"` on another user's directory, or incompatible embedding models across accounts |
| `400 INVALID_URI` | Invalid URI format or unknown top-level directory in `From` or `To` |
| `403 PERMISSION_DENIED` | Missing or invalid API key for a source user, a directory outside the allowed scope for another account, or insufficient write access |
| `404 NOT_FOUND` | The source directory does not exist |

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
  "result": ["alice-view"]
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
curl -X GET http://localhost:1933/api/v1/views/alice-view \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "Name": "alice-view",
    "Description": null,
    "Mounts": [
      {
        "From": "viking://resources/checkout-app",
        "To": "viking://resources/checkout-app",
        "Account": "mobile-team",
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
curl -X DELETE http://localhost:1933/api/v1/views/alice-view \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": "alice-view"
}
```

**Response fields**: `result` is the deleted view name. An invalid name returns `400 INVALID_ARGUMENT`. A missing view returns `404 NOT_FOUND`.
**SDK**: Python `client.delete_view(name)`.

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [Views](../../features/views.md)
- [CLI Reference](../cli/ov.md#ov-view)
