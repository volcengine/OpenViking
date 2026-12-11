---
description: 浏览、读写、移动、删除 viking:// 虚拟文件系统目录与文件，以及通过 WebDAV 访问资源的接口参考。
---

# 文件系统与 WebDAV API

浏览、读写、移动、删除 viking:// 虚拟文件系统目录与文件，以及通过 WebDAV 访问资源的接口参考。

---

## 文件系统

OpenViking 提供类 Unix 的文件系统操作来管理上下文。

<a id="webdav"></a><a id="webdav-phase-1"></a>

读取或写入文件正文见[内容 API](resources-and-content.md)。通过 WebDAV 客户端访问文件见 [WebDAV](./filesystem.md)。

`viking://system` 的文件系统和内容 API 对所有角色开放读取。
服务自动同步内置记忆模板、`viking://system/semantic/templates/builtin/` 中的目录 L0 和 L1 模板，
以及 `viking://system/compile/example-skills/` 中的官方示例。这些资产对账户角色只读，包括账户管理员（ADMIN）。
服务 ROOT 角色可以管理系统命名空间。账户管理员可以在
`viking://system/memory/memory_templates/custom/` 下发布自定义记忆模板，也可以通过[模板管理 API](admin-and-acl.md)发布。

<a id="abstract"></a><a id="overview"></a><a id="read"></a><a id="write"></a>

#### ls()

列出目录的子节点；URI 指向文件时，将文件自身作为一条记录返回。目录列表不包含请求的目录自身。

| 目标 | `ls` | `ls` 设置 `recursive=true` / `tree` |
|------|------|-------------------------------------|
| 目录 URI | 直接子节点 | 后代节点，`rel_path` 相对于目标目录 |
| 文件 URI | 一条文件记录，不带 `rel_path` | 一条文件记录，`rel_path` 为文件名 |

文件结果沿用目录列表的 `original`、`agent` 和 `simple` 纯 URI 输出格式。
请求文件摘要或概览时，对应字段为空字符串，不读取父目录摘要。
文件结果的 `has_more=false`；`offset>=1` 或 tags 不匹配时返回空数组。
通过 `extra_fields=id,locked` 按需返回 `id` 和 `isLocked`，文件不返回 `count`。
显式指定隐藏文件时无需设置 `show_all_hidden=true`，存储内部名称仍不暴露。
目录读取已明确抛出的 `NOT_FOUND`、`PERMISSION_DENIED` 等错误继续传播。

文件目标兼容由文件系统服务提供，作用于 HTTP、SDK、CLI 和 MCP 入口。
内部 `VikingFS.ls/tree` 保留原有目录接口行为，同步和 OVPack 等操作不增加文件类型探测。

首先尝试目录读取，收到 Not-a-directory 错误后改为读取文件元数据。
由于部分对象存储后端对文件目标返回空列表，目录读取为空时也会检查目标类型。
目录读取成功为空、随后元数据确认不存在时，保留原来的空列表结果。
例如 S3 的非递归 `ls` 对不存在的前缀仍返回 HTTP 200 和空数组。
元数据查询的权限错误及其他后端错误继续传播；Not-a-directory 后确认目标不存在时，仍返回 `NOT_FOUND`。

对外接口的非空目录列表不增加类型检查请求。普通请求读取到空页且 `offset>0` 时，
直接返回空列表，不再探测元数据。GLOBAL 和有数据访问范围约束的请求仍保留类型校验，
因为被授权遍历的容器必须是目录。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | 文件或目录的 Viking URI |
| simple | bool | 否 | False | 仅返回相对路径 |
| recursive | bool | 否 | False | 递归列出所有子目录 |
| output | str | 否 | HTTP：`agent`；SDK：`original` | 输出格式：`agent` 或 `original` |
| abs_limit | int | 否 | 256 | 返回的摘要最大长度 |
| include_abstract | bool | 否 | 未设置 | 是否返回目录 L0 摘要和文件摘要。未设置时沿用旧 `output` 语义（`agent` 返回，`original` 不返回） |
| include_overview | bool | 否 | 未设置 | 是否返回目录 L1 概览。未设置时不返回 |
| overview_limit | int | 否 | 4000 | 返回的概览最大长度 |
| show_all_hidden | bool | 否 | False | 像 `-a` 一样包含隐藏文件 |
| node_limit | int | 否 | 1000 | 最大返回节点数 |
| offset | int | 否 | 0 | 跳过的可见节点数 |
| limit | int | 否 | None | `node_limit` 的别名 |
| sort_by | str | 否 | None | 在分页前，分别按 `name` 或 `mtime` 排序目录组和文件组；目录仍优先 |
| sort_order | str | 否 | `asc` | 排序方向：`asc` 或 `desc` |
| extra_fields | list[str] | 否 | None | 额外返回的字段：`locked`、`id`、`count` |
| include_tags | bool | 否 | False | 不按标签过滤时，也返回 tags |
| tags | string[] | 否 | 未设置 | 仅返回同时匹配全部 `k=v` 检索标签的条目 |

`tags` 使用 AND 语义，并在 `offset` 和 `limit` 前应用。摘要和概览只附加到分页选中的条目，不占用 `node_limit`。文件摘要读取向量库 L2 记录的 `abstract` 字段；未索引或没有摘要的文件返回空字符串，列举时不会现场生成摘要。目录摘要读取 `.abstract.md`；概览仍仅适用于目录，文件的 `overview` 为空。显式传入 `include_abstract=true|false` 会覆盖 `output` 隐含的旧行为。带 tags 过滤的响应会返回 `tags`；未过滤时需传 `include_tags=true`（CLI：`-f tags`）才返回它们。HTTP 的 `simple=true` 保持仅返回路径；CLI 同时指定 `--simple` 和 `--fields` 时会获取条目对象，再按指定列输出。

**条目结构**

```python
{
    "name": "docs",           # 文件/目录名称
    "size": 4096,             # 大小（字节）
    "mode": 16877,            # 文件模式
    "modTime": "2024-01-01T00:00:00Z",  # ISO 时间戳
    "isDir": True,            # 如果是目录则为 True
    "uri": "viking://resources/docs/",  # Viking URI
    "meta": {},               # 可选元数据
    "tags": ["team=search"] # 显式检索标签；未设置时为空数组
}
```

如果调用方可以读取父目录，但没有某个直接子项的读取权限，`ls` 仍会返回该
子项的名称占位，但不会返回大小、修改时间、摘要或存储元数据：

```python
{
    "name": "restricted",
    "isDir": True,
    "uri": "viking://resources/restricted",
    "access": "denied"
}
```

对这个 URI 调用 `stat`、`read` 等内容接口会返回 HTTP 403 `PermissionDenied`。递归
列举会保留无权限目录本身，但不会继续展开其内容，搜索结果也不会包含无权读取的
内容。该行为只适用于共享的
`viking://resources` 命名空间；个人和 peer 私有命名空间仍按原有规则隐藏。

在大小写不敏感的 `localfs` 上，目录名大小写别名可能影响 `ls`、`tree` 和 `glob`
看到的内容。例如真实目录是 `viking://resources/bob-private/`，请求
`viking://resources/BOB-PRIVATE/` 也可能列出同一目录；大小写敏感系统上，别名目录
不存在时会返回 `NOT_FOUND`。

**Python SDK (HTTP)**

```python
page = client.ls_page(
    uri="viking://resources/",
    offset=100,
    limit=100,
    sort_by="mtime",
    sort_order="desc",
    tags=["team=search", "env=prod"],
    include_abstract=True,
    include_overview=True,
)
for entry in page["result"]:
    type_str = "dir" if entry['isDir'] else "file"
    print(f"{entry['name']} - {type_str}")
print("是否还有更多节点：", page["has_more"])
```

**TypeScript SDK**

```typescript
const page = await client.listPage("viking://resources/docs/", {
  tags: ["team=search", "env=prod"],
  includeAbstract: true,
  includeOverview: true,
});
console.log(page.result);
console.log("是否还有更多节点：", page.hasMore);
```

**Go SDK**

```go
page, err := client.ListPage(ctx, "viking://resources/", &openviking.ListOptions{
    Tags:            []string{"team=search", "env=prod"},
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
fmt.Println("是否还有更多节点：", page.HasMore)
```

仅需要节点数组时可继续使用兼容接口：Python 使用 `ls`、TypeScript 使用 `list`、Go 使用 `List`。需要判断结果是否因 `limit` 或 `node_limit` 被截断时，分别使用 `ls_page`、`listPage`、`ListPage`。

**HTTP API**

```
GET /api/v1/fs/ls?uri={uri}&offset={int}&limit={int}
```

```bash
# 基本列表
curl -X GET "http://localhost:1933/api/v1/fs/ls?uri=viking://resources/" \
  -H "X-API-Key: your-key"

# 简单路径列表
curl -X GET "http://localhost:1933/api/v1/fs/ls?uri=viking://resources/&simple=true" \
  -H "X-API-Key: your-key"

# 单个文件，仍使用列表响应结构
curl -G "http://localhost:1933/api/v1/fs/ls" \
  --data-urlencode "uri=viking://resources/project/readme.md" \
  --data-urlencode "output=original" \
  -H "X-API-Key: your-key"

# 递归列表
curl -X GET "http://localhost:1933/api/v1/fs/ls?uri=viking://resources/&recursive=true" \
  -H "X-API-Key: your-key"

# 按全部 tags 过滤（重复 query 参数）
curl -G "http://localhost:1933/api/v1/fs/ls" \
  -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/" \
  --data-urlencode "tags=team=search" \
  --data-urlencode "tags=env=prod"

# 不过滤、但在结果中携带 tags
curl -G "http://localhost:1933/api/v1/fs/ls" \
  -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/" \
  --data-urlencode "include_tags=true"
```

**响应（`output=original`、`include_tags=true`）**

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
      "access": "read",
      "tags": ["team=search"]
    }
  ],
  "has_more": true
}
```

`ls`、递归列表、`tree` 和 `stat` 的条目均返回 `access`，表示当前请求身份对该 URI 的有效权限。`original` 和 `agent` 输出都包含该字段；`simple=true` 的纯路径列表保持不变。

| access | 含义 |
|------------|------|
| `denied` | 无权访问；列表只保留名称占位，不能展开；直接请求 `stat` 仍返回 403 |
| `container` | 仅可展开目录以访问获授权的子项，不能读取目录自身的内容或修改它 |
| `read` | 可读 |
| `write` | 可读、可写 |
| `manage` | 可读、可写、可管理 |

共享资源合并直接授权、继承授权、用户组和管理员隐式权限。ACL 字段缺失或直接授权为空不会自动变成 `denied`：仍按祖先 ACL 及默认共享规则解析；`restricted` 且无匹配授权时才拒绝普通用户。关闭 ACL 时、或 URI 不属于共享资源时，使用原有身份及目录权限规则，包括系统文件的只读限制，不以是否存在向量记录决定权限。

客户端可以复用列表中的 `access` 控制编辑入口，无需逐项请求 `stat` 或管理员专用的 ACL 接口。`access` 不代表格式可编辑、目录可删除或所有后代均已授权；具体操作仍执行其路径限制与当时的权限检查。底层文件模式 `mode` 不是当前身份的权限。

---

#### tree()

获取目录的后代节点；URI 指向文件时，将该文件作为单节点树返回。
响应仍是扁平节点数组。文件的 `rel_path` 为文件名（如 `readme.md`），
`level_limit` 不产生额外后代节点。设置 `directories_only=true` 时排除文件，返回空数组。
文件分页、tags、元数据和错误行为与上面的 `ls` 一致。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | 文件或目录的 Viking URI |
| output | str | 否 | HTTP：`agent`；SDK：`original` | 输出格式：`agent` 或 `original` |
| abs_limit | int | 否 | HTTP：256；SDK：128 | 返回的摘要最大长度 |
| include_abstract | bool | 否 | 未设置 | 是否返回目录 L0 摘要和文件摘要。未设置时沿用旧 `output` 语义（`agent` 返回，`original` 不返回） |
| include_overview | bool | 否 | 未设置 | 是否返回目录 L1 概览。未设置时不返回 |
| overview_limit | int | 否 | 4000 | 返回的概览最大长度 |
| show_all_hidden | bool | 否 | False | 像 `-a` 一样包含隐藏文件 |
| directories_only | bool | 否 | False | 仅返回目录节点 |
| node_limit | int | 否 | 1000 | 最大返回节点数 |
| offset | int | 否 | 0 | 跳过的可见节点数 |
| limit | int | 否 | None | `node_limit` 的别名 |
| level_limit | int | 否 | 3 | 最大目录遍历深度 |
| extra_fields | list[str] | 否 | None | 额外返回的字段：`locked`、`id`、`count` |
| include_tags | bool | 否 | False | 不按标签过滤时，也返回 tags |
| tags | string[] | 否 | 未设置 | 仅保留同时匹配全部 `k=v` 检索标签的节点 |

目录过滤和 `tags` 均在 `offset`、`limit` 前应用。摘要和概览不占用 `node_limit`。与 `ls` 一样，文件摘要读取向量库 L2 记录，缺失时为空；概览仍仅适用于目录。显式传入 `include_abstract=true|false` 会覆盖 `output` 隐含的旧行为。带 tags 过滤的响应会返回 `tags`；未过滤时需传 `include_tags=true` 才返回它们。

**Python SDK (HTTP)**

```python
page = client.tree_page(
    uri="viking://resources/",
    offset=100,
    limit=100,
    tags=["team=search", "env=prod"],
    include_abstract=True,
    include_overview=True,
    directories_only=True,
)
for entry in page["result"]:
    type_str = "dir" if entry['isDir'] else "file"
    print(f"{entry['rel_path']} - {type_str}")
print("是否还有更多节点：", page["has_more"])
```

**TypeScript SDK**

```typescript
const page = await client.treePage("viking://resources/docs/", {
  nodeLimit: 100,
  tags: ["team=search", "env=prod"],
  includeAbstract: true,
  includeOverview: true,
});
console.log(page.result);
console.log("是否还有更多节点：", page.hasMore);
```

**Go SDK**

```go
page, err := client.TreePage(ctx, "viking://resources/", &openviking.TreeOptions{
    Tags:            []string{"team=search", "env=prod"},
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
fmt.Println("是否还有更多节点：", page.HasMore)
```

仅需要节点数组时可继续使用兼容接口：Python/TypeScript 使用 `tree`、Go 使用 `Tree`。需要判断结果是否因 `limit` 或 `node_limit` 被截断时，分别使用 `tree_page`、`treePage`、`TreePage`。

**HTTP API**

```
GET /api/v1/fs/tree?uri={uri}&offset={int}&limit={int}
```

```bash
curl -X GET "http://localhost:1933/api/v1/fs/tree?uri=viking://resources/" \
  -H "X-API-Key: your-key"

# 仅返回同时包含 team=search 和 env=prod 的节点
curl -G "http://localhost:1933/api/v1/fs/tree" \
  -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/" \
  --data-urlencode "tags=team=search" \
  --data-urlencode "tags=env=prod"
```

**响应（`output=original`、`include_tags=true`）**

```json
{
  "status": "ok",
  "result": [
    {
      "name": "docs",
      "size": 4096,
      "isDir": true,
      "rel_path": "docs/",
      "uri": "viking://resources/docs/",
      "tags": ["team=search"]
    },
    {
      "name": "api.md",
      "size": 1024,
      "isDir": false,
      "rel_path": "docs/api.md",
      "uri": "viking://resources/docs/api.md",
      "tags": ["team=search", "env=prod"]
    }
  ],
  "has_more": true
}
```

---

#### stat()

获取文件或目录的状态信息。对于目录，会返回目录下的项目计数。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | Viking URI（如 `viking://resources/docs/api.md`）或 32 字符十六进制向量记录 `id` |

**Python SDK (HTTP)**

```python
info = client.stat(uri="viking://resources/docs/api.md")
print(f"Size: {info['size']}")
print(f"Is directory: {info['isDir']}")

# 对于目录，会返回项目计数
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

**响应（文件）**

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

**响应（目录）**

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

`isLocked` 字段反映路径当前是否被路径锁持有：路径自身存在有效锁（包括目标路径对应的 exact-path lock），或者任一祖先目录持有 TreeLock。当 LockManager 不可用或查询失败时返回 `false`。这只是状态查询，不会预留锁；查询后仍可能有其他写入者取得锁，写入时仍需处理 `ResourceBusyError`。

`id` 字段（仅文件）是 VikingDB 中向量记录的确定性主键，对 level 2（常规文件）记录按 `md5(f"{account_id}:{uri}")` 计算。该值与向量集合 schema 中的 `id` 字段一致，可用于直接交叉引用向量记录而无需额外查询。目录不返回此字段，因为一个目录在多个语义层（L0 abstract、L1 overview）下可能对应多条向量记录，id 不唯一。由于索引是异步生成的，新返回的 ID 可能暂时无法解析；对应向量记录被删除后，按 ID 查询也会失败。这两种情况下，`stat(id)` 都会返回 `NOT_FOUND`，并在原因中提示数据可能尚未索引或已经删除。

`count` 字段（仅目录）统计目录 URI 子树下当前调用方可见的 `level=2` 向量记录数。它受异步索引进度和孤儿记录清理影响，不是物理文件系统条目数；`ls`、`tree` 和 `glob` 通过 `extra_fields=count` 按需返回该字段。

**破坏性变更：** `count` 以前包含所有已索引的向量层级；现在只统计当前调用方可见的 `level=2` 记录。

在大小写不敏感的 `localfs` 上，`stat` 也可能通过大小写别名返回真实文件或目录的元数据。例如 `viking://resources/docs/REPORT.md` 可能命中真实的 `viking://resources/docs/report.md`；大小写敏感系统上，别名目标不存在时返回 `NOT_FOUND`。

---

#### attrs()

获取文件或目录的逻辑扩展属性。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | Viking URI |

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

**响应（Resource）**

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

**响应（Memory）**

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

`attrs.memory` 来自 `MEMORY_FIELDS` 元信息，已去掉正文内容。`attrs.tags` 是 `attrs set-tags` 和搜索过滤使用的显式检索标签。

批量请求接受 1～50 个 URI，会对规范化后的 URI 去重，并按输入顺序返回 `items` 和 `failed`；单项失败不会让整个 HTTP 请求失败。

---

#### mkdir()

创建目录。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | 新目录的 Viking URI |
| description | str | 否 | `null` | 目录初始说明。未传入时使用目录名作为默认 L0；传入后使用该说明。两种情况都会写入 `.abstract.md` 并进入 L0 向量化队列。 |
| as_item | bool | 否 | False | 将新目录声明为 [Item](retrieval.md)，或重试已有声明。仅商业版 VikingDB 支持 |
| item_attrs | object | 否 | 省略 | Item 根的字符串键值对。要求 `as_item=true` |

传入 `as_item=true` 时，HTTP 返回 `item_uuid` 和 `item_attrs`。Python SDK 的 `mkdir()` 返回 `None`。

**Python SDK (HTTP)**

```python
client.mkdir(uri="viking://resources/new-project/")
client.mkdir(uri="viking://resources/new-project/", description="接口文档目录")
```

**TypeScript SDK**

```typescript
await client.mkdir("viking://resources/docs/guides/", "Project guides");
```

**Go SDK**

```go
if err := client.Mkdir(ctx, "viking://resources/new-project/", "接口文档目录"); err != nil {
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
    "description": "接口文档目录"
  }'
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/new-project/"
  }
}
```

在大小写不敏感的 `localfs` 上，创建仅大小写不同的目录可能命中已有目录。例如已存在 `viking://resources/docs/` 时，`ov mkdir viking://resources/DOCS/` 可能作用到同一个底层目录；大小写敏感系统上二者是不同路径。

---

#### rm()

删除文件或目录。递归删除按 URI 范围清理向量记录，并向存储后端发起一次递归删除请求，无需在 Python 层遍历文件子树。

`rm` 是幂等操作：删除一个合法但不存在的 URI 仍会成功。
URI 格式非法、scheme 不支持，或使用 `temp`、`queue` 等内部作用域时返回 `INVALID_URI`。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | 要删除的 Viking URI |
| wait | bool | 否 | False | 确认本次删除任务完成 |
| timeout | float | 否 | None | 已废弃：仅为兼容旧请求保留，传入值会被忽略；HTTP 超时使用客户端配置 |
| recursive | bool | 否 | False | 递归删除目录 |

**Python SDK (HTTP)**

```python
# 删除单个文件
client.rm(uri="viking://resources/docs/old.md")

# 递归删除目录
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
# 删除单个文件
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/docs/old.md" \
  -H "X-API-Key: your-key"

# 递归删除目录
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/old-project/&recursive=true" \
  -H "X-API-Key: your-key"
```

**响应（单个文件）**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/old.md"
  }
}
```

**响应（递归删除）**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/old-project/",
    "estimated_deleted_count": 42
  }
}
```

`estimated_deleted_count` 表示已提交删除的向量记录数量。一个文件或目录可以对应多条记录，未索引内容不计入数量；该数量不保证向量索引立即可见。CLI 会在输出中显示此数量。

删除资源后，已有记忆会保留原有内容和 `resource_refs`，HTTP 响应不再包含 `memory_cleanup`。

在大小写不敏感的 `localfs` 上，大小写别名可能影响删除目标。例如真实文件是 `viking://resources/bob-private/private.md`，执行 `ov rm viking://resources/BOB-PRIVATE/private.md` 可能删除同一个文件；大小写敏感系统上，别名目标不存在时该幂等删除仍会成功，但不会删除真实文件。

---

#### cp()

把文件或目录复制到新的 Viking URI，源内容保持不变。源 URI 下已有的向量记录会同步复制并改写为目标 URI，因此无需重新解析复制内容，也无需重新执行文件级 VLM 或 embedding。

目标父目录必须已经存在。目标文件存在时直接覆盖；目标目录存在时递归合并，保留目标独有文件。`to_uri` 就是实际目标位置，不额外追加源目录名；文件与目录类型冲突时拒绝。复制目录时必须设置 `recursive=true`（CLI 中使用 `-r`）。源、目标不能相同或互为祖先与后代。覆盖时保留目标原有访问权限；新目标继承目标父级权限。

文件使用源、目标双 Exact Lock，目录使用双 Tree Lock，不锁父目录整树。复制失败可能保留部分目标；向量复制失败时尝试清理目标向量和目标数据。旧目标不备份，合并后发生向量失败可能删除整个目标目录，包括其原有内容；该操作不是原子事务。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| from_uri | str | 是 | - | 源 Viking URI |
| to_uri | str | 是 | - | 目标 Viking URI，必须包含新的文件名或目录名 |
| recursive | bool | 否 | False | 源为目录时必须设为 `true` |

**HTTP API**

```
POST /api/v1/fs/cp
```

```bash
# 复制单个文件
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "from_uri": "viking://resources/docs/guide.md",
    "to_uri": "viking://resources/archive/guide-copy.md",
    "recursive": false
  }'

# 递归复制目录
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "from_uri": "viking://resources/docs",
    "to_uri": "viking://resources/docs-backup",
    "recursive": true
  }'
```

**响应**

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

`semantic_status: "queued"` 表示复制已经提交，目标父目录的 overview 和 abstract 将根据目标目录中已有的摘要异步重建，接口不会等待刷新完成。若语义刷新入队失败，响应可能包含 `semantic_status: "failed"` 和 `semantic_error`；已经完成的文件和向量复制不会因此回滚。

常见错误包括：源或目标父目录不存在时返回 `NOT_FOUND`；路径锁繁忙时返回 `CONFLICT`；复制或删除目录但未设置 `recursive=true`、对文件执行目录操作、源和目标关系非法或类型冲突时返回 `INVALID_ARGUMENT`（HTTP 400）。

在大小写不敏感的 `localfs` 上，`from_uri` 和 `to_uri` 都可能受大小写别名影响。例如 `ov cp viking://resources/BOB-PRIVATE/private.md viking://resources/archive/copy.md` 可能从真实的 `bob-private/private.md` 复制；`to_uri` 仅大小写不同也可能覆盖已有目标。大小写敏感系统上，大小写不同的源不存在时返回 `NOT_FOUND`，大小写不同的目标按独立路径处理。

---

#### mv()

移动文件或目录。目标文件存在时覆盖，目标目录存在时递归合并并保留目标独有内容；`to_uri` 为实际目标位置，不追加源目录名。文件与目录类型冲突、源目标相同或互相包含时拒绝。

文件使用双 Exact Lock，目录使用源、目标双 Tree Lock，不锁父目录整树。执行顺序为复制目标、迁移向量、删除源。复制失败不统一清理部分目标；向量迁移或 ACL 更新失败时尝试恢复源向量并删除目标；最后删除源失败时保留目标与残余源，不重建源。旧目标不备份，合并目标可能在回滚清理中被整体删除，因此不保证失败后恢复原状。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| from_uri | str | 是 | - | 源 Viking URI |
| to_uri | str | 是 | - | 目标 Viking URI |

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

**响应**

```json
{
  "status": "ok",
  "result": {
    "from": "viking://resources/old-name/",
    "to": "viking://resources/new-name/"
  }
}
```

在大小写不敏感的 `localfs` 上，`from_uri` 和 `to_uri` 都可能受大小写别名影响。例如 `ov mv viking://resources/BOB-PRIVATE/private.md viking://resources/archive/private.md` 可能移动真实的 `bob-private/private.md`；`to_uri` 仅大小写不同也可能覆盖或合并已有目标。大小写敏感系统上，大小写不同的源不存在时返回 `NOT_FOUND`，大小写不同的目标按独立路径处理。

<a id="grep"></a><a id="glob"></a>

<a id="export_ovpack"></a><a id="import_ovpack"></a><a id="backup_ovpack"></a><a id="restore_ovpack"></a>

---

## WebDAV

WebDAV 为 `resources` 命名空间提供文件协议访问。

### 支持范围

OpenViking Server 也提供了一个面向资源文件的精简 WebDAV 适配层：

```text
/webdav/resources
```

当前支持以下范围：

- 仅开放 `resources` 命名空间，不暴露 memories、skills、sessions 等其他空间。
- 以文本写入为主，当前 `PUT` 只接受 UTF-8 文本内容。
- 只实现一小部分 WebDAV 方法：`OPTIONS`、`PROPFIND`、`GET`、`HEAD`、`PUT`、`DELETE`、`MKCOL`、`MOVE`。
- 语义侧边文件和系统内部文件保持内部可见。`.abstract.md`、`.overview.md`、`.path.ovlock` 和多写 metadata 不会出现在 WebDAV 列表中，也不能被直接访问。

行为说明：

- 通过 WebDAV 新建文件时，会对该文件路径触发 OpenViking 的语义生成。
- 通过 WebDAV 覆盖已有文件时，会像 `write()` 一样刷新相关语义和向量。
- `PUT` 不会自动创建父目录。缺失的目录需要先用 `MKCOL` 创建。
- 用户自己创建的点目录或点文件仍然可见，只有上面列出的保留内部文件名会被隐藏。
- 启用多写时，WebDAV 读取只访问 primary，backup 在后台异步复制。

| 方法 | 路径 | 说明 |
|------|------|------|
| `OPTIONS` | `/webdav/resources`、`/webdav/resources/{resource_path}` | 返回支持的方法和 DAV 版本 |
| `PROPFIND` | `/webdav/resources`、`/webdav/resources/{resource_path}` | 返回目标及一级子项属性 |
| `GET` / `HEAD` | `/webdav/resources`、`/webdav/resources/{resource_path}` | 读取文件内容或响应头 |
| `PUT` | `/webdav/resources`、`/webdav/resources/{resource_path}` | 创建或覆盖 UTF-8 文本文件 |
| `DELETE` | `/webdav/resources`、`/webdav/resources/{resource_path}` | 删除文件或递归删除目录 |
| `MKCOL` | `/webdav/resources`、`/webdav/resources/{resource_path}` | 创建目录 |
| `MOVE` | `/webdav/resources`、`/webdav/resources/{resource_path}` | 移动或重命名文件/目录 |

除 `OPTIONS` 外，WebDAV 请求使用与其他 OpenViking API 相同的认证头。路径必须位于 `resources` 下，不能通过 `..`、反斜杠或其他形式逃逸命名空间。

| 请求头 | 使用方法 | 必填 | 说明 |
|--------|----------|------|------|
| `X-API-Key` | 除 `OPTIONS` 外 | 取决于鉴权模式 | OpenViking API Key；trusted 模式还可能需要身份头 |
| `Depth` | `PROPFIND` | 否 | `0` 仅返回目标；其他值按一级深度处理 |
| `Destination` | `MOVE` | 是 | `/webdav/resources` 下的目标路径 |
| `Overwrite` | `MOVE` | 否 | 默认 `T`；设为 `F` 时不覆盖已有目标 |

#### 查询目录

`Depth` 仅支持 `0` 和一级深度；其他值按一级处理。成功时返回 `207 Multi-Status` 和 DAV XML。

**HTTP API**

```bash
curl -X PROPFIND http://localhost:1933/webdav/resources/docs \
  -H "X-API-Key: your-key" \
  -H "Depth: 1"
```

**响应示例**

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

#### 读取与写入文件

`PUT` 不会创建父目录。创建文件返回 `201`，覆盖文件返回 `204`；非 UTF-8 内容返回 `415`。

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

#### 创建、移动和删除

`MOVE` 必须提供 `Destination` 头，且目标仍位于 `/webdav/resources` 下。目标父目录必须已经存在。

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

**状态码**

| 操作 | 成功状态 | 常见失败 |
|------|----------|----------|
| `GET` / `HEAD` | `200` | `404` 不存在；`405` 目标是目录 |
| `PUT` | `201` 新建；`204` 覆盖 | `409` 父目录不存在；`415` 不是 UTF-8 |
| `MKCOL` | `201` | `405` 已存在；`409` 父目录不存在 |
| `MOVE` | `201` 新目标；`204` 覆盖 | `400` 缺少目标；`409` 目标父目录不存在；`412` 禁止覆盖 |
| `DELETE` | `204` | `404` 不存在；`405` 尝试删除根目录 |

WebDAV 是协议入口，不对应 OpenViking SDK 或 `ov` CLI 方法，因此本页只展示 HTTP Tab。需要 SDK/CLI 文件操作时使用[文件系统](./filesystem.md)。

---

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [CLI 命令参考](../cli/ov.md)
