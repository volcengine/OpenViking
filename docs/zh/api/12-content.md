# 内容

读取 L0/L1/L2 内容、下载原始二进制文件、通过乐观并发控制（CAS）单文件或批量写入文本、确保目录语义索引、管理显式检索标签，以及校验修复语义与向量索引。认证请求头、通用响应信封、错误码与异步任务轮询（`GET /api/v1/tasks/{task_id}`）见[SDK、HTTP 与 CLI 约定](01-overview.md)。

## 端点一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/content/abstract?uri={uri}` | 读取目录 L0 摘要或文件已存储的 L2 摘要 |
| GET | `/api/v1/content/overview?uri={uri}` | 读取目录 L1 概览 |
| GET | `/api/v1/content/read?uri={uri}` | 读取文本文件（L0/L1/L2），支持按行切片与 `timestamp_version` |
| GET | `/api/v1/content/download?uri={uri}` | 下载原始文件字节（`application/octet-stream`） |
| POST | `/api/v1/content/write` | 写入 UTF-8 文本文件，支持 CAS 与索引刷新 |
| POST | `/api/v1/content/batch-write` | 在同一根目录下批量写入文件并合并刷新索引 |
| POST | `/api/v1/content/ensure_directory_index` | 摘要缺失时补建 L0 并确保目录现有摘要已入索引 |
| POST | `/api/v1/content/set_tags` | 为单个文件或目录设置显式检索标签 |
| POST | `/api/v1/content/batch_set_tags` | 为 1～50 个 URI 批量设置显式检索标签 |
| POST | `/api/v1/content/reindex` | 校验并重建语义产物或向量索引 |

## 读取与下载

### 读取摘要（L0）

`GET /api/v1/content/abstract?uri={uri}` · 权限：`USER / ADMIN`

目录返回 `.abstract.md` 中的 L0 摘要（不含 OKF 文件头；默认 256 字符上限，非 token 数）；文件返回其向量库 L2 记录中已存储的 `abstract`，不读正文也不现场生成。文件 URI 不回退父目录：摘要未设置时返回 `""`，文件缺失或无 L2 索引记录返回 `404 NOT_FOUND`，文件摘要可能滞后于最新正文。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | — | 文件或目录的 Viking URI |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/content/abstract?uri=viking://resources/docs/" -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{"status": "ok", "result": "Documentation for the project API, covering authentication and endpoints."}
```

**返回字段**：`result`（摘要字符串；已索引文件未设置摘要时为 `""`）。常见错误：`400 INVALID_URI`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.abstract(uri)` · TypeScript `client.abstract(uri)` · Go `client.Abstract(ctx, uri)`

### 读取概览（L1）

`GET /api/v1/content/overview?uri={uri}` · 权限：`USER / ADMIN`

读取目录 `.overview.md` 中的 L1 概览，不含 OKF 文件头。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | — | 目录 Viking URI |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/content/overview?uri=viking://resources/docs/" -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{"status": "ok", "result": "## docs/\n\nContains API documentation and guides."}
```

**返回字段**：`result`（概览 Markdown 字符串）。常见错误：`400 INVALID_URI`/`INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.overview(uri)` · TypeScript `client.overview(uri)` · Go `client.Overview(ctx, uri)`

### 读取文件内容（L2）

`GET /api/v1/content/read?uri={uri}` · 权限：`USER / ADMIN`

读取 L0、L1 或 L2 文件的完整或切片 UTF-8 文本，可选携带新鲜 `timestamp_version` 元信息或使用原始模式。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | — | 文件 Viking URI（支持 `resources`、`user`、`agent` 作用域；会话文件使用 `viking://user/{user_id}/sessions/{session_id}/...` 或个人目录别名（~）`viking://~/sessions/...`）或 `stat()` 返回的 32 位十六进制向量记录 `id` |
| `offset` | Query | integer | 否 | `0` | 起始行号（0 开始） |
| `limit` | Query | integer | 否 | `-1` | 读取行数（`-1` 表示读至末尾） |
| `with_meta` | Query | boolean | 否 | `false` | 读取前绕过缓存执行一次 stat 并在 `meta.timestamp_version` 返回版本 |
| `raw` | Query | boolean | 否 | `false` | 跳过默认脱敏、`MEMORY_FIELDS` 清理与实时上下文工具执行；当 `privacy.restore=true` 时还原 Skill/Session 占位符 |

**约束说明**：
- **目录与二进制拦截**：传入目录返回 `400 INVALID_ARGUMENT`，`details: {"resource": "<uri>", "expected": "file", "actual": "directory"}`。已知二进制扩展名（图片、音视频、PDF、Office、压缩包、可执行文件等）即使 `raw=true` 也返回 `400 INVALID_ARGUMENT`，`details: {"resource": "<uri>", "expected": "text", "actual": "binary"}`，请改用[下载原始文件](#下载原始文件)（`ov get`）。`.svg`、`.ts` 等文本格式仍可读。
- **`with_meta` 与 `timestamp_version`**：HTTP 响应始终包含 `meta`（默认 `null`）。`with_meta=true` 时 `meta.timestamp_version` 由存储 `modTime` 派生为 Unix 毫秒整数（切片和隐私投影保留版本，实时 MCP 输出或版本不可用时为 `null`）。S3 保留秒级精度且读取不锁写入：版本不是唯一修订号，元信息与正文亦非原子快照（需字节一致性请在[批量写入文件](#批量写入文件)中配合 `expected_sha256`）。
- **作用域、ID、实时上下文与隐私**：旧 `viking://session/...` 及 `temp`/`queue` 内部作用域返回 `400 INVALID_URI`。32 位十六进制 `id` 通过异步向量索引反查（未索引或已删返回 `404 NOT_FOUND`）。完整读取实时上下文（`raw=false`、`offset=0`、`limit=-1`）会在 `## Live Result` 下追加工具结果，分页读取不执行工具。常规读取按 `privacy.mode` 脱敏（Skill/Session 之外仅 `auto_strict` 自动脱敏）；`raw=true` 跳过脱敏，仅在 `privacy.restore=true` 时在返回值中还原 Skill/Session 占位符，不改存储文件（见[隐私配置](../concepts/13-privacy.md)）。

**请求示例**

```bash
curl "http://localhost:1933/api/v1/content/read?uri=viking://resources/docs/api.md&with_meta=true" -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{"status": "ok", "result": "# API Documentation\n\nFull content of the file.", "meta": {"timestamp_version": 1796601600123}}
```

**返回字段**：`result`（UTF-8 正文）、`meta`（默认 `null`；`with_meta=true` 时为 `{"timestamp_version": <int|null>}`）。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.read(uri, offset=0, limit=-1, with_meta=False)` / `client.read_raw(uri, offset=0, limit=-1)` · TypeScript `client.read(uri, offset, limit, { withMeta })` · Go `client.Read(ctx, uri, offset, limit)` / `client.ReadMeta(ctx, uri, offset, limit)`

### 下载原始文件

`GET /api/v1/content/download?uri={uri}` · 权限：`USER / ADMIN`（或一次性签名 MCP 下载令牌）

以原始字节流下载图片、PDF、压缩包等文件。使用签名 MCP 下载令牌时，服务端仅返回令牌绑定的 URI 并忽略 `uri` 参数。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 条件必填 | — | 文件 Viking URI（使用签名 MCP 下载令牌时可省略） |

**请求示例**

```bash
curl --get "http://localhost:1933/api/v1/content/download" -H "Authorization: Bearer your-key" --data-urlencode "uri=viking://resources/images/logo.png" --output logo.png
```

**返回示例**

成功时返回 HTTP `200 OK` 和文件原始字节（不使用 JSON 响应信封）：

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Disposition: attachment; filename*=UTF-8''logo.png

<binary body>
```

**返回字段**：原始二进制内容（`Content-Type: application/octet-stream`、UTF-8 `Content-Disposition`）。错误返回标准 JSON 错误信封（`400`、`401`、`403`、`404`）。

**SDK**：Python `client.download_bytes(uri)` · TypeScript `client.downloadBytes(uri)` · Go `client.DownloadBytes(ctx, uri)`

## 写入与批量写入

<a id="write"></a>

### 写入文件

`POST /api/v1/content/write` · 权限：`USER / ADMIN`

向文件写入 UTF-8 文本（自动创建缺失父目录），默认自动刷新关联语义与向量索引，也可延迟处理。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | — | 目标文件 URI（目录在 CAS 校验前直接返回 `400 INVALID_ARGUMENT`） |
| `content` | Body | string | 是 | — | 要写入的 UTF-8 文本内容 |
| `mode` | Body | string | 否 | `"replace"` | `"replace"` 覆盖或创建；`"append"` 追加或创建；`"create"` 为 `"replace"` 兼容别名 |
| `wait` | Body | boolean | 否 | `false` | 是否等待本文件摘要与向量刷新完成（达阈值的父目录刷新异步执行） |
| `use_snapshot` | Body | boolean | 否 | `false` | 在内容锁内将写入文件保存为快照 |
| `defer_processing` | Body | boolean | 否 | `false` | 对可索引命名空间只写正文不派发语义/向量任务（优先于 `wait`；`FILE_ONLY` 行为不变）。不可与生效的标签/ACL 或 `resolve_conflicts=true` 合用 |
| `processing_mode` | Body | string | 否 | `"semantic_and_vectors"` | `"semantic_and_vectors"` 或 `"vectors_only"`（拒绝已移除的 `regenerate_semantics`/`revectorize`） |
| `tags` | Body | string[] | 否 | `null` | 随首次向量 upsert 写入的显式 `key=value` 检索标签（按首个 `=` 切分，保留输入大小写，去空格并按大小写敏感 key 去重）。省略或 `[]` + `replace` 保留已有标签 |
| `tag_mode` | Body | string | 否 | `"replace"` | `"replace"` 覆盖、`"append"` 按 key 合并、`"clear"` 清空已有标签且无需传 `tags`（忽略传入值） |
| `acl` | Body | object | 否 | `null` | 目标文件的直接 ACL（需 `MANAGE` 权限） |
| `resolve_conflicts` | Body | boolean | 否 | `false` | 将本次编辑标记为人工冲突解决 |
| `expected_timestamp_version` | Body | integer | 否 | `null` | 来自带版本读取的非负整数 CAS 版本（`0` 合法；拒绝字符串、布尔、浮点与负数） |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测信息 |
| `timeout` | Body | number | 否 | `null` | 已废弃：仅为兼容保留并忽略 |

**约束说明**：
- **CAS 与 CacheFS**：`expected_timestamp_version` 在写锁内通过绕过缓存的后端 stat 校验；版本失配或文件缺失在写入正文/快照/任务前返回 `409 CONFLICT`，`details` 含 `conflict_type="timestamp_version_mismatch"`、`expected_timestamp_version` 和 `actual_timestamp_version`。CacheFS 在 `v2` 缓存命名空间保留毫秒精度（滚动升级期间须绕过查询缓存直至全部写节点升级到 `v2`，无 TTL 的 `v1` 旧缓存和旧索引需单独清理）。
- **扩展名、伴随文件与技能**：创建缺失文件仅允许 `.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.toml`、`.py`、`.js`、`.ts`。已安装 Skill 文件（含 `resources/` 与 `memories/`）必须通过[技能 API](04-skills.md)修改。已有 `.abstract.md`/`.overview.md` 可修改正文但不可通过公共 API 创建；仅传正文时保留 OKF 元信息，传完整 OKF 时须与存量一致（未知字段静默丢弃），伴随文件写入仅重建现有 L0/L1 向量，不重新生成语义。
- **任务与失败行为**：仅 `wait=false` 且 `defer_processing=false` 时创建持久化任务并返回 `task_id`。直接模式（`wait=true` 或 `defer_processing=true`）省略 `task_id`；`defer_processing=true` 返回 `deferred`（需检索时调用[重建索引](#重建索引)）。`viking://system/` 等 `FILE_ONLY` 目录返回 `skipped` 且不支持重建索引。正文落盘后若索引失败，接口报错但已写入正文仍可读。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/write \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"uri": "viking://resources/docs/api.md", "content": "# Updated API\n\nFresh content.", "mode": "replace", "tags": ["team=search", "env=prod"], "tag_mode": "replace"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md", "root_uri": "viking://resources/docs", "context_type": "resource",
    "mode": "replace", "written_bytes": 29, "content_updated": true,
    "semantic_status": "complete", "vector_status": "complete", "queue_status": null
  }
}
```

**返回字段**：`uri`、`root_uri`、`context_type`、`mode`、`written_bytes`、`content_updated`、`semantic_status`（`complete` / `deferred` / `skipped`）、`vector_status`、`queue_status`、可选 `task_id`（`wait=false` 且 `defer_processing=false` 时返回）。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`409 CONFLICT`。

**SDK**：Python `client.write(uri, content, mode="replace", wait=False, options={"processing_mode": ..., "tags": ..., "tag_mode": ..., "acl": ..., "use_snapshot": ..., "defer_processing": ..., "resolve_conflicts": ..., "expected_timestamp_version": ...})` · TypeScript `client.write(uri, content, { mode, wait, processingMode, tags, tagMode, acl, useSnapshot, deferProcessing, resolveConflicts, expectedTimestampVersion })` · Go `client.Write(ctx, uri, content, &openviking.WriteOptions{Mode, Wait, ProcessingMode, Tags, TagMode, ACL, UseSnapshot, DeferProcessing, ResolveConflicts, ExpectedTimestampVersion})`

### 批量写入文件

`POST /api/v1/content/batch-write` · 权限：`USER / ADMIN`

在已存在的 Resource 或 Memory 根目录（`root_uri`）下，持精确文件锁批量写入多个文件，并在全部完成后合并刷新一次语义与向量索引（CLI 暂未直接暴露）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `root_uri` | Body | string | 是 | — | 包含所有目标文件的已存在 Resource 或 Memory 目录 |
| `operations` | Body | object[] | 是 | — | 写入操作列表（canonical URI 唯一且同属一种 context type；无应用层条数或体积配额） |
| `wait` | Body | boolean | 否 | `true` | 等待 `content_batch_write` 任务到达终态（`true` 省略 `task_id`；`false` 返回 `task_id`） |
| `use_snapshot` | Body | boolean | 否 | `false` | 释放内容锁前将成功写入的文件合并保存为一个快照 |
| `processing_mode` | Body | string | 否 | `"semantic_and_vectors"` | 整批统一模式：`"semantic_and_vectors"` 或 `"vectors_only"`（仅维护变化文件向量，不刷新父目录语义） |
| `defer_processing` | Body | boolean | 否 | `false` | 对可索引命名空间不写 QueueFS 消息并直接完成任务（拒绝生效标签/ACL 与 `resolve_conflicts=true`；`FILE_ONLY` 保持 `skipped` 行为） |
| `skip_conflicts` | Body | boolean | 否 | `false` | 跳过未通过版本/存在性/目录校验的目标并将详情记入 `conflicts`，同时继续执行其余操作 |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测信息 |
| `timeout` | Body | number | 否 | `null` | 已废弃：仅为兼容保留并忽略 |

**单条操作字段（`operations[]`）**：`uri`（必填），`content`（UTF-8 文本）与 `content_base64`（原始字节，Memory 不支持）二选一，`mode`（默认 `"replace"`、`"append"`、`"create"`、`"upsert"`——`replace`/`create`/`upsert` 覆盖或创建），`expected_sha256`（64 位小写十六进制），`expected_timestamp_version`（非负整数，可与 `expected_sha256` 同用），`if_absent`（布尔；不能与 `expected_sha256`、`expected_timestamp_version` 或 `append` 同用），`resolve_conflicts`（布尔；仅对 Resource Markdown + `replace`/`create` + 文本生效，更新 `has_conflict`/`conflict_num`，禁与 `defer_processing` 合用），`tags`（保留大小写的 `key=value` 数组），`tag_mode`（`"replace"` | `"append"` | `"clear"`），`acl`（需 `MANAGE`）。

**约束说明**：
- Resource 目标允许任意安全扩展名；Memory 目标沿用文本白名单且拒绝二进制。不重叠的文件可并行写入，同文件写入及父目录移动/删除仍冲突。
- 全部守卫条件在持锁且任何写入之前校验；目录目标默认报 `INVALID_ARGUMENT`（`skip_conflicts=true` 时记入 `conflicts` 并跳过）。已有 `.abstract.md`/`.overview.md` 校验并保留受保护 OKF 元信息，且仅重建现有 L0/L1 向量。
- 非延迟模式下，每次请求创建持久化 `content_batch_write` 任务并向 `ContentWrite` QueueFS 队列写一条根消息（默认 SQLite 持久，`backend=memory` 退出不保留），按直接父目录独立提交一次刷新。底层 I/O 或入队中途失败不会回滚已写文件，请用 `replace`/`create`/`upsert` 重试最终正文（切勿重放已成功的 `append`）。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch-write \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"root_uri": "viking://resources/wiki", "operations": [{"uri": "viking://resources/wiki/new.md", "content": "# 新页面\n", "mode": "upsert"}], "wait": true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "root_uri": "viking://resources/wiki", "created": ["viking://resources/wiki/new.md"], "updated": [], "unchanged": [],
    "semantic_status": "complete", "vector_status": "complete",
    "queue_status": {"Semantic": {"processed": 1, "error_count": 0, "errors": []}}
  }
}
```

**返回字段**：`root_uri`、`created`、`updated`、`unchanged`、可选 `conflicts`（`skip_conflicts=true`）、`semantic_status`、`vector_status`、`queue_status`、可选 `task_id`（`wait=false`）。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`409 CONFLICT`。

**SDK**：Python `client.batch_write(root_uri, operations, wait=True, options={"processing_mode": ..., "use_snapshot": ..., "defer_processing": ..., "skip_conflicts": ...})` · TypeScript `client.batchWrite(rootUri, operations, { wait, processingMode, useSnapshot, deferProcessing, skipConflicts })` · Go `client.BatchWrite(ctx, rootURI, operations, &openviking.BatchWriteOptions{Wait, ProcessingMode, UseSnapshot, DeferProcessing, SkipConflicts})`

## 索引与标签管理

### 确保目录索引

`POST /api/v1/content/ensure_directory_index` · 权限：`USER / ADMIN`（需目录写权限）

确保既有目录的语义索引就绪，保留已有 L0/L1 摘要与标签且不调用 LLM。**仅当** `.abstract.md` 和 `.overview.md` 均缺失时用 `fallback_abstract` 创建 L0，不处理子目录。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | — | 既有目录 Viking URI（文件、不支持语义索引的命名空间或摘要为空/损坏均报错） |
| `fallback_abstract` | Body | string | 是 | — | 非空 L0 摘要正文，仅在 L0 与 L1 都缺失时使用 |
| `wait` | Body | boolean | 否 | `true` | `true` 确认已有摘要全部层可读；`false` 缺失索引入队并返回 `task_id` |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测信息 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/ensure_directory_index \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"uri": "viking://resources/project/", "fallback_abstract": "Compile generated folder", "wait": true}'
```

**返回示例**

```json
{"status": "ok", "result": {"uri": "viking://resources/project", "created_abstract": true, "indexed_levels": [0], "vector_status": "complete"}}
```

**返回字段**：`uri`、`created_abstract`、`indexed_levels`（响应时已可读的层级）、`vector_status`、可选 `task_id`（`wait=false`）。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.ensure_directory_index(uri, fallback_abstract, wait=True)` · TypeScript `client.ensureDirectoryIndex(uri, fallbackAbstract, { wait })` · Go `client.EnsureDirectoryIndex(ctx, uri, fallbackAbstract, &openviking.EnsureDirectoryIndexOptions{Wait})`

### 设置检索标签

`POST /api/v1/content/set_tags` · 权限：`USER / ADMIN`

为单个文件或目录设置显式 `key=value` 检索标签（供[检索](06-retrieval.md)过滤使用）。兼容别名 `POST /api/v1/fs/attrs/set_tags` 契约完全一致，当前 SDK 与 CLI 使用该路径。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | — | 目标文件或目录 Viking URI |
| `tags` | Body | string[] | 否 | `null` | `key=value` 字符串（按首个 `=` 切分，允许值含 `=`，长度不限，保留输入大小写，去空格并按大小写敏感 key 去重）。`append` 模式还支持按序执行有限十进制算术 `k+=number` / `k-=number`（缺失 key 按 `0` 计，允许负数；非原子读改写）。`mode="clear"` 时忽略 |
| `mode` | Body | string | 否 | `"replace"` | `"replace"` 覆盖（空数组无操作）、`"append"` 按 key 顺序合并、`"clear"` 清空全部标签 |
| `recursive` | Body | boolean | 否 | `false` | 目标为目录时是否递归更新下级文件 |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测信息 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/set_tags \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"uri": "viking://resources/project/", "tags": ["team=search", "env=prod"], "mode": "replace", "recursive": true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project/", "updated_uris": ["viking://resources/project/guide.md"],
    "root_uri": "viking://resources/project/", "context_type": "resource",
    "tags": ["team=search", "env=prod"], "mode": "replace",
    "success_count": 1, "skipped_count": 0, "failed_count": 0, "tags_updated": true
  }
}
```

**返回字段**：`uri`、`updated_uris`（实际更新的语义记录 URI）、`root_uri`、`context_type`、`tags`、`mode`、`success_count`、`skipped_count`、`failed_count`、`tags_updated`。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.set_tags(uri, tags=None, mode="replace", recursive=False, options=None)` · TypeScript `client.setTags(uri, tags, { mode, recursive })` · Go `client.SetTags(ctx, uri, tags, &openviking.SetTagsOptions{Mode, Recursive})`

### 批量设置检索标签

`POST /api/v1/content/batch_set_tags` · 权限：`USER / ADMIN`

在单次请求中为 1～50 个 URI 更新显式检索标签，并按条目隔离错误。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uris` | Body | string[] | 是 | — | 1～50 个目标文件或目录 Viking URI |
| `tags` | Body | string[] | 否 | `null` | `key=value` 条目（保留大小写；`append` 模式支持 `k+=number`/`k-=number`）；`mode="clear"` 时忽略 |
| `mode` | Body | string | 否 | `"replace"` | `"replace"`、`"append"` 或 `"clear"` |
| `recursive` | Body | boolean | 否 | `false` | 对 `uris` 中的目录 URI 递归更新下级文件 |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测信息 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch_set_tags \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"uris": ["viking://resources/project/a.md", "viking://resources/project/b.md"], "tags": ["used_count+=1"], "mode": "append"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "items": [{"uri": "viking://resources/project/a.md", "updated_uris": ["viking://resources/project/a.md"], "root_uri": "viking://resources/project", "context_type": "resource", "tags": ["used_count=1"], "mode": "append", "success_count": 1, "skipped_count": 0, "failed_count": 0, "tags_updated": true}],
    "failed": [{"uri": "viking://resources/project/b.md", "error": {"code": "NOT_FOUND", "message": "Resource not found: viking://resources/project/b.md"}}]
  }
}
```

**返回字段**：`items`（逐条结果；无语义记录的目标按成功返回且 `tags_updated: false`）、`failed`（仅真实异常，格式 `{uri, error: {code, message}}`）。常见错误：`400 INVALID_ARGUMENT`（`uris` 超出 1～50 或 `mode` 非法）。

**SDK**：Python `client.batch_set_tags(uris, tags=None, mode="replace", recursive=False, options=None)` · TypeScript `client.batchSetTags(uris, tags, { mode, recursive })` · Go `client.BatchSetTags(ctx, uris, tags, &openviking.SetTagsOptions{Mode, Recursive})`

### 重建索引

`POST /api/v1/content/reindex` · 权限：`ADMIN`（共享 `viking://resources/...`）/ `USER`（仅限自身 `viking://user/<user_id>/...` 或个人目录别名（~）`viking://~/...`）；`ROOT` 不可访问租户数据 API

校验并修复 OpenViking 既有 `viking://...` 内容的语义产物与向量索引（不负责导入新文件，导入请用[资源管理](02-resources.md)）。不存在 `/api/v1/maintenance/reindex` 端点，请始终使用 `/api/v1/content/reindex`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | — | 已有 Viking URI（先解析路径变量；忽略未知请求体字段以保兼容） |
| `mode` | Body | string | 否 | `"vectors_only"` | `"vectors_only"` 对比内容与向量指纹，仅重建缺失/过期 L0/L1/L2 且不重写 `.abstract.md`/`.overview.md`；`"semantic_and_vectors"` 先修复语义产物再更新向量 |
| `wait` | Body | boolean | 否 | `true` | `true` 同步执行；`false` 入队持久化 `admin_reindex` 任务（`resource_id=uri`）并返回 `task_id` |
| `force` | Body | boolean | 否 | `false` | 跳过指纹比较并强制重建范围内全部可用 resource/skill 文件与目录层级（仍执行完整性检查） |
| `recursive` | Body | boolean | 否 | `true` | 是否递归处理下级（对 resource/skill 目录设为 `false` 仅更新该目录自身 L0/L1；命名空间重建要求 `true`） |
| `tags` | Body | string[] | 否 | `null` | 保留大小写的 `key=value` 标签，随本次成功重建的向量记录同次写入（非事务性，跳过或失败记录不更新；`[]` + `replace` 无操作） |
| `tag_mode` | Body | string | 否 | `"replace"` | `"replace"`、`"append"` 或 `"clear"`（`clear` 忽略传入标签） |

**支持范围与约束说明**：
- **支持范围**：`viking://`、`viking://user`、`viking://user/<user_id>`、`viking://resources`、`viking://resources/...`、`viking://user/<user_id>/memories/...`、`viking://user/<user_id>/skills`、`viking://user/<user_id>/skills/<skill_name>`。直接请求会话命名空间（`viking://session/...`、`viking://user/<user_id>/sessions/...`）会被拒绝，宽范围用户命名空间扫描则自动跳过会话、隐私、内部配置与存储控制子树。Actor-Peer 视图须指定明确可见内容目标。
- **完整性与孤儿清理**：resource/skill 两种模式共用一次正式内容扫描和一次按前缀读取的轻量向量清单（遇可重试错误或记录数变化最多重读 3 次）；只有两端读取完整才允许删除孤儿向量。直接请求已缺失目标返回 `404 NOT_FOUND`，请从仍存在的父范围或命名空间清理残留。同一 URI 与 owner 同时仅允许运行一个 reindex（冲突返回 `409 CONFLICT`）。无摘要和历史向量回退的非文本资源文件计入 `unsupported_records`。
- **记忆规则**：Memory 使用原文件 L2，不再生成虚拟 `#chunk_NNNN` 记录；reindex 清理全部孤儿记录与历史 chunk，同时保护名称类似 chunk 的真实文件。目录 L0/L1 要求有效且非空的 `.abstract.md`/`.overview.md`（确认缺失或为空则删除旧记录；I/O 或格式错误保留旧记录并增加 `failed_records`）。对记忆目录执行 `semantic_and_vectors` 会先清理孤儿再基于当前持久化记忆树重建（不重放按时间顺序的记忆提取）；精确记忆文件仅重建自身 L2 并清理旧 chunk。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/reindex \
  -H "Authorization: Bearer your-admin-key" -H "Content-Type: application/json" \
  -d '{"uri": "viking://resources", "mode": "vectors_only", "wait": false, "force": true, "tags": ["team=search", "env=prod"], "tag_mode": "replace"}'
```

**返回示例**

异步响应（`wait=false`；通过 `GET /api/v1/tasks/{task_id}` 轮询，或用 `GET /api/v1/tasks?task_type=admin_reindex&resource_id=viking://resources` 列举，持久化路径 `/local/{account_id}/_system/tasks/{user_id}/{task_id}.json`）：

```json
{"status": "ok", "result": {"uri": "viking://resources", "mode": "vectors_only", "object_type": "resource", "status": "accepted", "task_id": "task_xxx"}}
```

**返回字段**：`status`（同步 `completed` / 异步 `accepted`）、`uri`、`object_type`（`resource`、`skill`、`memory`、`user_namespace`、`skill_namespace`、`global_namespace`）、`mode`、`scanned_records`、`rebuilt_records`、`deleted_records`、`unsupported_records`、`failed_records`、`duration_ms`、`warnings`、`task_id`（仅 `wait=false`）。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：Python `client.reindex(uri, mode="vectors_only", wait=True, recursive=True, force=False, options={"tags": ..., "tag_mode": ...})` · TypeScript `client.reindex(uri, { mode, wait, recursive, force, tags, tagMode })` · Go `client.Reindex(ctx, uri, &openviking.ReindexOptions{Mode, Wait, Recursive, Force, Tags, TagMode})`（传入非 `nil` 的 `ReindexOptions` 时，省略 `Wait` 使用 Go 零值 `false`；仅传 `nil` 默认 `wait=true`）。

## 相关文档

- [资源管理](02-resources.md) · [文件系统](03-filesystem.md) · [检索](06-retrieval.md) · [后台任务](17-tasks.md) · [隐私配置](../concepts/13-privacy.md)
