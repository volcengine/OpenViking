---
description: 浏览、查看、打标、创建、复制、移动、删除 viking:// 虚拟文件系统条目以及通过 WebDAV 访问资源的 HTTP 与 SDK 接口参考。
---

# 文件系统与 WebDAV API

提供 `viking://` 虚拟文件系统的类 Unix 操作及面向 `viking://resources` 的精简 WebDAV 适配层。读取或写入文件正文见[资源与内容 API](content.md)。

- **有效权限 `access`**：`ls`、`tree` 和 `stat` 在 `original` 与 `agent` 输出中均返回 `access`（`denied`、`container`、`read`、`write`、`manage`），`simple=true` 不返回。在共享 `viking://resources` 中，无权读取的直接子项以 `{"name", "isDir", "uri", "access": "denied"}` 占位返回，直接 `stat`/`read` 返回 `403`；`container` 仅允许展开目录以到达获授权后代。底层 `mode` 不代表调用方权限。
- **命名空间规则**：`viking://system` 对所有角色可读，对账号角色（含 `ADMIN`）只读，由服务端 `ROOT` 管理（管理员可在 `viking://system/memory/memory_templates/custom/` 或通过[管理 API](admin.md) 发布自定义记忆模板）。托管 MCP 工具目录（`viking://agent/tools` 与个人目录下 `tools`）及通用 Skill 路径禁止直接执行文件系统变更。在大小写不敏感的 `localfs` 上，仅大小写不同的路径别名可能命中同一底层条目。
- **接口约定**：JSON 响应遵循[HTTP API 与 SDK 约定](overview.md)中的标准响应格式。

## 目录浏览

### 列出目录或条目

`GET /api/v1/fs/ls?uri={uri}` · 权限：`USER / ADMIN / ROOT`（需 `uri` 的 `read` 权限）

列出目录的直接子项（不含目录自身），或在 `uri` 为文件时将该文件作为单条记录返回（`has_more=false`、摘要/概览为空、无 `count`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | `string` | 是 | — | 文件或目录的 `viking://` URI |
| `simple` | Query | `boolean` | 否 | `false` | 仅返回 URI/相对路径字符串列表（省略 `access` 与元数据） |
| `recursive` | Query | `boolean` | 否 | `false` | 递归列出子目录（附带 `rel_path`） |
| `output` | Query | `string` | 否 | HTTP：`"agent"`；SDK：`"original"` | 输出格式：`agent` 或 `original`（`agent` 默认包含 `abstract`） |
| `abs_limit` | Query | `integer` | 否 | `256` | 返回摘要的最大长度 |
| `overview_limit` | Query | `integer` | 否 | `4000` | 返回概览的最大长度（`>= 1`） |
| `show_all_hidden` | Query | `boolean` | 否 | `false` | 包含以 `.` 开头的隐藏文件（存储内部文件仍隐藏） |
| `node_limit` | Query | `integer` | 否 | `1000` | 每页最大返回条数 |
| `limit` | Query | `integer` | 否 | `null` | `node_limit` 别名（`>= 1`，传入时覆盖 `node_limit`） |
| `offset` | Query | `integer` | 否 | `0` | 跳过的可见条目数（`>= 0`） |
| `sort_by` | Query | `string` | 否 | `null` | 分页前分别按 `name` 或 `mtime` 排序目录组与文件组（目录优先） |
| `sort_order` | Query | `string` | 否 | `"asc"` | 排序方向：`asc` 或 `desc` |
| `extra_fields` | Query | `string[]` | 否 | `null` | 重复传入以按需附加 `locked`、`id`、`count`、`abstract`、`overview`、`tags`、`metadata` |
| `tags` | Query | `string[]` | 否 | `null` | 分页前按重复 `k=v` 标签 AND 过滤（响应同时包含 `tags`） |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/fs/ls" \
  --data-urlencode "uri=viking://resources/" \
  --data-urlencode "output=original" \
  --data-urlencode "limit=100" \
  --data-urlencode "extra_fields=tags" \
  --data-urlencode "extra_fields=metadata" \
  -H "X-API-Key: your-key"
```

**返回示例**（`output=original`）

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
      "tags": ["team=search"],
      "metadata": {
        "__file_info": {"size": 128, "created_by": "u_alice", "updated_by": "u_alice"}
      }
    }
  ],
  "has_more": true
}
```

**返回字段**：`result[]` 条目包含 `name`、`size`、`mode`、`modTime`、`isDir`、`uri`、`access`，按参数可选附带 `rel_path`（`recursive=true`）、`expires_at`（设置 TTL 时）及 `extra_fields` 请求的 `isLocked`/`id`/`count`/`abstract`/`overview`/`tags`/`metadata`。顶层 `has_more` 表示是否受 `limit`/`node_limit` 截断。常见错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.ls(uri, simple=..., recursive=..., output=..., offset=..., limit=..., extra_fields=...)` / `client.ls_page(uri, offset=..., limit=..., extra_fields=...)` · TypeScript `client.list(uri, options)` / `client.listPage(uri, options)` · Go `client.List(ctx, uri, opts)` / `client.ListPage(ctx, uri, opts)`

### 获取目录树

`GET /api/v1/fs/tree?uri={uri}` · 权限：`USER / ADMIN / ROOT`（需 `uri` 的 `read` 权限）

以扁平数组返回目录后代节点并附带 `rel_path`；`uri` 为文件时返回单条记录（`directories_only=true` 时返回空数组）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | `string` | 是 | — | 文件或目录的 `viking://` URI |
| `directories_only` | Query | `boolean` | 否 | `false` | 仅返回目录节点（分页前过滤） |
| `level_limit` | Query | `integer` | 否 | `3` | 最大目录遍历深度 |
| `output` | Query | `string` | 否 | HTTP：`"agent"`；SDK：`"original"` | 输出格式：`agent` 或 `original`（`agent` 默认包含 `abstract`） |
| `abs_limit` | Query | `integer` | 否 | HTTP：`256`；SDK：`128` | 返回摘要的最大长度 |
| `overview_limit` | Query | `integer` | 否 | `4000` | 返回概览的最大长度（`>= 1`） |
| `show_all_hidden` | Query | `boolean` | 否 | `false` | 包含以 `.` 开头的隐藏文件（存储内部文件仍隐藏） |
| `node_limit` | Query | `integer` | 否 | `1000` | 每页最大返回条数 |
| `limit` | Query | `integer` | 否 | `null` | `node_limit` 别名（`>= 1`，传入时覆盖 `node_limit`） |
| `offset` | Query | `integer` | 否 | `0` | 跳过的可见条目数（`>= 0`） |
| `extra_fields` | Query | `string[]` | 否 | `null` | 重复传入以按需附加 `locked`、`id`、`count`、`abstract`、`overview`、`tags`、`metadata` |
| `tags` | Query | `string[]` | 否 | `null` | 分页前按重复 `k=v` 标签 AND 过滤 |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/fs/tree" \
  --data-urlencode "uri=viking://resources/" \
  --data-urlencode "output=original" \
  --data-urlencode "level_limit=3" \
  --data-urlencode "directories_only=true" \
  -H "X-API-Key: your-key"
```

**返回示例**（`output=original`）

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
      "rel_path": "docs/",
      "uri": "viking://resources/docs/",
      "access": "read"
    }
  ],
  "has_more": false
}
```

**返回字段**：条目结构与[列出目录或条目](#列出目录或条目)一致，另含相对 `uri` 的 `rel_path`（单文件时为文件名）及顶层 `has_more`。常见错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.tree(uri, output=..., level_limit=..., directories_only=...)` / `client.tree_page(uri, offset=..., limit=...)` · TypeScript `client.tree(uri, options)` / `client.treePage(uri, options)` · Go `client.Tree(ctx, uri, opts)` / `client.TreePage(ctx, uri, opts)`

## 状态查看与标签

### 查看元数据状态

`GET /api/v1/fs/stat?uri={uri}` · 权限：`USER / ADMIN / ROOT`（需 `uri` 的 `read` 权限）

获取文件或目录元数据、提示性锁状态、有效权限 `access`，以及文件的向量 `id` 或目录的已索引 `count`；传入 `counts=true` 时目录用 `counts` 替代 `count`，返回 L0/L1/L2 分层数量。支持传入 `viking://` URI 或 32 位小写十六进制向量记录 `id`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | `string` | 是 | — | `viking://` URI 或 32 位十六进制向量记录 `id` |
| `counts` | Query | `bool` | 否 | `false` | 仅目录生效；为 `true` 时返回 `counts`（替代 `count`），包含 `l0`/`l1`/`l2` 向量记录数 |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/fs/stat" \
  --data-urlencode "uri=viking://resources/docs/api.md" \
  -H "X-API-Key: your-key"
```

**返回示例**（文件条目；目录不含 `id` 并包含 `count`，传入 `counts=true` 时用 `counts` 替代 `count`）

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

**目录示例**（`counts=true`）：

```json
{
  "status": "ok",
  "result": {
    "name": "docs",
    "isDir": true,
    "counts": {
      "l0": 2,
      "l1": 2,
      "l2": 4
    },
    "uri": "viking://resources/docs"
  }
}
```

**返回字段**：`isLocked` 为提示性锁状态（自身持 Exact 锁或任一祖先持 TreeLock；写入仍须处理 `ResourceBusyError`）。`id`（仅文件）为确定性 L2 向量主键 `md5(f"{account_id}:{uri}")`，未索引或已删除时按 `id` 查询返回 `404 NOT_FOUND`。`count`（仅目录，未传 `counts=true` 时）为子树下调用方可见的 `level=2` 向量记录数（受异步索引影响，非物理条目数；破坏性变更：不再统计全部层级）。`counts`（仅目录，传入 `counts=true` 时替代 `count`）为同一子树下调用方可见的分层向量记录数：`l0` 为 L0 abstract 记录数，`l1` 为 L1 overview 记录数，`l2` 为 L2 记录数（即原 `count`）；`PathScope` 包含目录自身，因此 `l0`/`l1` 包含该目录自身的记录；`FILE_ONLY` 命名空间或 actor-peer 隐藏视图下不返回。常见错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.stat(uri, counts=True)` · TypeScript `client.stat(uri, { counts: true })` · Go `client.StatWithOptions(ctx, uri, &openviking.StatOptions{Counts: true})`

### 获取扩展属性

`GET /api/v1/fs/attrs?uri={uri}` · 权限：`USER / ADMIN / ROOT`（需 `uri` 的 `read` 权限）

获取文件或目录的逻辑扩展属性，包括显式检索标签 `tags`，以及记忆文件的 `memory` 元数据（不含正文）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | `string` | 是 | — | 文件或目录的 `viking://` URI |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/fs/attrs" \
  --data-urlencode "uri=viking://resources/docs/api.md" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md",
    "context_type": "resource",
    "attrs": {
      "tags": ["team=search", "env=prod"],
      "metadata": {
        "__file_info": {"size": 1024, "created_by": "u_alice", "updated_by": "u_alice"},
        "doc_id": "biz-1"
      }
    }
  }
}
```

**返回字段**：`uri`（规范 URI）、`context_type`（`resource`、`memory`、`skill` 等）、`attrs.tags`（显式 `k=v` 检索标签）、`attrs.metadata`（向量索引结构化元数据，包含内部 `__*` 键与外部键）以及 `attrs.memory`（仅记忆文件：去除正文后的 `MEMORY_FIELDS` 元数据）。常见错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.attrs(uri)` · TypeScript `client.attrs(uri)` · Go `client.Attrs(ctx, uri)`

### 设置检索标签（兼容别名）

`POST /api/v1/fs/attrs/set_tags` · 权限：`USER / ADMIN / ROOT`（需 `uri` 的 `write` 权限）

`POST /api/v1/content/set_tags` 的兼容别名，为单个文件或目录更新显式 `k=v` 检索标签。批量更新 1–50 个 URI 见[资源与内容 API](content.md)。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | `string` | 是 | — | 目标文件或目录的 `viking://` URI |
| `tags` | Body | `string[]` | 否 | `null` | `k=v` 标签（`append` 模式还支持有序有限小数 `k+=number`/`k-=number`；`mode="clear"` 时忽略） |
| `mode` | Body | `string` | 否 | `"replace"` | `replace`、`append` 或 `clear` |
| `recursive` | Body | `boolean` | 否 | `false` | 递归应用到目录下的所有后代条目 |
| `telemetry` | Body | `boolean \| object` | 否 | `false` | 是否在响应中包含操作遥测数据 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/fs/attrs/set_tags \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/docs","tags":["team=search"],"mode":"append","recursive":true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs",
    "updated_uris": ["viking://resources/docs/api.md"],
    "root_uri": "viking://resources/docs",
    "context_type": "resource",
    "tags": ["team=search"],
    "mode": "append",
    "success_count": 1,
    "skipped_count": 0,
    "failed_count": 0,
    "tags_updated": true
  }
}
```

**返回字段**：`updated_uris` 列出已更新的语义记录 URI；目标尚无语义记录时 `tags_updated` 为 `false`；`success_count`/`skipped_count`/`failed_count` 汇总处理结果。常见错误：`400 INVALID_ARGUMENT`（不支持的 `mode`、不支持打标的命名空间或未知字段）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.set_tags(uri, tags=..., mode=..., recursive=..., options=...)` · TypeScript `client.setTags(uri, tags, options)` · Go `client.SetTags(ctx, uri, tags, opts)`

### 更新外部元数据

`PATCH /api/v1/fs/attrs/metadata` · 权限：`USER / ADMIN / ROOT`（需 `uri` 的 `write` 权限；批量模式按 URI 逐个校验）

更新单条 URI 或 1–50 条 URI 的非索引外部元数据。元数据存储于向量索引的 `metadata` JSON 列，不参与嵌入与检索过滤；需要可过滤属性时请使用检索标签。顶层 `__*` 键为内部只读保留字段，传入会被拒绝。单条 URI 直接返回条目结果；批量请求返回 `items` 与逐 URI 的 `failed` 条目，单个目标失败不影响其余目标。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | `string \| string[]` | 是 | — | 目标 `viking://` URI，或 1–50 条 URI 的批量列表 |
| `metadata` | Body | `object` | 否 | `null` | 外部元数据（序列化后最大 32KB；不参与过滤；顶层 `__*` 键为保留字段）。`merge` 模式下值为 `null` 表示删除该键（RFC 7396 JSON Merge Patch） |
| `mode` | Body | `string` | 否 | `"merge"` | `merge`、`replace`（替换全部外部键，保留内部键）或 `clear`（清空全部外部元数据，保留内部键） |
| `recursive` | Body | `boolean` | 否 | `false` | 递归应用到目录下的所有后代条目 |
| `telemetry` | Body | `boolean \| object` | 否 | `false` | 是否在响应中包含操作遥测数据 |

**请求示例**

```bash
curl -X PATCH http://localhost:1933/api/v1/fs/attrs/metadata \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/docs/api.md","metadata":{"doc_id":"biz-1","extra":{"a":1}},"mode":"merge"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md",
    "updated_uris": ["viking://resources/docs/api.md"],
    "root_uri": "viking://resources/docs/api.md",
    "context_type": "resource",
    "metadata": {"doc_id": "biz-1", "extra": {"a": 1}},
    "mode": "merge",
    "success_count": 1,
    "skipped_count": 0,
    "failed_count": 0,
    "metadata_updated": true
  }
}
```

**返回字段**：`updated_uris` 列出已更新的语义记录 URI；目标尚无语义记录时 `metadata_updated` 为 `false`；`success_count`/`skipped_count`/`failed_count` 汇总处理结果。批量请求返回 `{"items": [...], "failed": [{"uri": "...", "error": {"code": "...", "message": "..."}}]}`。常见错误：`400 INVALID_ARGUMENT`（保留键、元数据超过 32KB、不支持的 `mode` 或命名空间、非法 URI）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

## 变更操作

### 创建目录

`POST /api/v1/fs/mkdir` · 权限：`USER / ADMIN / ROOT`（需父目录 `write` 权限）

创建目录并写入 `.abstract.md`（省略 `description` 时以目录名作为默认 L0），随后将 L0 向量化入队。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | `string` | 是 | — | 新目录的 Viking URI |
| `description` | Body | `string` | 否 | `null` | 写入 `.abstract.md` 的初始 L0 说明 |
| `acl` | Body | `object` | 否 | `null` | 可选内联 [ACL 配置](acl.md)（`acl_mode`、`entries`） |
| `as_item` | Body | `boolean` | 否 | `false` | 在商业版 VikingDB 上将目录声明为 [Item](retrieval.md#item-search-preview)（或重试已有声明） |
| `item_attrs` | Body | `object` | 否 | `null` | 存储在 Item 根上的字符串键值对，需搭配 `as_item=true`（拒绝客户端传入 `item_uuid`/`item_uuids`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/fs/mkdir \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/new-project/","description":"接口文档目录"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/new-project/"
  }
}
```

**返回字段**：`uri`（创建的目录规范 URI）。`as_item=true` 时响应额外返回服务端生成的 `item_uuid` 与 `item_attrs`。常见错误：`400 INVALID_ARGUMENT`（托管工具/Skill 路径或客户端传入 `item_uuid`）、`403 PERMISSION_DENIED`、`501 NOT_IMPLEMENTED`（本地索引开启 `as_item=true`）。

**SDK**：Python `client.mkdir(uri, description=..., acl=..., as_item=..., item_attrs=...)` · TypeScript `client.mkdir(uri, description, acl)` · Go `client.Mkdir(ctx, uri, description, acl...)`

### 删除文件或目录

`DELETE /api/v1/fs?uri={uri}` · 权限：`USER / ADMIN / ROOT`（需 `uri` 的 `write` 权限）

幂等删除文件或递归删除目录，合法但不存在的 URI 同样返回成功。递归删除按 URI 范围在单次存储调用中清理向量记录；已有记忆保留 `resource_refs`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | `string` | 是 | — | 要删除的文件或目录 `viking://` URI |
| `recursive` | Query | `boolean` | 否 | `false` | 删除目录时必填 `true` |
| `wait` | Query | `boolean` | 否 | `false` | 是否等待后台删除任务完成 |
| `timeout` | Query | `number` | 否 | `null` | 已废弃：仅为兼容保留并被忽略 |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/old-project/&recursive=true" \
  -H "X-API-Key: your-key"
```

**返回示例**（递归删除目录；单文件不含 `estimated_deleted_count`）

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/old-project/",
    "estimated_deleted_count": 42
  }
}
```

**返回字段**：`uri`（规范 URI）、`estimated_deleted_count`（递归删除时提交清理的向量记录数，未索引文件计为 `0`），触发父目录刷新或后台任务时可选返回 `semantic_root_uri`/`semantic_status`/`queue_status`/`task_id`。常见错误：`400 INVALID_URI` / `INVALID_ARGUMENT`（非法 URI、内部 `temp`/`queue`、托管工具/Skill 路径或删目录未传 `recursive=true`）、`403 PERMISSION_DENIED`。

**SDK**：Python `client.rm(uri, recursive=..., wait=...)` · TypeScript `client.remove(uri, options)` · Go `client.Remove(ctx, uri, opts)`

### 复制文件或目录

`POST /api/v1/fs/cp` · 权限：`USER / ADMIN / ROOT`（需 `from_uri` 的 `read` 与目标路径的 `write` 权限）

将文件或目录复制到精确目标路径 `to_uri`（父目录须已存在，不追加源名称），并直接改写复用源向量而无需重新解析或嵌入。已有文件将被覆盖（保留目标 ACL）；已有目录递归合并，保留目标独有条目与已有目录摘要（新条目继承目标父目录 ACL）。同名覆盖条目的向量记录按目标 URI 覆盖写，目标独有向量保留。文件加双 Exact 锁、目录加双 Tree 锁；操作非原子，向量复制失败不会回滚或清理目标，目标可能保留已复制/已覆盖的文件和部分向量更新。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `from_uri` | Body | `string` | 是 | — | 源 `viking://` URI |
| `to_uri` | Body | `string` | 是 | — | 精确目标 `viking://` URI（不得与 `from_uri` 重叠） |
| `recursive` | Body | `boolean` | 否 | `false` | `from_uri` 为目录时必填 `true` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/docs","to_uri":"viking://resources/docs-backup","recursive":true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "operation_id": "61ec2a80bf5f46a28aa3497fbdcb56dd",
    "operation": "copy",
    "from": "viking://resources/docs",
    "to": "viking://resources/docs-backup",
    "recursive": true,
    "phase": "completed",
    "files_created": 3,
    "vectors": {
      "scanned": 5,
      "written": 5,
      "deleted": 0,
      "restored": 0,
      "batches": 1
    },
    "semantic_root_uri": "viking://resources",
    "semantic_status": "queued"
  }
}
```

**返回字段**：`vectors` 汇报向量改写统计；`semantic_status` 为 `"queued"`（异步刷新目标父目录 L0/L1；合并到已有目录时刷新目标目录本身）或 `"failed"`（附 `semantic_error`，不回滚已完成的复制）。常见错误：`400 INVALID_ARGUMENT`（复制目录未传 `recursive=true`、类型冲突、源/目标重叠或托管工具/Skill 路径）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`（路径锁繁忙）。

**SDK**：Python `—` · TypeScript `—` · Go `—`

### 移动或重命名

`POST /api/v1/fs/mv` · 权限：`USER / ADMIN / ROOT`（需 `from_uri` 与目标路径的 `write` 权限）

通过复制目标数据、迁移向量记录并删除源路径，将文件或目录移动或重命名至精确目标路径 `to_uri`（父目录须已存在，不追加源名称）。已有文件覆盖、已有目录递归合并；文件加双 Exact 锁、目录加双 Tree 锁，操作非原子——合并后失败回滚可能删除目标目录。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `from_uri` | Body | `string` | 是 | — | 源 `viking://` URI |
| `to_uri` | Body | `string` | 是 | — | 精确目标 `viking://` URI（不得与 `from_uri` 重叠） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/fs/mv \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/old-name/","to_uri":"viking://resources/new-name/"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "from": "viking://resources/old-name/",
    "to": "viking://resources/new-name/"
  }
}
```

**返回字段**：`from` 与 `to`（源与目标规范 URI）。常见错误：`400 INVALID_ARGUMENT`（类型冲突、源/目标重叠或托管工具/Skill 路径）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`（路径锁繁忙）。

**SDK**：Python `client.mv(from_uri, to_uri)` · TypeScript `client.move(fromUri, toUri)` · Go `client.Move(ctx, fromURI, toURI)`

## WebDAV（资源命名空间）

面向 `viking://resources` 的精简 WebDAV 适配层（不含 memories、skills、sessions）。除 `OPTIONS` 外沿用标准鉴权头，路径禁止逃逸 `/webdav/resources`（含 `..`、反斜杠或盘符返回 `400`）。派生与内部文件（`.abstract.md`、`.overview.md`、`.path.ovlock`、多写元数据）在 `PROPFIND` 中隐藏且直接访问返回 `404`；用户自建隐藏文件保持可见。`PUT` 仅接受 UTF-8 文本，要求父目录已存在（先 `MKCOL`），并触发语义与向量更新。WebDAV 为协议入口，不提供 SDK 封装。

### 支持方法矩阵

| 方法 | 路径 | 成功状态 | 常见失败 |
|---|---|---|---|
| `OPTIONS` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `204`（`Allow`、`DAV: 1`、`MS-Author-Via: DAV`） | — |
| `PROPFIND` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `207 Multi-Status` XML（`Depth: 0` \| `1`） | `400` 非法路径；`404` 不存在 |
| `GET` / `HEAD` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `200` 文件内容 / 响应头 | `404` 不存在；`405` 目录或根目录 |
| `PUT` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `201` 新建（`Location`）；`204` 覆盖 | `405` 根目录或目录；`409` 父目录缺失；`415` 非 UTF-8 |
| `MKCOL` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `201` 创建 | `405` 根目录或已存在；`409` 父目录缺失 |
| `MOVE` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `201` 新建；`204` 覆盖 | `400` `Destination` 缺失或非法；`404` 源缺失；`405` 根目录；`409` 父目录缺失；`412` `Overwrite: F` |
| `DELETE` | `/webdav/resources`、`/webdav/resources/{resource_path}` | `204` 删除（目录递归） | `404` 不存在；`405` 不可删根目录 |

### 请求与响应头

| Header | 方向 | 适用方法 | 必填 | 说明 |
|---|---|---|---|---|
| `X-API-Key` | 请求 | 除 `OPTIONS` 外全部 | 视鉴权模式 | 标准 OpenViking 鉴权请求头 |
| `Depth` | 请求 | `PROPFIND` | 否 | `0` 仅返回目标本身；`1`（默认）包含直接子项 |
| `Destination` | 请求 | `MOVE` | 是 | `/webdav/resources` 下的目标路径或 URL |
| `Overwrite` | 请求 | `MOVE` | 否 | `T`（默认）覆盖已有目标；`F` 时目标存在返回 `412` |
| `Allow`、`DAV`、`MS-Author-Via` | 响应 | 全部 | — | 能力声明头（`DAV: 1`、`MS-Author-Via: DAV`） |
| `Location` / `Last-Modified` | 响应 | `PUT`（`201`）/ `GET`、`HEAD` | — | 新建资源路径 / RFC 7231 修改时间 |

### WebDAV 示例

**请求示例**

```bash
curl -X PROPFIND http://localhost:1933/webdav/resources/docs \
  -H "X-API-Key: your-key" \
  -H "Depth: 1"

curl -X MKCOL http://localhost:1933/webdav/resources/archive \
  -H "X-API-Key: your-key"

curl -X PUT http://localhost:1933/webdav/resources/docs/readme.md \
  -H "X-API-Key: your-key" \
  -H "Content-Type: text/plain; charset=utf-8" \
  --data-binary @README.md

curl -X MOVE http://localhost:1933/webdav/resources/docs/readme.md \
  -H "X-API-Key: your-key" \
  -H "Destination: /webdav/resources/archive/readme.md"

curl -X DELETE http://localhost:1933/webdav/resources/archive \
  -H "X-API-Key: your-key"
```

**返回示例**（`PROPFIND` `207 Multi-Status`，`Content-Type: application/xml`）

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

## 相关文档

- [资源与内容 API](content.md)
- [检索 API](retrieval.md)
- [ACL API](acl.md)
- [HTTP API 与 SDK 约定](overview.md)
- [CLI 命令参考](../cli/ov.md)
