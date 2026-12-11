---
description: API reference for version snapshots, OVPack import/export, and OpenViking Assets.
---

# Snapshots, OVPack & Assets API

API reference for version snapshots, OVPack import/export, and OpenViking Assets.

---

## Snapshots (Multi-Version Management)

Snapshots save immutable versions of a selected file tree. Use `commit` to save a version, `log` to browse history, `show` to read an older file, `diff` to compare file contents, `diff-paths` to list changed files, and `restore` to recover saved content. Uncommitted or excluded files are outside the recovery scope; ACLs and vector indexes are not versioned.

Snapshots are powered by [gitoxide](https://github.com/Byron/gitoxide) embedded in the Rust RAGFS layer, maintaining one logical Git repository per `account_id`. Use the snapshot APIs to manage versions; direct edits to the underlying repository are not part of this workflow.

The core commands:

| Command | Purpose |
|---------|---------|
| `commit` | Save the current workspace state as a new snapshot |
| `log` | Walk commit history starting from the newest |
| `show` | View a commit's metadata, or read a file's content from that commit |
| `diff` | Compare one file between two snapshots as a unified diff |
| `diff-paths` | Page changed source files under selected directories |
| `restore` | Restore a directory (or the whole account tree) to a past snapshot |

In addition, account-level `.ovgitignore` exclusion rules can be managed (`get`/`set`/`delete`) to exclude matching files from `commit`. See [Ignore management](#ignore-management).

### Core Concepts

- **Commit**: A snapshot is a commit, uniquely identified by a 40-hex SHA-1 `commit_oid`. Most commands also accept an abbreviated OID prefix or a branch name (e.g. `main`).
- **Branch**: The default branch is `main`. Unless you pass one explicitly, every command operates on `main`.
- **Forward-commit restore**: `restore` does **not** rewind or rewrite history. It reads the content at `source_commit`, writes the diff back into the workspace, and creates a **new commit on top of the current HEAD**. The new commit's parent is therefore the HEAD that existed before the restore — **not** `source_commit`. The restore preserves prior commits; when the selected source tree matches HEAD, it returns `noop` without creating a commit. This comparison does not inspect uncommitted workspace changes.
- **Scope**: `commit` can be limited to specific URIs via `paths`; `restore` can be limited to a subtree via `project_dir`, leaving files outside it untouched.

### ACL permissions

Snapshots use the current ACL at operation time. ACLs are not stored in snapshots, read from historical versions, or rolled back. Public resources without ACLs keep their legacy visibility; once ACL is enabled, these permissions apply:

| Operation | Required permission |
|-----------|---------------------|
| `show(path=...)` / `diff` / `log` | `read` |
| `diff_paths` | `read` on requested directories and every changed file; any denied descendant rejects the whole query without exposing its URI |
| `commit` | `read`; directories recursively check every current descendant and fail as a whole if any node is denied |
| `restore` overwriting a file | `write` on the file |
| `restore` creating a file | `write` on the parent directory |
| `restore` deleting a file | `write` on the file |
| Read/write/delete `.ovgitignore` | ADMIN or ROOT |

USER and ADMIN callers must provide `paths` for `commit` and `log`, `project_dir` for `restore`, and `path` for `show`; account-wide commit metadata lookup without `path` is reserved for local ROOT mode. A user can operate on accessible shared resources and their own `viking://user/{user_id}/...` space, but not another user's space. Directory operations preflight the complete scope instead of silently skipping denied descendants. `restore` authorizes every planned write and deletion before it mutates the workspace.

Existing nodes keep their current ACL after restore. Newly restored nodes inherit the current parent ACL; the user who runs `restore` is not granted `manage`. The background vector rebuild is system work for an already-authorized operation, so parent ACLs do not block it again.

### Implementation

- HTTP routes: [snapshot.py](https://github.com/volcengine/OpenViking/blob/main/openviking/server/routers/snapshot.py), prefix `/api/v1/snapshot`.
- SDK namespace: [client.py](https://github.com/volcengine/OpenViking/blob/main/sdk/python/openviking_sdk/client.py), exposed as `client.snapshot.*`.
- Underlying semantics: `commit` / `restore` / `show` / `log` / `diff` in [_snapshot.py](https://github.com/volcengine/OpenViking/blob/main/openviking/storage/viking_fs/_snapshot.py).
- CLI: the `SnapshotCmd` in [main.rs](https://github.com/volcengine/OpenViking/blob/main/crates/ov_cli/src/main.rs), subcommands in [snapshot.rs](https://github.com/volcengine/OpenViking/blob/main/crates/ov_cli/src/commands/snapshot.rs).

#### commit()

Save the current workspace state as a new snapshot.

Partial commits preserve the previous snapshot outside the requested scope. After deleting a file or directory, include that URI or its parent in `paths` to record the deletion. A trailing `/` does not declare its type. Non-ROOT commits use Exact for existing files and Tree for existing directories; missing targets are unlocked with the filesystem lock provider and use Tree with the cache provider. Concurrent recreation of a missing target is not guaranteed to be fully captured; see [commit scope and concurrency](../../guides/features/snapshots.md).

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| message | str | Yes | - | Commit message |
| paths | List[str] | No | null | `viking://` URIs to scope the snapshot to; entries may be files or directories. Directories are expanded recursively with the snapshot pruning rules applied. USER/ADMIN callers must provide this field; `null` account-wide snapshots are reserved for local ROOT mode. An empty list `[]` selects no files. A path that exists in neither the VFS nor the previous snapshot logs a warning and is treated as a no-op deletion |
| branch | str | No | `main` | Branch to advance |
| author_name | str | No | null | Override the default author name (default `viking-bot`) |
| author_email | str | No | null | Override the default author email |

**Python SDK (HTTP)**

```python
result = client.snapshot.commit(
    message="v1 initial import",
    paths=["viking://resources/my_md.md"],
)
print(result["commit_oid"])
```

**TypeScript SDK**

```typescript
console.log(await client.gitCommit({ message: "Update docs", paths: ["resources/docs"] }));
```

**HTTP API**

```
POST /api/v1/snapshot/commit
```

```bash
curl -X POST "http://localhost:1933/api/v1/snapshot/commit" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "message": "v1 initial import",
    "paths": ["viking://resources/my_md.md"]
  }'
```

**Response**

When a new snapshot is created:

```json
{
  "status": "ok",
  "result": {
    "result": "created",
    "commit_oid": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2",
    "changed": 3,
    "ignored": 1
  }
}
```

`changed` is the number of paths added/updated/removed in this commit; `ignored` is the number of candidate paths skipped by the account `.ovgitignore` rules (built-in system pruning is not counted). The first commit on a branch creates a valid snapshot even when no files are selected or all selected files are excluded; it returns `created` with `changed=0`. Empty directories themselves are not recorded. When the workspace is unchanged relative to the last commit, the result is `noop` and `commit_oid` is the current HEAD (`noop` also returns `ignored` but has no `changed`):

```json
{
  "status": "ok",
  "result": {
    "result": "noop",
    "commit_oid": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2",
    "ignored": 0
  }
}
```

---

#### log()

Starting from a branch's HEAD, walk history along the first parent (`parents[0]`) and return commits newest-first.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| branch | str | No | `main` | Branch or commit ID to start from |
| limit | int | No | 20 | Max commits to return. The HTTP endpoint accepts values from 1 to 500 |
| offset | int | No | 0 | Number of matching commits to skip; must be a non-negative integer. For pages of 10, use `offset=10` for the second page |
| paths | List[str] | No | null | Return only commits that changed any specified `viking://` URI; USER/ADMIN callers must provide it, while local ROOT mode may omit it for account-wide history. At most 32 paths are accepted, and each account-relative path may contain at most 64 components. Pass multiple URIs to HTTP as repeated `paths` query parameters |

For each supplied `paths` URI, the server compares the tree entry at that exact path with the entry at the same path in `parents[0]`. Merge commits use only the first parent. A commit without parents is compared with an empty tree.

Path filtering and commit de-duplication happen before `offset` and `limit` are applied. With `paths=[X]`, `offset=10`, and `limit=10`, the result contains matches 11–20 for X. Unrelated commits do not advance the offset; a commit touching multiple requested paths counts once. Once traversal reaches the end of history, an offset beyond the matching commits returns an empty list.

When `paths` is provided, the server can use the optional path history index
configured by `git.snapshot.log` in `ov.conf`. The index is derived from
snapshot commits and does not change the response format:

- With a current index, the server queries matching commits directly.
- With an index behind HEAD, the server scans the newer commits and combines their matches with indexed history. This tail scan has no 1,000-commit cap.
- When no usable index is available, the legacy filtered scan still inspects at most 1,000 candidate commits, including unrelated commits and matches skipped by `offset`. If the requested page is incomplete and older uninspected history remains, it returns `INVALID_ARGUMENT` without partial results.

Without `paths`, queries are not subject to the 1,000-commit scan limit above.

For pages of 10, omit `offset` for the first page and use `offset=10` for the next page, as shown below. Each request starts from the current branch HEAD; new commits between requests can shift page boundaries.

**Python SDK (HTTP)**

```python
history = client.snapshot.log(
    limit=10,
    offset=10,
    paths=["viking://resources/a.md", "viking://resources/docs"],
)
for commit in history:
    print(commit["oid"], commit["message"])
```

**TypeScript SDK**

```typescript
console.log(
  await client.gitLog("main", 10, [
    "viking://resources/a.md",
    "viking://resources/docs",
  ], 10),
);
```

**HTTP API**

```
GET /api/v1/snapshot/log?branch={branch}&limit={limit}&offset={offset}&paths={uri1}&paths={uri2}
```

```bash
curl --get "http://localhost:1933/api/v1/snapshot/log" \
  --data-urlencode "branch=main" \
  --data-urlencode "limit=10" \
  --data-urlencode "offset=10" \
  --data-urlencode "paths=viking://resources/a.md" \
  --data-urlencode "paths=viking://resources/docs" \
  -H "X-API-Key: your-key"
```

**Response**

`result` is a list of commit metadata, each element having the same shape as the metadata returned by [show()](#show):

```json
{
  "status": "ok",
  "result": [
    {
      "oid": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3",
      "tree": "11223344556677889900aabbccddeeff00112233",
      "parents": ["3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2"],
      "author": {
        "name": "viking-bot",
        "email": "bot@openviking.local",
        "time_seconds": 1750300000,
        "tz_offset_seconds": 28800
      },
      "committer": {
        "name": "viking-bot",
        "email": "bot@openviking.local",
        "time_seconds": 1750300000,
        "tz_offset_seconds": 28800
      },
      "message": "v2 modify delete add"
    }
  ]
}
```

> When the branch has no commits yet, the HTTP endpoint returns `404 NOT_FOUND`.

---

#### show()

View a commit's metadata; if `path` is given, return that file's content from the commit instead.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| target_ref | str | Yes | - | Commit OID (abbreviated prefix allowed), branch name, or tag |
| path | str | No | null | `viking://` URI of a single file; omitting it returns commit metadata only in local ROOT mode |

**Python SDK (HTTP)**

```python
# View commit metadata (local ROOT mode only)
meta = client.snapshot.show("3f2a1b9c")
print(meta["message"], meta["parents"])

# Read a file's content from the commit
blob = client.snapshot.show("3f2a1b9c", path="viking://resources/my_project/guide.md")
```

**TypeScript SDK**

```typescript
console.log(await client.gitShow("main", "viking://resources/docs/api.md"));
```

> Note: when reading a file (`path` given), the Python client returns a `{"oid": str, "size": int, "bytes": bytes}` dict.

**HTTP API**

```
GET /api/v1/snapshot/show?target_ref={ref}[&path={uri}]
```

```bash
# Commit metadata (returns JSON; local ROOT mode only)
curl -X GET "http://localhost:1933/api/v1/snapshot/show?target_ref=3f2a1b9c" \
  -H "X-API-Key: your-key"

# File content (returns a binary stream)
curl -X GET "http://localhost:1933/api/v1/snapshot/show?target_ref=3f2a1b9c&path=viking://resources/my_project/guide.md" \
  -H "X-API-Key: your-key"
```

Without `path`, the response is commit metadata JSON. With `path`, the response is a raw byte stream (`Content-Type: application/octet-stream`) with these headers:

- `X-Snapshot-Oid`: the blob object's OID
- `X-Snapshot-Size`: the returned body size in bytes
- `X-Snapshot-Commit-Oid`: the full commit OID resolved from `target_ref`, distinct from the blob OID
- `X-Snapshot-Time-Seconds`: the resolved commit's `committer.time_seconds`, an integer Unix timestamp in seconds

The timestamp describes the requested snapshot, not the file's last modification or the run's completion time. Branches and tags are resolved once so the body and commit headers refer to the same snapshot. The commit headers also apply to `raw=false`; stripping memory fields only changes the body and its size.

When the commit tree has no entry for the requested file path, the server returns HTTP 404 with `error.code: "NOT_FOUND"`, `error.details.type: "git_blob"`, and `error.details.reason: "path_not_found"`. The boolean `error.details.deleted_file` is `true` when the first parent (`parents[0]`) has a file at that exact path. It is `false` if the first parent has a directory or no entry there, or the commit has no parent. A missing backing object for the requested file has no `path_not_found` reason. Gateways can preserve these distinctions by forwarding the error details.

**Response (commit metadata)**

```json
{
  "status": "ok",
  "result": {
    "oid": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2",
    "tree": "00112233445566778899aabbccddeeff00112233",
    "parents": [],
    "author": {
      "name": "viking-bot",
      "email": "bot@openviking.local",
      "time_seconds": 1750299000,
      "tz_offset_seconds": 28800
    },
    "committer": {
      "name": "viking-bot",
      "email": "bot@openviking.local",
      "time_seconds": 1750299000,
      "tz_offset_seconds": 28800
    },
    "message": "v1 initial import"
  }
}
```

---

#### diff()

Compare one UTF-8 file between two snapshot refs and return a unified diff. `to_ref` is required. When `from_ref` is omitted, the older side is treated as an empty file, which is useful for displaying the initial version.

**Python SDK (HTTP)**

```python
result = client.snapshot.diff(
    "viking://resources/my_project/guide.md",
    from_ref="3f2a1b9c",
    to_ref="9a0b1c2d",
)
print(result["diff_text"])
```

**TypeScript SDK**

```typescript
const result = await client.gitDiff(
  "viking://resources/my_project/guide.md",
  "9a0b1c2d",
  "3f2a1b9c",
);
console.log(result.diff_text);
```

**HTTP API**

```
GET /api/v1/snapshot/diff?path={uri}&from={old_ref}&to={new_ref}
```

```bash
curl --get "http://localhost:1933/api/v1/snapshot/diff" \
  --data-urlencode "path=viking://resources/my_project/guide.md" \
  --data-urlencode "from=3f2a1b9c" \
  --data-urlencode "to=9a0b1c2d" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "path": "viking://resources/my_project/guide.md",
    "from_commit": "3f2a1b9c...",
    "to_commit": "9a0b1c2d...",
    "change_type": "modified",
    "diff_text": "--- a/guide.md\n+++ b/guide.md\n@@ -1 +1 @@\n-old line\n+new line\n"
  }
}
```

`change_type` is `added`, `deleted`, `modified`, or `unchanged`. Each side is limited to 10 MiB and 100,000 lines, and the generated diff is limited to 20 MiB; larger requests return `RESOURCE_EXHAUSTED` rather than a truncated diff.

---

#### diff_paths()

List source files added, modified, or deleted under one or more directories between snapshots. Derived summaries (`.abstract.md`, `.overview.md`, `.relations.json`) are excluded. Overlapping directory scopes produce one entry per file, ordered by URI.

| HTTP parameter | Required | Default | Description |
|----------------|----------|---------|-------------|
| `paths` | Yes | - | Directory URIs; repeat the query parameter for each directory |
| `from` | No | null | Base snapshot ref; omit it (SDK `from_ref=None`) to compare against an empty tree and list target files as `added` |
| `to` | Yes | - | Valid target snapshot ref; cannot be empty or null |
| `offset` | No | 0 | Non-negative starting position |
| `limit` | No | 100 | Page size, from 1 to 1000 |

**HTTP API**

```http
GET /api/v1/snapshot/diff-paths?paths={uri1}&paths={uri2}&from={base}&to={head}&offset=0&limit=100
```

**Python SDK (HTTP)**

```python
page = client.snapshot.diff_paths(
    ["viking://resources/research", "viking://resources/notes"],
    from_ref="3f2a1b9c", to_ref="9a0b1c2d", offset=0, limit=100,
)
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "changes": [{"uri": "viking://resources/research/guide.md", "change_type": "modified"}],
    "offset": 0,
    "limit": 100,
    "total": 1,
    "has_more": false,
    "next_offset": null
  }
}
```

`change_type` is `added`, `modified`, or `deleted`. While `has_more` is true, query `next_offset` with the same paths and snapshot IDs; only the final page has `next_offset=null`. Pagination limits the response size; the underlying comparison still computes the complete change list. Use [diff()](#diff) or [show()](#show) to read file contents.

---

#### restore()

Restore a directory (or the whole account tree) to its state at `source_commit`.

This is a **forward-commit restore**: it computes the diff between `source_commit` and the current HEAD, writes it back into the workspace, and creates a **new commit on top of the current HEAD**. The new commit's parent is the pre-restore HEAD (not `source_commit`), so history is never rewritten. Files outside `project_dir` are left untouched.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| source_commit | str | Yes | - | What to restore from: commit OID (abbreviated prefix allowed), branch name, or tag |
| project_dir | str | No | null | `viking://` URI of the subtree to restore. USER/ADMIN callers must provide it; omitting it for a whole-account restore is reserved for local ROOT mode |
| branch | str | No | `main` | Branch to advance |
| dry_run | bool | No | false | Compute and return the diff only; write nothing |
| message | str | No | null | Message for the new commit; auto-generated when omitted |
| author_name | str | No | null | Override the default author name |
| author_email | str | No | null | Override the default author email |

**Python SDK (HTTP)**

```python
# Preview which files would change first
plan = client.snapshot.restore(
    project_dir="viking://resources/my_project",
    source_commit="3f2a1b9c",
    dry_run=True,
)
print(plan["diff"])
```

```python
# Apply after reviewing the plan
result = client.snapshot.restore(
    project_dir="viking://resources/my_project",
    source_commit="3f2a1b9c",
    message="restore to v1",
)
print(result["result"])
if result["result"] == "applied":
    print(result["new_commit_oid"])
```

**TypeScript SDK**

```typescript
console.log(await client.gitRestore({
  projectDir: "viking://resources/docs",
  sourceCommit: "3f2a1b9c",
}));
```

**HTTP API**

```
POST /api/v1/snapshot/restore
```

```bash
curl -X POST "http://localhost:1933/api/v1/snapshot/restore" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "project_dir": "viking://resources/my_project",
    "source_commit": "3f2a1b9c",
    "message": "restore to v1"
  }'
```

**Response (applied)**

On a successful write that produces a new commit, `result` is `applied`. Note `parent_commit` equals the old (pre-restore) HEAD, confirming the forward-commit semantics:

```json
{
  "status": "ok",
  "result": {
    "result": "applied",
    "new_commit_oid": "c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f50",
    "source_commit": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2",
    "parent_commit": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3",
    "written": 1,
    "deleted": 1,
    "unchanged": 1,
    "written_paths": ["resources/my_project/guide.md"],
    "deleted_paths": ["resources/my_project/changelog.md"],
    "task_id": "snapshot_restore_reindex-..."
  }
}
```

When the restore has vector side effects (files written/deleted), the response carries a `task_id` you can poll via `GET /api/v1/tasks/{task_id}` to track the background vector rebuild.

**Response (noop)**

When the source is byte-identical to the current state, the result is `noop` and no new commit is created:

```json
{
  "status": "ok",
  "result": {
    "result": "noop",
    "head": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3",
    "source": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2"
  }
}
```

**Response (dry_run)**

With `dry_run=true`, only the planned diff is returned and nothing is written. Diff paths are relative to `project_dir`:

```json
{
  "status": "ok",
  "result": {
    "result": "dry_run",
    "head": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3",
    "source": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2",
    "diff": {
      "to_write": [{"path": "guide.md", "oid": "..."}],
      "to_delete": ["changelog.md"],
      "unchanged": ["notes/todo.md"]
    }
  }
}
```

---

#### Single-file version restore

`POST /api/v1/snapshot/restore` restores historical content at any permitted file path. No Compile configuration or output ownership is required. This mode accepts the following fields and cannot be combined with `project_dir` or `source_commit`:

| Parameter | Type | Description |
|-----------|------|-------------|
| path | str | File URI, also used as the historical snapshot path |
| restore_commit_id | str | Source commit ID, 40 lowercase hexadecimal characters |
| current_commit_id | str | Optional. Omit to restore unconditionally, or pass the last commit observed for this file on `main`. A mismatch returns `409 CONFLICT` with resource `VERSION_CONFLICT` |
| dry_run | bool | Optional; checks the request without changing content or creating a snapshot |

```bash
ov snapshot restore <restore_commit_id> --file viking://resources/wiki/entity/project.md
ov snapshot restore <restore_commit_id> --file viking://resources/wiki/entity/project.md --current-commit-id <current_commit_id>
```

`GET /api/v1/snapshot/versions?uri=<file URI>&limit=20` returns native Git history, newest first:

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/wiki/entity/project.md",
    "versions": [{"oid": "54c71fb7bf134b71a9b7ed604c21f5b412345678", "message": "content write"}],
    "next_before_snapshot": null
  }
}
```

Each history entry is native commit metadata, including its `oid`; no separate version index, UUID or version number is maintained. `limit` is 1–100, default 20. Pass `next_before_snapshot` as `before_snapshot` to continue after that commit; null marks the end. History does not depend on a Compile run or configuration.

```bash
curl -X POST "http://localhost:1933/api/v1/snapshot/restore" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "viking://resources/wiki/entity/project.md",
    "restore_commit_id": "0334d9abe4ac4f25a3e59d0b401bb01c12345678",
    "current_commit_id": "54c71fb7bf134b71a9b7ed604c21f5b412345678"
  }'
```

The response contains `uri`, `snapshot_id`, and `result` (`created`, `noop`, or `dry_run`). Changed content produces a forward snapshot and normal index maintenance. Identical content may return the existing snapshot as `noop`. Dry runs do not write content or create a snapshot. The dry-run `snapshot_id` is null when `current_commit_id` is omitted.

When `current_commit_id` is supplied, the last file commit is checked before reading historical content and again under the content write lock. Uncommitted edits also return `409`; omit `current_commit_id` to restore unconditionally. Stale requests return `409`; missing history or paths return `404`. ACL checks and index maintenance still apply. Restore uses the same path and does not follow renames. Neither file nor directory restore writes Compile state or run history; directory restore already produces its own forward commit.

---

### Ignore management

The `.ovgitignore` file at the account root is an account-level exclusion file. At `commit` time, files matching the rules are excluded from the snapshot; the rules file itself is never ignored by `.ovgitignore` rules (a rule matching `.ovgitignore` does not exclude it) and never enters vector indexing. Rules affect only `commit`, not `restore`/`show`/`log`.

The syntax is a common glob subset: blank lines are ignored, `#`-prefixed lines are comments, leading/trailing whitespace is trimmed; `!` negation and backslash escaping are **unsupported**; the file is capped at 64 KiB (validated on write). Matching uses account-relative Git tree paths (`/`-separated).

Three methods are provided: `get_gitignore` (read, empty string when absent), `set_gitignore` (write), and `delete_gitignore` (delete, missing is success and idempotent). All three require ADMIN or ROOT permission, use the account from the request context, and take no path argument.

#### get_gitignore()

Reads the account `.ovgitignore` content; returns an empty string when the file is absent.

**Python SDK (HTTP)**

```python
content = client.snapshot.get_gitignore()
```

**TypeScript SDK**

```typescript
console.log(await client.gitGetIgnore());
```

**HTTP API**

```
GET /api/v1/snapshot/ignore
```

```bash
curl -X GET "http://localhost:1933/api/v1/snapshot/ignore" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": "*.log\n"
}
```

> Without `-o json`, the CLI prints the raw content to stdout (so it can be redirected to a file).

#### set_gitignore()

Writes the account `.ovgitignore` content (overwrites). The size limit (64 KiB) is validated up front; syntax (negation, escaping) is validated at `commit` time by the Rust layer.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| content | str | Yes | - | The `.ovgitignore` content (UTF-8) |

**Python SDK (HTTP)**

```python
client.snapshot.set_gitignore(content="*.log\n")
```

**TypeScript SDK**

```typescript
await client.gitSetIgnore("*.tmp\n.cache/\n");
```

**HTTP API**

```
PUT /api/v1/snapshot/ignore
```

```bash
curl -X PUT "http://localhost:1933/api/v1/snapshot/ignore" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"content": "*.log\n"}'
```

**Response**

```json
{
  "status": "ok",
  "result": null
}
```

#### delete_gitignore()

Deletes the account `.ovgitignore`. Missing is success (idempotent).

**Python SDK (HTTP)**

```python
client.snapshot.delete_gitignore()
```

**TypeScript SDK**

```typescript
await client.gitDeleteIgnore();
```

**HTTP API**

```
DELETE /api/v1/snapshot/ignore
```

```bash
curl -X DELETE "http://localhost:1933/api/v1/snapshot/ignore" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": null
}
```

### A Typical Flow

A complete "commit → modify → restore" flow (Python SDK):

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

root = "viking://resources/my_project"

# 1. Write initial content and commit v1
client.write(
    uri=f"{root}/guide.md",
    content="# Guide\n\nv1 content\n",
    mode="create",
)
v1 = client.snapshot.commit(message="v1 initial import", paths=[root])

# 2. Modify and commit v2
client.write(
    uri=f"{root}/guide.md",
    content="# Guide\n\nv2 content\n",
    mode="replace",
)
v2 = client.snapshot.commit(message="v2 update", paths=[root])

# 3. Walk history
for c in client.snapshot.log(limit=10, paths=[root]):
    print(c["oid"][:8], c["message"])

# 4. Restore the workspace to v1 (creates a new commit on top of v2)
client.snapshot.restore(project_dir=root, source_commit=v1["commit_oid"], message="restore to v1")

client.close()
```

For more end-to-end examples, see the [examples/snapshot/](https://github.com/volcengine/OpenViking/tree/main/examples/snapshot) directory in the repository, covering the SDK, HTTP, and CLI surfaces.

### Error Handling

| Scenario | HTTP Status | Error Code |
|----------|-------------|------------|
| Branch/commit not found, or `show`'s `path` does not exist in that commit | 404 | `NOT_FOUND` |
| A required operation scope is omitted, or the caller lacks the corresponding ACL permission | 403 | `PERMISSION_DENIED` |
| Branch concurrently advanced during restore (CAS conflict) | 409 | `CONFLICT` |
| `.ovgitignore` too large, non-UTF-8, or containing unsupported `!` negation/backslash escaping (validated at `commit` time) | 400 | `INVALID_ARGUMENT` |
| Request body contains an unknown field (request model is `extra="forbid"`) | 400 | `INVALID_ARGUMENT` |

---

## OVPack

The OVPack API imports, exports, backs up, and restores OpenViking data.

### Asynchronous operations

By default, the four endpoints return the file or URI in the original response. Set
`"wait": false` in the request JSON to receive `result.task_id` and query the outcome
with `GET /api/v1/tasks/{task_id}`. For asynchronous import and restore, upload with
`upload_mode=shared` on `POST /api/v1/resources/temp_upload`. The completed task
returns the URI once files and required indexes are ready.

Completed export and backup tasks return `download_path`, `filename`, and `size`
in bytes. The submitting identity can GET `download_path` with standard
authentication. The archive is retained with the completed task for 24 hours.
The CLI's `export`, `backup`, `import`, and `restore` commands wait by default.
With `--wait false`, they return the task ID immediately. Use `ov task status <task_id>` to
check the result. Omit the local output path for asynchronous export and backup, for example
`ov export viking://resources/project --wait false`.

Hidden files in the package scope are preserved. Vector checks, snapshots, and
restore-time indexing skip dot-prefixed files and entire dot-prefixed
directory trees. The `.abstract.md` and `.overview.md` files in regular
directories still supply those directories' L0/L1 records.

#### export_ovpack

Export a resource tree as a `.ovpack` file.

##### 1. Overview

Packages all resources under the specified URI into a `.ovpack` file for backup or migration. Available to ROOT, ADMIN, and USER roles; normal URI access controls still apply.

**Processing Flow**:
1. Verify user permissions
2. Traverse resources under the specified URI
3. Write content files and the OVPack manifest
4. Package into zip format (`.ovpack`)
5. Return as file stream

**Format Notes**:
- The exported ZIP stores user content unchanged under `<root>/files/` and internal metadata under `<root>/_ovpack/`.
- The manifest is stored at `<root>/_ovpack/manifest.json`.
- `entries[].path` is relative to the exported root; `""` means the root directory itself.
- File entries include `size` and `sha256`; `content_sha256` covers the sorted file list of `path`, `size`, and `sha256`.
- `_ovpack/index_records.jsonl` stores portable index scalar fields. With `include_vectors=true`, `_ovpack/dense.f32` stores a pure-dense float32 vector snapshot plus embedding metadata; vector indexes whose `VectorIndex.IndexType` is hybrid do not support vector snapshot export.
- Runtime fields such as `id`, `uri`, `account_id`, `created_at`, `updated_at`, and `active_count` are regenerated in the target environment and are not restored from the package.
- OVPack does not add package-size, file-count, or directory-depth limits; the practical limit comes from ZIP, the storage backend, and the runtime environment.

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | string | Yes | - | Viking URI to export |
| include_vectors | boolean | No | false | Include a pure-dense vector snapshot; hybrid index types are rejected |
| max_part_size | integer | No | - | Maximum bytes per part for multi-part mode (e.g. `268435456`); omitted uses single-file mode and rejects payloads above `pack.max_single_file_bytes` (default 256MB) |
| wait | boolean | No | true | Whether to wait for completion; set `false` to return `task_id` immediately |

**Permission Requirements**: ROOT, ADMIN, or USER

##### 3. Usage Examples

**HTTP API**

```
POST /api/v1/pack/export
Content-Type: application/json
```

```bash
curl -X POST http://localhost:1933/api/v1/pack/export \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{
    "uri": "viking://resources/my-project/",
    "include_vectors": false
  }' \
  --output my-project.ovpack
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-admin-key")
client.initialize()

try:
    output_path = client.export_ovpack(
        "viking://resources/my-project/",
        "./exports/my-project.ovpack",
        include_vectors=False,
    )
    print(output_path)
finally:
    client.close()
```

**TypeScript SDK**

```typescript
const outputPath = await client.exportOVPack(
  "viking://resources/docs/",
  "./exports/docs.ovpack",
  true,
);
console.log(outputPath);
```

**Go SDK**

```go
outPath, err := client.ExportOVPack(
    ctx,
    "viking://resources/my-project/",
    "./exports/my-project.ovpack",
    &openviking.PackOptions{IncludeVectors: false},
)
if err != nil {
    return err
}
fmt.Println(outPath)
```

**Response Example**

This endpoint returns a file stream (`Content-Type: application/zip`) without a JSON envelope.

---

#### import_ovpack

Import a `.ovpack` file.

##### 1. Overview

Imports a `.ovpack` file to a specified location for restoring or migrating data. Available to ROOT, ADMIN, and USER roles; normal URI access controls still apply.

**Processing Flow**:
1. Verify user permissions
2. Parse uploaded `.ovpack` file
3. Validate manifest metadata, paths, file and directory sets, file sizes, and checksums
4. Apply `on_conflict`
5. Import resources to target location and restore compatible vectors or enqueue recomputation, according to `vector_mode`

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| temp_file_id | string | Yes | - | Temporary upload file ID (obtained via [temp_upload](resources-and-content.md)) |
| parent | string | Yes | - | Target parent URI (import to this location) |
| on_conflict | string | No | fail | Conflict policy: `fail`, `overwrite`, or `skip` |
| vector_mode | string | No | auto | Vector handling: `auto`, `recompute`, or `require` |

**Permission Requirements**: ROOT, ADMIN, or USER. When ACL is enabled, importing to a new path requires `write` on its parent; overwriting an existing directory requires `manage` on that directory, without checking descendants individually.

**Behavior Notes**:
- The API no longer accepts `vectorize` or `force`.
- `vector_mode=auto` restores a compatible dense snapshot when present, otherwise recomputes vectors. `recompute` always ignores package vectors. `require` fails unless a compatible dense snapshot is present.
- Dense snapshot compatibility checks compare embedding provider, model, input mode, query/document parameters, and dimensions.
- Session files are part of the user namespace (`viking://user/{user_id}/sessions/...`) and do not trigger vectorization.
- `on_conflict=fail` returns a structured `409 CONFLICT` when the target root already exists.
- `on_conflict=overwrite` replaces the existing target root. `on_conflict=skip` keeps the existing target root and returns it without writing package contents. `skip` is root-level, not file-level.
- Packages without a manifest are rejected by default because they cannot provide content integrity guarantees.
- Packages with manifest entries are rejected if content files or directories are missing, extra files or directories are present, file sizes differ, per-file `sha256` differs, or `content_sha256` is missing or differs.
- Packages whose manifest `format_version` is not the current supported version (`3`) are rejected.
- `.abstract.md` and `.overview.md` are restored as semantic sidecars. `.relations.json` and OVPack internals are excluded.
- Manifest `context_type`, when present in index scalar metadata, must match the final import path semantics.
- Top-level packages such as `viking://resources` and `viking://agent` must be imported to `viking://`. Overwriting an existing `resources` or `agent` root requires the ROOT role.
- OVPack does not add import package-size, file-count, or directory-depth limits; the practical limit comes from ZIP, the storage backend, and the runtime environment.

##### 3. Usage Examples

**HTTP API**

```
POST /api/v1/pack/import
Content-Type: application/json
```

```bash
# Step 1: Upload .ovpack file
TEMP_FILE_ID=$(
  curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-admin-key" \
    -F "file=@./exports/my-project.ovpack" \
  | jq -r '.result.temp_file_id'
)

# Step 2: Import
curl -X POST http://localhost:1933/api/v1/pack/import \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"parent\": \"viking://resources/imported/\",
    \"on_conflict\": \"fail\",
    \"vector_mode\": \"auto\"
  }"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-admin-key")
client.initialize()

try:
    uri = client.import_ovpack(
        "./exports/my-project.ovpack",
        "viking://resources/imported/",
        on_conflict="fail",
        vector_mode="auto",
    )
    print(uri)
finally:
    client.close()
```

**TypeScript SDK**

```typescript
const uri = await client.importOVPack(
  "./exports/docs.ovpack",
  "viking://resources/",
  {
    onConflict: "fail",
    vectorMode: "auto",
  },
);
console.log(uri);
```

**Go SDK**

```go
uri, err := client.ImportOVPack(
    ctx,
    "./exports/my-project.ovpack",
    "viking://resources/imported/",
    &openviking.ImportPackOptions{
        OnConflict: "fail",
        VectorMode: "auto",
    },
)
if err != nil {
    return err
}
fmt.Println(uri)
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/imported/my-project/"
  },
  "telemetry": {
    "operation_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

**Conflict Error Example**

```json
{
  "status": "error",
  "error": {
    "code": "CONFLICT",
    "message": "Resource already exists at viking://resources/imported/my-project. Use on_conflict='overwrite' to replace it.",
    "details": {
      "resource": "viking://resources/imported/my-project"
    }
  }
}
```

---

#### backup_ovpack

Back up the current account as a restore-only `.ovpack` file. The backup includes
`viking://resources`, all `viking://user/{user_id}` content, and `viking://agent`. Sessions
are included through the user namespace under `user/{user_id}/sessions`. It
excludes internal runtime data such as `temp` and `queue`, as well as user
accounts and the keys used to authenticate to OpenViking. Files under user privacy-config directories are included and can contain external-service secrets. Only ROOT or ADMIN can call this endpoint. Set
`include_vectors=true` to include compatible
pure-dense vector snapshots; hybrid index types reject vector snapshot export.

The ZIP contains the exported file contents without encryption. Restoring a backup
that contains `agent` requires a server that supports that scope. The updated
server still accepts OVPack v3 backups containing only `resources` and `user`.

Backup reads live files and does not provide an atomic point-in-time snapshot.
Callers that require strict consistency should pause writes during the backup window.

```
POST /api/v1/pack/backup
```

```bash
curl -X POST http://localhost:1933/api/v1/pack/backup \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"include_vectors":false}' \
  --output openviking-backup.ovpack
```

Go SDK:

```go
outPath, err := client.BackupOVPack(
    ctx,
    "./backups/openviking.ovpack",
    &openviking.PackOptions{IncludeVectors: true},
)
if err != nil {
    return err
}
fmt.Println(outPath)
```

CLI:

```bash
ov backup ./backups/openviking.ovpack
ov backup ./backups/openviking.ovpack --include-vectors
```

**Response**

On HTTP success, the endpoint returns an `application/zip` byte stream instead of the standard JSON envelope:

```http
HTTP/1.1 200 OK
Content-Type: application/zip
Content-Disposition: attachment; filename="openviking-backup.ovpack"

<ovpack binary body>
```

The Go SDK and CLI write the stream to the requested path and return or print that local path.

---

#### restore_ovpack

Restore a backup package created by `backup_ovpack` to the corresponding URI
roots in the target account. Regular import rejects backup packages. Vector handling follows
`vector_mode`; session files under the user namespace are restored without
vectorization. Only ROOT or ADMIN can call this endpoint, and it restores all
packaged user paths in the current account.

`on_conflict=overwrite` replaces content in the backup's declared scopes: missing paths
are created, matching paths are overwritten, and target-only paths in those scopes are
deleted. Excluded runtime/control files and other scopes remain. It does not automatically
back up or roll back old content; back up the target first if needed. After interruption,
submit a fresh overwrite restore with the same package. Tasks may report
`target_may_be_partial: true` until successful completion, including indexing. `skip`
remains a scope-root-level skip, but the complete manifest, content checksums,
and vector metadata are validated before it can return. Corrupt backups fail
even with `skip`.

OVPack does not create user accounts or restore API keys. After restoring into
a new environment, create users with the same packaged `user_id` values and use
the API keys generated by the target environment.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| temp_file_id | string | Yes | - | Temporary upload file ID |
| on_conflict | string | No | fail | Conflict policy: `fail`, `overwrite`, or `skip` |
| vector_mode | string | No | auto | Vector handling: `auto`, `recompute`, or `require` |

```
POST /api/v1/pack/restore
Content-Type: application/json
```

```bash
TEMP_FILE_ID=$(
  curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-admin-key" \
    -F "file=@./backups/openviking.ovpack" \
  | jq -r '.result.temp_file_id'
)

curl -X POST http://localhost:1933/api/v1/pack/restore \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d "{\"temp_file_id\":\"$TEMP_FILE_ID\",\"on_conflict\":\"overwrite\",\"vector_mode\":\"auto\"}"
```

Go SDK:

```go
uri, err := client.RestoreOVPack(
    ctx,
    "./backups/openviking.ovpack",
    &openviking.ImportPackOptions{
        OnConflict: "overwrite",
        VectorMode: "require",
    },
)
if err != nil {
    return err
}
fmt.Println(uri)
```

CLI:

```bash
ov restore ./backups/openviking.ovpack --on-conflict overwrite
ov restore ./backups/openviking.ovpack --on-conflict overwrite --vector-mode require
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://"
  }
}
```

`uri` is the public scope root restored from the backup.

---

#### Download an asynchronous export or backup

After an asynchronous export or backup succeeds, use `download_path` from the task result to download the `.ovpack`. The `task_id` identifies the export or backup task. Authenticate as the same identity that submitted the task. Downloading an account backup also requires the `ROOT` or `ADMIN` role. The archive is retained for 24 hours after the task completes.

```http
GET /api/v1/pack/download/{task_id}
GET /api/v1/pack/download/{task_id}/manifest
GET /api/v1/pack/download/{task_id}/parts/{part_index}
```

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249 \
  -H 'X-API-Key: your-key' \
  --output backup.ovpack
```

Single-file tasks stream `application/zip` from `GET /api/v1/pack/download/{task_id}`. Multi-part tasks (requested with `max_part_size`) return `manifest.download_path` (`/manifest`) and `parts[].download_path` (`/parts/{part_index}`) with `sha256` checksums for streamed part-by-part download. An unfinished task returns `412`. A missing task, a task owned by another identity, or an expired archive returns `404`.

---

---

## Assets

The OpenViking Assets Resolver parses and validates an
[`openviking-assets/1`](../../guides/features/resources.md) Manifest — either
self-contained, with assets defined under its `catalog` field, or paired with a
separate Catalog file — then returns a normalized asset plan for a client to
execute. It does not clone repositories, create resources, or start
synchronization jobs.

In normal use, run `ov add-resource --manifest <file>`; the CLI calls the
Resolver and permission-preflight endpoints automatically. Call these endpoints
directly only when implementing a custom client.

### Resolve a Manifest

```http
POST /api/v1/openviking-assets/resolve
```

#### Authentication

The endpoint uses the standard OpenViking Server authentication mechanism. When
API-key authentication is enabled, include:

```http
X-API-Key: <your-api-key>
```

#### Request body

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `manifest_yaml` | string | Yes | — | Complete Manifest YAML, 1–4,000,000 characters |
| `catalog_yaml` | string | No | — | Complete Catalog YAML, 1–4,000,000 characters. Required when the Manifest selects assets by name; must be omitted when the Manifest defines assets under `catalog`. |
| `manifest_label` | string | No | `manifest.yaml` | Manifest source label used in errors, 1–1,024 characters |
| `catalog_label` | string | No | `catalog.yaml` | Catalog source label used in errors, 1–1,024 characters |

Example with a self-contained Manifest:

```bash
curl -X POST "${OPENVIKING_BASE_URL}/api/v1/openviking-assets/resolve" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: ${OPENVIKING_API_KEY}" \
  --data-binary @- <<'JSON'
{
  "manifest_yaml": "protocol: openviking-assets/1\ncatalog:\n  - name: openviking\n    connector: git\n    watch_interval: 1440\n    params:\n      repo_url: https://github.com/volcengine/OpenViking\n      branch: main\n",
  "manifest_label": "manifest.yaml"
}
JSON
```

When a Manifest selects assets by name, send the Catalog YAML in `catalog_yaml`
and its label in `catalog_label`.

#### Success response

```json
{
  "status": "ok",
  "result": {
    "protocol": "openviking-assets/1",
    "manifest": "manifest.yaml",
    "catalog": "manifest.yaml",
    "assets": [
      {
        "name": "openviking",
        "connector": "git",
        "repo_url": "https://github.com/volcengine/OpenViking",
        "branch": "main",
        "auth_ref": null,
        "watch_interval": 1440.0,
        "locator": "github.com/volcengine/OpenViking",
        "git_ref": "main",
        "asset_id": "a1b2c3d4e5f6"
      }
    ]
  }
}
```

Where:

- `locator` is the normalized repository locator.
- `git_ref` is the resolved Git reference.
- `asset_id` is a stable 12-character identifier derived from the connector,
  normalized locator, and Git reference. The value above illustrates the format.
- `watch_interval` is measured in minutes.
- `catalog` echoes `catalog_label`; for a self-contained Manifest it equals the
  Manifest label.

#### Error responses

Protocol or content validation failures return HTTP `400` with the error code
`INVALID_ARGUMENT`. Common causes include:

- malformed YAML or unknown fields;
- a `protocol` other than `openviking-assets/1`, or a Manifest that defines
  `catalog` without declaring `protocol`;
- a non-empty `include`, which v1 does not support;
- a Manifest that defines `catalog` submitted together with `catalog_yaml`;
- a Manifest that selects assets by name without any `catalog_yaml`;
- a Manifest referencing an asset absent from the Catalog;
- an invalid connector, repository URL, Git reference, or asset identity;
- duplicate asset identities in one Manifest.

Empty fields, incorrect field types, or length-limit violations are rejected by
request validation with HTTP `400` and `INVALID_ARGUMENT`; field details are returned in `error.details.validation_errors`.

### Preflight Git repository access

```http
POST /api/v1/openviking-assets/preflight
```

This endpoint runs read-only `git ls-remote` in the OpenViking Server execution
environment to verify that a repository and optional ref are readable. It does
not clone the repository, create a resource, or start a task. With `commit`, preflight checks repository access through HEAD; the import pipeline verifies that exact SHA during fetch/checkout. Manifest mode
calls it during both dry-run and pre-submission validation.

#### Request body

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | string | Yes | Asset name |
| `connector` | string | Yes | Must currently be `git` |
| `repo_url` | string | Yes | Git clone URL |
| `branch` | string | No | Branch or tag to verify; the remote `HEAD` is checked when omitted |
| `commit` | string | No | Full 40-character hexadecimal commit SHA; mutually exclusive with `branch` |
| `auth_config.username` | string | No | HTTP Basic username; defaults to `oauth2` |
| `auth_config.token` | string | No | One-shot Git token; never persisted |

```bash
curl -X POST "${OPENVIKING_BASE_URL}/api/v1/openviking-assets/preflight" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: ${OPENVIKING_API_KEY}" \
  -d '{
    "name": "private-repository",
    "connector": "git",
    "repo_url": "https://github.com/example/private-repository",
    "branch": "main",
    "auth_config": {
      "username": "oauth2",
      "token": "<github-token>"
    }
  }'
```

When a token is provided explicitly, preflight does not fall back to a server
Git credential helper. The token is passed through the child-process
environment and does not appear in Git command arguments or the response.

#### Success response

```json
{
  "status": "ok",
  "result": {
    "name": "private-repository",
    "connector": "git",
    "locator": "github.com/example/private-repository",
    "git_ref": "main",
    "accessible": true
  }
}
```

#### Error responses

| HTTP status | Error code | Meaning |
| --- | --- | --- |
| `403` | `PERMISSION_DENIED` | Repository missing, invalid credentials, or insufficient read permission |
| `404` | `NOT_FOUND` | Repository is readable, but the requested branch/tag is absent |
| `503` | `UNAVAILABLE` | DNS, connection, or Git executable unavailable |
| `504` | `DEADLINE_EXCEEDED` | Permission preflight exceeded 15 seconds |

### Related documentation

- [OpenViking Assets protocol and operations guide](../../guides/features/resources.md)
- [Resource Management API](resources-and-content.md)

---

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [CLI Command Reference](../cli/ov.md)
