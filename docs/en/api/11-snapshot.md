# Snapshots (Multi-Version Management)

Snapshots store immutable versions of a selected file tree in a logical per-`account_id` Git repository powered by embedded [gitoxide](https://github.com/Byron/gitoxide) in Rust RAGFS. Commits are identified by 40-hex SHA-1 `commit_oid`s (abbreviated prefixes or branch names such as `main` are accepted where noted). Restores use **forward-commit semantics**—writing the diff back to the workspace and creating a new commit on top of current `HEAD` without rewriting history. Uncommitted or excluded files are outside recovery scope; ACLs and vector indexes are not versioned.

For authentication and error envelopes, see [API Overview](01-overview.md). For operational guidance, see the [Snapshots Guide](../guides/15-snapshot.md).

## ACL Permissions & Scope

Snapshots evaluate the current ACL at operation time (never historical ACLs). Public resources without ACLs keep legacy visibility; once ACL is enabled:

| Operation | Required Permission & Scope |
|-----------|-----------------------------|
| `commit` / `log` / `show` / `diff` | `read` (`commit` recursively checks all descendants and fails atomically on any denial). `USER`/`ADMIN` must supply `paths` (`commit`/`log`) or `path` (`show`); account-wide omission is local `ROOT` only |
| `diff-paths` | `read` on requested directories and every changed file; any denied descendant rejects the whole query without exposing its URI |
| `restore` | `write` on each overwritten/deleted file and parent directory of each created file (authorized before mutation). `USER`/`ADMIN` must supply `project_dir` or `path`; restored existing nodes keep current ACLs, new nodes inherit parent ACL without granting `manage`, and background vector rebuild is not blocked by parent ACL |
| `.ovgitignore` (`GET`/`PUT`/`DELETE`) | `ADMIN` or `ROOT` |

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/v1/snapshot/commit` | `USER / ADMIN / ROOT` | Create a snapshot of selected paths or account tree |
| `POST` | `/api/v1/snapshot/restore` | `USER / ADMIN / ROOT` | Forward-commit restore of a directory subtree or single file |
| `GET` | `/api/v1/snapshot/log` | `USER / ADMIN / ROOT` | Walk first-parent commit history newest-first |
| `GET` | `/api/v1/snapshot/versions?uri={uri}` | `USER / ADMIN / ROOT` | List native snapshot history for one file |
| `GET` | `/api/v1/snapshot/show?target_ref={ref}` | `USER / ADMIN / ROOT` | Inspect commit metadata or download a file snapshot |
| `GET` | `/api/v1/snapshot/diff?path={uri}&to={new_ref}` | `USER / ADMIN / ROOT` | Unified diff of one UTF-8 file between two snapshots |
| `GET` | `/api/v1/snapshot/diff-paths?paths={uri}&to={new_ref}` | `USER / ADMIN / ROOT` | Page changed source files under selected directories |
| `GET` | `/api/v1/snapshot/ignore` | `ADMIN / ROOT` | Read account `.ovgitignore` exclusion rules |
| `PUT` | `/api/v1/snapshot/ignore` | `ADMIN / ROOT` | Replace account `.ovgitignore` rules |
| `DELETE` | `/api/v1/snapshot/ignore` | `ADMIN / ROOT` | Delete account `.ovgitignore` rules (idempotent) |

## Snapshots & Restore

### Commit Snapshot

`POST /api/v1/snapshot/commit` · Auth: `USER / ADMIN / ROOT` (`read` on `paths`)

Saves the current workspace state as a new snapshot. Partial commits preserve the previous snapshot outside `paths`; include a deleted path or its parent in `paths` to record deletions. Non-`ROOT` commits lock existing files (`Exact`) and directories (`Tree`); see [commit scope and concurrency](../guides/15-snapshot.md#commit-scope-and-concurrency).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `message` | Body | string | Yes | — | Commit message |
| `paths` | Body | string[] \| null | Conditional | `null` | `viking://` file or directory URIs (directories expand recursively with pruning). Required for `USER`/`ADMIN`; `null` (account-wide) is local `ROOT` only; `[]` selects no files |
| `branch` | Body | string | No | `"main"` | Branch to advance |
| `author_name` | Body | string \| null | No | `null` | Override author name (defaults to `viking-bot`) |
| `author_email` | Body | string \| null | No | `null` | Override author email |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/snapshot/commit -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"message": "v1 initial import", "paths": ["viking://resources/my_md.md"]}'
```
**Response**
```json
{"status": "ok", "result": {"result": "created", "commit_oid": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "changed": 3, "ignored": 1}}
```

**Response fields**: `"created"` includes `commit_oid`, `changed` path count, and `.ovgitignore`-excluded `ignored` count (built-in pruning excluded; first commit on a branch always returns `"created"` even with `changed: 0`; empty directories are not recorded). Unchanged workspaces return `"noop"` with current HEAD `commit_oid` and `ignored` (omitting `changed`). `GLOBAL` callers receive `{}`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`.

**SDK**: Python `client.snapshot.commit(message=..., paths=..., branch="main", author_name=..., author_email=...)` · TypeScript `client.gitCommit({ message, paths, branch, authorName, authorEmail })` · Go `—`

### Restore Snapshot

`POST /api/v1/snapshot/restore` · Auth: `USER / ADMIN / ROOT` (`write` on affected files or parent dir)

Forward-commit restore in one of two mutually exclusive modes: **directory mode** (`source_commit` + `project_dir`) or **single-file mode** (`path` + `restore_commit_id`). Both modes preserve history by committing on top of pre-restore `HEAD`, require no Compile config, and never write Compile state/run records; files outside the target scope stay untouched.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `source_commit` | Body | string | Conditional | `null` | Directory mode: source commit OID (or prefix), branch, or tag |
| `project_dir` | Body | string \| null | Conditional | `null` | Directory mode: subtree `viking://` URI; required for `USER`/`ADMIN` (`null` = whole account, local `ROOT` only) |
| `branch` | Body | string | No | `"main"` | Directory mode: branch to advance |
| `message` | Body | string \| null | No | `null` | Directory mode: commit message (auto-generated when omitted) |
| `author_name` | Body | string \| null | No | `null` | Directory mode: override author name |
| `author_email` | Body | string \| null | No | `null` | Directory mode: override author email |
| `path` | Body | string | Conditional | `null` | Single-file mode: file `viking://` URI (also historical snapshot path; does not follow renames; cannot combine with `project_dir`/`source_commit`) |
| `restore_commit_id` | Body | string | Conditional | `null` | Single-file mode: 40-char lowercase hex source commit OID |
| `current_commit_id` | Body | string \| null | No | `null` | Single-file mode: expected last commit OID on `main` (checked before read and under write lock); mismatch or uncommitted edits return `409 CONFLICT` (`VERSION_CONFLICT`); omit to restore unconditionally |
| `dry_run` | Body | bool | No | `false` | Both modes: validate and return planned diff without modifying content or committing |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/snapshot/restore -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"project_dir": "viking://resources/my_project", "source_commit": "3f2a1b9c", "message": "restore to v1"}'
```
**Response**
```json
{
  "status": "ok",
  "result": {
    "result": "applied", "new_commit_oid": "c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f50",
    "source_commit": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "parent_commit": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3",
    "written": 1, "deleted": 1, "unchanged": 1,
    "written_paths": ["resources/my_project/guide.md"], "deleted_paths": ["resources/my_project/changelog.md"],
    "task_id": "snapshot_restore_reindex-001"
  }
}
```

**Response fields**: Directory mode returns `"applied"` (poll `task_id` via `GET /api/v1/tasks/{task_id}` for background vector rebuild), `"noop"` (`head`, `source` when source matches HEAD without inspecting uncommitted edits), or `"dry_run"` (`head`, `source`, `diff.{to_write,to_delete,unchanged}` relative to `project_dir`). Single-file mode returns `{"uri", "snapshot_id", "result"}` (`"created"`, `"noop"`, or `"dry_run"`; `snapshot_id` is `null` on dry-run without `current_commit_id`). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`, `RESTORE_WRITEBACK_PARTIAL`.

**SDK**: Python `client.snapshot.restore(source_commit=..., project_dir=..., branch="main", dry_run=False, message=..., author_name=..., author_email=...)` (directory mode) · TypeScript `client.gitRestore({ sourceCommit, projectDir, branch, dryRun, message, authorName, authorEmail })` (directory mode) · Go `—`

## History & Inspection

### List Commit Log

`GET /api/v1/snapshot/log` · Auth: `USER / ADMIN / ROOT` (`read` on `paths`)

Walks first-parent (`parents[0]`) history newest-first without re-sorting by timestamp. Path filtering (comparing each URI against `parents[0]`, or an empty tree for root commits) and deduplication run before `offset`/`limit`. Uses the optional `git.snapshot.log` path history index in `ov.conf` when available (tail scans ahead of the index have no 1,000-commit cap); otherwise legacy filtered scans inspect at most 1,000 candidate commits and return `400 INVALID_ARGUMENT` without partial results if older uninspected history remains.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `branch` | Query | string | No | `"main"` | Starting branch or commit ID |
| `limit` | Query | int | No | `20` | Max commits returned (`1`–`500`) |
| `offset` | Query | int | No | `0` | Matching commits to skip (`>= 0`) |
| `paths` | Query | string[] | Conditional | `null` | Repeat `paths` query param (max `32` URIs, max `64` components each); required for `USER`/`ADMIN`, omit for account-wide history in local `ROOT` mode |

**Request**
```bash
curl --get http://localhost:1933/api/v1/snapshot/log -H "X-API-Key: your-key" \
  --data-urlencode "branch=main" --data-urlencode "limit=10" --data-urlencode "offset=10" --data-urlencode "paths=viking://resources/a.md"
```
**Response**
```json
{
  "status": "ok",
  "result": [{"oid": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "tree": "11223344556677889900aabbccddeeff00112233", "parents": ["3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2"], "author": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750300000, "tz_offset_seconds": 28800}, "committer": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750300000, "tz_offset_seconds": 28800}, "message": "v2 modify delete add"}]
}
```

**Response fields**: Array of commit metadata objects. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND` (branch has no commits).

**SDK**: Python `client.snapshot.log(branch="main", limit=20, offset=0, paths=...)` · TypeScript `client.gitLog(branch, limit, paths, offset)` · Go `—`

### List File Versions

`GET /api/v1/snapshot/versions?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Lists native Git commits touching one file, newest-first, without requiring Compile configuration or maintaining separate version IDs.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Query | string | Yes | — | File `viking://` URI |
| `limit` | Query | int | No | `20` | Max versions per page (`1`–`100`) |
| `before_snapshot` | Query | string \| null | No | `null` | 40-char lowercase hex commit OID from previous `next_before_snapshot` |

**Request**
```bash
curl --get http://localhost:1933/api/v1/snapshot/versions -H "X-API-Key: your-key" --data-urlencode "uri=viking://resources/wiki/entity/project.md" --data-urlencode "limit=20"
```
**Response**
```json
{"status": "ok", "result": {"uri": "viking://resources/wiki/entity/project.md", "versions": [{"oid": "54c71fb7bf134b71a9b7ed604c21f5b412345678", "message": "content write"}], "next_before_snapshot": null}}
```

**Response fields**: `uri`, native commit entries in `versions[]`, and cursor `next_before_snapshot` (`null` at end). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

### Show Commit or File

`GET /api/v1/snapshot/show?target_ref={ref}` · Auth: `USER / ADMIN / ROOT` (`read` on `path`)

Without `path` (local `ROOT` mode only), returns commit metadata JSON; with `path`, returns the raw file byte stream (`application/octet-stream`) plus response headers `X-Snapshot-Oid` (blob OID), `X-Snapshot-Size` (body bytes), `X-Snapshot-Commit-Oid` (resolved commit OID), and `X-Snapshot-Time-Seconds` (commit's `committer.time_seconds`, preserved even when `raw=false`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `target_ref` | Query | string | Yes | — | Commit OID (prefix allowed), branch name, or tag |
| `path` | Query | string \| null | Conditional | `null` | Single-file `viking://` URI; required for `USER`/`ADMIN` |
| `raw` | Query | bool | No | `true` | `true` returns stored bytes; `false` strips memory fields from UTF-8 content |

**Request**
```bash
curl --get http://localhost:1933/api/v1/snapshot/show -H "X-API-Key: your-key" --data-urlencode "target_ref=3f2a1b9c" --data-urlencode "path=viking://resources/my_project/guide.md"
```
**Response**
```json
{
  "status": "ok",
  "result": {"oid": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "tree": "00112233445566778899aabbccddeeff00112233", "parents": [], "author": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750299000, "tz_offset_seconds": 28800}, "committer": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750299000, "tz_offset_seconds": 28800}, "message": "v1 initial import"}
}
```

**Response fields**: Commit JSON without `path`; binary body with `X-Snapshot-*` headers with `path` (Python SDK returns `{"oid", "size", "bytes"}`). Missing file path in the commit tree returns `404 NOT_FOUND` with `error.details`: `type: "git_blob"`, `reason: "path_not_found"`, and `deleted_file` (`true` iff `parents[0]` had a file at that exact path; missing backing object omits `path_not_found`). Errors: `400 INVALID_ARGUMENT` (`raw=false` on non-UTF-8), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.snapshot.show(target_ref, path=...)` · TypeScript `client.gitShow(targetRef, path)` · Go `—`

### Diff File

`GET /api/v1/snapshot/diff?path={uri}&to={new_ref}` · Auth: `USER / ADMIN / ROOT` (`read` on `path`)

Compares one UTF-8 file between two snapshot refs and returns a unified diff (omitting `from` diffs against an empty file). Enforces 10 MiB and 100,000 lines per side and 20 MiB max diff output, returning `RESOURCE_EXHAUSTED` rather than truncating.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `path` | Query | string | Yes | — | File `viking://` URI |
| `to` | Query | string | Yes | — | Target commit OID, branch, or tag |
| `from` | Query | string \| null | No | `null` | Base commit OID, branch, or tag (omitted = empty file) |
| `raw` | Query | bool | No | `true` | Compare raw stored content including memory fields |

**Request**
```bash
curl --get http://localhost:1933/api/v1/snapshot/diff -H "X-API-Key: your-key" \
  --data-urlencode "path=viking://resources/my_project/guide.md" --data-urlencode "from=3f2a1b9c" --data-urlencode "to=9a0b1c2d"
```
**Response**
```json
{"status": "ok", "result": {"path": "viking://resources/my_project/guide.md", "from_commit": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "to_commit": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "change_type": "modified", "diff_text": "--- a/guide.md\n+++ b/guide.md\n@@ -1 +1 @@\n-old line\n+new line\n"}}
```

**Response fields**: `path`, `from_commit`, `to_commit`, `change_type` (`"added"`, `"deleted"`, `"modified"`, or `"unchanged"`), and `diff_text`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `429 RESOURCE_EXHAUSTED`.

**SDK**: Python `client.snapshot.diff(path, to_ref=..., from_ref=...)` · TypeScript `client.gitDiff(path, toRef, fromRef)` · Go `—`

### Diff Changed Paths

`GET /api/v1/snapshot/diff-paths?paths={uri}&to={new_ref}` · Auth: `USER / ADMIN / ROOT` (`read` on directories and all changed files)

Pages added, modified, or deleted source files under one or more directories (excluding `.abstract.md`, `.overview.md`, and `.relations.json`). Overlapping scopes are deduplicated and sorted by URI; pagination limits response size while computing the full change set.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `paths` | Query | string[] | Yes | — | Directory `viking://` URIs (repeat query param for multiple) |
| `to` | Query | string | Yes | — | Target snapshot ref (non-empty) |
| `from` | Query | string \| null | No | `null` | Base snapshot ref (omitted = empty tree, all target files `added`) |
| `offset` | Query | int | No | `0` | Starting index (`>= 0`) |
| `limit` | Query | int | No | `100` | Page size (`1`–`1000`) |

**Request**
```bash
curl --get http://localhost:1933/api/v1/snapshot/diff-paths -H "X-API-Key: your-key" \
  --data-urlencode "paths=viking://resources/research" --data-urlencode "from=3f2a1b9c" --data-urlencode "to=9a0b1c2d" --data-urlencode "offset=0" --data-urlencode "limit=100"
```
**Response**
```json
{"status": "ok", "result": {"changes": [{"uri": "viking://resources/research/guide.md", "change_type": "modified"}], "offset": 0, "limit": 100, "total": 1, "has_more": false, "next_offset": null}}
```

**Response fields**: `changes[]` (`uri`, `change_type`: `"added"` | `"modified"` | `"deleted"`), `offset`, `limit`, `total`, `has_more`, `next_offset` (`null` on last page). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.snapshot.diff_paths(paths, to_ref=..., from_ref=..., offset=0, limit=100)` · TypeScript `—` · Go `—`

## Ignore Management

Account-level `.ovgitignore` rules exclude matching account-relative paths from `commit` only (never affecting `restore`/`show`/`log`, never ignoring `.ovgitignore` itself or entering vector indexes). Supports a common glob subset (blank lines and `#` comments ignored, whitespace trimmed; `!` negation and `\` escaping are unsupported and rejected at `commit` time; max `64 KiB` UTF-8 validated on write).

### Get Ignore Rules

`GET /api/v1/snapshot/ignore` · Auth: `ADMIN / ROOT`

Reads the account's `.ovgitignore` file (returns `""` when absent).

**Request**
```bash
curl -X GET http://localhost:1933/api/v1/snapshot/ignore -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": "*.log\n"}
```
**Response fields**: Raw UTF-8 rules string (`""` if absent). Errors: `403 PERMISSION_DENIED`. **SDK**: Python `client.snapshot.get_gitignore()` · TypeScript `client.gitGetIgnore()` · Go `—`

### Set Ignore Rules

`PUT /api/v1/snapshot/ignore` · Auth: `ADMIN / ROOT`

Overwrites the account's `.ovgitignore` file (validates UTF-8 and 64 KiB cap up front; glob syntax validated at `commit` time).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `content` | Body | string | Yes | — | UTF-8 `.ovgitignore` content (max `64 KiB`) |

**Request**
```bash
curl -X PUT http://localhost:1933/api/v1/snapshot/ignore -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"content": "*.log\n"}'
```
**Response**
```json
{"status": "ok", "result": null}
```
**Response fields**: `result: null`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`. **SDK**: Python `client.snapshot.set_gitignore(content=...)` · TypeScript `client.gitSetIgnore(content)` · Go `—`

### Delete Ignore Rules

`DELETE /api/v1/snapshot/ignore` · Auth: `ADMIN / ROOT`

Deletes the account's `.ovgitignore` file (idempotent when absent).

**Request**
```bash
curl -X DELETE http://localhost:1933/api/v1/snapshot/ignore -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": null}
```
**Response fields**: `result: null`. Errors: `403 PERMISSION_DENIED`. **SDK**: Python `client.snapshot.delete_gitignore()` · TypeScript `client.gitDeleteIgnore()` · Go `—`

## Error Handling

| Scenario | HTTP | Error Code |
|----------|------|------------|
| Unknown request field (`extra="forbid"`), or oversized/non-UTF-8/unsupported-syntax `.ovgitignore` | 400 | `INVALID_ARGUMENT` |
| Required scope omitted (`paths`/`project_dir`/`path`) or insufficient ACL / role | 403 | `PERMISSION_DENIED` |
| Branch, commit, or `show` `path` not found | 404 | `NOT_FOUND` |
| Concurrent branch advance (CAS) or single-file `current_commit_id` / uncommitted edit mismatch | 409 | `CONFLICT` |
| Diff file exceeds 10 MiB / 100,000 lines or output exceeds 20 MiB | 429 | `RESOURCE_EXHAUSTED` |
| Restore advanced HEAD but some workspace writes/deletes failed (inspect `error.details`) | 500 | `RESTORE_WRITEBACK_PARTIAL` |

## Related Documentation

- [Snapshots Guide](../guides/15-snapshot.md) · [File System](03-filesystem.md) · [Background Tasks](17-tasks.md) · [API Overview](01-overview.md)
