---
description: HTTP and SDK API reference for immutable workspace snapshots, commit history, diffs, forward-commit restores, and .ovgitignore rules.
---

# Snapshots API

Manage immutable, account-scoped Git snapshots of `viking://` file trees. Snapshots version file contents only; uncommitted or excluded files, ACLs, and vector indexes are not versioned.

- **Refs & OIDs**: `commit_oid` is a 40-character lowercase SHA-1; most endpoints accept abbreviated OID prefixes, branch names (default `main`), or tags.
- **Scope & ACL**: `USER` and `ADMIN` callers must pass explicit scope (`paths`, `project_dir`, or `path`); account-wide scope without a path is reserved for local `ROOT` mode. Directory operations preflight ACLs across the entire scope and fail atomically if any descendant is denied without exposing denied URIs.
- **Conventions**: JSON responses follow [HTTP API & SDK Conventions](overview.md). Workflows and concurrency semantics: [Snapshots Guide](../../features/snapshots.md).

## Snapshots

### Commit Snapshot

`POST /api/v1/snapshot/commit` · Auth: `USER / ADMIN / ROOT` (`read` on `paths`)

Saves the current workspace state as an immutable snapshot. Partial commits preserve the previous snapshot outside `paths`; include deleted URIs or their parent directory in `paths` to record deletions (empty directories are not recorded).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `message` | Body | `string` | Yes | — | Commit message |
| `paths` | Body | `string[]` | No | `null` | `viking://` file or directory URIs; required for `USER`/`ADMIN` (`null` = whole account, `ROOT` only; `[]` = empty set) |
| `branch` | Body | `string` | No | `"main"` | Branch to advance |
| `author_name` | Body | `string` | No | `null` | Override author name (defaults to `viking-bot`) |
| `author_email` | Body | `string` | No | `null` | Override author email |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/snapshot/commit \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message":"v1 initial import","paths":["viking://resources/docs"]}'
```

**Response**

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

**Response fields**: `result` is `"created"` (includes `changed` path count and `.ovgitignore`-skipped `ignored` count; the first commit on a branch always returns `"created"` even with `changed: 0`) or `"noop"` when unchanged (returns current HEAD `commit_oid` and `ignored`, omitting `changed`). Errors: `400 INVALID_ARGUMENT` (unknown field or invalid `.ovgitignore`), `403 PERMISSION_DENIED`.

**SDK**: Python `client.snapshot.commit(message=..., paths=..., branch=..., author_name=..., author_email=...)` · TypeScript `client.gitCommit(options)` · Go `—`

### Restore Snapshot

`POST /api/v1/snapshot/restore` · Auth: `USER / ADMIN / ROOT` (`write` on affected files or parent dir)

Forward-commit restore of a directory subtree (`source_commit` + `project_dir`) or a single file (`path` + `restore_commit_id`); the two modes are mutually exclusive. Writes the diff to the workspace and creates a new commit whose parent is pre-restore `HEAD`, never rewriting history; existing nodes keep current ACLs and newly restored nodes inherit parent ACL without granting `manage`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `source_commit` | Body | `string` | Conditional | — | Directory mode: source commit OID (or prefix), branch, or tag |
| `project_dir` | Body | `string` | Conditional | `null` | Directory mode: subtree `viking://` URI; required for `USER`/`ADMIN` (`null` = whole account, `ROOT` only) |
| `branch` | Body | `string` | No | `"main"` | Directory mode: branch to advance |
| `message` | Body | `string` | No | `null` | Directory mode: commit message (auto-generated if omitted) |
| `author_name` | Body | `string` | No | `null` | Directory mode: override author name |
| `author_email` | Body | `string` | No | `null` | Directory mode: override author email |
| `path` | Body | `string` | Conditional | — | Single-file mode: file `viking://` URI (also historical path; does not follow renames) |
| `restore_commit_id` | Body | `string` | Conditional | — | Single-file mode: 40-char lowercase hex source commit OID |
| `current_commit_id` | Body | `string` | No | `null` | Single-file mode: expected latest commit OID on `main`; mismatch or uncommitted edits return `409 CONFLICT` (`VERSION_CONFLICT`) |
| `dry_run` | Body | `boolean` | No | `false` | Both modes: validate and return planned diff without writing or committing |
| `processing_mode` | Body | `string` | No | `null` | Directory mode accepts `vectors_only`; omitted/`null` keeps existing behavior, and `semantic_and_vectors` returns `400 INVALID_ARGUMENT`. Single-file mode: omitted/`null` defaults to `semantic_and_vectors`; `vectors_only` skips VLM and parent semantic refresh |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/snapshot/restore \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"project_dir":"viking://resources/docs","source_commit":"3f2a1b9c","message":"restore to v1"}'
```

**Response**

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
    "written_paths": ["resources/docs/guide.md"],
    "deleted_paths": ["resources/docs/old.md"],
    "task_id": "snapshot_restore_reindex-001"
  }
}
```

**Response fields**: Directory mode returns `"applied"` (poll `task_id` via `GET /api/v1/tasks/{task_id}` until `completed` and handle `failed`/`cancelled` for background vector rebuild), `"noop"` (`head`, `source`), or `"dry_run"` (`head`, `source`, `diff.{to_write,to_delete,unchanged}` relative to `project_dir`). Single-file mode returns `{"uri", "snapshot_id", "result"}` (`"created"`, `"noop"`, or `"dry_run"`; `snapshot_id` is `null` on dry-run without `current_commit_id`). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT` (CAS or `VERSION_CONFLICT`), `RESTORE_WRITEBACK_PARTIAL` (HEAD advanced with partial writeback; inspect `error.details`).

**SDK**: Python `client.snapshot.restore(source_commit=..., project_dir=..., branch=..., dry_run=..., message=...)` (directory mode) · TypeScript `client.gitRestore(options)` · Go `—`

## History & Inspection

### List Commit Log

`GET /api/v1/snapshot/log` · Auth: `USER / ADMIN / ROOT` (`read` on `paths`)

Walks first-parent (`parents[0]`) commit history newest-first. Path filtering and deduplication run before `offset`/`limit`; uses the `git.snapshot.log` path history index when enabled in `ov.conf`, otherwise filtered scans inspect at most 1,000 candidate commits and return `400 INVALID_ARGUMENT` if incomplete with older history remaining.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `branch` | Query | `string` | No | `"main"` | Starting branch name or commit OID |
| `limit` | Query | `integer` | No | `20` | Max commits to return (`1`–`500`) |
| `offset` | Query | `integer` | No | `0` | Non-negative matching commits to skip |
| `paths` | Query | `string[]` | No | `null` | Repeated `viking://` URIs (max 32 paths, 64 components each); required for `USER`/`ADMIN` |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/log" \
  --data-urlencode "branch=main" \
  --data-urlencode "limit=10" \
  --data-urlencode "offset=0" \
  --data-urlencode "paths=viking://resources/a.md" \
  --data-urlencode "paths=viking://resources/docs" \
  -H "X-API-Key: your-key"
```

**Response**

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
      "message": "v2 update"
    }
  ]
}
```

**Response fields**: `result` is an array of commit metadata objects (`oid`, `tree`, `parents`, `author`, `committer`, `message`). Errors: `400 INVALID_ARGUMENT` (unindexed 1,000-commit cap hit or invalid params), `403 PERMISSION_DENIED`, `404 NOT_FOUND` (empty or missing branch).

**SDK**: Python `client.snapshot.log(branch=..., limit=..., offset=..., paths=...)` · TypeScript `client.gitLog(branch, limit, paths, offset)` · Go `—`

### List File Versions

`GET /api/v1/snapshot/versions?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Cursor-paginates native Git commits that modified a single file on `main`, newest-first.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | `string` | Yes | — | File `viking://` URI |
| `limit` | Query | `integer` | No | `20` | Page size (`1`–`100`) |
| `before_snapshot` | Query | `string` | No | `null` | 40-char lowercase hex commit OID cursor from previous `next_before_snapshot` |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/versions" \
  --data-urlencode "uri=viking://resources/docs/guide.md" \
  --data-urlencode "limit=20" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/guide.md",
    "versions": [
      {
        "oid": "54c71fb7bf134b71a9b7ed604c21f5b412345678",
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
        "message": "content write"
      }
    ],
    "next_before_snapshot": null
  }
}
```

**Response fields**: `uri` (canonical file URI), `versions` (native commit metadata objects), `next_before_snapshot` (40-hex cursor for the next page, or `null` at the end). Errors: `400 INVALID_ARGUMENT` (`before_snapshot` is not a commit touching this file), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `—` · TypeScript `—` · Go `—`

### Show Commit or File

`GET /api/v1/snapshot/show?target_ref={target_ref}` · Auth: `USER / ADMIN / ROOT` (`read` on `path`; omitting `path` is `ROOT` only)

Returns commit metadata JSON when `path` is omitted (`ROOT` only), or the historical file's raw bytes (`Content-Type: application/octet-stream`) when `path` is supplied.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `target_ref` | Query | `string` | Yes | — | Commit OID (or prefix), branch name, or tag |
| `path` | Query | `string` | No | `null` | Single file `viking://` URI; required for `USER`/`ADMIN` |
| `raw` | Query | `boolean` | No | `true` | Include raw memory fields; `false` strips memory trailer (requires UTF-8) |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/show" \
  --data-urlencode "target_ref=3f2a1b9c" \
  --data-urlencode "path=viking://resources/docs/guide.md" \
  -H "X-API-Key: your-key"
```

**Response** (commit metadata when `path` is omitted; with `path`, returns raw file bytes with `X-Snapshot-*` headers)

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

**Response fields**: With `path`, returns `Content-Type: application/octet-stream` and headers `X-Snapshot-Oid` (blob OID), `X-Snapshot-Size` (returned bytes), `X-Snapshot-Commit-Oid` (full 40-hex commit OID), and `X-Snapshot-Time-Seconds` (`committer.time_seconds`). Missing file paths return `404 NOT_FOUND` with `error.details`: `{"type": "git_blob", "reason": "path_not_found", "deleted_file": true|false}` (`true` when `parents[0]` had a file at that exact path). Errors: `400 INVALID_ARGUMENT` (`raw=false` on non-UTF-8), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.snapshot.show(target_ref, path=...)` (returns `{"oid", "size", "bytes"}` when `path` is set) · TypeScript `client.gitShow(targetRef, path)` · Go `—`

### Diff File

`GET /api/v1/snapshot/diff?path={uri}&to={ref}` · Auth: `USER / ADMIN / ROOT` (`read` on `path`)

Computes a unified diff for one UTF-8 file between two snapshots. Omitting `from` compares against an empty file.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `path` | Query | `string` | Yes | — | File `viking://` URI |
| `to` | Query | `string` | Yes | — | Target commit OID, branch, or tag (SDK param: `to_ref`) |
| `from` | Query | `string` | No | `null` | Base commit OID, branch, or tag (SDK param: `from_ref`); empty file if omitted |
| `raw` | Query | `boolean` | No | `true` | Compare raw content with memory fields; `false` strips memory trailer |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/diff" \
  --data-urlencode "path=viking://resources/docs/guide.md" \
  --data-urlencode "from=3f2a1b9c" \
  --data-urlencode "to=9a0b1c2d" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "path": "viking://resources/docs/guide.md",
    "from_commit": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2",
    "to_commit": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3",
    "change_type": "modified",
    "diff_text": "--- a/guide.md\n+++ b/guide.md\n@@ -1 +1 @@\n-old\n+new\n"
  }
}
```

**Response fields**: `change_type` is `added`, `deleted`, `modified`, or `unchanged`; `diff_text` holds unified diff output. Caps: 10 MiB and 100,000 lines per side, 20 MiB generated diff; larger requests return `413`/`429 RESOURCE_EXHAUSTED` instead of truncating. Other errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.snapshot.diff(path, to_ref=..., from_ref=...)` · TypeScript `client.gitDiff(path, toRef, fromRef)` · Go `—`

### List Changed Paths

`GET /api/v1/snapshot/diff-paths?paths={uri}&to={ref}` · Auth: `USER / ADMIN / ROOT` (`read` on `paths` and all changed files)

Paginates changed source files under one or more directory URIs between two snapshots in URI order, excluding derived files (`.abstract.md`, `.overview.md`, `.relations.json`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `paths` | Query | `string[]` | Yes | — | Directory `viking://` URIs; repeat parameter for each directory |
| `to` | Query | `string` | Yes | — | Target snapshot ref (SDK param: `to_ref`) |
| `from` | Query | `string` | No | `null` | Base snapshot ref (SDK param: `from_ref`); empty tree if omitted |
| `offset` | Query | `integer` | No | `0` | Non-negative starting position |
| `limit` | Query | `integer` | No | `100` | Page size (`1`–`1000`) |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/diff-paths" \
  --data-urlencode "paths=viking://resources/docs" \
  --data-urlencode "from=3f2a1b9c" \
  --data-urlencode "to=9a0b1c2d" \
  --data-urlencode "offset=0" \
  --data-urlencode "limit=100" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "changes": [
      {
        "uri": "viking://resources/docs/guide.md",
        "change_type": "modified"
      }
    ],
    "offset": 0,
    "limit": 100,
    "total": 1,
    "has_more": false,
    "next_offset": null
  }
}
```

**Response fields**: `changes[].change_type` is `added`, `modified`, or `deleted`. While `has_more` is `true`, pass `offset=next_offset` with the same `paths` and refs (`next_offset` is `null` on the final page). Errors: `403 PERMISSION_DENIED` (any denied descendant fails the query), `404 NOT_FOUND`.

**SDK**: Python `client.snapshot.diff_paths(paths, to_ref=..., from_ref=..., offset=..., limit=...)` · TypeScript `—` · Go `—`

## Ignore Rules (.ovgitignore)

Account-root `.ovgitignore` excludes matching account-relative Git paths during `commit` only (not `restore`, `show`, or `log`). `.ovgitignore` itself is never ignored or vector-indexed. Supports standard globs and `#` comments; `!` negation and backslash escaping are unsupported and rejected at `commit`.

### Get Ignore Rules

`GET /api/v1/snapshot/ignore` · Auth: `ADMIN / ROOT`

Reads the current account's `.ovgitignore` rules; returns `""` when the file is absent.

**Parameters**: None.

**Request**

```bash
curl http://localhost:1933/api/v1/snapshot/ignore \
  -H "X-API-Key: your-admin-key"
```

**Response**

```json
{
  "status": "ok",
  "result": "*.log\n.cache/\n"
}
```

**Response fields**: `result` is the UTF-8 `.ovgitignore` string (`""` if absent). Errors: `403 PERMISSION_DENIED`.

**SDK**: Python `client.snapshot.get_gitignore()` · TypeScript `client.gitGetIgnore()` · Go `—`

### Replace Ignore Rules

`PUT /api/v1/snapshot/ignore` · Auth: `ADMIN / ROOT`

Overwrites the current account's `.ovgitignore` rules. Validates the 64 KiB UTF-8 size cap on write; unsupported syntax (`!`, backslash escaping) is validated at `commit`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `content` | Body | `string` | Yes | — | Complete UTF-8 `.ovgitignore` content (max 64 KiB) |

**Request**

```bash
curl -X PUT http://localhost:1933/api/v1/snapshot/ignore \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"content":"*.log\n.cache/\n"}'
```

**Response**

```json
{
  "status": "ok",
  "result": null
}
```

**Response fields**: `result` is `null`. Errors: `400 INVALID_ARGUMENT` (>64 KiB, non-UTF-8, or unknown field), `403 PERMISSION_DENIED`.

**SDK**: Python `client.snapshot.set_gitignore(content=...)` · TypeScript `client.gitSetIgnore(content)` · Go `—`

### Delete Ignore Rules

`DELETE /api/v1/snapshot/ignore` · Auth: `ADMIN / ROOT`

Deletes the current account's `.ovgitignore` file. Idempotent: succeeds when the file is already absent.

**Parameters**: None.

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/snapshot/ignore \
  -H "X-API-Key: your-admin-key"
```

**Response**

```json
{
  "status": "ok",
  "result": null
}
```

**Response fields**: `result` is `null`. Errors: `403 PERMISSION_DENIED`.

**SDK**: Python `client.snapshot.delete_gitignore()` · TypeScript `client.gitDeleteIgnore()` · Go `—`

## Related Documentation

- [Snapshots Guide](../../features/snapshots.md)
- [HTTP API & SDK Conventions](overview.md)
- [Background Tasks API](system-and-ops.md)
- [CLI Reference](../cli/ov.md)
