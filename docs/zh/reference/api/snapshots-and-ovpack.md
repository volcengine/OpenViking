---
description: 版本快照提交与恢复、OVPack 导入导出以及 OpenViking Assets 管理的接口参考。
---

# 快照、OVPack 与 Assets API

版本快照提交与恢复、OVPack 导入导出以及 OpenViking Assets 管理的接口参考。

---

## 版本管理

快照将指定范围内的文件树保存为不可变版本。使用 `commit` 保存、`log` 查看历史、`show` 读取旧版文件、`diff` 对比文件内容、`diff-paths` 列出变化文件、`restore` 恢复已保存的内容。未提交或被排除的文件不在恢复范围内，ACL 和向量索引也不保存历史版本。

快照能力底层由内嵌在 Rust RAGFS 层的 [gitoxide](https://github.com/Byron/gitoxide) 驱动，按 `account_id` 维护一个逻辑 Git 仓库（每个账号一个仓库），使用快照 API 管理版本即可，无需直接修改底层仓库。

核心命令：

| 命令 | 作用 |
|------|------|
| `commit` | 把当前工作区状态保存成一个新快照 |
| `log` | 从最新提交开始回溯历史 |
| `show` | 查看某个提交的元数据，或读取该提交中某个文件的内容 |
| `diff` | 以 unified diff 格式对比某个文件在两个快照中的内容 |
| `diff-paths` | 分页列出指定目录内发生变化的源文件 |
| `restore` | 把目录（或整棵账号树）恢复到某个历史快照的状态 |

此外还提供账号级 `.ovgitignore` 排除规则的管理命令（`get`/`set`/`delete`），用于在 `commit` 时按规则排除匹配的文件。详见 [ignore 管理](#ignore-管理)。

### 核心概念

- **提交（commit）**：一个快照对应一个提交，由 40 位十六进制的 SHA-1 `commit_oid` 唯一标识。多数命令也接受 OID 的缩写前缀，或分支名（如 `main`）。
- **分支（branch）**：默认分支为 `main`。除非显式传入，所有命令都作用在 `main` 上。
- **正向恢复（forward-commit restore）**：`restore` **不会**回退或改写历史。它会读取 `source_commit` 的内容，把差异写回工作区，并在当前 HEAD 之上**生成一个新的提交**。因此新提交的父提交是恢复操作发生前的 HEAD，而**不是** `source_commit`。恢复保留此前的提交；选定的源文件树与 HEAD 一致时返回 `noop`，不生成新提交。该比较不检查工作区中未提交的改动。
- **作用范围**：`commit` 可以通过 `paths` 限定只快照部分 URI；`restore` 可以通过 `project_dir` 限定只恢复某个子目录，目录之外的文件保持不变。

### ACL 权限

快照使用操作发生时的当前 ACL，不保存、回滚或读取历史 ACL。未开启 ACL 的公共资源保持原有的全部可见行为；开启 ACL 后，权限要求如下：

| 操作 | 权限要求 |
|------|----------|
| `show(path=...)` / `diff` / `log` | `read` |
| `diff_paths` | 来源目录和每个变化文件的 `read`；任一子节点无权则整次失败，且不暴露该 URI |
| `commit` | `read`；目录会递归检查当前全部子节点，任一子节点无权则整次失败 |
| `restore` 覆盖已有文件 | 文件的 `write` |
| `restore` 新建文件 | 父目录的 `write` |
| `restore` 删除文件 | 文件的 `write` |
| `.ovgitignore` 读写删除 | ADMIN 或 ROOT |

USER 和 ADMIN 调用 `commit`、`log`、`restore` 时必须显式传入 `paths` 或 `project_dir`；`show` 必须传入 `path`，不带 `path` 的全局提交元数据查询只保留给本地 ROOT 模式。用户可以操作自己有权访问的公共资源和自己的 `viking://user/{user_id}/...`，不能访问其他用户空间。目录操作会先完整鉴权，不会静默跳过无权子节点；`restore` 会先鉴权全部写入和删除项，再开始修改。

恢复后的既有节点保留当前 ACL。被恢复的新节点继承当前父目录 ACL，不会给执行 `restore` 的用户额外授予 `manage`。后台向量重建属于已授权操作的系统工作，不会再次受父目录 ACL 阻断。

### API 实现介绍

- HTTP 路由：[snapshot.py](https://github.com/volcengine/OpenViking/blob/main/openviking/server/routers/snapshot.py)，前缀 `/api/v1/snapshot`。
- 命名空间（SDK）：[client.py](https://github.com/volcengine/OpenViking/blob/main/sdk/python/openviking_sdk/client.py)，暴露为 `client.snapshot.*`。
- 底层语义实现：[_snapshot.py](https://github.com/volcengine/OpenViking/blob/main/openviking/storage/viking_fs/_snapshot.py) 的 `commit` / `restore` / `show` / `log` / `diff`。
- CLI 命令：[main.rs](https://github.com/volcengine/OpenViking/blob/main/crates/ov_cli/src/main.rs) 的 `SnapshotCmd`，子命令 [snapshot.rs](https://github.com/volcengine/OpenViking/blob/main/crates/ov_cli/src/commands/snapshot.rs)。

#### commit()

把当前工作区状态保存成一个新的快照。

局部提交保留范围外的上次快照内容。删除文件或目录后，仍需把该 URI 或其父目录传入 `paths` 才会记录删除。末尾 `/` 不声明类型。非 ROOT 提交对现存文件加 Exact、现存目录加 Tree；缺失路径在 filesystem 锁后端不加锁，在 cache 后端加 Tree。缺失目标的并发重建不保证被本次快照完整记录，见 [提交范围与并发](../../guides/features/snapshots.md)。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| message | str | 是 | - | 提交说明 |
| paths | List[str] | 否 | null | 限定本次快照的 `viking://` URI 列表，条目可以是文件或目录；目录会按照快照的剪枝规则递归展开。USER/ADMIN 必须显式传入；`null` 只保留给本地 ROOT 模式的整棵账号树快照。传入空列表 `[]` 表示显式的空路径集（不会产生改动）。缺失路径会从新快照移除此前的同名文件及其子树；若此前也不存在则告警并无改动 |
| branch | str | 否 | `main` | 要推进的分支 |
| author_name | str | 否 | null | 覆盖默认的提交者名字（默认 `viking-bot`） |
| author_email | str | 否 | null | 覆盖默认的提交者邮箱 |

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

**响应**

新建快照时：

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

`changed` 为本次提交中新增/修改/删除的路径数；`ignored` 为本次被账号 `.ovgitignore` 规则排除的候选路径数（系统内置剪枝不计入）。分支首次提交即使未选中文件或文件全部被排除，也创建有效快照，返回 `created`、`changed=0`；空目录本身不被记录。当工作区相对上一次提交没有任何变化时返回 `noop`，`commit_oid` 为当前 HEAD（`noop` 同样返回 `ignored`，但不含 `changed`）：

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

从某个分支的 HEAD 开始，沿首个父提交（`parents[0]`）逐层回溯历史，按提交链从新到旧返回，不按时间戳重新排序。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| branch | str | 否 | `main` | 回溯起点，可传分支或提交 ID |
| limit | int | 否 | 20 | 最多返回的提交数量。HTTP 接口限制范围为 1–500 |
| offset | int | 否 | 0 | 跳过前多少条匹配的提交，必须为非负整数。例如每页 10 条，第二页传 `offset=10` |
| paths | List[str] | 否 | null | 只返回修改了任一指定 `viking://` URI 的提交；USER/ADMIN 必须显式传入。本地 ROOT 模式可省略以查询全局历史。最多接受 32 条路径，每条 account-relative 路径最多包含 64 个层级。HTTP 接口通过重复 `paths` 查询参数传入多个 URI |

对于 `paths` 中的每个 URI，服务端比较当前提交树和 `parents[0]` 提交树中该精确路径的条目。合并提交也只与首个父提交比较。没有父提交时与空树比较。

路径过滤和提交去重发生在 `offset`、`limit` 之前。
`paths=[X]`、`offset=10`、`limit=10` 表示返回与 X 有关的第 11–20 条提交。
无关提交不计入 `offset`，同时命中多条路径的提交只计一次。
遍历到历史末尾后，`offset` 超过匹配提交数量时返回空列表。

当传入 `paths` 时，服务端可使用 `ov.conf` 中的 `git.snapshot.log`
路径历史索引。该索引从快照提交派生，不改变响应格式：

- 索引已追平 HEAD：直接查询匹配的提交。
- 索引落后于 HEAD：扫描较新的提交，再与索引历史合并。这段尾部扫描没有 1,000 条上限。
- 没有可用索引：旧版过滤扫描仍最多检查 1,000 条候选提交。无关提交和被 `offset` 跳过的匹配提交都计入扫描预算。
- 旧版扫描尚未凑齐请求页，且仍有未检查的更早历史时，返回 `INVALID_ARGUMENT`，不返回部分结果。

不传 `paths` 时，查询不受上述 1,000 条扫描限制。

每页 10 条时，第一页省略 `offset`，下一页使用 `offset=10`，示例如下。
每次请求都从当前分支 HEAD 开始，两次请求之间新增提交可能使页边界移动。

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

**响应**

`result` 是一个提交元数据列表，每个元素与 [show()](#show) 返回的提交元数据结构相同：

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

> 当分支还没有任何提交时，HTTP 接口返回 `404 NOT_FOUND`。

---

#### show()

查看某个提交的元数据；如果同时指定 `path`，则返回该提交中对应文件的内容。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| target_ref | str | 是 | - | 提交 OID（支持缩写前缀）、分支名或标签 |
| path | str | 否 | null | 某个文件的 `viking://` URI；省略时返回提交元数据，但仅限本地 ROOT 模式 |

**Python SDK (HTTP)**

```python
# 查看提交元数据（仅本地 ROOT 模式）
meta = client.snapshot.show("3f2a1b9c")
print(meta["message"], meta["parents"])

# 读取该提交中某个文件的内容
blob = client.snapshot.show("3f2a1b9c", path="viking://resources/my_project/guide.md")
```

**TypeScript SDK**

```typescript
console.log(await client.gitShow("main", "viking://resources/docs/api.md"));
```

> 注意：带 `path` 读取文件内容时，Python 客户端返回 `{"oid": str, "size": int, "bytes": bytes}` 字典。

**HTTP API**

```
GET /api/v1/snapshot/show?target_ref={ref}[&path={uri}]
```

```bash
# 提交元数据（返回 JSON，仅本地 ROOT 模式）
curl -X GET "http://localhost:1933/api/v1/snapshot/show?target_ref=3f2a1b9c" \
  -H "X-API-Key: your-key"

# 读取文件内容（返回二进制流）
curl -X GET "http://localhost:1933/api/v1/snapshot/show?target_ref=3f2a1b9c&path=viking://resources/my_project/guide.md" \
  -H "X-API-Key: your-key"
```

不带 `path` 时返回提交元数据 JSON；带 `path` 时返回原始字节流（`Content-Type: application/octet-stream`），并附带以下响应头：

- `X-Snapshot-Oid`：blob 对象的 OID
- `X-Snapshot-Size`：返回的正文字节数
- `X-Snapshot-Commit-Oid`：`target_ref` 解析得到的完整 commit OID，与 blob OID 不同
- `X-Snapshot-Time-Seconds`：该 commit 的 `committer.time_seconds`，整数 Unix 秒时间戳

时间戳表示请求的快照提交时间，不是文件最后修改时间或 run 完成时间。分支和标签只解析一次，确保正文与 commit 响应头对应同一快照。`raw=false` 时也返回 commit 响应头，去除记忆字段仅影响正文及其字节数。

如果提交树中没有请求的文件路径，服务端返回 HTTP 404，并设置 `error.code: "NOT_FOUND"`、`error.details.type: "git_blob"` 和 `error.details.reason: "path_not_found"`。如果首个父提交（`parents[0]`）中同一精确路径存在文件，布尔字段 `error.details.deleted_file` 为 `true`。如果首个父提交中的该路径是目录或没有条目，或当前提交没有父提交，该字段为 `false`。请求的文件在底层存储中缺少对象时，不会返回 `path_not_found`。网关可通过透传错误详情保留这些区别。

**响应（提交元数据）**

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

对比一个 UTF-8 文件在两个快照引用中的内容，并返回 unified diff。`to_ref` 必填；省略 `from_ref` 时，旧版本按空文件处理，可用于展示文件的初始版本。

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

**响应**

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

`change_type` 为 `added`、`deleted`、`modified` 或 `unchanged`。参与对比的单侧文件上限为 10 MiB 和 100,000 行，生成的 diff 上限为 20 MiB；超限时返回 `RESOURCE_EXHAUSTED`，不会返回被截断的 diff。

---

#### diff_paths()

列出一个或多个目录在两个快照之间新增、修改和删除的源文件，排除派生摘要 `.abstract.md`、`.overview.md`、`.relations.json`。重叠目录中的同一文件只返回一次，结果按 URI 排序。

| HTTP 参数 | 必填 | 默认值 | 说明 |
|-----------|------|--------|------|
| `paths` | 是 | - | 目录 URI 列表；通过重复查询参数传入多个目录 |
| `from` | 否 | null | 基线快照引用；省略（SDK `from_ref=None`）时与空树比较，目标快照的文件均返回 `added` |
| `to` | 是 | - | 有效的目标快照引用，不允许为空或 null |
| `offset` | 否 | 0 | 起始位置，必须为非负整数 |
| `limit` | 否 | 100 | 每页条数，范围 1–1000 |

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

**响应**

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

`change_type` 为 `added`、`modified` 或 `deleted`。`has_more=true` 时，保持目录和快照 ID 不变，以 `next_offset` 查询下一页；最后一页的 `next_offset=null`。分页限制响应大小，底层仍会计算完整变化列表。读取文件内容可使用 [diff()](#diff) 或 [show()](#show)。

---

#### restore()

把某个目录（或整棵账号树）恢复到 `source_commit` 时的状态。

这是**正向恢复**：它会计算 `source_commit` 与当前 HEAD 之间的差异并写回工作区，然后在当前 HEAD 之上生成一个**新的提交**。新提交的父提交是恢复前的 HEAD（而非 `source_commit`），历史不会被改写。`project_dir` 之外的文件保持不变。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| source_commit | str | 是 | - | 要恢复到的来源：提交 OID（支持缩写前缀）、分支名或标签 |
| project_dir | str | 否 | null | 要恢复的子目录 `viking://` URI；USER/ADMIN 必须显式传入，省略时恢复整棵账号树仅用于本地 ROOT 模式 |
| branch | str | 否 | `main` | 要推进的分支 |
| dry_run | bool | 否 | false | 仅计算并返回差异，不做任何写入 |
| message | str | 否 | null | 新提交的说明；省略时自动生成 |
| author_name | str | 否 | null | 覆盖默认的提交者名字 |
| author_email | str | 否 | null | 覆盖默认的提交者邮箱 |

**Python SDK (HTTP)**

```python
# 先预演，确认要改动哪些文件
plan = client.snapshot.restore(
    project_dir="viking://resources/my_project",
    source_commit="3f2a1b9c",
    dry_run=True,
)
print(plan["diff"])
```

```python
# 核对计划后，再执行恢复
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

**响应（applied）**

成功写入并生成新提交时，`result` 为 `applied`。注意 `parent_commit` 等于恢复前的旧 HEAD，印证了正向恢复语义：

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

当恢复产生向量副作用（写入/删除文件）时，响应会附带一个 `task_id`，可通过 `GET /api/v1/tasks/{task_id}` 轮询后台向量重建进度。

**响应（noop）**

来源与当前状态字节级一致、无需改动时返回 `noop`，不生成新提交：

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

**响应（dry_run）**

`dry_run=true` 时只返回计划差异，不做任何写入。差异中的路径均相对于 `project_dir`：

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

#### 单文件版本恢复

`POST /api/v1/snapshot/restore` 可恢复任意有权限文件路径的历史内容，不要求 Compile 配置或产物归属。该模式接受以下字段，不与 `project_dir`、`source_commit` 混用：

| 参数 | 类型 | 说明 |
|------|------|------|
| path | str | 文件 URI，同时用作历史快照中的读取路径 |
| restore_commit_id | str | 来源 commit ID，40 位小写十六进制 |
| current_commit_id | str | 可选。省略时直接恢复；传入时须匹配该文件在 `main` 上最后一次变更的 commit ID，否则返回 `409 CONFLICT`，resource 为 `VERSION_CONFLICT` |
| dry_run | bool | 可选；仅校验，不修改内容或创建快照 |

```bash
ov snapshot restore <restore_commit_id> --file viking://resources/wiki/entity/project.md
ov snapshot restore <restore_commit_id> --file viking://resources/wiki/entity/project.md --current-commit-id <current_commit_id>
```

`GET /api/v1/snapshot/versions?uri=<文件 URI>&limit=20` 返回原生 Git 历史，从新到旧排列：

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

每项是包含 `oid` 的原生 commit 元信息，不维护额外版本索引、UUID 或版本编号。`limit` 为 1–100，默认 20；将 `next_before_snapshot` 作为 `before_snapshot` 原样传入，从该 commit 之后继续翻页，null 表示结束。历史与 Compile 配置及 run 无关。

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

响应包含 `uri`、`snapshot_id` 和 `result`（`created`、`noop` 或 `dry_run`）。内容变化会生成新的 forward snapshot，并执行正常索引维护；内容相同时可返回已有快照和 `noop`。dry run 不写内容、不创建快照。省略 `current_commit_id` 时，dry run 返回的 `snapshot_id` 为 null。

传入 `current_commit_id` 时，恢复前校验文件最新 commit，在内容写锁内再次校验。存在未提交编辑时也返回 `409`；省略 `current_commit_id` 可直接恢复。过期请求返回 `409`，缺失历史或路径返回 `404`。保留 ACL 和索引维护，按同一路径恢复，不自动追踪重命名。文件及目录回滚都不写 Compile state/run；目录回滚已经产生 forward commit，不额外重复提交。

---

### ignore 管理

账号根目录下的 `.ovgitignore` 是账号级排除规则文件。在 `commit` 时，匹配规则的文件被排除出快照；规则文件本身不会被 `.ovgitignore` 规则忽略（即使规则匹配 `.ovgitignore` 也不会被排除），且不进入向量索引。规则只影响 `commit`，不影响 `restore`/`show`/`log`。

语法为常见 glob 子集：空行被忽略、`#` 开头为注释、行首尾空白被裁剪；**不支持** `!` 取反与反斜杠转义；文件大小上限 64 KiB（写入时即校验）。匹配路径为账号相对 Git 树路径（`/` 分隔）。

提供三个方法：`get_gitignore`（读取，缺失返回空串）、`set_gitignore`（写入）、`delete_gitignore`（删除，缺失即成功、幂等）。三者都要求 ADMIN 或 ROOT 权限，只需请求上下文中的账号，无路径参数。

#### get_gitignore()

读取账号 `.ovgitignore` 内容；文件不存在时返回空字符串。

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

**响应**

```json
{
  "status": "ok",
  "result": "*.log\n"
}
```

> 不带 `-o json` 时，CLI 直接把原始内容打到 stdout（可重定向到文件）。

#### set_gitignore()

写入账号 `.ovgitignore` 内容（覆盖）。写入前校验大小上限（64 KiB）；语法（取反、转义等）在 `commit` 时由 Rust 层校验。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| content | str | 是 | - | `.ovgitignore` 文件内容（UTF-8） |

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

**响应**

```json
{
  "status": "ok",
  "result": null
}
```

#### delete_gitignore()

删除账号 `.ovgitignore`。文件不存在也视为成功（幂等）。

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

**响应**

```json
{
  "status": "ok",
  "result": null
}
```

### 典型流程

下面演示一个"提交 → 修改 → 恢复"的完整流程（Python SDK）：

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

root = "viking://resources/my_project"

# 1. 写入初始内容并提交 v1
client.write(
    uri=f"{root}/guide.md",
    content="# Guide\n\nv1 content\n",
    mode="create",
)
v1 = client.snapshot.commit(message="v1 initial import", paths=[root])

# 2. 修改后再提交 v2
client.write(
    uri=f"{root}/guide.md",
    content="# Guide\n\nv2 content\n",
    mode="replace",
)
v2 = client.snapshot.commit(message="v2 update", paths=[root])

# 3. 查看历史
for c in client.snapshot.log(limit=10, paths=[root]):
    print(c["oid"][:8], c["message"])

# 4. 把工作区恢复到 v1（会在 v2 之上生成一个新提交）
client.snapshot.restore(project_dir=root, source_commit=v1["commit_oid"], message="restore to v1")

client.close()
```

更多端到端示例参见仓库中的 [examples/snapshot/](https://github.com/volcengine/OpenViking/tree/main/examples/snapshot) 目录，涵盖 SDK、HTTP、CLI 三种调用方式。

### 错误处理

| 场景 | HTTP 状态码 | 错误码 |
|------|-------------|--------|
| 分支/提交不存在，或 `show` 的 `path` 在该提交中不存在 | 404 | `NOT_FOUND` |
| 未传入必要的操作范围，或当前身份缺少对应 ACL 权限 | 403 | `PERMISSION_DENIED` |
| 恢复期间分支被并发提交改写（CAS 冲突） | 409 | `CONFLICT` |
| `.ovgitignore` 过大、非 UTF-8，或包含不支持的 `!` 取反/反斜杠转义语法（`commit` 时校验） | 400 | `INVALID_ARGUMENT` |
| 请求体包含未知字段（请求模型为 `extra="forbid"`） | 400 | `INVALID_ARGUMENT` |

---

## OVPack

OVPack API 用于导入、导出、备份和恢复 OpenViking 数据。

### 异步执行

四个接口默认在当前请求中返回文件或 URI。请求 JSON 显式传 `"wait": false` 时，返回
`result.task_id`，使用 `GET /api/v1/tasks/{task_id}` 查询处理结果。
异步导入和恢复通过 `POST /api/v1/resources/temp_upload` 上传文件时传
`upload_mode=shared`。文件写入和所需的索引完成后，任务结果返回 URI。

异步导出和备份完成后，任务结果包含 `download_path`、`filename` 和 `size`（字节数）。
提交者使用原有鉴权向 `download_path` 发起 GET 请求下载包，包随成功任务保留 24 小时。
CLI 的 `export`、`backup`、`import`、`restore` 默认等待。
传 `--wait false` 时，命令输出任务 ID 后退出，可用 `ov task status <task_id>` 查结果。
异步导出和备份省略本地输出路径，例如 `ov export viking://resources/project --wait false`。

备份和导出会保留包内的隐藏文件。以 `.` 开头的文件和目录子树跳过向量校验、快照和恢复重算。
普通目录下的 `.abstract.md` 和 `.overview.md` 仍用于该目录的 L0/L1。

#### export_ovpack

将资源树导出为 `.ovpack` 文件。

##### 1. 用途与说明

将指定 URI 下的所有资源打包成 `.ovpack` 格式文件，用于备份或迁移。ROOT、ADMIN 和 USER 角色均可使用，仍受常规 URI 访问控制约束。

**处理流程**：
1. 验证用户权限
2. 遍历指定 URI 下的资源
3. 写入内容文件和 OVPack manifest
4. 打包成 zip 格式（.ovpack）
5. 以文件流形式返回

**格式说明**：
- 导出的 ZIP 会把用户内容原样放在 `<root>/files/` 下，并把内部元数据放在 `<root>/_ovpack/` 下。
- manifest 位于 `<root>/_ovpack/manifest.json`。
- `entries[].path` 是相对导出 root 的路径；`""` 表示 root 目录本身。
- 文件条目包含 `size` 和 `sha256`；`content_sha256` 覆盖按路径排序后的文件列表（`path`、`size`、`sha256`）。
- `_ovpack/index_records.jsonl` 保存可迁移的索引标量。`include_vectors=true` 时，`_ovpack/dense.f32` 保存纯 dense float32 向量快照和 embedding 元数据；底层 `VectorIndex.IndexType` 为 hybrid 时不支持向量快照导出。
- `id`、`uri`、`account_id`、`created_at`、`updated_at`、`active_count` 等运行态字段会在目标环境重新生成，不从包内恢复。
- OVPack 不额外设置包大小、文件数量或目录深度上限；实际可处理规模由 ZIP、存储后端和运行环境决定。

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | string | 是 | - | 要导出的 Viking URI |
| include_vectors | boolean | 否 | false | 导出纯 dense 向量快照；底层 index type 为 hybrid 时会拒绝 |
| max_part_size | integer | 否 | - | 启用多文件分片模式时的单片最大字节数（例如 `268435456`）；未传时按单文件导出，超 `pack.max_single_file_bytes`（默认 256MB）会报错提示分片 |
| wait | boolean | 否 | true | 是否等待处理完成；传 `false` 立即返回 `task_id` |

**权限要求**：ROOT、ADMIN 或 USER

##### 3. 使用示例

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

**响应示例**

此接口直接返回文件流（`Content-Type: application/zip`），不返回 JSON 包装体。

---

#### import_ovpack

导入 `.ovpack` 文件。

##### 1. 用途与说明

将 `.ovpack` 文件导入到指定位置，用于恢复或迁移数据。ROOT、ADMIN 和 USER 角色均可使用，仍受常规 URI 访问控制约束。

**处理流程**：
1. 验证用户权限
2. 解析上传的 `.ovpack` 文件
3. 校验 manifest 元数据、路径、文件和目录集合、文件大小和 checksum
4. 应用 `on_conflict`
5. 导入资源到目标位置，并按 `vector_mode` 恢复兼容向量或安排重新向量化

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| temp_file_id | string | 否 | - | 单文件 `.ovpack` 临时上传文件 ID（与多文件参数互斥） |
| manifest_temp_file_id | string | 否 | - | 多文件分片 `manifest.json` 的临时上传文件 ID（需与 `part_temp_file_ids` 同时传入） |
| part_temp_file_ids | string[] | 否 | - | 按 `part_index` 顺序排列的各分片 `.ovpack` 临时上传文件 ID 列表 |
| parent | string | 是 | - | 目标父级 URI（导入到此处） |
| on_conflict | string | 否 | fail | 冲突策略：`fail`、`overwrite` 或 `skip` |
| vector_mode | string | 否 | auto | 向量处理方式：`auto`、`recompute` 或 `require` |
| wait | boolean | 否 | true | 是否等待处理完成；传 `false` 时需使用 `upload_mode=shared` 上传 |

**权限要求**：ROOT、ADMIN 或 USER；开启 ACL 时，新路径导入要求目标父目录 `write`，覆盖已有目录要求该目录 `manage`；授权后不逐个检查子节点。

**行为说明**：
- API 已不再接受 `vectorize` 或 `force`。
- `vector_mode=auto` 会在存在兼容 dense 快照时直接恢复，否则重新向量化；`recompute` 总是忽略包内向量；`require` 要求必须存在兼容 dense 快照，否则导入失败。
- dense 快照兼容性会比较 embedding provider、model、input、query/document 参数和维度。
- Session 文件属于 user 命名空间（`viking://user/{user_id}/sessions/...`），恢复后不触发向量化。
- `on_conflict=fail` 且目标 root 已存在时，会返回结构化的 `409 CONFLICT`。
- `on_conflict=overwrite` 会替换已有目标 root。`on_conflict=skip` 会保留已有目标 root，并直接返回该路径，不写入包内容。`skip` 是 root 级跳过，不是文件级补齐。
- 默认拒绝没有 manifest 的包，因为这类包无法提供内容完整性校验。
- 带 manifest entries 的包如果缺少内容文件或目录、混入额外文件或目录、文件大小不同、单文件 `sha256` 不同，或整体 `content_sha256` 缺失/不匹配，都会被拒绝导入。
- manifest `format_version` 不是当前支持版本（`3`）的包会被拒绝。
- `.abstract.md` 和 `.overview.md` 会作为语义侧边文件恢复；`.relations.json` 和 OVPack 内部文件会被排除。
- manifest index 标量中的 `context_type` 如果存在，必须和最终导入路径语义一致。
- `viking://resources` 和 `viking://agent` 等顶级目录包必须导入到 `viking://`。覆盖已存在的 `resources` 或 `agent` 根需要 ROOT 权限。
- OVPack 不额外设置导入包大小、文件数量或目录深度上限；实际可处理规模由 ZIP、存储后端和运行环境决定。

##### 3. 使用示例

**HTTP API**

```
POST /api/v1/pack/import
Content-Type: application/json
```

```bash
# 第一步：上传 .ovpack 文件
TEMP_FILE_ID=$(
  curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-admin-key" \
    -F "file=@./exports/my-project.ovpack" \
  | jq -r '.result.temp_file_id'
)

# 第二步：导入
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

**响应示例**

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

**冲突错误示例**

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

将当前账号的内容备份为只能通过 restore 恢复的 `.ovpack` 文件。备份包含
`viking://resources`、所有 `viking://user/{user_id}` 和 `viking://agent`。Session 会通过 user 命名空间下的
`user/{user_id}/sessions` 一起包含，不包含 `temp`、`queue` 等内部运行态数据，也不包含
用户账号或用于登录 OpenViking 的 API Key。用户 privacy 配置目录会包含在备份中，其中可能有外部服务密钥。该接口仅允许 ROOT 或 ADMIN 调用。
设置 `include_vectors=true` 时，会额外导出兼容的纯 dense 向量快照；底层 index type 为 hybrid 时会拒绝导出向量快照。

ZIP 包含导出文件的内容，本身不提供备份加密。含 `agent` 的备份需要支持该范围的服务端来恢复。新版服务端仍可恢复仅含 `resources` 和 `user` 的 OVPack v3 备份。

备份是在线逐文件读取，不保证同一时刻的原子快照。需要严格一致性时，调用方应在备份窗口暂停写入。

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

Go SDK：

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

CLI：

```bash
ov backup ./backups/openviking.ovpack
ov backup ./backups/openviking.ovpack --include-vectors
```

**响应**

HTTP 成功时返回 `application/zip` 字节流，不使用标准 JSON 响应包：

```http
HTTP/1.1 200 OK
Content-Type: application/zip
Content-Disposition: attachment; filename="openviking-backup.ovpack"

<ovpack binary body>
```

Go SDK 和 CLI 将字节流写入指定路径，并返回或输出该本地路径。

---

#### restore_ovpack

将 `backup_ovpack` 生成的备份包恢复到目标账号内对应的 URI 根目录。普通 import 不接受备份包。
向量处理遵循 `vector_mode`；user 命名空间下的 session 文件只恢复文件状态，不触发向量化。
该接口仅允许 ROOT 或 ADMIN 调用，并恢复当前账号下包内所有用户路径。

`on_conflict=overwrite` 使用合并覆盖：包内缺失于目标的路径会创建，同路径会覆盖，目标独有路径
会保留；不会删除整个 `viking://resources`、`viking://user` 或 `viking://agent`。向量只更新包内新增或覆盖的
内容。`skip` 仍是 scope root 级跳过，但返回前也会完整校验 manifest、内容 checksum 和向量元数据。
损坏的备份不会因为 `skip` 而返回成功。

OVPack 不创建用户账号或恢复 API Key。新环境恢复后，需要使用包内相同的 `user_id` 创建用户，
并使用目标环境新生成的 API Key。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| temp_file_id | string | 否 | - | 单文件备份 `.ovpack` 临时上传文件 ID（与多文件参数互斥） |
| manifest_temp_file_id | string | 否 | - | 多文件备份 `manifest.json` 的临时上传文件 ID（需与 `part_temp_file_ids` 同时传入） |
| part_temp_file_ids | string[] | 否 | - | 按 `part_index` 顺序排列的各分片 `.ovpack` 临时上传文件 ID 列表 |
| on_conflict | string | 否 | fail | 冲突策略：`fail`、`overwrite` 或 `skip` |
| vector_mode | string | 否 | auto | 向量处理方式：`auto`、`recompute` 或 `require` |
| wait | boolean | 否 | true | 是否等待处理完成；传 `false` 时需使用 `upload_mode=shared` 上传 |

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

Go SDK：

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

CLI：

```bash
ov restore ./backups/openviking.ovpack --on-conflict overwrite
ov restore ./backups/openviking.ovpack --on-conflict overwrite --vector-mode require
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://"
  }
}
```

`uri` 是备份恢复到的公开 scope root。

---

#### 下载异步导出或备份文件

异步导出或备份成功后，使用任务结果中的 `download_path` 下载 `.ovpack`。`task_id` 是导出或备份任务的 ID，下载时使用提交该任务的身份鉴权。下载账号备份还要求 `ROOT` 或 `ADMIN` 角色。文件从任务完成起保留 24 小时。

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

单文件任务使用 `GET /api/v1/pack/download/{task_id}` 流式下载 `application/zip`。多文件分片任务（传了 `max_part_size`）在结果中返回 `manifest.download_path`（`/manifest`）和 `parts[].download_path`（`/parts/{part_index}`）及各自的 `sha256`，供客户端逐片流式下载并校验。任务尚未完成时返回 `412`。任务不存在、属于其他身份或产物已过期时返回 `404`。

---

---

## Assets

OpenViking Assets Resolver 用于解析并校验
[`openviking-assets/1`](../../guides/features/resources.md) Manifest。支持在
`catalog` 字段中直接定义资产的单文件 Manifest，也支持搭配单独 Catalog 文件的
Manifest，并返回可供客户端执行的标准化资产计划。它不会克隆仓库、创建资源或启动
同步任务。

通常应直接使用 `ov add-resource --manifest <file>`；CLI 会自动调用 Resolver 和
权限预检接口。只有在开发自定义客户端时，才需要直接请求这些接口。

### 解析 Manifest

```http
POST /api/v1/openviking-assets/resolve
```

#### 鉴权

接口沿用 OpenViking Server 的标准鉴权方式。启用 API Key 时，请在请求中传入：

```http
X-API-Key: <your-api-key>
```

#### 请求体

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `manifest_yaml` | string | 是 | — | Manifest 的完整 YAML 内容，长度为 1～4,000,000 字符 |
| `catalog_yaml` | string | 否 | — | Catalog 的完整 YAML 内容，长度为 1～4,000,000 字符。Manifest 按名称选择资产时必填；Manifest 在 `catalog` 中定义资产时必须省略。 |
| `manifest_label` | string | 否 | `manifest.yaml` | Manifest 的来源标签，用于错误信息，长度为 1～1,024 字符 |
| `catalog_label` | string | 否 | `catalog.yaml` | Catalog 的来源标签，用于错误信息，长度为 1～1,024 字符 |

单文件 Manifest 示例：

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

Manifest 按名称选择资产时，把 Catalog YAML 放入 `catalog_yaml`，来源标签放入
`catalog_label` 一并发送。

#### 成功响应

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

其中：

- `locator` 是规范化后的仓库定位符。
- `git_ref` 是最终解析出的 Git 引用。
- `asset_id` 是由连接器、规范化定位符与 Git 引用生成的 12 位稳定标识；示例值仅作格式说明。
- `watch_interval` 的单位是分钟。
- `catalog` 回显 `catalog_label`；单文件 Manifest 时与 Manifest 标签相同。

#### 错误响应

协议或内容校验失败时返回 HTTP `400`，错误码为 `INVALID_ARGUMENT`。常见原因包括：

- YAML 无法解析或包含未知字段；
- `protocol` 不是 `openviking-assets/1`，或 Manifest 定义了 `catalog` 却没有声明 `protocol`；
- Manifest 使用了 v1 尚不支持的非空 `include`；
- Manifest 定义了 `catalog`，请求却同时传入了 `catalog_yaml`；
- Manifest 按名称选择资产，请求却没有提供 `catalog_yaml`；
- Manifest 引用了 Catalog 中不存在的资产；
- 连接器、仓库 URL、Git 引用或资产身份不合法；
- 同一份 Manifest 中出现重复资产身份。

请求字段为空、类型错误或超过长度限制时，返回 HTTP `400` 和 `INVALID_ARGUMENT`，字段详情见 `error.details.validation_errors`。

### 预检 Git 仓库权限

```http
POST /api/v1/openviking-assets/preflight
```

该接口在 OpenViking Server 的实际运行环境执行只读 `git ls-remote`，校验仓库和可选 ref
是否可读。指定 `commit` 时只验证仓库的 HEAD 可读；精确 SHA 是否存在并可获取，由正式导入时的 fetch/checkout 校验。它不会克隆仓库、创建资源或启动任务。Manifest 模式在 dry-run 和正式提交之前
都会调用该接口。

#### 请求体

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `name` | string | 是 | 资产名称 |
| `connector` | string | 是 | 当前必须是 `git` |
| `repo_url` | string | 是 | Git clone URL |
| `branch` | string | 否 | 要验证的 branch 或 tag；省略时验证远端 `HEAD` |
| `commit` | string | 否 | 完整的 40 位十六进制 commit SHA，与 `branch` 互斥 |
| `auth_config.username` | string | 否 | HTTP Basic 用户名，默认 `oauth2` |
| `auth_config.token` | string | 否 | 一次性 Git token，不持久化 |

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

显式传入 token 时，preflight 不会回退到服务端 Git credential helper。token 通过子进程
环境传递，不出现在 Git 命令参数和响应中。

#### 成功响应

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

#### 错误响应

| HTTP 状态 | 错误码 | 说明 |
| --- | --- | --- |
| `403` | `PERMISSION_DENIED` | 仓库不存在、凭据无效或当前身份没有读取权限 |
| `404` | `NOT_FOUND` | 仓库可访问，但指定 branch/tag 不存在 |
| `503` | `UNAVAILABLE` | DNS、连接或 Git 可执行文件不可用 |
| `504` | `DEADLINE_EXCEEDED` | 权限预检超过 15 秒 |

---

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [CLI 命令参考](../cli/ov.md)
