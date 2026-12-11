---
description: 浏览、查看、打标、创建、复制、移动、删除 viking:// 虚拟文件系统条目以及通过 WebDAV 访问资源的 HTTP 与 SDK 接口参考。
---

# 文件系统与 WebDAV API

提供 `viking://` 虚拟文件系统的类 Unix 操作及面向 `viking://resources` 的精简 WebDAV 适配层。读取或写入文件正文见[资源与内容 API](content.md)。

## 接口总览

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/v1/fs/ls?uri={uri}` | 列出目录直接子项或返回单个文件条目 |
| `GET` | `/api/v1/fs/tree?uri={uri}` | 以扁平数组返回目录后代节点 |
| `GET` | `/api/v1/fs/stat?uri={uri}` | 获取元数据、锁状态、`access` 及文件 `id` / 目录 `count` |
| `GET` | `/api/v1/fs/attrs?uri={uri}` | 获取逻辑扩展属性（`tags`、`memory`） |
| `POST` | `/api/v1/fs/attrs/set_tags` | 设置显式 `k=v` 检索标签（兼容别名） |
| `POST` | `/api/v1/fs/mkdir` | 创建目录（可选初始 L0 说明或 Item 声明） |
| `DELETE` | `/api/v1/fs?uri={uri}` | 删除文件或递归删除目录（幂等） |
| `POST` | `/api/v1/fs/cp` | 复制文件或目录并复用改写已有向量 |
| `POST` | `/api/v1/fs/mv` | 移动或重命名文件或目录 |

**命名空间、权限与平台规则：**
- **有效权限 `access`**：`ls`、`tree` 和 `stat` 在 `original` 与 `agent` 输出中均返回 `access`（`denied`、`container`、`read`、`write`、`manage`），`simple=true` 不返回。在共享 `viking://resources` 中，无权读取的直接子项以 `{"name", "isDir", "uri", "access": "denied"}` 占位返回，直接 `stat`/`read` 返回 `403`；`container` 仅允许展开目录以到达获授权后代。底层 `mode` 不代表调用方权限。
- **`viking://system`**：对所有角色可读，对账号角色（含 `ADMIN`）只读，由服务端 `ROOT` 管理。管理员可在 `viking://system/memory/memory_templates/custom/` 或通过[管理与 ACL API](admin.md) 发布自定义记忆模板。
- **大小写不敏感 `localfs`**：仅大小写不同的路径别名可能在 `ls`、`tree`、`stat`、`mkdir`、`rm`、`cp`、`mv` 中命中同一底层条目。

## 浏览目录（`ls` 与 `tree`）

- **`GET /api/v1/fs/ls?uri={uri}`** 返回目录的直接子项（不含自身），或将单文件作为一条记录返回（`has_more=false`、摘要/概览为空、无 `count`）。需要读取 `has_more` 请使用 `ls_page` / `listPage` / `ListPage`。
- **`GET /api/v1/fs/tree?uri={uri}`** 以扁平数组返回后代节点并附带 `rel_path`（单文件返回一条，`directories_only=true` 为空）。除 `simple`、`recursive`、`sort_by`、`sort_order` 外共用下表参数（SDK 中 `abs_limit` 默认 `128`），另增 `directories_only`（默认 `false`）和 `level_limit`（默认 `3`）。

| Query 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `uri` | string | 是 | — | 文件或目录的 `viking://` URI |
| `simple` / `recursive` | bool | 否 | `false` | 仅 `ls`：仅返回 URI 字符串 / 递归列出子目录（附带 `rel_path`） |
| `output` | string | 否 | HTTP：`agent`；SDK：`original` | 输出格式（`agent` 或 `original`） |
| `include_abstract` / `abs_limit` | bool / int | 否 | 未设置 / `256` | 返回目录 `.abstract.md` 与文件 L2 摘要（未设置时 `agent`=`true`、`original`=`false`） |
| `include_overview` / `overview_limit` | bool / int | 否 | 未设置 / `4000` | 返回目录 L1 `.overview.md`（文件恒为空） |
| `show_all_hidden` | bool | 否 | `false` | 包含以 `.` 开头的隐藏文件（存储内部文件仍隐藏） |
| `node_limit` / `limit` / `offset` | int | 否 | `1000` / `null` / `0` | 每页条数（`limit` 覆盖 `node_limit`）与跳过条目数 |
| `sort_by` / `sort_order` | string | 否 | `null` / `asc` | 仅 `ls`：分别按 `name` 或 `mtime` 排序目录组与文件组（`asc`/`desc`），目录优先 |
| `directories_only` / `level_limit` | bool / int | 否 | `false` / `3` | 仅 `tree`：只返回目录节点 / 最大目录遍历深度 |
| `extra_fields` | string[] | 否 | `null` | 按需附加 `locked`、`id`、`count` |
| `tags` / `include_tags` | string[] / bool | 否 | `null` / `false` | 分页前按重复 `k=v` 标签 AND 过滤 / 不过滤时也返回 `tags` |

**HTTP API**
```bash
curl -G "http://localhost:1933/api/v1/fs/ls" \
  --data-urlencode "uri=viking://resources/" --data-urlencode "output=original" --data-urlencode "limit=100" --data-urlencode "include_tags=true" -H "X-API-Key: your-key"

curl -G "http://localhost:1933/api/v1/fs/tree" \
  --data-urlencode "uri=viking://resources/" --data-urlencode "level_limit=3" --data-urlencode "directories_only=true" -H "X-API-Key: your-key"
```

**Python SDK (HTTP)**
```python
page = client.ls_page(uri="viking://resources/", limit=100, sort_by="mtime", sort_order="desc", include_abstract=True)
tree = client.tree_page(uri="viking://resources/", limit=100, directories_only=True, include_abstract=True)
```

**TypeScript SDK**
```typescript
const page = await client.listPage("viking://resources/docs/", { includeAbstract: true, includeOverview: true });
const tree = await client.treePage("viking://resources/docs/", { nodeLimit: 100, includeAbstract: true });
```

**Go SDK**
```go
page, err := client.ListPage(ctx, "viking://resources/", &openviking.ListOptions{IncludeAbstract: openviking.Bool(true)})
tree, err := client.TreePage(ctx, "viking://resources/", &openviking.TreeOptions{DirectoriesOnly: true})
```

**响应（`ls` 且 `output=original`；`tree` 额外包含 `rel_path`）**：
```json
{
  "status": "ok",
  "result": [{"name": "docs", "size": 4096, "mode": 16877, "modTime": "2024-01-01T00:00:00Z", "isDir": true, "uri": "viking://resources/docs/", "access": "read", "tags": ["team=search"]}],
  "has_more": true
}
```

## 查看状态与标签（`stat`、`attrs`、`set_tags`）

- **`GET /api/v1/fs/stat?uri={uri}`** 接受 `viking://` URI 或 32 位十六进制向量记录 `id`。
  - `isLocked`：提示性锁状态（自身持 Exact 锁或任一祖先持 TreeLock；写入仍须处理 `ResourceBusyError`）。
  - `id`（仅文件）：确定性 L2 向量主键 `md5(f"{account_id}:{uri}")`（未索引或已删除时 `stat(id)` 返回 `NOT_FOUND`）。
  - `count`（仅目录）：子树下调用方可见的 `level=2` 向量记录数（破坏性变更：不再统计全部层级；受异步索引影响，非物理条目数）。
- **`GET /api/v1/fs/attrs?uri={uri}`** 返回 `attrs.tags`（显式检索标签），以及记忆条目的 `attrs.memory`（不含正文的 `MEMORY_FIELDS`）。
- **`POST /api/v1/fs/attrs/set_tags`** 是 `POST /api/v1/content/set_tags` 的兼容别名（请求体：`uri`、`tags`、`mode`：`replace`|`append`|`remove`、`recursive`、`telemetry`）。批量打标（1–50 个 URI）见[资源与内容 API](content.md)。

**HTTP API**
```bash
curl -G "http://localhost:1933/api/v1/fs/stat" --data-urlencode "uri=viking://resources/docs/api.md" -H "X-API-Key: your-key"
curl -G "http://localhost:1933/api/v1/fs/attrs" --data-urlencode "uri=viking://resources/docs/api.md" -H "X-API-Key: your-key"
curl -X POST http://localhost:1933/api/v1/fs/attrs/set_tags \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/docs","tags":["team=search"],"mode":"append","recursive":true}'
```

**Python SDK (HTTP)**
```python
info = client.stat(uri="viking://resources/docs/api.md")
attrs = client.attrs(uri="viking://resources/docs/api.md")
```

**TypeScript SDK**
```typescript
const info = await client.stat("viking://resources/docs/api.md");
const attrs = await client.attrs("viking://resources/docs/api.md");
```

**Go SDK**
```go
info, err := client.Stat(ctx, "viking://resources/docs/api.md")
attrs, err := client.Attrs(ctx, "viking://resources/docs/api.md")
```

**响应（`stat` 文件；目录不含 `id` 并包含 `count`）**：
```json
{
  "status": "ok",
  "result": {"name": "api.md", "size": 1024, "mode": 33188, "modTime": "2024-01-01T00:00:00Z", "isDir": false, "isLocked": false, "access": "write", "id": "a1b2c3d4e5f678901234567890abcdef", "uri": "viking://resources/docs/api.md"}
}
```

## 变更操作（`mkdir`、`rm`、`cp`、`mv`）

### 创建目录（`mkdir`）

`POST /api/v1/fs/mkdir` 创建目录，写入 `.abstract.md`（省略 `description` 时以目录名作为默认 L0）并入队 L0 向量化。请求字段：`uri`（必填）、`description`（可选）、`acl`（可选）、`as_item`（bool，默认 `false`——商业版 VikingDB 上声明为 [Item](retrieval.md#item-search-preview)，响应附带 `item_uuid` 与 `item_attrs`）、`item_attrs`（可选字符串键值对，需 `as_item=true`）。

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/fs/mkdir \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/new-project/","description":"接口文档目录"}'
```

**Python SDK (HTTP)**
```python
client.mkdir(uri="viking://resources/new-project/", description="接口文档目录")
```

**TypeScript SDK**
```typescript
await client.mkdir("viking://resources/docs/guides/", "Project guides");
```

**Go SDK**
```go
err := client.Mkdir(ctx, "viking://resources/new-project/", "接口文档目录")
```

返回 `{"status":"ok","result":{"uri":"viking://resources/new-project/"}}`。

### 删除（`rm`）

`DELETE /api/v1/fs?uri={uri}` 幂等删除文件或目录（合法但不存在的 URI 仍成功；非法 URI 或 `temp`/`queue` 内部作用域返回 `INVALID_URI`）。Query 参数：`uri`（必填）、`recursive`（bool，默认 `false`，删目录必填 `true`）、`wait`（bool，默认 `false`）、`timeout`（已废弃并忽略）。递归删除按 URI 范围清理向量并返回 `estimated_deleted_count`；已有记忆保留 `resource_refs`。

**HTTP API**
```bash
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/old-project/&recursive=true" -H "X-API-Key: your-key"
```

**Python SDK (HTTP)**
```python
client.rm(uri="viking://resources/old-project/", recursive=True)
```

**TypeScript SDK**
```typescript
await client.remove("viking://resources/docs/old.md");
```

**Go SDK**
```go
err := client.Remove(ctx, "viking://resources/old-project/", &openviking.RemoveOptions{Recursive: true})
```

返回 `{"status":"ok","result":{"uri":"viking://resources/old-project/","estimated_deleted_count":42}}`（单文件不含 `estimated_deleted_count`）。

### 复制（`cp`）与移动（`mv`）

- **`POST /api/v1/fs/cp`**（`from_uri`、`to_uri`、`recursive` 默认 `false`）：复制数据并直接改写复用源向量（不重解析/重嵌入），异步刷新目标父目录摘要（`semantic_status`：`"queued"` 或 `"failed"`）。返回 `operation_id`、`files_created`、`vectors`、`semantic_root_uri`、`semantic_status`。
- **`POST /api/v1/fs/mv`**（`from_uri`、`to_uri`）：复制目标、迁移向量、删除源路径，返回 `{"from", "to"}`。
- **共同语义**：`to_uri` 为精确目标路径（父目录须已存在，不追加源目录名）。已有文件覆盖，已有目录递归合并并保留目标独有条目。类型冲突或源/目标重叠返回 `400 INVALID_ARGUMENT`，锁繁忙返回 `409 CONFLICT`。文件加双 Exact 锁、目录加双 Tree 锁。两者均非原子事务——旧目标不备份，合并后失败回滚可能删除整个目标目录。

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/docs","to_uri":"viking://resources/docs-backup","recursive":true}'

curl -X POST http://localhost:1933/api/v1/fs/mv \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/old-name/","to_uri":"viking://resources/new-name/"}'
```

**Python SDK (HTTP)**
```python
client.mv(from_uri="viking://resources/old-name/", to_uri="viking://resources/new-name/")
```

**TypeScript SDK**
```typescript
await client.move("viking://resources/docs/old.md", "viking://resources/docs/new.md");
```

**Go SDK**
```go
err := client.Move(ctx, "viking://resources/old-name/", "viking://resources/new-name/")
```

## WebDAV

仅开放 `viking://resources` 的精简 WebDAV 适配层（不含 memories、skills、sessions）。除 `OPTIONS` 外沿用标准鉴权头，路径禁止逃逸 `/webdav/resources`。内部文件（`.abstract.md`、`.overview.md`、`.path.ovlock`、多写元数据）隐藏且不可访问；用户自建隐藏文件保持可见。`PUT` 仅接受 UTF-8 文本，要求父目录已存在（先 `MKCOL`），并触发语义与向量更新。

| 方法 | 路径 | 成功状态 | 常见失败 |
|---|---|---|---|
| `OPTIONS` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `200`（DAV 能力） | — |
| `PROPFIND` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `207 Multi-Status` XML（`Depth`：`0`\|`1`） | `404` 不存在 |
| `GET` / `HEAD` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `200` 内容 / 响应头 | `404` 不存在；`405` 目标为目录 |
| `PUT` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `201` 新建；`204` 覆盖 | `409` 父目录缺失；`415` 非 UTF-8 |
| `MKCOL` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `201` 创建 | `405` 已存在；`409` 父目录缺失 |
| `MOVE` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `201` 新建；`204` 覆盖（须传 `Destination`；`Overwrite`：`T`\|`F`） | `400` 目标非法；`409` 父目录缺失；`412` 禁止覆盖 |
| `DELETE` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `204` 删除（目录递归） | `404` 不存在；`405` 不可删根目录 |

**HTTP API**
```bash
curl -X PROPFIND http://localhost:1933/webdav/resources/docs -H "X-API-Key: your-key" -H "Depth: 1"
curl -X MKCOL http://localhost:1933/webdav/resources/archive -H "X-API-Key: your-key"
curl -X PUT http://localhost:1933/webdav/resources/docs/readme.md -H "X-API-Key: your-key" -H "Content-Type: text/plain; charset=utf-8" --data-binary @README.md
curl -X MOVE http://localhost:1933/webdav/resources/docs/readme.md -H "X-API-Key: your-key" -H "Destination: /webdav/resources/archive/readme.md"
curl -X DELETE http://localhost:1933/webdav/resources/archive -H "X-API-Key: your-key"
```

## 相关文档

- [资源与内容 API](content.md) · [检索 API](retrieval.md) · [HTTP API 与 SDK 约定](overview.md) · [CLI 命令参考](../cli/ov.md)
