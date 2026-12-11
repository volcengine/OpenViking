---
description: HTTP and SDK API reference for immutable workspace snapshots, history queries, diffs, forward-commit restores, and .ovgitignore rules.
---

# Snapshots API

Manage immutable, account-scoped Git snapshots of `viking://` file trees. Snapshots version file contents only; uncommitted or excluded files, ACLs, and vector indexes are not versioned. See the [Snapshots Guide](../../guides/features/snapshots.md) for workflows and concurrency semantics.

## Endpoints

| Method | Path | Purpose | Required ACL / Role |
|---|---|---|---|
| `POST` | `/api/v1/snapshot/commit` | Save current workspace state as a snapshot | `read` on paths (recursive preflight) |
| `GET` | `/api/v1/snapshot/log` | Walk first-parent commit history newest-first | `read` on `paths` |
| `GET` | `/api/v1/snapshot/versions?uri={uri}` | Cursor-paginate native commit history for one file | `read` on `uri` |
| `GET` | `/api/v1/snapshot/show?target_ref={ref}` | Read commit metadata or a historical file blob | `read` on `path` (ROOT without `path`) |
| `GET` | `/api/v1/snapshot/diff?path={uri}&to={ref}` | Return unified diff for one UTF-8 file | `read` on `path` |
| `GET` | `/api/v1/snapshot/diff-paths?paths={uri}&to={ref}` | Paginate changed source files under directories | `read` on directories and all changed files |
| `POST` | `/api/v1/snapshot/restore` | Forward-commit restore of a directory or single file | `write` on modified/deleted files or parent dir |
| `GET` | `/api/v1/snapshot/ignore` | Read account `.ovgitignore` rules | ADMIN or ROOT |
| `PUT` | `/api/v1/snapshot/ignore` | Overwrite account `.ovgitignore` rules | ADMIN or ROOT |
| `DELETE` | `/api/v1/snapshot/ignore` | Delete account `.ovgitignore` rules (idempotent) | ADMIN or ROOT |

**Scope & ACL contract:**
- `commit_oid` is a 40-hex SHA-1; most endpoints accept abbreviated OID prefixes, branch names (default `main`), or tags.
- `USER` and `ADMIN` callers must pass scope (`paths` on `commit`/`log`, `project_dir` or `path` on `restore`, `path` on `show`). Account-wide operations without scope are reserved for local `ROOT` mode.
- Directory operations preflight ACLs across the entire scope and fail as a whole if any descendant is denied (without exposing denied URIs).
- `restore` is **forward-commit**: it writes the diff to the workspace and creates a new commit whose parent is pre-restore `HEAD`, never rewriting history. Existing nodes keep their current ACL; newly restored nodes inherit the current parent ACL without granting `manage`.

## Commit Snapshot

`POST /api/v1/snapshot/commit` saves the workspace state. Partial commits preserve prior state outside `paths`; include deleted URIs or their parent directory in `paths` to record deletions. Empty directories are not recorded.

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `message` | string | Yes | — | Commit message |
| `paths` | string[] | No | `null` | `viking://` file/dir URIs; required for USER/ADMIN (`null` = whole account, ROOT only; `[]` = empty set) |
| `branch` | string | No | `"main"` | Branch to advance |
| `author_name` / `author_email` | string | No | `null` | Override author name (default `viking-bot`) and email |

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/snapshot/commit \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"message":"v1 initial import","paths":["viking://resources/docs"]}'
```

**Python SDK (HTTP)**
```python
result = client.snapshot.commit(message="v1 initial import", paths=["viking://resources/docs"])
```

**TypeScript SDK**
```typescript
const result = await client.gitCommit({ message: "v1 initial import", paths: ["resources/docs"] });
```

**Response** (`"created"` with `changed` and `ignored`, or `"noop"` without `changed` when unchanged; first commit on a branch always returns `"created"` even with `changed: 0`):
```json
{"status": "ok", "result": {"result": "created", "commit_oid": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "changed": 3, "ignored": 1}}
```

## List History

### Commit Log

`GET /api/v1/snapshot/log` walks first-parent history (`parents[0]`) newest-first. Returns `404 NOT_FOUND` on an empty branch.

| Query Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `branch` | string | No | `"main"` | Starting branch or commit OID |
| `limit` / `offset` | int | No | `20` / `0` | Page size (`1`–`500`) and non-negative match offset |
| `paths` | string[] | No | `null` | Repeated `viking://` URIs (max 32 paths, 64 components each); required for USER/ADMIN |

Path filtering and deduplication run before `offset`/`limit` by comparing exact paths against `parents[0]` (empty tree for root commits). When `git.snapshot.log` path indexing is enabled in `ov.conf`, indexed history is queried directly (with an unbounded tail scan if behind HEAD); without a usable index, filtered scans inspect at most 1,000 candidate commits and return `INVALID_ARGUMENT` if incomplete with older history remaining.

**HTTP API**
```bash
curl --get "http://localhost:1933/api/v1/snapshot/log" \
  --data-urlencode "branch=main" --data-urlencode "limit=10" --data-urlencode "offset=0" \
  --data-urlencode "paths=viking://resources/a.md" --data-urlencode "paths=viking://resources/docs" -H "X-API-Key: your-key"
```

**Python SDK (HTTP)**
```python
commits = client.snapshot.log(limit=10, offset=0, paths=["viking://resources/a.md", "viking://resources/docs"])
```

**TypeScript SDK**
```typescript
const commits = await client.gitLog("main", 10, ["viking://resources/a.md", "viking://resources/docs"], 0);
```

**Response** (`result` elements match `show` commit metadata):
```json
{"status": "ok", "result": [{"oid": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "tree": "11223344556677889900aabbccddeeff00112233", "parents": ["3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2"], "author": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750300000, "tz_offset_seconds": 28800}, "committer": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750300000, "tz_offset_seconds": 28800}, "message": "v2 update"}]}
```

### File Versions

`GET /api/v1/snapshot/versions?uri={uri}` returns cursor-paginated native Git history for one file (`uri` required, `limit` `1`–`100` default `20`, `before_snapshot` 40-hex OID cursor from `next_before_snapshot`).

**HTTP API**
```bash
curl --get "http://localhost:1933/api/v1/snapshot/versions" \
  --data-urlencode "uri=viking://resources/docs/guide.md" --data-urlencode "limit=20" -H "X-API-Key: your-key"
```

**Response**:
```json
{"status": "ok", "result": {"uri": "viking://resources/docs/guide.md", "versions": [{"oid": "54c71fb7bf134b71a9b7ed604c21f5b412345678", "message": "content write"}], "next_before_snapshot": null}}
```

## Inspect & Diff

### Show Commit or File

`GET /api/v1/snapshot/show?target_ref={ref}` returns commit metadata JSON when `path` is omitted (local ROOT only) or raw bytes (`application/octet-stream`) when `path` is provided. Query params: `target_ref` (required), `path` (`viking://` URI, required for USER/ADMIN), `raw` (bool, default `true`; `false` strips memory fields).

File responses include headers `X-Snapshot-Oid` (blob OID), `X-Snapshot-Size` (returned bytes), `X-Snapshot-Commit-Oid` (full commit OID), and `X-Snapshot-Time-Seconds` (`committer.time_seconds`). Missing paths return `404 NOT_FOUND` with `error.details`: `{"type": "git_blob", "reason": "path_not_found", "deleted_file": true|false}` (`true` if `parents[0]` had a file at that exact path).

**HTTP API**
```bash
curl --get "http://localhost:1933/api/v1/snapshot/show" \
  --data-urlencode "target_ref=3f2a1b9c" --data-urlencode "path=viking://resources/docs/guide.md" -H "X-API-Key: your-key"
```

**Python SDK (HTTP)**
```python
blob = client.snapshot.show("3f2a1b9c", path="viking://resources/docs/guide.md")  # {"oid", "size", "bytes"}
```

**TypeScript SDK**
```typescript
const blob = await client.gitShow("main", "viking://resources/docs/guide.md");
```

### File Diff & Changed Paths

- **`GET /api/v1/snapshot/diff?path={uri}&to={ref}`**: Unified diff for one UTF-8 file (`path` req, `to` req / SDK `to_ref`, `from` opt / SDK `from_ref` defaulting to empty file, `raw` bool default `true`). Caps: 10 MiB & 100,000 lines per side, 20 MiB diff output (`RESOURCE_EXHAUSTED` rather than truncating).
- **`GET /api/v1/snapshot/diff-paths?paths={uri}&to={ref}`**: Paginated changed source files under repeated directory `paths` ordered by URI (`paths` req, `to` req, `from` opt = empty tree, `offset` default `0`, `limit` `1`–`1000` default `100`), excluding `.abstract.md`, `.overview.md`, and `.relations.json`.

**HTTP API**
```bash
curl --get "http://localhost:1933/api/v1/snapshot/diff" \
  --data-urlencode "path=viking://resources/docs/guide.md" --data-urlencode "from=3f2a1b9c" --data-urlencode "to=9a0b1c2d" -H "X-API-Key: your-key"

curl --get "http://localhost:1933/api/v1/snapshot/diff-paths" \
  --data-urlencode "paths=viking://resources/docs" --data-urlencode "from=3f2a1b9c" --data-urlencode "to=9a0b1c2d" -H "X-API-Key: your-key"
```

**Python SDK (HTTP)**
```python
diff = client.snapshot.diff("viking://resources/docs/guide.md", from_ref="3f2a1b9c", to_ref="9a0b1c2d")
page = client.snapshot.diff_paths(["viking://resources/docs"], from_ref="3f2a1b9c", to_ref="9a0b1c2d", offset=0, limit=100)
```

**TypeScript SDK**
```typescript
const diff = await client.gitDiff("viking://resources/docs/guide.md", "9a0b1c2d", "3f2a1b9c");
```

**Response (`diff` `change_type`: `added`|`deleted`|`modified`|`unchanged`; `diff-paths` returns `changes[]`, `offset`, `limit`, `total`, `has_more`, `next_offset`)**:
```json
{"status": "ok", "result": {"path": "viking://resources/docs/guide.md", "from_commit": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "to_commit": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "change_type": "modified", "diff_text": "--- a/guide.md\n+++ b/guide.md\n@@ -1 +1 @@\n-old\n+new\n"}}
```

## Restore Snapshot

`POST /api/v1/snapshot/restore` supports two mutually exclusive modes—**directory restore** (`source_commit` + `project_dir`) and **single-file restore** (`path` + `restore_commit_id`).

| Field | Mode | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `source_commit` | Directory | string | Yes | — | Source commit OID (or prefix), branch, or tag |
| `project_dir` | Directory | string | No | `null` | Subtree `viking://` URI; required for USER/ADMIN (`null` = whole account, ROOT only) |
| `branch` / `message` | Directory | string | No | `"main"` / `null` | Branch to advance; commit message (auto-generated if omitted) |
| `author_name` / `author_email` | Directory | string | No | `null` | Override commit author metadata |
| `path` | Single-file | string | Yes | — | File `viking://` URI (also historical path; does not follow renames) |
| `restore_commit_id` | Single-file | string | Yes | — | 40-char lowercase hex source commit OID |
| `current_commit_id` | Single-file | string | No | `null` | Expected latest commit OID on `main`; mismatch or uncommitted edits return `409 CONFLICT` (`VERSION_CONFLICT`) |
| `dry_run` | Both | bool | No | `false` | Validate and return planned diff without writing or committing |

**HTTP API**
```bash
# Directory restore (single-file mode sends {"path", "restore_commit_id", "current_commit_id"})
curl -X POST http://localhost:1933/api/v1/snapshot/restore \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"project_dir":"viking://resources/docs","source_commit":"3f2a1b9c","message":"restore to v1"}'
```

**Python SDK (HTTP)**
```python
res = client.snapshot.restore(project_dir="viking://resources/docs", source_commit="3f2a1b9c", dry_run=False)
```

**TypeScript SDK**
```typescript
const res = await client.gitRestore({ projectDir: "viking://resources/docs", sourceCommit: "3f2a1b9c" });
```

**Response (Directory `applied`)**:
```json
{"status": "ok", "result": {"result": "applied", "new_commit_oid": "c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f50", "source_commit": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "parent_commit": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "written": 1, "deleted": 1, "unchanged": 1, "written_paths": ["resources/docs/guide.md"], "deleted_paths": ["resources/docs/old.md"], "task_id": "snapshot_restore_reindex-001"}}
```

- Directory restore returns `"applied"` (with `task_id` to poll via `GET /api/v1/tasks/{task_id}` for vector rebuild), `"noop"` (`head`, `source`), or `"dry_run"` (`diff.to_write`, `diff.to_delete`, `diff.unchanged` relative to `project_dir`).
- Single-file restore returns `{"uri", "snapshot_id", "result"}` (`"created"`, `"noop"`, or `"dry_run"`; `snapshot_id` is `null` on dry-run without `current_commit_id`).

## Ignore Rules (.ovgitignore)

Account-root `.ovgitignore` excludes matching account-relative Git paths during `commit` only (requires `ADMIN` or `ROOT`; capped at 64 KiB UTF-8; standard globs & `#` comments; `!` negation and backslash escaping unsupported and rejected at `commit`). `.ovgitignore` itself is never ignored or vector-indexed.

**HTTP API**
```bash
curl -X GET http://localhost:1933/api/v1/snapshot/ignore -H "X-API-Key: your-key"
curl -X PUT http://localhost:1933/api/v1/snapshot/ignore -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"content":"*.log\n.cache/\n"}'
curl -X DELETE http://localhost:1933/api/v1/snapshot/ignore -H "X-API-Key: your-key"
```

**Python SDK (HTTP)**
```python
rules = client.snapshot.get_gitignore()          # "" if absent
client.snapshot.set_gitignore(content="*.log\n")
client.snapshot.delete_gitignore()               # idempotent
```

**TypeScript SDK**
```typescript
const rules = await client.gitGetIgnore();
await client.gitSetIgnore("*.tmp\n.cache/\n");
await client.gitDeleteIgnore();
```

`GET` returns `{"status":"ok","result":"*.log\n"}` (`""` when absent); `PUT` and `DELETE` return `{"status":"ok","result":null}`.

## Errors

| HTTP | Error Code | Cause |
|---|---|---|
| `400` | `INVALID_ARGUMENT` | Unknown field (`extra="forbid"`), invalid `.ovgitignore` (>64 KiB, non-UTF-8, `!`/escape at commit), or unindexed `log` 1,000-commit cap hit |
| `403` | `PERMISSION_DENIED` | Missing required scope (`paths`/`project_dir`/`path`) or insufficient ACL / role |
| `404` | `NOT_FOUND` | Branch, commit, or file path absent (`show` adds `details.deleted_file`) |
| `409` | `CONFLICT` | Concurrent branch advance (CAS) or single-file `current_commit_id` mismatch (`VERSION_CONFLICT`) |
| `429` / `413` | `RESOURCE_EXHAUSTED` | `diff` exceeds 10 MiB / 100,000 lines per side or 20 MiB output |

## Related Documentation

- [Snapshots Guide](../../guides/features/snapshots.md) · [HTTP API & SDK Conventions](overview.md) · [Background Tasks API](system-and-ops.md) · [CLI Reference](../cli/ov.md)
