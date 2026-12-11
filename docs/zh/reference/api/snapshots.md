---
description: 版本快照提交、历史查询、差异对比、正向恢复与 .ovgitignore 规则的 HTTP 与 SDK 接口参考。
---

# 快照 API

管理账号级 `viking://` 文件树的不可变 Git 快照。快照仅保存文件内容版本；未提交或被排除的文件、ACL 和向量索引不保存历史版本。完整流程与并发说明见[快照指南](../../guides/features/snapshots.md)。

## 接口总览

| 方法 | 路径 | 说明 | 所需 ACL / 角色 |
|---|---|---|---|
| `POST` | `/api/v1/snapshot/commit` | 将当前工作区状态保存为新快照 | `paths` 的 `read`（目录递归预检） |
| `GET` | `/api/v1/snapshot/log` | 沿首个父提交由新到旧查询历史 | `paths` 的 `read` |
| `GET` | `/api/v1/snapshot/versions?uri={uri}` | 游标分页查询单文件的原生提交历史 | `uri` 的 `read` |
| `GET` | `/api/v1/snapshot/show?target_ref={ref}` | 读取提交元数据或历史文件正文 | `path` 的 `read`（无 `path` 仅限 ROOT） |
| `GET` | `/api/v1/snapshot/diff?path={uri}&to={ref}` | 返回单个 UTF-8 文件的 unified diff | `path` 的 `read` |
| `GET` | `/api/v1/snapshot/diff-paths?paths={uri}&to={ref}` | 分页列出目录下发生变化的源文件 | 目录及全部变化文件的 `read` |
| `POST` | `/api/v1/snapshot/restore` | 正向恢复目录或单文件到指定快照 | 被改/删文件或父目录的 `write` |
| `GET` | `/api/v1/snapshot/ignore` | 读取账号 `.ovgitignore` 规则 | ADMIN 或 ROOT |
| `PUT` | `/api/v1/snapshot/ignore` | 覆盖写入账号 `.ovgitignore` 规则 | ADMIN 或 ROOT |
| `DELETE` | `/api/v1/snapshot/ignore` | 删除账号 `.ovgitignore` 规则（幂等） | ADMIN 或 ROOT |

**范围与 ACL 约定：**
- `commit_oid` 为 40 位十六进制 SHA-1；多数接口支持缩写前缀、分支名（默认 `main`）或标签。
- `USER` 和 `ADMIN` 必须传入范围参数（`commit`/`log` 的 `paths`、`restore` 的 `project_dir` 或 `path`、`show` 的 `path`）；不带范围的整账号操作仅限本地 `ROOT` 模式。
- 目录级操作会对整个范围预先鉴权，任一子节点无权则整次失败（且不暴露无权 URI）。
- `restore` 采用**正向恢复**：将差异写回工作区并在当前 `HEAD` 之上生成新提交，不改写历史。既有节点保留当前 ACL，新恢复节点继承当前父目录 ACL，不为调用方额外授予 `manage`。

## 提交快照

`POST /api/v1/snapshot/commit` 保存当前工作区状态。局部提交保留 `paths` 之外的上次快照内容；删除文件或目录后，需传入该 URI 或其父目录以记录删除。空目录不被记录。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `message` | string | 是 | — | 提交说明 |
| `paths` | string[] | 否 | `null` | `viking://` 文件/目录 URI；USER/ADMIN 必填（`null` = 整账号，仅限 ROOT；`[]` = 空集合） |
| `branch` | string | 否 | `"main"` | 要推进的分支 |
| `author_name` / `author_email` | string | 否 | `null` | 覆盖提交者名称（默认 `viking-bot`）与邮箱 |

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

**响应**（有变更时返回 `"created"` 及 `changed`/`ignored`，无变更时返回 `"noop"` 且不含 `changed`；分支首次提交即使 `changed: 0` 也返回 `"created"`）：
```json
{"status": "ok", "result": {"result": "created", "commit_oid": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "changed": 3, "ignored": 1}}
```

## 查询历史

### 提交日志

`GET /api/v1/snapshot/log` 沿首个父提交（`parents[0]`）从新到旧回溯历史。分支无提交时返回 `404 NOT_FOUND`。

| Query 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `branch` | string | 否 | `"main"` | 起始分支或提交 OID |
| `limit` / `offset` | int | 否 | `20` / `0` | 返回条数（`1`–`500`）与非负匹配偏移量 |
| `paths` | string[] | 否 | `null` | 重复传入 `viking://` URI（最多 32 条、每条最多 64 级）；USER/ADMIN 必填 |

路径过滤和提交去重发生在 `offset`/`limit` 之前，逐条比较精确路径与 `parents[0]`（根提交与空树比较）。启用 `ov.conf` 中的 `git.snapshot.log` 路径历史索引时直接查索引（索引落后 HEAD 时无上限扫描尾部新提交）；无可用索引时最多检查 1,000 条候选提交，页未凑齐且仍有更早历史时返回 `INVALID_ARGUMENT`。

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

**响应**（`result` 元素结构与不带 `path` 的 `show` 一致）：
```json
{"status": "ok", "result": [{"oid": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "tree": "11223344556677889900aabbccddeeff00112233", "parents": ["3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2"], "author": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750300000, "tz_offset_seconds": 28800}, "committer": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750300000, "tz_offset_seconds": 28800}, "message": "v2 update"}]}
```

### 单文件版本列表

`GET /api/v1/snapshot/versions?uri={uri}` 游标分页返回单文件原生 Git 历史（`uri` 必填、`limit` `1`–`100` 默认 `20`、`before_snapshot` 传入上一页的 `next_before_snapshot` 40 位 OID）。

**HTTP API**
```bash
curl --get "http://localhost:1933/api/v1/snapshot/versions" \
  --data-urlencode "uri=viking://resources/docs/guide.md" --data-urlencode "limit=20" -H "X-API-Key: your-key"
```

**响应**：
```json
{"status": "ok", "result": {"uri": "viking://resources/docs/guide.md", "versions": [{"oid": "54c71fb7bf134b71a9b7ed604c21f5b412345678", "message": "content write"}], "next_before_snapshot": null}}
```

## 查看与对比

### 查看提交或文件

`GET /api/v1/snapshot/show?target_ref={ref}` 省略 `path` 返回提交元数据 JSON（仅本地 ROOT）；提供 `path` 返回原始字节流（`application/octet-stream`）。参数：`target_ref`（必填）、`path`（`viking://` URI，USER/ADMIN 必填）、`raw`（bool，默认 `true`；`false` 去除记忆字段）。

文件响应头：`X-Snapshot-Oid`（blob OID）、`X-Snapshot-Size`（正文字节数）、`X-Snapshot-Commit-Oid`（完整提交 OID）和 `X-Snapshot-Time-Seconds`（`committer.time_seconds`）。路径缺失返回 `404 NOT_FOUND`，`error.details` 为 `{"type": "git_blob", "reason": "path_not_found", "deleted_file": true|false}`（`parents[0]` 存在该文件时为 `true`）。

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

### 文件差异与变更路径

- **`GET /api/v1/snapshot/diff?path={uri}&to={ref}`**：单个 UTF-8 文件的 unified diff（`path` 必填、`to` 必填 / SDK `to_ref`、`from` 可选 / SDK `from_ref` 省略时视为空文件、`raw` 默认 `true`）。单侧上限 10 MiB / 100,000 行，输出上限 20 MiB（超限返回 `RESOURCE_EXHAUSTED`）。
- **`GET /api/v1/snapshot/diff-paths?paths={uri}&to={ref}`**：按 URI 排序分页列出重复目录参数 `paths` 下的变更源文件（`paths` 必填、`to` 必填、`from` 可选 = 空树、`offset` 默认 `0`、`limit` `1`–`1000` 默认 `100`），自动排除 `.abstract.md`、`.overview.md` 和 `.relations.json`。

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

**响应（`diff` 的 `change_type` 为 `added`|`deleted`|`modified`|`unchanged`；`diff-paths` 返回 `changes[]`、`offset`、`limit`、`total`、`has_more`、`next_offset`）**：
```json
{"status": "ok", "result": {"path": "viking://resources/docs/guide.md", "from_commit": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "to_commit": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "change_type": "modified", "diff_text": "--- a/guide.md\n+++ b/guide.md\n@@ -1 +1 @@\n-old\n+new\n"}}
```

## 恢复快照

`POST /api/v1/snapshot/restore` 支持两种互斥模式——**目录恢复**（`source_commit` + `project_dir`）与**单文件恢复**（`path` + `restore_commit_id`）。

| 字段 | 模式 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `source_commit` | 目录 | string | 是 | — | 来源提交 OID（或前缀）、分支名或标签 |
| `project_dir` | 目录 | string | 否 | `null` | 要恢复的子目录 URI；USER/ADMIN 必填（`null` = 整账号，仅限 ROOT） |
| `branch` / `message` | 目录 | string | 否 | `"main"` / `null` | 要推进的分支；提交说明（省略时自动生成） |
| `author_name` / `author_email` | 目录 | string | 否 | `null` | 覆盖提交者信息 |
| `path` | 单文件 | string | 是 | — | 文件 `viking://` URI（同时作历史路径，不追踪重命名） |
| `restore_commit_id` | 单文件 | string | 是 | — | 40 位小写十六进制来源提交 OID |
| `current_commit_id` | 单文件 | string | 否 | `null` | `main` 上预期最新提交 OID；不匹配或存在未提交改动返回 `409 CONFLICT`（`VERSION_CONFLICT`） |
| `dry_run` | 通用 | bool | 否 | `false` | 仅校验并返回计划差异，不写入或提交 |

**HTTP API**
```bash
# 目录恢复（单文件模式改传 {"path", "restore_commit_id", "current_commit_id"}）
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

**响应（目录恢复 `applied`）**：
```json
{"status": "ok", "result": {"result": "applied", "new_commit_oid": "c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f50", "source_commit": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "parent_commit": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "written": 1, "deleted": 1, "unchanged": 1, "written_paths": ["resources/docs/guide.md"], "deleted_paths": ["resources/docs/old.md"], "task_id": "snapshot_restore_reindex-001"}}
```

- 目录恢复返回 `"applied"`（产生向量重建时附带 `task_id`，通过 `GET /api/v1/tasks/{task_id}` 轮询）、`"noop"`（`head`/`source`）或 `"dry_run"`（相对 `project_dir` 的 `diff.to_write`/`to_delete`/`unchanged`）。
- 单文件恢复返回 `{"uri", "snapshot_id", "result"}`（`"created"`、`"noop"` 或 `"dry_run"`；未传 `current_commit_id` 的 dry-run 中 `snapshot_id` 为 `null`）。

## 忽略规则（.ovgitignore）

账号根目录下的 `.ovgitignore` 仅在 `commit` 时排除匹配的账号相对 Git 树路径（需 `ADMIN` 或 `ROOT`；上限 64 KiB UTF-8；支持常见 glob 与 `#` 注释；不支持 `!` 取反和反斜杠转义，在 `commit` 时校验）。`.ovgitignore` 自身不被排除或向量化。

**HTTP API**
```bash
curl -X GET http://localhost:1933/api/v1/snapshot/ignore -H "X-API-Key: your-key"
curl -X PUT http://localhost:1933/api/v1/snapshot/ignore -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"content":"*.log\n.cache/\n"}'
curl -X DELETE http://localhost:1933/api/v1/snapshot/ignore -H "X-API-Key: your-key"
```

**Python SDK (HTTP)**
```python
rules = client.snapshot.get_gitignore()          # 不存在时返回 ""
client.snapshot.set_gitignore(content="*.log\n")
client.snapshot.delete_gitignore()               # 幂等
```

**TypeScript SDK**
```typescript
const rules = await client.gitGetIgnore();
await client.gitSetIgnore("*.tmp\n.cache/\n");
await client.gitDeleteIgnore();
```

`GET` 返回 `{"status":"ok","result":"*.log\n"}`（不存在返回 `""`）；`PUT` 与 `DELETE` 返回 `{"status":"ok","result":null}`。

## 常见错误

| HTTP | 错误码 | 说明 |
|---|---|---|
| `400` | `INVALID_ARGUMENT` | 未知字段（`extra="forbid"`）、`.ovgitignore` 超限/非 UTF-8/含 `!` 或转义，或无索引 `log` 触发 1,000 条扫描上限 |
| `403` | `PERMISSION_DENIED` | 缺少必填范围参数（`paths`/`project_dir`/`path`）或无对应 ACL / 角色权限 |
| `404` | `NOT_FOUND` | 分支、提交或文件路径不存在（`show` 缺失路径附带 `details.deleted_file`） |
| `409` | `CONFLICT` | 恢复期间分支被并发推进（CAS 冲突）或单文件 `current_commit_id` 不匹配（`VERSION_CONFLICT`） |
| `429` / `413` | `RESOURCE_EXHAUSTED` | `diff` 单侧超 10 MiB / 100,000 行或输出超 20 MiB |

## 相关文档

- [快照指南](../../guides/features/snapshots.md) · [HTTP API 与 SDK 约定](overview.md) · [后台任务 API](system-and-ops.md) · [CLI 命令参考](../cli/ov.md)
