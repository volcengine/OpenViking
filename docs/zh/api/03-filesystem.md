# 文件系统

OpenViking 为 `viking://` 虚拟文件系统提供类 Unix 操作。所有 JSON 响应均遵循 [SDK、HTTP 与 CLI 约定](01-overview.md)。

<a id="webdav"></a><a id="webdav-phase-1"></a><a id="abstract"></a><a id="overview"></a><a id="read"></a><a id="write"></a><a id="grep"></a><a id="glob"></a><a id="export_ovpack"></a><a id="import_ovpack"></a><a id="backup_ovpack"></a><a id="restore_ovpack"></a>

文件正文读写（`abstract`、`overview`、`read`、`write`）与批量标签见[内容 API](12-content.md)；`grep` 与 `glob` 见[检索](06-retrieval.md)；`.ovpack` 导出/导入/备份/恢复见 [OVPack](14-ovpack.md)；WebDAV 客户端访问见 [WebDAV](20-webdav.md)。

## 端点总览

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| `GET` | `/api/v1/fs/ls?uri={uri}` | `USER / ADMIN / ROOT` | 列出目录子节点，或将单个文件作为一条记录返回 |
| `GET` | `/api/v1/fs/tree?uri={uri}` | `USER / ADMIN / ROOT` | 以扁平节点数组列出目录后代 |
| `GET` | `/api/v1/fs/stat?uri={uri}` | `USER / ADMIN / ROOT` | 获取元数据、锁状态、`access` 以及向量 `id` 或 `count` |
| `GET` | `/api/v1/fs/attrs?uri={uri}` | `USER / ADMIN / ROOT` | 获取逻辑扩展属性（`tags`、记忆元信息） |
| `POST` | `/api/v1/fs/attrs/set_tags` | `USER / ADMIN / ROOT` | 设置显式 `k=v` 检索标签（兼容别名） |
| `POST` | `/api/v1/fs/mkdir` | `USER / ADMIN / ROOT` | 创建目录，支持初始 L0 描述、ACL 或 Item 声明 |
| `DELETE` | `/api/v1/fs?uri={uri}` | `USER / ADMIN / ROOT` | 幂等删除文件或递归删除目录 |
| `POST` | `/api/v1/fs/cp` | `USER / ADMIN / ROOT` | 复制文件或目录并同步复制向量记录 |
| `POST` | `/api/v1/fs/mv` | `USER / ADMIN / ROOT` | 移动或重命名文件或目录并迁移向量记录 |

**文件系统通用规则：**
- **`viking://system` 命名空间**：所有角色均可读取 `viking://system`（内置记忆模板、`viking://system/semantic/templates/builtin/` 目录 L0/L1 模板、`viking://system/compile/example-skills/` 官方示例）。这些资产对账号角色（含 `ADMIN`）只读，由服务端 `ROOT` 管理；账号 `ADMIN` 可在 `viking://system/memory/memory_templates/custom/` 下或通过[管理 API](08-admin.md)发布自定义记忆模板。
- **有效权限字段 `access`**：`ls`、递归 `ls`、`tree` 和 `stat` 在 `original` 与 `agent` 输出中均返回调用方的有效权限（`simple=true` 省略）：`denied`（共享 `viking://resources` 下无权读取的直接子项仅返回名称占位 `{"name", "isDir", "uri", "access": "denied"}`；直接 `stat`/`read` 返回 `403`，递归列举不展开，搜索省略；个人与 peer 私有空间按原规则隐藏）、`container`（仅可展开以访问获授权子项）、`read`、`write`、`manage`。共享资源合并直接/继承 ACL、用户组与管理员隐式权限（ACL 字段缺失不代表 `denied`；存在向量记录不赋予权限；底层 `mode` 不是当前身份权限），具体操作仍校验路径与格式限制。
- **受限路径与 `localfs` 大小写别名**：直接变更（`mkdir`、`rm`、`cp`、`mv`）拒绝托管 MCP 工具目录（`viking://agent/tools`、个人 `tools`）与通用技能路径修改（请使用[技能 API](04-skills.md)）。在大小写不敏感的 `localfs` 上，仅大小写不同的 URI（如 `BOB-PRIVATE` 与 `bob-private`）可能在 `ls`/`tree`/`stat`/`mkdir`/`rm`/`cp`/`mv` 中命中同一底层条目；大小写敏感系统按独立路径处理。

## 浏览

### 列出目录或条目 {#ls}

`GET /api/v1/fs/ls?uri={uri}` · 权限：`USER / ADMIN / ROOT`（对 `uri` 有 `read` 权限）

列出目录的直接子节点（不含自身），或当 `uri` 指向文件时返回单条记录（非递归时不含 `rel_path`，`recursive=true` 时为文件名；`has_more=false`；`abstract`/`overview` 为空；无 `count`；`offset>=1` 或 tags 不匹配返回 `[]`）。优先尝试目录读取，遇到 Not-a-directory 或空结果时回退读取文件元数据（保留 S3 非递归对不存在前缀返回 HTTP `200` 与 `[]`；普通 `offset>0` 空页不探测，GLOBAL/作用域受限视图保留目录校验；显式指定隐藏文件无需 `show_all_hidden=true`，存储内部名称仍隐藏）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Query | `string` | 是 | — | 文件或目录的 Viking URI |
| `simple` | Query | `boolean` | 否 | `false` | 仅返回 URI/相对路径字符串（省略 `access` 与元数据） |
| `recursive` | Query | `boolean` | 否 | `false` | 递归列出所有子目录（附带 `rel_path`） |
| `output` | Query | `string` | 否 | HTTP：`"agent"`；SDK：`"original"` | 输出格式：`"agent"` 或 `"original"` |
| `include_abstract` | Query | `boolean` | 否 | 未设置 | 是否返回目录 `.abstract.md` 和文件 L2 摘要；未设置跟随 `output`（`agent` 返回，`original` 省略） |
| `abs_limit` | Query | `integer` | 否 | `256` | 返回摘要的最大长度 |
| `include_overview` | Query | `boolean` | 否 | 未设置 | 是否返回目录 L1 `.overview.md`（文件为空；未设置省略） |
| `overview_limit` | Query | `integer` | 否 | `4000` | 返回概览的最大长度（`>= 1`） |
| `show_all_hidden` | Query | `boolean` | 否 | `false` | 像 `-a` 一样包含隐藏文件 |
| `node_limit` | Query | `integer` | 否 | `1000` | 每页最大返回节点数 |
| `limit` | Query | `integer` | 否 | `null` | `node_limit` 的别名（`>= 1`，传入时覆盖 `node_limit`） |
| `offset` | Query | `integer` | 否 | `0` | 分页前跳过的可见节点数（`>= 0`） |
| `sort_by` | Query | `string` | 否 | `null` | 分页前分别按 `"name"` 或 `"mtime"` 排序目录组和文件组（目录优先） |
| `sort_order` | Query | `string` | 否 | `"asc"` | 排序方向：`"asc"` 或 `"desc"` |
| `extra_fields` | Query | `string[]` | 否 | `null` | 重复传入以附带额外字段：`"locked"`、`"id"`、`"count"` |
| `tags` | Query | `string[]` | 否 | `null` | 重复传入的 `k=v` 检索标签，分页前按 AND 过滤（响应自动携带 `tags`） |
| `include_tags` | Query | `boolean` | 否 | `false` | 不过滤时也在结果条目中返回 `tags` |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/fs/ls" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/" --data-urlencode "output=original" \
  --data-urlencode "limit=100" --data-urlencode "include_tags=true"
```

**返回示例**（`output=original`、`include_tags=true`）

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

**返回字段**：`result[]` 含 `name`、`size`、`mode`、`modTime`、`isDir`、`uri`、`access`，按需附带 `meta`、`rel_path`（`recursive=true`）、`tags`、`abstract`/`overview`（仅附加到分页选中条目且不占 `node_limit`；文件摘要取自向量库 L2 `abstract`，未索引时为空字符串且不现场生成）、`expires_at` 及 `extra_fields`（`isLocked`、`id`、`count`）。顶层 `has_more` 表示应用可见性、`tags`、`offset` 和 `limit` 后仍有后续节点。文件目标兼容仅作用于 HTTP/SDK/CLI/MCP 入口（内部 `VikingFS.ls/tree` 保持目录契约）。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.ls(uri, simple=False, recursive=False, output="original", offset=0, limit=None, sort_by=None, sort_order="asc", include_abstract=None, include_overview=None, extra_fields=None, tags=None, include_tags=False)` / `client.ls_page(uri, ...)` · TypeScript `client.list(uri, { simple, recursive, output, offset, limit, sortBy, sortOrder, includeAbstract, includeOverview, extraFields, tags, includeTags })` / `client.listPage(uri, options)` · Go `client.List(ctx, uri, &openviking.ListOptions{Recursive, Offset, Limit, SortBy, SortOrder, IncludeAbstract, IncludeOverview, ExtraFields, Tags, IncludeTags})` / `client.ListPage(ctx, uri, opts)`（需要 `has_more` 时使用 `ls_page` / `listPage` / `ListPage`）

### 获取目录树 {#tree}

`GET /api/v1/fs/tree?uri={uri}` · 权限：`USER / ADMIN / ROOT`（对 `uri` 有 `read` 权限）

以扁平节点数组返回目录后代（含 `rel_path`）；URI 为文件时返回单节点（`rel_path` 为文件名，`directories_only=true` 时返回 `[]`）。分页、`tags`、摘要/概览与错误规则同 `ls`。

**请求参数**

共用 `ls` 查询参数 `output`、`include_abstract`、`include_overview`、`overview_limit`、`show_all_hidden`、`node_limit`、`limit`、`offset`、`extra_fields`、`tags`、`include_tags`（不含 `simple`、`recursive`、`sort_by`、`sort_order`），另含：

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Query | `string` | 是 | — | 文件或目录的 Viking URI |
| `directories_only` | Query | `boolean` | 否 | `false` | 仅返回目录节点（在分页前应用） |
| `level_limit` | Query | `integer` | 否 | `3` | 最大目录遍历深度 |
| `abs_limit` | Query | `integer` | 否 | HTTP：`256`；SDK：`128` | 返回摘要的最大长度 |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/fs/tree" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/" --data-urlencode "output=original" \
  --data-urlencode "level_limit=3" --data-urlencode "include_tags=true"
```

**返回示例**（`output=original`、`include_tags=true`）

```json
{
  "status": "ok",
  "result": [
    {
      "name": "api.md",
      "size": 1024,
      "isDir": false,
      "rel_path": "docs/api.md",
      "uri": "viking://resources/docs/api.md",
      "access": "read",
      "tags": ["team=search", "env=prod"]
    }
  ],
  "has_more": true
}
```

**返回字段**：条目字段同[列出目录或条目](#ls)，另含相对目标路径的 `rel_path` 及顶层 `has_more`。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.tree(uri, directories_only=False, level_limit=3, offset=0, limit=None, include_abstract=None, include_overview=None, extra_fields=None, tags=None, include_tags=False)` / `client.tree_page(uri, ...)` · TypeScript `client.tree(uri, { directoriesOnly, levelLimit, nodeLimit, offset, limit, includeAbstract, includeOverview, extraFields, tags, includeTags })` / `client.treePage(uri, options)` · Go `client.Tree(ctx, uri, &openviking.TreeOptions{DirectoriesOnly, LevelLimit, NodeLimit, Offset, Limit, IncludeAbstract, IncludeOverview, ExtraFields, Tags, IncludeTags})` / `client.TreePage(ctx, uri, opts)`

## 查看属性与标签

### 获取条目状态 {#stat}

`GET /api/v1/fs/stat?uri={uri}` · 权限：`USER / ADMIN / ROOT`（对 `uri` 有 `read` 权限）

获取文件或目录的状态信息、锁状态、有效权限 `access`，以及文件的 L2 向量 `id` 或目录的已索引项目计数 `count`。支持传入 `viking://` URI 或 32 位十六进制向量记录 `id`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Query | `string` | 是 | — | Viking URI（如 `viking://resources/docs/api.md`）或 32 位十六进制向量记录 `id` |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/fs/stat" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/docs/api.md"
```

**返回示例**（文件条目；目录省略 `id` 并包含 `"count": 42`）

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

**返回字段**：`isLocked` 反映当前路径是否持有 Exact lock 或任一祖先持有 TreeLock（LockManager 不可用时返回 `false`；仅为状态提示，写入仍需处理 `ResourceBusyError`）。`id`（仅文件）为 VikingDB 中 L2 向量记录的确定性主键 `md5(f"{account_id}:{uri}")`；尚未完成异步索引或已删除时，按 `id` 查询返回 `404 NOT_FOUND`。`count`（仅目录；`ls`/`tree`/`glob` 可用 `extra_fields=count` 请求）统计子树下调用方可见的 `level=2` 向量记录数（**破坏性变更**：此前统计所有层级；受异步索引影响，非物理文件数）。设置 TTL 时另返回 `expires_at`。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.stat(uri)` · TypeScript `client.stat(uri)` · Go `client.Stat(ctx, uri)`

### 获取扩展属性 {#attrs}

`GET /api/v1/fs/attrs?uri={uri}` · 权限：`USER / ADMIN / ROOT`（对 `uri` 有 `read` 权限）

获取文件或目录的逻辑扩展属性，包括显式检索标签 `attrs.tags`；记忆文件还会返回去掉正文后的 `attrs.memory`（解析自 `MEMORY_FIELDS`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Query | `string` | 是 | — | 文件或目录的 Viking URI |

**请求示例**

```bash
curl -G "http://localhost:1933/api/v1/fs/attrs" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/docs/api.md"
```

**返回示例**（资源条目；记忆条目另含 `attrs.memory`，包含 `memory_type`、`name`、`tags`、`resource_refs`）

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md",
    "context_type": "resource",
    "attrs": {"tags": ["team=search", "env=prod"]}
  }
}
```

**返回字段**：`uri`（规范化 URI）、`context_type`（`"resource"`、`"memory"`、`"skill"` 等）、`attrs.tags`（供 `set_tags` 与搜索过滤使用的显式检索标签），以及可选的 `attrs.memory`（不含正文的 `MEMORY_FIELDS` 元信息）。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.attrs(uri)` · TypeScript `client.attrs(uri)` · Go `client.Attrs(ctx, uri)`

### 设置检索标签（别名） {#set-tags}

`POST /api/v1/fs/attrs/set_tags` · 权限：`USER / ADMIN / ROOT`（对 `uri` 有 `write` 权限）

`POST /api/v1/content/set_tags` 的兼容别名，用于更新单个文件或目录的显式 `k=v` 检索标签（目录目标会更新目录语义记录；`recursive=true` 同时更新已有子文件和子目录语义记录）。如需批量更新 1～50 个去重后的 URI（按输入顺序返回 `items` 与 `failed`，单项失败不影响整次请求），请使用[内容 API](12-content.md) 中的 `POST /api/v1/content/batch_set_tags`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Body | `string` | 是 | — | 目标文件或目录的 Viking URI |
| `tags` | Body | `string[]` | 否 | `null` | 显式 `k=v` 标签（`mode="append"` 支持 `k+=N`/`k-=N`；`"clear"` 时忽略） |
| `mode` | Body | `string` | 否 | `"replace"` | 更新模式：`"replace"`、`"append"` 或 `"clear"` |
| `recursive` | Body | `boolean` | 否 | `false` | 同时更新目录子树下已有文件与子目录语义记录 |
| `telemetry` | Body | `boolean \| object` | 否 | `false` | 是否返回操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/fs/attrs/set_tags \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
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

**返回字段**：`updated_uris`、`tags`、`mode`、`success_count`/`skipped_count`/`failed_count` 与 `tags_updated`。错误：`400 INVALID_ARGUMENT`（未知字段、非法模式或标签）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.set_tags(uri, tags, mode="replace", recursive=False, options=None)` · TypeScript `client.setTags(uri, tags, { mode, recursive, telemetry })` · Go `client.SetTags(ctx, uri, tags, &openviking.SetTagsOptions{Mode, Recursive, Telemetry})`

## 变更操作

### 创建目录 {#mkdir}

`POST /api/v1/fs/mkdir` · 权限：`USER / ADMIN / ROOT`（对父目录有 `write` 权限）

创建目录并写入 `.abstract.md`（未传 `description` 时以目录名作为默认 L0，传入时使用该说明），同时进入 L0 向量化队列。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Body | `string` | 是 | — | 新目录的 Viking URI |
| `description` | Body | `string` | 否 | `null` | 写入 `.abstract.md` 的目录初始 L0 描述 |
| `acl` | Body | `object` | 否 | `null` | 可选的内联 [ACL 规格](12-acl.md) |
| `as_item` | Body | `boolean` | 否 | `false` | 将目录声明为 [Item](06-retrieval.md#item-search-preview) 或重试已有声明（仅商业版 VikingDB 支持） |
| `item_attrs` | Body | `object` | 否 | `null` | Item 根的字符串键值对；要求 `as_item=true`（`item_uuid`/`item_uuids` 由服务端生成，传入会被拒绝） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/fs/mkdir \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/new-project/","description":"接口文档目录"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {"uri": "viking://resources/new-project/"}
}
```

**返回字段**：`uri`（新目录规范化 URI）；`as_item=true` 时另返回 `item_uuid` 与 `item_attrs`。错误：`400 INVALID_ARGUMENT`（受限 tools/skill 路径或客户端传入 `item_uuid`）、`403 PERMISSION_DENIED`、`501 UNIMPLEMENTED`（本地索引使用 `as_item=true`）。

**SDK**：Python `client.mkdir(uri, description=None, *, acl=None, as_item=False, item_attrs=None)`（返回 `None`） · TypeScript `client.mkdir(uri, description, acl)` · Go `client.Mkdir(ctx, uri, description, acl...)`

### 删除条目 {#rm}

`DELETE /api/v1/fs?uri={uri}` · 权限：`USER / ADMIN / ROOT`（对 `uri` 有 `write` 权限）

幂等删除文件或递归删除目录（合法但不存在的 URI 仍成功）。递归删除按 URI 范围清理向量记录并向存储后端发起单次递归删除，无需在 Python 层遍历子树；删除资源后已有记忆保持正文与 `resource_refs` 不变（不再返回 `memory_cleanup`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Query | `string` | 是 | — | 要删除的 Viking URI |
| `recursive` | Query | `boolean` | 否 | `false` | 删除目录时必须设为 `true` |
| `wait` | Query | `boolean` | 否 | `false` | 确认本次删除任务已完成 |
| `timeout` | Query | `number` | 否 | `null` | 已废弃：兼容保留并忽略；HTTP 超时请在客户端配置 |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/old-project/&recursive=true" \
  -H "X-API-Key: your-key"
```

**返回示例**（递归删除；单文件删除不含 `estimated_deleted_count`）

```json
{
  "status": "ok",
  "result": {"uri": "viking://resources/old-project/", "estimated_deleted_count": 42}
}
```

**返回字段**：`uri`、`estimated_deleted_count`（递归删除提交删除的向量记录数；未索引内容计 0，向量索引最终可见），以及可选的 `semantic_root_uri`/`semantic_status`/`queue_status`/`task_id`。错误：`400 INVALID_URI` / `INVALID_ARGUMENT`（URI 格式非法、`temp`/`queue` 内部作用域、受限 tools/skill 路径或删除目录未传 `recursive=true`）、`403 PERMISSION_DENIED`。

**SDK**：Python `client.rm(uri, recursive=False, wait=False, timeout=None)` · TypeScript `client.remove(uri, { recursive, wait })` · Go `client.Remove(ctx, uri, &openviking.RemoveOptions{Recursive, Wait})`

### 复制条目 {#cp}

`POST /api/v1/fs/cp` · 权限：`USER / ADMIN / ROOT`（对 `from_uri` 有 `read`、对目标有 `write` 权限）

把文件或目录复制到精确目标 `to_uri`（目标父目录必须存在，不自动追加源目录名），并同步复制改写已有向量记录，无需重新解析、调用 VLM 或重新 Embedding。目标文件存在时覆盖（保留目标原有 ACL），目标目录存在时递归合并并保留目标独有文件（新条目继承目标父目录 ACL）。文件使用双 Exact lock、目录使用双 Tree lock（不锁父树）；非原子事务——复制失败可能遗留部分目标，合并后向量复制失败回滚可能删除整个目标目录（含原有内容）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `from_uri` | Body | `string` | 是 | — | 源 Viking URI |
| `to_uri` | Body | `string` | 是 | — | 精确目标 Viking URI（不能与 `from_uri` 相同或互为祖先/后代） |
| `recursive` | Body | `boolean` | 否 | `false` | `from_uri` 为目录时必须设为 `true` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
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
    "files_created": 1,
    "vectors": {"scanned": 3, "written": 3, "deleted": 0, "restored": 0, "batches": 1},
    "semantic_root_uri": "viking://resources",
    "semantic_status": "queued"
  }
}
```

**返回字段**：`vectors` 报告向量改写统计；`semantic_status: "queued"` 表示目标父目录的 L0/L1 摘要将异步重建（入队失败返回 `"failed"` 与 `semantic_error`，不回滚已提交的复制）。错误：`400 INVALID_ARGUMENT`（目录未设 `recursive=true`、文件/目录类型冲突、路径重叠或受限 tools/skill 路径）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`（路径锁繁忙）。

**SDK**：仅支持 HTTP 与 CLI（`ov cp [-r] <from_uri> <to_uri>`），暂无 Python、TypeScript 或 Go 封装

### 移动条目 {#mv}

`POST /api/v1/fs/mv` · 权限：`USER / ADMIN / ROOT`（对 `from_uri` 与目标均有 `write` 权限）

将文件或目录移动或重命名到精确目标 `to_uri`（目标父目录必须存在，不追加源目录名），依次执行复制目标数据、迁移向量记录和删除源。目标文件存在时覆盖，目标目录存在时递归合并并保留目标独有条目；拒绝类型冲突与路径重叠。文件使用双 Exact lock、目录使用双 Tree lock；非原子事务——复制失败可能遗留部分目标，向量或 ACL 失败回滚可能删除整个合并后的目标，最后删除源失败会同时保留目标与残余源。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `from_uri` | Body | `string` | 是 | — | 源 Viking URI |
| `to_uri` | Body | `string` | 是 | — | 精确目标 Viking URI（不能与 `from_uri` 相同或互为祖先/后代） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/fs/mv \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/old-name/","to_uri":"viking://resources/new-name/"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {"from": "viking://resources/old-name/", "to": "viking://resources/new-name/"}
}
```

**返回字段**：`from` 与 `to`（规范化 URI）。错误：`400 INVALID_ARGUMENT`（类型冲突、路径重叠或受限 tools/skill 路径）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`（路径锁繁忙）。

**SDK**：Python `client.mv(from_uri, to_uri)` · TypeScript `client.move(fromUri, toUri)` · Go `client.Move(ctx, fromURI, toURI)`

## 相关文档

- [内容 API](12-content.md) — 读取与写入 L0/L1/L2 文件内容及批量标签
- [检索](06-retrieval.md) — 语义搜索、`grep` 与 `glob`
- [资源管理](02-resources.md) — 资源导入与共享资源操作
- [OVPack](14-ovpack.md) — 导出、导入、备份与恢复
- [WebDAV](20-webdav.md) — WebDAV 协议访问
- [Viking URI](../concepts/04-viking-uri.md) — URI 规范
- [上下文层级](../concepts/03-context-layers.md) — L0/L1/L2
