# 版本管理

快照将选定范围内的文件树保存为不可变版本，底层由内嵌在 Rust RAGFS 层的 [gitoxide](https://github.com/Byron/gitoxide) 按 `account_id` 维护一个逻辑 Git 仓库（每个账号一个仓库）。每个提交由 40 位十六进制 SHA-1 `commit_oid` 唯一标识（多数接口支持缩写前缀或分支名，默认分支 `main`）。恢复采用**正向恢复（forward-commit restore）**——将差异写回工作区并在当前 `HEAD` 之上创建新提交，绝不改写历史。未提交或被排除的文件不在恢复范围内；ACL 与向量索引不保存历史版本。

鉴权方式与统一错误结构见 [API 概览](01-overview.md)，使用指南见[快照指南](../guides/15-snapshot.md)。

## ACL 权限与作用域

快照按操作时的当前 ACL 鉴权（不读取或回滚历史 ACL）。未开启 ACL 的公共资源沿用原有可见性；开启 ACL 后：

| 操作 | 权限与作用域要求 |
|------|------------------|
| `commit` / `log` / `show` / `diff` | `read`（`commit` 对目录递归校验全部子节点，任一无权则整体失败）。`USER`/`ADMIN` 必须传 `paths`（`commit`/`log`）或 `path`（`show`）；省略范围查整棵账号树仅限本地 `ROOT` |
| `diff-paths` | 来源目录与每个变化文件的 `read`；任一子节点无权则整次拒绝且不暴露该 URI |
| `restore` | 覆盖/删除文件需文件 `write`，新建文件需父目录 `write`（修改前完整预检）。`USER`/`ADMIN` 必须传 `project_dir` 或 `path`；既有节点保留当前 ACL，新恢复节点继承父目录 ACL 且不授予 `manage`，后台向量重建不受父目录 ACL 阻断 |
| `.ovgitignore`（`GET`/`PUT`/`DELETE`） | `ADMIN` 或 `ROOT` |

## 端点总览

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| `POST` | `/api/v1/snapshot/commit` | `USER / ADMIN / ROOT` | 将选定路径或账号树保存为新快照 |
| `POST` | `/api/v1/snapshot/restore` | `USER / ADMIN / ROOT` | 正向恢复目录子树或单个文件 |
| `GET` | `/api/v1/snapshot/log` | `USER / ADMIN / ROOT` | 沿首个父提交从新到旧查看历史 |
| `GET` | `/api/v1/snapshot/versions?uri={uri}` | `USER / ADMIN / ROOT` | 列出单个文件的原生快照历史 |
| `GET` | `/api/v1/snapshot/show?target_ref={ref}` | `USER / ADMIN / ROOT` | 查看提交元数据或读取指定版本文件内容 |
| `GET` | `/api/v1/snapshot/diff?path={uri}&to={new_ref}` | `USER / ADMIN / ROOT` | 以 unified diff 对比单文件在两快照间差异 |
| `GET` | `/api/v1/snapshot/diff-paths?paths={uri}&to={new_ref}` | `USER / ADMIN / ROOT` | 分页列出目录内发生变化的源文件 |
| `GET` | `/api/v1/snapshot/ignore` | `ADMIN / ROOT` | 读取账号 `.ovgitignore` 排除规则 |
| `PUT` | `/api/v1/snapshot/ignore` | `ADMIN / ROOT` | 覆盖写入账号 `.ovgitignore` 规则 |
| `DELETE` | `/api/v1/snapshot/ignore` | `ADMIN / ROOT` | 删除账号 `.ovgitignore` 规则（幂等） |

## 快照与恢复

### 提交快照

`POST /api/v1/snapshot/commit` · 权限：`USER / ADMIN / ROOT`（对 `paths` 具备 `read`）

将当前工作区状态保存为新快照。局部提交保留 `paths` 之外的上次快照内容；删除文件或目录后需将该路径或其父目录传入 `paths` 才会记录删除。非 `ROOT` 提交对现存文件加 `Exact` 锁、现存目录加 `Tree` 锁，详见[提交范围与并发](../guides/15-snapshot.md#提交范围与并发)。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `message` | Body | string | 是 | — | 提交说明 |
| `paths` | Body | string[] \| null | 条件必填 | `null` | `viking://` 文件或目录 URI 列表（目录按剪枝规则递归展开）。`USER`/`ADMIN` 必填；`null`（整棵账号树）仅限本地 `ROOT`；`[]` 不选中任何文件 |
| `branch` | Body | string | 否 | `"main"` | 要推进的分支 |
| `author_name` | Body | string \| null | 否 | `null` | 覆盖默认作者名（默认 `viking-bot`） |
| `author_email` | Body | string \| null | 否 | `null` | 覆盖默认作者邮箱 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/snapshot/commit -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"message": "v1 initial import", "paths": ["viking://resources/my_md.md"]}'
```
**返回示例**
```json
{"status": "ok", "result": {"result": "created", "commit_oid": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "changed": 3, "ignored": 1}}
```

**返回字段**：`"created"` 返回 `commit_oid`、`changed`（变更路径数）与 `ignored`（被 `.ovgitignore` 排除的候选数，不含内置剪枝；分支首次提交即使 `changed: 0` 也返回 `"created"`；不记录空目录）。无变化时返回 `"noop"`、当前 HEAD `commit_oid` 与 `ignored`（不含 `changed`）。`GLOBAL` 身份返回 `{}`。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`。

**SDK**：Python `client.snapshot.commit(message=..., paths=..., branch="main", author_name=..., author_email=...)` · TypeScript `client.gitCommit({ message, paths, branch, authorName, authorEmail })` · Go `—`

### 恢复快照

`POST /api/v1/snapshot/restore` · 权限：`USER / ADMIN / ROOT`（对受影响文件或父目录具备 `write`）

支持两种互斥的正向恢复模式：**目录模式**（`source_commit` + `project_dir`）与**单文件模式**（`path` + `restore_commit_id`）。两种模式均在恢复前 `HEAD` 之上生成新提交、不要求 Compile 配置且不写入 Compile state/run 历史；范围外文件保持不变。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `source_commit` | Body | string | 条件必填 | `null` | 目录模式：来源提交 OID（支持前缀）、分支名或标签 |
| `project_dir` | Body | string \| null | 条件必填 | `null` | 目录模式：子树 `viking://` URI；`USER`/`ADMIN` 必填（`null` 表示整棵账号树，仅限本地 `ROOT`） |
| `branch` | Body | string | 否 | `"main"` | 目录模式：要推进的分支 |
| `message` | Body | string \| null | 否 | `null` | 目录模式：新提交说明（省略时自动生成） |
| `author_name` | Body | string \| null | 否 | `null` | 目录模式：覆盖作者名 |
| `author_email` | Body | string \| null | 否 | `null` | 目录模式：覆盖作者邮箱 |
| `path` | Body | string | 条件必填 | `null` | 单文件模式：文件 `viking://` URI（同时作历史读取路径，不追踪重命名；不可与 `project_dir`/`source_commit` 混用） |
| `restore_commit_id` | Body | string | 条件必填 | `null` | 单文件模式：40 位小写十六进制来源 commit ID |
| `current_commit_id` | Body | string \| null | 否 | `null` | 单文件模式：`main` 上预期的文件最新 commit ID（读取前与内容写锁内两次校验）；不匹配或存在未提交改动返回 `409 CONFLICT`（`VERSION_CONFLICT`）；省略则无条件恢复 |
| `dry_run` | Body | bool | 否 | `false` | 两种模式：仅校验并返回计划差异，不改写内容也不创建快照 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/snapshot/restore -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"project_dir": "viking://resources/my_project", "source_commit": "3f2a1b9c", "message": "restore to v1"}'
```
**返回示例**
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

**返回字段**：目录模式返回 `"applied"`（通过 `GET /api/v1/tasks/{task_id}` 轮询后台向量重建）、`"noop"`（来源与 HEAD 一致，不检查工作区未提交改动，含 `head`/`source`）或 `"dry_run"`（含相对 `project_dir` 的 `diff.{to_write,to_delete,unchanged}`）。单文件模式返回 `{"uri", "snapshot_id", "result"}`（`"created"`、`"noop"` 或 `"dry_run"`；省略 `current_commit_id` 时 dry-run 的 `snapshot_id` 为 `null`）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`、`RESTORE_WRITEBACK_PARTIAL`。

**SDK**：Python `client.snapshot.restore(source_commit=..., project_dir=..., branch="main", dry_run=False, message=..., author_name=..., author_email=...)`（目录模式） · TypeScript `client.gitRestore({ sourceCommit, projectDir, branch, dryRun, message, authorName, authorEmail })`（目录模式） · Go `—`

## 历史查询与差异对比

### 查询提交历史

`GET /api/v1/snapshot/log` · 权限：`USER / ADMIN / ROOT`（对 `paths` 具备 `read`）

沿首个父提交（`parents[0]`）从新到旧回溯历史，不按时间戳重排。路径过滤（与 `parents[0]` 比较，无父提交时与空树比较）和去重在 `offset`/`limit` 之前完成。开启 `ov.conf` 中的 `git.snapshot.log` 路径历史索引时直接查索引并补扫尾部（无 1,000 条限制）；无可用索引时旧版过滤扫描最多检查 1,000 条候选提交，若未凑齐请求页且仍有更早历史则返回 `400 INVALID_ARGUMENT`（不返回部分结果）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `branch` | Query | string | 否 | `"main"` | 起始分支或提交 ID |
| `limit` | Query | int | 否 | `20` | 最大返回条数（`1`–`500`） |
| `offset` | Query | int | 否 | `0` | 跳过的匹配提交数（`>= 0`） |
| `paths` | Query | string[] | 条件必填 | `null` | 重复传入多个 `paths` 查询参数（最多 `32` 条，每条最多 `64` 层）；`USER`/`ADMIN` 必填，本地 `ROOT` 可省略查全局历史 |

**请求示例**
```bash
curl --get http://localhost:1933/api/v1/snapshot/log -H "X-API-Key: your-key" \
  --data-urlencode "branch=main" --data-urlencode "limit=10" --data-urlencode "offset=10" --data-urlencode "paths=viking://resources/a.md"
```
**返回示例**
```json
{
  "status": "ok",
  "result": [{"oid": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "tree": "11223344556677889900aabbccddeeff00112233", "parents": ["3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2"], "author": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750300000, "tz_offset_seconds": 28800}, "committer": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750300000, "tz_offset_seconds": 28800}, "message": "v2 modify delete add"}]
}
```

**返回字段**：提交元数据数组。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`（分支尚无提交）。

**SDK**：Python `client.snapshot.log(branch="main", limit=20, offset=0, paths=...)` · TypeScript `client.gitLog(branch, limit, paths, offset)` · Go `—`

### 列出单文件版本历史

`GET /api/v1/snapshot/versions?uri={uri}` · 权限：`USER / ADMIN / ROOT`（对 `uri` 具备 `read`）

从新到旧返回单个文件的原生 Git 提交历史，不依赖 Compile 配置，也不维护额外版本号或 UUID。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Query | string | 是 | — | 文件 `viking://` URI |
| `limit` | Query | int | 否 | `20` | 每页数量（`1`–`100`） |
| `before_snapshot` | Query | string \| null | 否 | `null` | 上一页返回的 40 位小写十六进制 `next_before_snapshot` 游标 |

**请求示例**
```bash
curl --get http://localhost:1933/api/v1/snapshot/versions -H "X-API-Key: your-key" --data-urlencode "uri=viking://resources/wiki/entity/project.md" --data-urlencode "limit=20"
```
**返回示例**
```json
{"status": "ok", "result": {"uri": "viking://resources/wiki/entity/project.md", "versions": [{"oid": "54c71fb7bf134b71a9b7ed604c21f5b412345678", "message": "content write"}], "next_before_snapshot": null}}
```

**返回字段**：`uri`、原生提交元信息列表 `versions[]` 与翻页游标 `next_before_snapshot`（`null` 表示结束）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：仅 HTTP（无 Python、TypeScript 或 Go 封装）

### 查看提交或文件内容

`GET /api/v1/snapshot/show?target_ref={ref}` · 权限：`USER / ADMIN / ROOT`（对 `path` 具备 `read`）

不传 `path` 时（仅限本地 `ROOT`）返回提交元数据 JSON；传入 `path` 时返回原始字节流（`application/octet-stream`），并附带响应头 `X-Snapshot-Oid`（blob OID）、`X-Snapshot-Size`（正文字节数）、`X-Snapshot-Commit-Oid`（解析得到的完整 commit OID）和 `X-Snapshot-Time-Seconds`（该 commit 的 `committer.time_seconds`，`raw=false` 时同样返回）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `target_ref` | Query | string | 是 | — | 提交 OID（支持前缀）、分支名或标签 |
| `path` | Query | string \| null | 条件必填 | `null` | 单个文件的 `viking://` URI；`USER`/`ADMIN` 必填 |
| `raw` | Query | bool | 否 | `true` | `true` 返回原始字节；`false` 去除 UTF-8 记忆文件中的记忆字段 |

**请求示例**
```bash
curl --get http://localhost:1933/api/v1/snapshot/show -H "X-API-Key: your-key" --data-urlencode "target_ref=3f2a1b9c" --data-urlencode "path=viking://resources/my_project/guide.md"
```
**返回示例**
```json
{
  "status": "ok",
  "result": {"oid": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "tree": "00112233445566778899aabbccddeeff00112233", "parents": [], "author": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750299000, "tz_offset_seconds": 28800}, "committer": {"name": "viking-bot", "email": "bot@openviking.local", "time_seconds": 1750299000, "tz_offset_seconds": 28800}, "message": "v1 initial import"}
}
```

**返回字段**：无 `path` 返回提交 JSON；有 `path` 返回二进制流及 `X-Snapshot-*` 响应头（Python SDK 返回 `{"oid", "size", "bytes"}`）。提交树中不存在该路径时返回 `404 NOT_FOUND`，`error.details` 含 `type: "git_blob"`、`reason: "path_not_found"` 及 `deleted_file`（当且仅当 `parents[0]` 同路径存在文件时为 `true`；底层缺少对象时不含 `path_not_found`）。常见错误：`400 INVALID_ARGUMENT`（非 UTF-8 使用 `raw=false`）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.snapshot.show(target_ref, path=...)` · TypeScript `client.gitShow(targetRef, path)` · Go `—`

### 对比单文件差异

`GET /api/v1/snapshot/diff?path={uri}&to={new_ref}` · 权限：`USER / ADMIN / ROOT`（对 `path` 具备 `read`）

对比单个 UTF-8 文件在两个快照引用间的内容并返回 unified diff（省略 `from` 时按空文件对比）。单侧上限 10 MiB / 100,000 行，diff 输出上限 20 MiB，超限返回 `RESOURCE_EXHAUSTED` 而非截断结果。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `path` | Query | string | 是 | — | 文件 `viking://` URI |
| `to` | Query | string | 是 | — | 目标提交 OID、分支或标签 |
| `from` | Query | string \| null | 否 | `null` | 基线提交 OID、分支或标签（省略按空文件处理） |
| `raw` | Query | bool | 否 | `true` | 是否按包含记忆字段的原始内容对比 |

**请求示例**
```bash
curl --get http://localhost:1933/api/v1/snapshot/diff -H "X-API-Key: your-key" \
  --data-urlencode "path=viking://resources/my_project/guide.md" --data-urlencode "from=3f2a1b9c" --data-urlencode "to=9a0b1c2d"
```
**返回示例**
```json
{"status": "ok", "result": {"path": "viking://resources/my_project/guide.md", "from_commit": "3f2a1b9c4d5e6f70819293a4b5c6d7e8f9a0b1c2", "to_commit": "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3", "change_type": "modified", "diff_text": "--- a/guide.md\n+++ b/guide.md\n@@ -1 +1 @@\n-old line\n+new line\n"}}
```

**返回字段**：`path`、`from_commit`、`to_commit`、`change_type`（`"added"`、`"deleted"`、`"modified"` 或 `"unchanged"`）与 `diff_text`。常见错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`429 RESOURCE_EXHAUSTED`。

**SDK**：Python `client.snapshot.diff(path, to_ref=..., from_ref=...)` · TypeScript `client.gitDiff(path, toRef, fromRef)` · Go `—`

### 列出目录变化文件

`GET /api/v1/snapshot/diff-paths?paths={uri}&to={new_ref}` · 权限：`USER / ADMIN / ROOT`（对来源目录及所有变化文件具备 `read`）

分页列出一个或多个目录在两快照间新增、修改或删除的源文件（排除 `.abstract.md`、`.overview.md`、`.relations.json`）。重叠目录去重并按 URI 排序；分页限制响应体积，底层仍计算完整变更列表。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `paths` | Query | string[] | 是 | — | 目录 `viking://` URI 列表（通过重复查询参数传入多个） |
| `to` | Query | string | 是 | — | 目标快照引用（非空） |
| `from` | Query | string \| null | 否 | `null` | 基线快照引用（省略与空树比较，目标文件均为 `added`） |
| `offset` | Query | int | 否 | `0` | 起始偏移（`>= 0`） |
| `limit` | Query | int | 否 | `100` | 每页条数（`1`–`1000`） |

**请求示例**
```bash
curl --get http://localhost:1933/api/v1/snapshot/diff-paths -H "X-API-Key: your-key" \
  --data-urlencode "paths=viking://resources/research" --data-urlencode "from=3f2a1b9c" --data-urlencode "to=9a0b1c2d" --data-urlencode "offset=0" --data-urlencode "limit=100"
```
**返回示例**
```json
{"status": "ok", "result": {"changes": [{"uri": "viking://resources/research/guide.md", "change_type": "modified"}], "offset": 0, "limit": 100, "total": 1, "has_more": false, "next_offset": null}}
```

**返回字段**：`changes[]`（`uri`、`change_type`：`"added"` | `"modified"` | `"deleted"`）、`offset`、`limit`、`total`、`has_more`、`next_offset`（末页为 `null`）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.snapshot.diff_paths(paths, to_ref=..., from_ref=..., offset=0, limit=100)` · TypeScript `—` · Go `—`

## ignore 管理

账号根目录下的 `.ovgitignore` 仅在 `commit` 时排除匹配的账号相对路径（不影响 `restore`/`show`/`log`，规则文件本身不被忽略也不进入向量索引）。支持常见 glob 子集（忽略空行与 `#` 注释、裁剪首尾空白；不支持 `!` 取反与反斜杠转义，`commit` 时校验；写入时校验 UTF-8 与 `64 KiB` 上限）。

### 读取 ignore 规则

`GET /api/v1/snapshot/ignore` · 权限：`ADMIN / ROOT`

读取当前账号的 `.ovgitignore` 内容（文件不存在时返回空字符串 `""`）。

**请求示例**
```bash
curl -X GET http://localhost:1933/api/v1/snapshot/ignore -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": "*.log\n"}
```
**返回字段**：UTF-8 规则字符串（不存在时为 `""`）。常见错误：`403 PERMISSION_DENIED`。**SDK**：Python `client.snapshot.get_gitignore()` · TypeScript `client.gitGetIgnore()` · Go `—`

### 写入 ignore 规则

`PUT /api/v1/snapshot/ignore` · 权限：`ADMIN / ROOT`

覆盖写入当前账号的 `.ovgitignore` 内容（写入前校验 UTF-8 与 64 KiB 上限；语法在 `commit` 时校验）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `content` | Body | string | 是 | — | UTF-8 `.ovgitignore` 内容（最大 `64 KiB`） |

**请求示例**
```bash
curl -X PUT http://localhost:1933/api/v1/snapshot/ignore -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"content": "*.log\n"}'
```
**返回示例**
```json
{"status": "ok", "result": null}
```
**返回字段**：`result: null`。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`。**SDK**：Python `client.snapshot.set_gitignore(content=...)` · TypeScript `client.gitSetIgnore(content)` · Go `—`

### 删除 ignore 规则

`DELETE /api/v1/snapshot/ignore` · 权限：`ADMIN / ROOT`

删除当前账号的 `.ovgitignore` 文件（文件不存在也视为成功，幂等）。

**请求示例**
```bash
curl -X DELETE http://localhost:1933/api/v1/snapshot/ignore -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": null}
```
**返回字段**：`result: null`。常见错误：`403 PERMISSION_DENIED`。**SDK**：Python `client.snapshot.delete_gitignore()` · TypeScript `client.gitDeleteIgnore()` · Go `—`

## 错误处理

| 场景 | HTTP | 错误码 |
|------|------|--------|
| 请求体含未知字段（`extra="forbid"`），或 `.ovgitignore` 过大/非 UTF-8/语法不受支持 | 400 | `INVALID_ARGUMENT` |
| 省略必要范围（`paths`/`project_dir`/`path`），或缺少对应 ACL/角色权限 | 403 | `PERMISSION_DENIED` |
| 分支、提交或 `show` 指定的 `path` 不存在 | 404 | `NOT_FOUND` |
| 恢复期间分支被并发改写（CAS），或单文件 `current_commit_id`/未提交改动冲突 | 409 | `CONFLICT` |
| 对比文件超过 10 MiB / 100,000 行或生成 diff 超过 20 MiB | 429 | `RESOURCE_EXHAUSTED` |
| 恢复已推进 HEAD 但部分工作区写入/删除失败（查看 `error.details`） | 500 | `RESTORE_WRITEBACK_PARTIAL` |

## 相关文档

- [快照指南](../guides/15-snapshot.md) · [文件系统](03-filesystem.md) · [后台任务](17-tasks.md) · [API 概览](01-overview.md)
