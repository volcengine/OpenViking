---
description: API reference for browsing, reading, writing, moving, and deleting viking:// filesystem entries and WebDAV access.
---

# Filesystem & WebDAV API

API reference for browsing, reading, writing, moving, and deleting viking:// filesystem entries and WebDAV access.

---

## File System

OpenViking provides Unix-like file system operations for managing context.

<a id="webdav"></a><a id="webdav-phase-1"></a>

For reading and writing file contents, see [Content](resources-and-content.md). [WebDAV](./filesystem.md) provides file access through WebDAV clients.

The file system and content APIs allow every role to read `viking://system`.
The service synchronizes builtin memory templates, the directory L0 and L1 templates in
`viking://system/semantic/templates/builtin/`, and official examples in
`viking://system/compile/example-skills/`. These assets are read-only to account roles,
including ADMIN. The service ROOT role can manage the system namespace.
Account administrators can publish custom memory templates under
`viking://system/memory/memory_templates/custom/` or through the
[template management API](admin-and-acl.md).

<a id="abstract"></a><a id="overview"></a><a id="read"></a><a id="write"></a>

#### ls()

List a directory's children, or return the file itself as one entry when the URI
points to a file. A directory listing does not include the requested directory
itself.

| Target | `ls` | `ls` with `recursive=true` / `tree` |
|--------|------|-------------------------------------|
| Directory URI | Direct children | Descendants with `rel_path` relative to the directory |
| File URI | One file entry without `rel_path` | One file entry with `rel_path` set to the filename |

File results use the same `original`, `agent`, and URI-only `simple` formats as
directory listings. A file's abstract and overview are empty strings when
requested; its parent directory's summaries are not loaded. File results have
`has_more=false`; `offset>=1` or a nonmatching tag filter returns an empty array.
Request `extra_fields=id,locked` to include `id` and `isLocked`; files never
include `count`.
Explicitly requested hidden files are returned without `show_all_hidden=true`;
storage-internal names remain hidden. Errors explicitly raised by the directory
read, including `NOT_FOUND` and `PERMISSION_DENIED`, retain their existing behavior.

File target compatibility is provided by the filesystem service for HTTP, SDK,
CLI, and MCP calls. Internal `VikingFS.ls/tree` retain their directory listing
behavior, so synchronization and OVPack operations keep their existing contract
and do not add file-target probes.

Directory reads are attempted first. A Not-a-directory error falls back to file
metadata. Empty directory results also check the target type because some object
storage backends return an empty list for file targets. If a successful empty
directory read is followed by missing metadata, its empty result is preserved.
In particular, S3 non-recursive `ls` keeps its existing HTTP 200 and empty array
for nonexistent prefixes. Metadata permission errors and other backend errors
still propagate; missing metadata after Not-a-directory still returns `NOT_FOUND`.

Nonempty public directory listings do not add a type-check request. Ordinary
successful empty pages with `offset>0` return directly without a metadata probe.
GLOBAL and scoped data views retain type validation because an authorized
container must be a directory.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | File or directory Viking URI |
| simple | bool | No | False | Return only relative paths |
| recursive | bool | No | False | List all subdirectories recursively |
| output | str | No | HTTP: `agent`; SDKs: `original` | Output format: `agent` or `original` |
| abs_limit | int | No | 256 | Maximum returned abstract length |
| include_abstract | bool | No | Unset | Include directory L0 abstracts and file abstracts. When unset, follows the legacy output behavior (`agent`: included; `original`: omitted) |
| include_overview | bool | No | Unset | Include directory L1 overviews. Unset means omitted |
| overview_limit | int | No | 4000 | Maximum returned overview length |
| show_all_hidden | bool | No | False | Include hidden files like `-a` |
| node_limit | int | No | 1000 | Maximum number of results |
| offset | int | No | 0 | Number of visible results to skip |
| limit | int | No | None | Alias for `node_limit` |
| sort_by | str | No | None | Sort directories and files within their groups by `name` or `mtime` before pagination; directories remain first |
| sort_order | str | No | `asc` | Sort direction: `asc` or `desc` |
| extra_fields | list[str] | No | None | Extra fields to include: `locked`, `id`, `count` |
| include_tags | bool | No | False | Return tags without requiring a tag filter |
| tags | string[] | No | Unset | Return only entries matching every supplied `k=v` retrieval tag |

`tags` uses AND semantics and is applied before `offset` and `limit`. Abstracts and overviews are attached only to the selected page of entries and do not consume `node_limit`. File abstracts come from the vector index's L2 `abstract` field; unindexed files or files without a stored abstract return an empty string. Listing does not generate missing abstracts. Directory abstracts come from `.abstract.md`; overviews remain directory-only and are empty for files. An explicit `include_abstract=true|false` overrides the legacy behavior implied by `output`. Tags are included for filtered responses; for an unfiltered response, request `include_tags=true` (CLI: `-f tags`).

**Entry Structure**

```python
{
    "name": "docs",           # File/directory name
    "size": 4096,             # Size in bytes
    "mode": 16877,            # File mode
    "modTime": "2024-01-01T00:00:00Z",  # ISO timestamp
    "isDir": True,            # True if directory
    "uri": "viking://resources/docs/",  # Viking URI
    "meta": {}                # Optional metadata
}
```

If the caller can read the parent directory but cannot read one of its direct
children, `ls` still returns a name placeholder without size, modification
time, abstract, or storage metadata:

```python
{
    "name": "restricted",
    "isDir": True,
    "uri": "viking://resources/restricted",
    "access": "denied"
}
```

Content operations such as `stat` and `read` return HTTP 403 `PermissionDenied` for
that URI. Recursive listing retains the inaccessible directory itself but does
not descend into it, and search results omit unreadable content. This
discoverable-name behavior applies only to the shared
`viking://resources` namespace; private user and peer namespaces retain their
existing hiding rules.

On case-insensitive `localfs`, directory name aliases that differ only by case may affect what `ls`, `tree`, and `glob` can see. For example, if the real directory is `viking://resources/bob-private/`, a request for `viking://resources/BOB-PRIVATE/` may list the same directory; on case-sensitive systems, the alias directory returns `NOT_FOUND` when it does not exist.

**Python SDK (HTTP)**

```python
page = client.ls_page(
    uri="viking://resources/",
    offset=100,
    limit=100,
    sort_by="mtime",
    sort_order="desc",
    include_abstract=True,
    include_overview=True,
)
for entry in page["result"]:
    type_str = "dir" if entry['isDir'] else "file"
    print(f"{entry['name']} - {type_str}")
print("has more nodes:", page["has_more"])
```

**TypeScript SDK**

```typescript
const page = await client.listPage("viking://resources/docs/", {
  includeAbstract: true,
  includeOverview: true,
});
console.log(page.result);
console.log("has more nodes:", page.hasMore);
```

**Go SDK**

```go
page, err := client.ListPage(ctx, "viking://resources/", &openviking.ListOptions{
    IncludeAbstract: openviking.Bool(true),
    AbsLimit:        512,
    IncludeOverview: openviking.Bool(true),
    OverviewLimit:   4000,
})
if err != nil {
    return err
}
for _, entry := range page.Result {
    fmt.Println(entry)
}
fmt.Println("has more nodes:", page.HasMore)
```

When only the entry array is needed, use the compatibility methods `ls` in
Python, `list` in TypeScript, and `List` in Go. To detect whether `limit` or
`node_limit` truncated the result, use `ls_page`, `listPage`, and `ListPage`,
respectively.

**HTTP API**

```
GET /api/v1/fs/ls?uri={uri}&offset={int}&limit={int}
```

```bash
# Basic listing
curl -X GET "http://localhost:1933/api/v1/fs/ls?uri=viking://resources/" \
  -H "X-API-Key: your-key"

# Simple path list
curl -X GET "http://localhost:1933/api/v1/fs/ls?uri=viking://resources/&simple=true" \
  -H "X-API-Key: your-key"

# A single file, using the same listing response envelope
curl -G "http://localhost:1933/api/v1/fs/ls" \
  --data-urlencode "uri=viking://resources/project/readme.md" \
  --data-urlencode "output=original" \
  -H "X-API-Key: your-key"

# Recursive listing
curl -X GET "http://localhost:1933/api/v1/fs/ls?uri=viking://resources/&recursive=true" \
  -H "X-API-Key: your-key"
```

**Response (`output=original`)**

```json
{
  "status": "ok",
  "result": [
    {
      "name": "docs",
      "size": 4096,
      "mode": 16877,
      "modTime": "2024-01-01T00:00:00Z",
      "isDir": true,
      "uri": "viking://resources/docs/",
      "access": "read"
    }
  ],
  "has_more": true
}
```

Entries returned by `ls`, recursive listings, `tree`, and `stat` include `access`: the current caller's effective permission for that URI. Both `original` and `agent` outputs include it; the URI-only `simple=true` output is unchanged.

| access | Meaning |
|------------|---------|
| `denied` | No access; listings retain only a name placeholder that cannot be expanded; direct `stat` requests still return 403 |
| `container` | A directory that can only be expanded to reach authorized descendants, without reading its own content or modifying it |
| `read` | Read |
| `write` | Read and write |
| `manage` | Read, write, and manage |

Shared resources combine direct and inherited grants, group membership, and implicit administrator access. Missing ACL fields or empty direct grants do not automatically mean `denied`: ancestor ACLs and shared defaults still apply. Restricted nodes without matching grants deny ordinary users. When ACL is disabled, or the URI is outside shared resources, existing identity and namespace rules apply, including read-only system files. Having a vector record does not itself grant permission.

Clients can reuse the listing `access` value to control editing without a per-item `stat` or manager-only ACL request. This field does not guarantee an editable format, permission to delete a namespace root, or access to every descendant; operations still enforce their path restrictions and current authorization. The underlying filesystem `mode` is not the caller's permission.

---

#### tree()

Get a directory's descendants, or return a file as a single-node tree. The
response remains a flat node array. For a file URI, `rel_path` is the filename
(for example, `readme.md`) and `level_limit` does not expand any descendants.
`directories_only=true` excludes the file and returns an empty array. File
pagination, tags, metadata, and errors follow the `ls` rules above.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | File or directory Viking URI |
| output | str | No | HTTP: `agent`; SDKs: `original` | Output format: `agent` or `original` |
| abs_limit | int | No | HTTP: 256; SDKs: 128 | Maximum returned abstract length |
| include_abstract | bool | No | Unset | Include directory L0 abstracts and file abstracts. When unset, follows the legacy output behavior (`agent`: included; `original`: omitted) |
| include_overview | bool | No | Unset | Include directory L1 overviews. Unset means omitted |
| overview_limit | int | No | 4000 | Maximum returned overview length |
| show_all_hidden | bool | No | False | Include hidden files like `-a` |
| directories_only | bool | No | False | Return directory nodes only |
| node_limit | int | No | 1000 | Maximum number of results |
| offset | int | No | 0 | Number of visible results to skip |
| limit | int | No | None | Alias for `node_limit` |
| level_limit | int | No | 3 | Maximum directory depth to traverse |
| extra_fields | list[str] | No | None | Extra fields to include: `locked`, `id`, `count` |
| include_tags | bool | No | False | Return tags without requiring a tag filter |
| tags | string[] | No | Unset | Retain only nodes matching every supplied `k=v` retrieval tag |

Directory filtering and `tags` are applied before `offset` and `limit`. Abstracts and overviews do not count toward `node_limit`. As with `ls`, file abstracts come from the vector index's L2 records and are empty when unavailable; overviews remain directory-only. Explicit `include_abstract=true|false` overrides the legacy behavior implied by `output`. Tags are included for filtered responses; for an unfiltered response, request `include_tags=true` (CLI: `-f tags`).

**Python SDK (HTTP)**

```python
page = client.tree_page(
    uri="viking://resources/",
    offset=100,
    limit=100,
    include_abstract=True,
    include_overview=True,
    directories_only=True,
)
for entry in page["result"]:
    type_str = "dir" if entry['isDir'] else "file"
    print(f"{entry['rel_path']} - {type_str}")
print("has more nodes:", page["has_more"])
```

**TypeScript SDK**

```typescript
const page = await client.treePage("viking://resources/docs/", {
  nodeLimit: 100,
  includeAbstract: true,
  includeOverview: true,
});
console.log(page.result);
console.log("has more nodes:", page.hasMore);
```

**Go SDK**

```go
page, err := client.TreePage(ctx, "viking://resources/", &openviking.TreeOptions{
    DirectoriesOnly: true,
    IncludeAbstract: openviking.Bool(true),
    IncludeOverview: openviking.Bool(true),
})
if err != nil {
    return err
}
for _, entry := range page.Result {
    fmt.Println(entry["rel_path"], entry["isDir"])
}
fmt.Println("has more nodes:", page.HasMore)
```

When only the node array is needed, use the compatibility method `tree` in
Python and TypeScript or `Tree` in Go. To detect whether `limit` or
`node_limit` truncated the result, use `tree_page`, `treePage`, and `TreePage`,
respectively.

**HTTP API**

```
GET /api/v1/fs/tree?uri={uri}&offset={int}&limit={int}
```

```bash
curl -X GET "http://localhost:1933/api/v1/fs/tree?uri=viking://resources/" \
  -H "X-API-Key: your-key"
```

**Response (`output=original`)**

```json
{
  "status": "ok",
  "result": [
    {
      "name": "docs",
      "size": 4096,
      "isDir": true,
      "rel_path": "docs/",
      "uri": "viking://resources/docs/"
    },
    {
      "name": "api.md",
      "size": 1024,
      "isDir": false,
      "rel_path": "docs/api.md",
      "uri": "viking://resources/docs/api.md"
    }
  ],
  "has_more": true
}
```

---

#### stat()

Get file or directory status information. For directories, returns the count of items under the directory.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | Viking URI (e.g. `viking://resources/docs/api.md`) or a 32-character hex vector record `id` |

**Python SDK (HTTP)**

```python
info = client.stat(uri="viking://resources/docs/api.md")
print(f"Size: {info['size']}")
print(f"Is directory: {info['isDir']}")

# For directories, returns item count
dir_info = client.stat(uri="viking://resources/docs")
if dir_info.get('isDir'):
    print(f"Item count: {dir_info.get('count')}")
```

**TypeScript SDK**

```typescript
const metadata = await client.stat("viking://resources/docs/api.md");
console.log(metadata);
```

**Go SDK**

```go
info, err := client.Stat(ctx, "viking://resources/docs/api.md")
if err != nil {
    return err
}
fmt.Println(info["size"], info["isDir"])
```

**HTTP API**

```
GET /api/v1/fs/stat?uri={uri}
```

```bash
curl -X GET "http://localhost:1933/api/v1/fs/stat?uri=viking://resources/docs/api.md" \
  -H "X-API-Key: your-key"
```

**Response (File)**

```json
{
  "status": "ok",
  "result": {
    "name": "api.md",
    "size": 1024,
    "mode": 33188,
    "modTime": "2024-01-01T00:00:00Z",
    "isDir": false,
    "isLocked": false,
    "access": "write",
    "id": "a1b2c3d4e5f678901234567890abcdef",
    "uri": "viking://resources/docs/api.md"
  }
}
```

**Response (Directory)**

```json
{
  "status": "ok",
  "result": {
    "name": "docs",
    "size": 4096,
    "mode": 16877,
    "modTime": "2024-01-01T00:00:00Z",
    "isDir": true,
    "isLocked": false,
    "access": "manage",
    "uri": "viking://resources/docs",
    "count": 42
  }
}
```

The `isLocked` field reports whether the path is currently held by a path lock: the path itself has a valid lock (including an exact-path lock for the target), or any ancestor directory holds a TreeLock. It returns `false` when the LockManager is unavailable or the lookup fails. This is an advisory check, not a lock reservation: another writer may acquire a lock after the check, so writes must still handle `ResourceBusyError`.

The `id` field (files only) is the deterministic vector record primary key in VikingDB, computed as `md5(f"{account_id}:{uri}")` for level 2 (regular file) records. This value matches the `id` field in the vector collection schema and can be used to cross-reference vector records without an additional lookup. The field is omitted for directories because a directory may have multiple vector records across semantic levels (L0 abstract, L1 overview). Because indexing is asynchronous, a newly returned ID might not be resolvable immediately; lookup by ID can also fail after its vector record is deleted. In either case, `stat(id)` returns `NOT_FOUND` with a reason indicating that the data may not have been indexed yet or may have been deleted.

The `count` field (directories only) is the number of visible `level=2` vector records under the directory URI subtree. It depends on asynchronous indexing and orphan cleanup, so it is not a physical filesystem entry count. `ls`, `tree`, and `glob` expose it through `extra_fields=count`.

**Breaking change:** `count` previously included all indexed vector levels. It now counts only caller-visible `level=2` records.

On case-insensitive `localfs`, `stat` may also return metadata for a real file or directory through a case-only alias. For example, `viking://resources/docs/REPORT.md` may hit the real `viking://resources/docs/report.md`; on case-sensitive systems, the alias target returns `NOT_FOUND` when it does not exist.

---

#### attrs()

Get logical extended attributes for a file or directory.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | Viking URI |

**Python SDK (HTTP)**

```python
attrs = client.attrs(uri="viking://resources/docs/api.md")
print(attrs["attrs"]["tags"])
```

**TypeScript SDK**

```typescript
const attributes = await client.attrs("viking://resources/docs/api.md");
console.log(attributes);
```

**Go SDK**

```go
attrs, err := client.Attrs(ctx, "viking://resources/docs/api.md")
if err != nil {
    return err
}
metadata := attrs["attrs"].(map[string]any)
fmt.Println(metadata["tags"])
```

**HTTP API**

```
GET /api/v1/fs/attrs?uri={uri}
POST /api/v1/fs/attrs/set_tags
```

```bash
curl -X GET "http://localhost:1933/api/v1/fs/attrs?uri=viking://resources/docs/api.md" \
  -H "X-API-Key: your-key"

curl -X POST "http://localhost:1933/api/v1/fs/attrs/set_tags" \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  -d '{"uri":"viking://resources/docs","tags":["team=search"],"mode":"append","recursive":true}'

```

**Response (Resource)**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md",
    "context_type": "resource",
    "attrs": {
      "tags": ["team=search", "env=prod"]
    }
  }
}
```

**Response (Memory)**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://user/alice/memories/experiences/foo.md",
    "context_type": "memory",
    "attrs": {
      "memory": {
        "memory_type": "experiences",
        "name": "foo",
        "tags": ["ui"],
        "resource_refs": ["viking://resources/docs/api.md"]
      },
      "tags": ["team=search"]
    }
  }
}
```

`attrs.memory` is parsed from `MEMORY_FIELDS` metadata with content removed. `attrs.tags` is the explicit retrieval tag list used by `attrs set-tags` and search filters.

Batch requests accept 1-50 URIs, deduplicate normalized URIs, and return `items` and `failed` in input order. Individual failures do not fail the whole HTTP request.

---

#### mkdir()

Create a directory.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | Viking URI for the new directory |
| description | str | No | `null` | Initial directory description. When omitted, the directory name is used as the default L0; when provided, this description is used. Both forms write `.abstract.md` and queue L0 vectorization. |
| as_item | bool | No | False | Declare a new directory as an [Item](retrieval.md) or retry an existing declaration on commercial VikingDB |
| item_attrs | object | No | omitted | String map on the Item root. Requires `as_item=true` |

With `as_item=true`, HTTP returns `item_uuid` and `item_attrs`. Python SDK `mkdir()` returns `None`.

**Python SDK (HTTP)**

```python
client.mkdir(uri="viking://resources/new-project/")
client.mkdir(uri="viking://resources/new-project/", description="API docs directory")
```

**TypeScript SDK**

```typescript
await client.mkdir("viking://resources/docs/guides/", "Project guides");
```

**Go SDK**

```go
if err := client.Mkdir(ctx, "viking://resources/new-project/", "API docs directory"); err != nil {
    return err
}
```

**HTTP API**

```
POST /api/v1/fs/mkdir
```

```bash
curl -X POST http://localhost:1933/api/v1/fs/mkdir \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "uri": "viking://resources/new-project/",
    "description": "API docs directory"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/new-project/"
  }
}
```

On case-insensitive `localfs`, creating a directory that differs only by case may hit an existing directory. For example, if `viking://resources/docs/` already exists, `ov mkdir viking://resources/DOCS/` may act on the same underlying directory; on case-sensitive systems, they are separate paths.

---

#### rm()

Remove a file or directory. Recursive removal cleans vector records by URI scope and sends one recursive delete request to the storage backend, without listing the filesystem subtree in Python.

`rm` is idempotent: removing a valid URI that does not exist still succeeds.
Invalid URI formats, unsupported schemes, and internal scopes such as `temp` or `queue` return `INVALID_URI`.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | Viking URI to remove |
| wait | bool | No | False | Confirm that the deletion task has completed |
| timeout | float | No | None | Deprecated: accepted for compatibility and ignored; configure HTTP timeouts on the client |
| recursive | bool | No | False | Remove directory recursively |

**Python SDK (HTTP)**

```python
# Remove single file
client.rm(uri="viking://resources/docs/old.md")

# Remove directory recursively
client.rm(uri="viking://resources/old-project/", recursive=True)
```

**TypeScript SDK**

```typescript
await client.remove("viking://resources/docs/old.md");
```

**Go SDK**

```go
err := client.Remove(ctx, "viking://resources/old-project/", &openviking.RemoveOptions{
    Recursive: true,
})
if err != nil {
    return err
}
```

**HTTP API**

```
DELETE /api/v1/fs?uri={uri}&recursive={bool}
```

```bash
# Remove single file
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/docs/old.md" \
  -H "X-API-Key: your-key"

# Remove directory recursively
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/old-project/&recursive=true" \
  -H "X-API-Key: your-key"
```

**Response (Single file)**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/old.md"
  }
}
```

**Response (Recursive delete)**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/old-project/",
    "estimated_deleted_count": 42
  }
}
```

The `estimated_deleted_count` field reports the number of vector records submitted for deletion. A file or directory may have multiple records, and unindexed content contributes zero. The count does not guarantee immediate vector-index visibility. The CLI displays this count in its output.

Deleting a resource leaves existing memory content and `resource_refs` in place. The HTTP response no longer includes `memory_cleanup`.

On case-insensitive `localfs`, case-only aliases may affect the delete target. For example, if the real file is `viking://resources/bob-private/private.md`, `ov rm viking://resources/BOB-PRIVATE/private.md` may delete the same file; on case-sensitive systems, deleting the missing alias path still succeeds because `rm` is idempotent, but it does not delete the real file.

---

#### cp()

Copy a file or directory to a new Viking URI. The source remains unchanged. Existing vector records under the source URI are copied and rewritten for the destination, so the copied content does not need to be parsed, described by a VLM, or embedded again.

The destination parent directory must already exist. Existing files are overwritten; existing directories are merged recursively, preserving destination-only files. `to_uri` is the exact destination, without appending the source directory name. File/directory type conflicts are rejected. Copying a directory requires `recursive=true` (or `-r` in the CLI). Source and destination must be distinct and neither may contain the other. Overwrite preserves the destination ACL; new entries inherit permissions from their destination parent.

Files use Exact Locks on both paths; directories use Tree Locks on both subtrees, without locking their parent trees. A content-copy failure can leave a partial destination. A vector-copy failure attempts to remove copied vectors and destination data. Existing destination contents are not backed up: rollback after a merge can delete the entire destination, including its preexisting contents. This is not an atomic transaction.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| from_uri | str | Yes | - | Source Viking URI |
| to_uri | str | Yes | - | Destination Viking URI, including the new file or directory name |
| recursive | bool | No | False | Required when the source is a directory |

**HTTP API**

```
POST /api/v1/fs/cp
```

```bash
# Copy one file
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "from_uri": "viking://resources/docs/guide.md",
    "to_uri": "viking://resources/archive/guide-copy.md",
    "recursive": false
  }'

# Copy a directory recursively
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "from_uri": "viking://resources/docs",
    "to_uri": "viking://resources/docs-backup",
    "recursive": true
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "operation_id": "61ec2a80bf5f46a28aa3497fbdcb56dd",
    "operation": "copy",
    "from": "viking://resources/docs/guide.md",
    "to": "viking://resources/archive/guide-copy.md",
    "recursive": false,
    "phase": "completed",
    "files_created": 1,
    "vectors": {
      "scanned": 3,
      "written": 3,
      "deleted": 0,
      "restored": 0,
      "batches": 1
    },
    "semantic_root_uri": "viking://resources/archive",
    "semantic_status": "queued"
  }
}
```

`semantic_status: "queued"` means the copy has already committed and the destination parent's overview and abstract will be rebuilt asynchronously from summaries available at the destination. The API does not wait for that refresh. A refresh enqueue failure may return `semantic_status: "failed"` and `semantic_error`; it does not roll back the completed file and vector copy.

Common errors include `NOT_FOUND` when the source or destination parent is missing, `CONFLICT` when a path lock is busy, and `INVALID_ARGUMENT` (HTTP 400) when a directory is copied or removed without `recursive=true`, a directory operation targets a file, or the source/destination relationship or file/directory types are invalid.

On case-insensitive `localfs`, both `from_uri` and `to_uri` may be affected by case-only aliases. For example, `ov cp viking://resources/BOB-PRIVATE/private.md viking://resources/archive/copy.md` may copy from the real `bob-private/private.md`; a `to_uri` that differs only by case may also overwrite an existing target. On case-sensitive systems, a differently cased missing source returns `NOT_FOUND`, and a differently cased target is a separate path.

---

#### mv()

Move a file or directory. Existing files are overwritten; existing directories are merged recursively, preserving destination-only entries. `to_uri` is the exact destination without appending the source directory name. Type conflicts and overlapping source/destination paths are rejected.

Files use two Exact Locks; directories use Tree Locks on the source and destination, not their parent trees. The operation copies destination data, moves vector records, then deletes source data. Content-copy failures leave partial destinations. Vector or ACL update failures attempt to restore source vectors and remove destination data. A final source-deletion failure leaves the destination and any remaining source data; it does not rebuild the source. Old destination contents are not backed up, and rollback may remove an entire merged destination, so failure does not guarantee restoration of the original state.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| from_uri | str | Yes | - | Source Viking URI |
| to_uri | str | Yes | - | Destination Viking URI |

**Python SDK (HTTP)**

```python
client.mv(
    from_uri="viking://resources/old-name/",
    to_uri="viking://resources/new-name/",
)
```

**TypeScript SDK**

```typescript
await client.move(
  "viking://resources/docs/old.md",
  "viking://resources/docs/new.md",
);
```

**Go SDK**

```go
if err := client.Move(ctx, "viking://resources/old-name/", "viking://resources/new-name/"); err != nil {
    return err
}
```

**HTTP API**

```
POST /api/v1/fs/mv
```

```bash
curl -X POST http://localhost:1933/api/v1/fs/mv \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "from_uri": "viking://resources/old-name/",
    "to_uri": "viking://resources/new-name/"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "from": "viking://resources/old-name/",
    "to": "viking://resources/new-name/"
  }
}
```

On case-insensitive `localfs`, both `from_uri` and `to_uri` may be affected by case-only aliases. For example, `ov mv viking://resources/BOB-PRIVATE/private.md viking://resources/archive/private.md` may move the real `bob-private/private.md`; a `to_uri` that differs only by case may also overwrite or merge into an existing target. On case-sensitive systems, a differently cased missing source returns `NOT_FOUND`, and a differently cased target is a separate path.

<a id="grep"></a><a id="glob"></a>

<a id="export_ovpack"></a><a id="import_ovpack"></a><a id="backup_ovpack"></a><a id="restore_ovpack"></a>

---

## WebDAV

WebDAV provides file-protocol access to the `resources` namespace.

### Supported operations

OpenViking Server also exposes a minimal WebDAV adapter for resource files:

```text
/webdav/resources
```

The adapter supports the following scope:

- Resources only. Memories, skills, sessions, and other namespaces are not exposed.
- Text-first writes. `PUT` currently accepts UTF-8 text content only.
- WebDAV subset only. `OPTIONS`, `PROPFIND`, `GET`, `HEAD`, `PUT`, `DELETE`, `MKCOL`, and `MOVE` are supported.
- Semantic sidecars and internal system files stay internal. Derived or internal files such as `.abstract.md`, `.overview.md`, `.path.ovlock`, and multi-write metadata are hidden from listings and cannot be accessed directly through WebDAV.

Behavior notes:

- Creating a new file through WebDAV triggers OpenViking semantic generation for that file path.
- Replacing an existing file through WebDAV refreshes related semantics and vectors, same as `write()`.
- `PUT` does not create parent collections automatically. Create missing directories with `MKCOL` first.
- User-created dot-directories and dot-files remain visible unless they match one of the reserved internal filenames above.
- With multi-write enabled, WebDAV reads use the primary. Backup replication is asynchronous.

| Method | Path | Description |
|--------|------|-------------|
| `OPTIONS` | `/webdav/resources`, `/webdav/resources/{resource_path}` | Return supported methods and DAV version |
| `PROPFIND` | `/webdav/resources`, `/webdav/resources/{resource_path}` | Return properties for the target and immediate children |
| `GET` / `HEAD` | `/webdav/resources`, `/webdav/resources/{resource_path}` | Read file content or headers |
| `PUT` | `/webdav/resources`, `/webdav/resources/{resource_path}` | Create or overwrite a UTF-8 text file |
| `DELETE` | `/webdav/resources`, `/webdav/resources/{resource_path}` | Delete a file or recursively delete a directory |
| `MKCOL` | `/webdav/resources`, `/webdav/resources/{resource_path}` | Create a directory |
| `MOVE` | `/webdav/resources`, `/webdav/resources/{resource_path}` | Move or rename a file or directory |

Except for `OPTIONS`, WebDAV requests use the same authentication headers as other OpenViking APIs. Paths must remain under `resources` and cannot escape through `..`, backslashes, or equivalent forms.

| Header | Methods | Required | Description |
|--------|---------|----------|-------------|
| `X-API-Key` | All except `OPTIONS` | Depends on auth mode | OpenViking API key; trusted mode may also require identity headers |
| `Depth` | `PROPFIND` | No | `0` returns only the target; other values use one level |
| `Destination` | `MOVE` | Yes | Target path below `/webdav/resources` |
| `Overwrite` | `MOVE` | No | Defaults to `T`; set `F` to preserve an existing target |

#### List a collection

`Depth` supports `0` and one level; other values are treated as one level. A successful response is `207 Multi-Status` with DAV XML.

**HTTP API**

```bash
curl -X PROPFIND http://localhost:1933/webdav/resources/docs \
  -H "X-API-Key: your-key" \
  -H "Depth: 1"
```

**Response Example**

```xml
<?xml version='1.0' encoding='utf-8'?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/webdav/resources/docs/</d:href>
    <d:propstat>
      <d:prop>
        <d:displayname>docs</d:displayname>
        <d:resourcetype><d:collection /></d:resourcetype>
        <d:getcontenttype>httpd/unix-directory</d:getcontenttype>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>
```

#### Read and write files

`PUT` does not create parent directories. File creation returns `201`, replacement returns `204`, and non-UTF-8 content returns `415`.

**HTTP API**

```bash
curl http://localhost:1933/webdav/resources/docs/readme.md \
  -H "X-API-Key: your-key"
```

```bash
curl -X PUT http://localhost:1933/webdav/resources/docs/readme.md \
  -H "X-API-Key: your-key" \
  -H "Content-Type: text/plain; charset=utf-8" \
  --data-binary @README.md
```

#### Create, move, and delete

`MOVE` requires a `Destination` header whose value remains under `/webdav/resources`. The destination parent directory must already exist.

**HTTP API**

```bash
curl -X MKCOL http://localhost:1933/webdav/resources/archive \
  -H "X-API-Key: your-key"
```

```bash
curl -X MOVE http://localhost:1933/webdav/resources/docs/readme.md \
  -H "X-API-Key: your-key" \
  -H "Destination: /webdav/resources/archive/readme.md"
```

```bash
curl -X DELETE http://localhost:1933/webdav/resources/archive \
  -H "X-API-Key: your-key"
```

**Status Codes**

| Operation | Success | Common failures |
|-----------|---------|-----------------|
| `GET` / `HEAD` | `200` | `404` missing; `405` target is a directory |
| `PUT` | `201` create; `204` overwrite | `409` parent missing; `415` body is not UTF-8 |
| `MKCOL` | `201` | `405` already exists; `409` parent missing |
| `MOVE` | `201` new target; `204` overwrite | `400` destination missing; `409` destination parent missing; `412` overwrite disabled |
| `DELETE` | `204` | `404` missing; `405` resources root cannot be deleted |

WebDAV is a protocol entry point rather than an OpenViking SDK or `ov` CLI surface, so this page shows only the HTTP tab. Use [File System](./filesystem.md) for SDK and CLI file operations.

---

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [CLI Command Reference](../cli/ov.md)
