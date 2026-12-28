---
description: 版本快照提交、历史查询、差异对比、正向恢复与 .ovgitignore 规则的 HTTP 与 SDK 接口参考。
---

# 快照 API

管理账号级 `viking://` 文件树的不可变 Git 快照。快照仅保存文件内容版本；未提交或被排除的文件、ACL 和向量索引不保存历史版本。

- **引用与 OID**：`commit_oid` 为 40 位小写十六进制 SHA-1；多数接口支持缩写前缀、分支名（默认 `main`）或标签。
- **范围与 ACL**：`USER` 和 `ADMIN` 必须显式传入范围参数（`paths`、`project_dir` 或 `path`）；不带范围的整账号操作仅限本地 `ROOT` 模式。目录级操作会对整个范围预先鉴权，任一子节点无权则整次失败且不暴露无权 URI。
- **接口约定**：JSON 响应遵循[HTTP API 与 SDK 约定](overview.md)中的标准响应格式。完整流程与并发说明见[快照指南](../../features/snapshots.md)。

## 快照操作

### 提交快照

`POST /api/v1/snapshot/commit` · 权限：`USER / ADMIN / ROOT`（需 `paths` 的 `read` 权限）

将当前工作区状态保存为不可变快照。局部提交保留 `paths` 之外的上次快照内容；删除文件或目录后，需传入该 URI 或其父目录以记录删除（空目录不被记录）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `message` | Body | `string` | 是 | — | 提交说明 |
| `paths` | Body | `string[]` | 否 | `null` | `viking://` 文件或目录 URI；`USER`/`ADMIN` 必填（`null` = 整账号，仅限 `ROOT`；`[]` = 空集合） |
| `branch` | Body | `string` | 否 | `"main"` | 要推进的分支 |
| `author_name` | Body | `string` | 否 | `null` | 覆盖提交者名称（默认 `viking-bot`） |
| `author_email` | Body | `string` | 否 | `null` | 覆盖提交者邮箱 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/snapshot/commit \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message":"v1 initial import","paths":["viking://resources/docs"]}'
```

**返回示例**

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

**返回字段**：`result` 为 `"created"`（含变更路径数 `changed` 与 `.ovgitignore` 跳过数 `ignored`；分支首次提交即使 `changed: 0` 也返回 `"created"`），无变更时为 `"noop"`（返回当前 HEAD `commit_oid` 与 `ignored`，不含 `changed`）。常见错误：`400 INVALID_ARGUMENT`（未知字段或 `.ovgitignore` 语法非法）、`403 PERMISSION_DENIED`。

**SDK**：Python `client.snapshot.commit(message=..., paths=..., branch=..., author_name=..., author_email=...)` · TypeScript `client.gitCommit(options)` · Go `—`

### 恢复快照

`POST /api/v1/snapshot/restore` · 权限：`USER / ADMIN / ROOT`（需被改/删文件或父目录的 `write` 权限）

正向恢复目录子树（`source_commit` + `project_dir`）或单个文件（`path` + `restore_commit_id`），两种模式互斥。将差异写回工作区并在恢复前 `HEAD` 之上生成新提交，不改写历史；既有节点保留当前 ACL，新恢复节点继承父目录 ACL 且不额外授予 `manage`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `source_commit` | Body | `string` | 条件必填 | — | 目录模式：来源提交 OID（或前缀）、分支名或标签 |
| `project_dir` | Body | `string` | 条件必填 | `null` | 目录模式：要恢复的子目录 URI；`USER`/`ADMIN` 必填（`null` = 整账号，仅限 `ROOT`） |
| `branch` | Body | `string` | 否 | `"main"` | 目录模式：要推进的分支 |
| `message` | Body | `string` | 否 | `null` | 目录模式：提交说明（省略时自动生成） |
| `author_name` | Body | `string` | 否 | `null` | 目录模式：覆盖提交者名称 |
| `author_email` | Body | `string` | 否 | `null` | 目录模式：覆盖提交者邮箱 |
| `path` | Body | `string` | 条件必填 | — | 单文件模式：文件 `viking://` URI（同时作为历史路径，不追踪重命名） |
| `restore_commit_id` | Body | `string` | 条件必填 | — | 单文件模式：40 位小写十六进制来源提交 OID |
| `current_commit_id` | Body | `string` | 否 | `null` | 单文件模式：`main` 上预期最新提交 OID；不匹配或存在未提交改动返回 `409 CONFLICT`（`VERSION_CONFLICT`） |
| `dry_run` | Body | `boolean` | 否 | `false` | 通用：仅校验并返回计划差异，不写入或提交 |
| `processing_mode` | Body | `string` | 否 | `null` | 目录模式支持 `vectors_only`；省略/`null` 保持原行为，传 `semantic_and_vectors` 返回 `400 INVALID_ARGUMENT`。单文件模式：省略/`null` 默认 `semantic_and_vectors`，`vectors_only` 跳过 VLM 和父目录语义刷新 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/snapshot/restore \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"project_dir":"viking://resources/docs","source_commit":"3f2a1b9c","message":"restore to v1"}'
```

**返回示例**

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

**返回字段**：目录模式返回 `"applied"`（附带 `task_id`，通过 `GET /api/v1/tasks/{task_id}` 轮询至 `completed` 并处理 `failed`/`cancelled` 以跟踪后台向量重建）、`"noop"`（`head`、`source`）或 `"dry_run"`（`head`、`source` 与相对 `project_dir` 的 `diff.{to_write,to_delete,unchanged}`）。单文件模式返回 `{"uri", "snapshot_id", "result"}`（`"created"`、`"noop"` 或 `"dry_run"`；未传 `current_commit_id` 的 dry-run 中 `snapshot_id` 为 `null`）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`（CAS 或 `VERSION_CONFLICT`）、`RESTORE_WRITEBACK_PARTIAL`（HEAD 已推进但部分回写失败，详见 `error.details`）。

**SDK**：Python `client.snapshot.restore(source_commit=..., project_dir=..., branch=..., dry_run=..., message=...)`（目录模式） · TypeScript `client.gitRestore(options)` · Go `—`

## 历史查询与查看

### 查询提交日志

`GET /api/v1/snapshot/log` · 权限：`USER / ADMIN / ROOT`（需 `paths` 的 `read` 权限）

沿首个父提交（`parents[0]`）从新到旧回溯提交历史。路径过滤与去重在 `offset`/`limit` 之前执行；若 `ov.conf` 启用 `git.snapshot.log` 路径历史索引则直接查索引，否则无索引过滤最多检查 1,000 条候选提交，页未凑齐且仍有更早历史时返回 `400 INVALID_ARGUMENT`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `branch` | Query | `string` | 否 | `"main"` | 起始分支名或提交 OID |
| `limit` | Query | `integer` | 否 | `20` | 最大返回条数（`1`–`500`） |
| `offset` | Query | `integer` | 否 | `0` | 跳过的匹配提交数（非负整数） |
| `paths` | Query | `string[]` | 否 | `null` | 重复传入 `viking://` URI（最多 32 条、每条最多 64 级）；`USER`/`ADMIN` 必填 |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/log" \
  --data-urlencode "branch=main" \
  --data-urlencode "limit=10" \
  --data-urlencode "offset=0" \
  --data-urlencode "paths=viking://resources/a.md" \
  --data-urlencode "paths=viking://resources/docs" \
  -H "X-API-Key: your-key"
```

**返回示例**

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

**返回字段**：`result` 为提交元数据对象数组（`oid`、`tree`、`parents`、`author`、`committer`、`message`）。常见错误：`400 INVALID_ARGUMENT`（触发 1,000 条无索引扫描上限或参数非法）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`（分支为空或不存在）。

**SDK**：Python `client.snapshot.log(branch=..., limit=..., offset=..., paths=...)` · TypeScript `client.gitLog(branch, limit, paths, offset)` · Go `—`

### 查询单文件版本列表

`GET /api/v1/snapshot/versions?uri={uri}` · 权限：`USER / ADMIN / ROOT`（需 `uri` 的 `read` 权限）

在 `main` 分支上按游标分页返回修改过指定单文件的原生 Git 提交历史，由新到旧排列。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | `string` | 是 | — | 文件 `viking://` URI |
| `limit` | Query | `integer` | 否 | `20` | 每页条数（`1`–`100`） |
| `before_snapshot` | Query | `string` | 否 | `null` | 上一页返回的 `next_before_snapshot`（40 位小写十六进制提交 OID） |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/versions" \
  --data-urlencode "uri=viking://resources/docs/guide.md" \
  --data-urlencode "limit=20" \
  -H "X-API-Key: your-key"
```

**返回示例**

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

**返回字段**：`uri`（文件规范 URI）、`versions`（原生提交元数据列表）、`next_before_snapshot`（下一页游标 OID，无更多数据时为 `null`）。常见错误：`400 INVALID_ARGUMENT`（`before_snapshot` 不属于该文件历史）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `—` · TypeScript `—` · Go `—`

### 查看提交或文件

`GET /api/v1/snapshot/show?target_ref={target_ref}` · 权限：`USER / ADMIN / ROOT`（需 `path` 的 `read` 权限；省略 `path` 仅限 `ROOT`）

省略 `path` 时返回提交元数据 JSON（仅限本地 `ROOT`）；传入 `path` 时返回该快照中文件的原始字节流（`Content-Type: application/octet-stream`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `target_ref` | Query | `string` | 是 | — | 提交 OID（或前缀）、分支名或标签 |
| `path` | Query | `string` | 否 | `null` | 单文件 `viking://` URI；`USER`/`ADMIN` 必填 |
| `raw` | Query | `boolean` | 否 | `true` | 返回原始存储内容（含记忆字段）；传 `false` 去除记忆尾部字段（要求 UTF-8） |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/show" \
  --data-urlencode "target_ref=3f2a1b9c" \
  --data-urlencode "path=viking://resources/docs/guide.md" \
  -H "X-API-Key: your-key"
```

**返回示例**（省略 `path` 时返回提交元数据 JSON；提供 `path` 时返回原始字节流与 `X-Snapshot-*` 响应头）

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

**返回字段**：传入 `path` 时返回 `Content-Type: application/octet-stream` 与响应头 `X-Snapshot-Oid`（blob OID）、`X-Snapshot-Size`（正文字节数）、`X-Snapshot-Commit-Oid`（40 位完整提交 OID）及 `X-Snapshot-Time-Seconds`（`committer.time_seconds`）。路径缺失时返回 `404 NOT_FOUND`，`error.details` 为 `{"type": "git_blob", "reason": "path_not_found", "deleted_file": true|false}`（`parents[0]` 存在该文件时为 `true`）。常见错误：`400 INVALID_ARGUMENT`（非 UTF-8 内容传 `raw=false`）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.snapshot.show(target_ref, path=...)`（传入 `path` 时返回 `{"oid", "size", "bytes"}`） · TypeScript `client.gitShow(targetRef, path)` · Go `—`

### 对比单文件差异

`GET /api/v1/snapshot/diff?path={uri}&to={ref}` · 权限：`USER / ADMIN / ROOT`（需 `path` 的 `read` 权限）

计算单个 UTF-8 文件在两个快照之间的 unified diff。省略 `from` 时将旧版本视为空文件。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `path` | Query | `string` | 是 | — | 文件 `viking://` URI |
| `to` | Query | `string` | 是 | — | 目标提交 OID、分支名或标签（SDK 参数名为 `to_ref`） |
| `from` | Query | `string` | 否 | `null` | 基准提交 OID、分支名或标签（SDK 参数名为 `from_ref`）；省略视为空文件 |
| `raw` | Query | `boolean` | 否 | `true` | 对比原始存储内容（含记忆字段）；`false` 去除记忆尾部字段 |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/diff" \
  --data-urlencode "path=viking://resources/docs/guide.md" \
  --data-urlencode "from=3f2a1b9c" \
  --data-urlencode "to=9a0b1c2d" \
  -H "X-API-Key: your-key"
```

**返回示例**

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

**返回字段**：`change_type` 为 `added`、`deleted`、`modified` 或 `unchanged`；`diff_text` 为 unified diff 文本。上限：单侧 10 MiB / 100,000 行，输出 20 MiB，超限返回 `413`/`429 RESOURCE_EXHAUSTED` 而不截断。其他常见错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.snapshot.diff(path, to_ref=..., from_ref=...)` · TypeScript `client.gitDiff(path, toRef, fromRef)` · Go `—`

### 分页查询变更路径

`GET /api/v1/snapshot/diff-paths?paths={uri}&to={ref}` · 权限：`USER / ADMIN / ROOT`（需 `paths` 及所有变化文件的 `read` 权限）

按 URI 顺序分页列出一个或多个目录在两个快照间发生变更的源文件，自动排除派生文件（`.abstract.md`、`.overview.md`、`.relations.json`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `paths` | Query | `string[]` | 是 | — | 目录 `viking://` URI；多目录重复传入该参数 |
| `to` | Query | `string` | 是 | — | 目标快照引用（SDK 参数名为 `to_ref`） |
| `from` | Query | `string` | 否 | `null` | 基准快照引用（SDK 参数名为 `from_ref`）；省略视为空树 |
| `offset` | Query | `integer` | 否 | `0` | 非负起始偏移量 |
| `limit` | Query | `integer` | 否 | `100` | 每页条数（`1`–`1000`） |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/snapshot/diff-paths" \
  --data-urlencode "paths=viking://resources/docs" \
  --data-urlencode "from=3f2a1b9c" \
  --data-urlencode "to=9a0b1c2d" \
  --data-urlencode "offset=0" \
  --data-urlencode "limit=100" \
  -H "X-API-Key: your-key"
```

**返回示例**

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

**返回字段**：`changes[].change_type` 为 `added`、`modified` 或 `deleted`。当 `has_more` 为 `true` 时使用相同 `paths` 与引用并传入 `offset=next_offset` 翻页（末页 `next_offset` 为 `null`）。常见错误：`403 PERMISSION_DENIED`（任一子节点无权将拒绝整次查询）、`404 NOT_FOUND`。

**SDK**：Python `client.snapshot.diff_paths(paths, to_ref=..., from_ref=..., offset=..., limit=...)` · TypeScript `—` · Go `—`

## 忽略规则（.ovgitignore）

账号根目录下的 `.ovgitignore` 仅在 `commit` 时排除匹配的账号相对 Git 树路径（不影响 `restore`、`show` 或 `log`）。`.ovgitignore` 自身不被排除或向量化。支持常见 glob 与 `#` 注释；不支持 `!` 取反和反斜杠转义（在 `commit` 时拒绝）。

### 读取忽略规则

`GET /api/v1/snapshot/ignore` · 权限：`ADMIN / ROOT`

读取当前账号的 `.ovgitignore` 规则内容；文件不存在时返回空字符串 `""`。

**请求参数**：无。

**请求示例**

```bash
curl http://localhost:1933/api/v1/snapshot/ignore \
  -H "X-API-Key: your-admin-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": "*.log\n.cache/\n"
}
```

**返回字段**：`result` 为 UTF-8 编码的 `.ovgitignore` 字符串（不存在时为 `""`）。常见错误：`403 PERMISSION_DENIED`。

**SDK**：Python `client.snapshot.get_gitignore()` · TypeScript `client.gitGetIgnore()` · Go `—`

### 覆盖写入忽略规则

`PUT /api/v1/snapshot/ignore` · 权限：`ADMIN / ROOT`

覆盖写入当前账号的 `.ovgitignore` 规则。写入时校验 64 KiB UTF-8 上限；不支持的语法（`!`、反斜杠转义）在 `commit` 时校验。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `content` | Body | `string` | 是 | — | 完整的 UTF-8 `.ovgitignore` 内容（上限 64 KiB） |

**请求示例**

```bash
curl -X PUT http://localhost:1933/api/v1/snapshot/ignore \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"content":"*.log\n.cache/\n"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": null
}
```

**返回字段**：`result` 为 `null`。常见错误：`400 INVALID_ARGUMENT`（超过 64 KiB、非 UTF-8 或未知字段）、`403 PERMISSION_DENIED`。

**SDK**：Python `client.snapshot.set_gitignore(content=...)` · TypeScript `client.gitSetIgnore(content)` · Go `—`

### 删除忽略规则

`DELETE /api/v1/snapshot/ignore` · 权限：`ADMIN / ROOT`

删除当前账号的 `.ovgitignore` 文件。幂等：文件本不存在时同样返回成功。

**请求参数**：无。

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/snapshot/ignore \
  -H "X-API-Key: your-admin-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": null
}
```

**返回字段**：`result` 为 `null`。常见错误：`403 PERMISSION_DENIED`。

**SDK**：Python `client.snapshot.delete_gitignore()` · TypeScript `client.gitDeleteIgnore()` · Go `—`

## 相关文档

- [快照指南](../../features/snapshots.md)
- [HTTP API 与 SDK 约定](overview.md)
- [后台任务 API](system-and-ops.md)
- [CLI 命令参考](../cli/ov.md)
