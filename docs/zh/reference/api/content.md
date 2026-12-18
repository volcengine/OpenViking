---
description: 读取 L0/L1/L2 内容、下载原始字节、带 CAS 校验的单文件与批量写入，以及管理目录索引与检索标签的 HTTP API 与 SDK 参考。
---

# 内容 API

读取 L0/L1/L2 内容、下载原始二进制文件、使用乐观并发控制（CAS）执行单文件或批量写入，以及维护目录语义索引与显式检索标签。认证请求头、客户端初始化、标准响应格式、错误码与异步任务轮询（`GET /api/v1/tasks/{task_id}`）见[HTTP API 与 SDK 约定](overview.md)。

## 端点总览

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/v1/content/abstract?uri={uri}` | 读取目录 L0 摘要或文件已存储的 L2 摘要 |
| GET | `/api/v1/content/overview?uri={uri}` | 读取目录 L1 概览 |
| GET | `/api/v1/content/read?uri={uri}` | 读取文本文件（L0/L1/L2），支持按行切片与 `timestamp_version` |
| GET | `/api/v1/content/download?uri={uri}` | 下载文件原始字节流（`application/octet-stream`） |
| POST | `/api/v1/content/write` | 写入单个 UTF-8 文本文件，支持 CAS 与索引刷新 |
| POST | `/api/v1/content/batch-write` | 在同一目录下批量写入文件，支持 CAS 与合并索引刷新 |
| POST | `/api/v1/content/ensure_directory_index` | 摘要缺失时写入兜底 L0，并确保目录已有摘要层已建索引 |
| POST | `/api/v1/content/set_tags` | 为单个文件或目录设置显式检索标签 |
| POST | `/api/v1/content/batch_set_tags` | 为 1–50 个 URI 批量设置显式检索标签 |

## 读取与下载

### 读取摘要（L0）

`GET /api/v1/content/abstract?uri={uri}` · 权限：`USER / ADMIN`

读取目录 `.abstract.md` 中的 L0 摘要（不含 OKF 文件头，默认上限 256 字符，非 token 数），或读取文件 L2 向量记录中已存储的 `abstract`（不读取正文，也不现场生成）。文件 URI 不会回退到父目录：未设置摘要返回 `""`，文件不存在或未建 L2 索引返回 `404 NOT_FOUND`，且文件摘要可能滞后于最新正文。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | — | 文件或目录 Viking URI |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/content/abstract?uri=viking://resources/docs/" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": "Documentation for the project API, covering authentication and endpoints."
}
```

**返回字段**：`result`（摘要字符串；文件记录未设置摘要时为 `""`）。常见错误：`400 INVALID_URI`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.abstract(uri)` · TypeScript `client.abstract(uri)` · Go `client.Abstract(ctx, uri)`

---

### 读取概览（L1）

`GET /api/v1/content/overview?uri={uri}` · 权限：`USER / ADMIN`

读取目录 `.overview.md` 中的 L1 概览（不含 OKF 文件头）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | — | 目录 Viking URI |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/content/overview?uri=viking://resources/docs/" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": "## docs/\n\nContains API documentation, authentication guides, and endpoint contracts."
}
```

**返回字段**：`result`（概览 Markdown 字符串）。常见错误：`400 INVALID_URI`/`INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.overview(uri)` · TypeScript `client.overview(uri)` · Go `client.Overview(ctx, uri)`

---

### 读取文件内容（L2）

`GET /api/v1/content/read?uri={uri}` · 权限：`USER / ADMIN`

读取文件（L0/L1/L2）的 UTF-8 文本内容，支持按行切片、返回绕过缓存的 `timestamp_version` 元信息或原始模式读取。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | — | 文件 Viking URI（支持 `resources`、`user`、`agent` 作用域；会话文件用 `viking://user/{user_id}/sessions/...` 或个人目录别名 `viking://~/sessions/...`）或 `stat()` 返回的 32 位十六进制向量记录 `id` |
| `offset` | Query | integer | 否 | `0` | 起始行号（从 0 开始） |
| `limit` | Query | integer | 否 | `-1` | 最多读取行数（`-1` 表示读至末尾） |
| `with_meta` | Query | boolean | 否 | `false` | 读取前绕过缓存执行 stat，在 `meta.timestamp_version` 返回版本时间戳 |
| `raw` | Query | boolean | 否 | `false` | 跳过脱敏、`MEMORY_FIELDS` 过滤与实时上下文工具执行；`privacy.restore=true` 时还原 Skill/Session 占位符 |

**契约规则**：
- **目录与二进制拦截**：传入目录返回 `400 INVALID_ARGUMENT`，`details` 为 `{"resource": "<uri>", "expected": "file", "actual": "directory"}`。已知二进制扩展名（图片、音视频、PDF、Office 文档、压缩包、可执行文件等）即使传 `raw=true` 也返回 `400 INVALID_ARGUMENT`，`details` 为 `{"resource": "<uri>", "expected": "text", "actual": "binary"}`，请改用[下载原始文件](#下载原始文件)。`.svg`、`.ts` 等文本格式不受影响。
- **`with_meta` 与 `timestamp_version`**：HTTP 响应始终包含 `meta`（默认 `null`）。开启 `with_meta=true` 时，`meta.timestamp_version` 由底层 `modTime` 派生为 Unix 毫秒整数（按行切片与隐私投影均保留；实时 MCP 输出或版本不可用时为 `null`）。S3 仅保留秒级精度且读取不阻塞写入，版本不是唯一修订号，元信息与正文也不是原子快照（需要字节级一致性时请在[批量写入文件](#批量写入文件)中配合 `expected_sha256`）。
- **作用域、ID、实时上下文与隐私**：旧 `viking://session/...` 及 `temp`、`queue` 返回 `400 INVALID_URI`。32 位十六进制 `id` 通过异步向量索引解析（未索引或已删除返回 `404 NOT_FOUND`）。完整读取实时上下文（`raw=false`、`offset=0`、`limit=-1`）会追加 `## Live Result`，分页读取不执行工具。脱敏与还原规则（`privacy.mode`、`auto_strict`、`privacy.restore`）见[安全与隐私](../../concepts/security-and-privacy.md)。

**请求示例**

```bash
curl "http://localhost:1933/api/v1/content/read?uri=viking://resources/docs/api.md&with_meta=true" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": "# API Documentation\n\nFull content of the file.",
  "meta": {
    "timestamp_version": 1796601600123
  }
}
```

**返回字段**：`result`（UTF-8 文本）、`meta`（默认 `null`；`with_meta=true` 时为 `{"timestamp_version": <int|null>}`）。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.read(uri, offset=..., limit=..., with_meta=...)` / `client.read_raw(uri, offset=..., limit=...)` · TypeScript `client.read(uri, offset, limit, options)` · Go `client.Read(ctx, uri, offset, limit)` / `client.ReadMeta(ctx, uri, offset, limit)`

---

### 下载原始文件

`GET /api/v1/content/download?uri={uri}` · 权限：`USER / ADMIN`（或一次性签名 MCP 下载令牌）

下载图片、PDF、压缩包或任意已存储文件的原始字节流。未携带 API Key 而携带签名 MCP 下载令牌时，服务端仅返回令牌绑定的文件并忽略 `uri`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 条件必填 | — | 文件 Viking URI；除非通过签名 MCP 下载令牌鉴权，否则必填 |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/content/download?uri=viking://resources/images/logo.png" \
  -H "Authorization: Bearer your-key" \
  --output logo.png
```

**返回示例**

成功时返回 HTTP `200 OK` 与原始二进制字节，不使用标准响应格式：

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Disposition: attachment; filename*=UTF-8''logo.png

<binary body>
```

**返回字段**：响应体为文件原始字节，响应头含 `Content-Type: application/octet-stream` 与 UTF-8 `Content-Disposition`。错误时返回标准响应格式错误包（`400 INVALID_ARGUMENT`/`INVALID_URI`、`401 UNAUTHENTICATED`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`）。

**SDK**：Python `client.download_bytes(uri)` · TypeScript `client.downloadBytes(uri)` · Go `client.DownloadBytes(ctx, uri)`

## 写入与批量写入

### 单文件写入

`POST /api/v1/content/write` · 权限：`USER / ADMIN`

写入 UTF-8 文本文件，可选乐观并发 CAS 校验（`expected_timestamp_version`）、保存快照并刷新关联的语义产物与向量索引。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | — | 目标文件 Viking URI |
| `content` | Body | string | 是 | — | UTF-8 文本内容 |
| `mode` | Body | string | 否 | `"replace"` | `"replace"` 覆盖或创建；`"append"` 追加或创建；`"create"` 为 `"replace"` 兼容别名 |
| `expected_timestamp_version` | Body | integer | 否 | `null` | 乐观并发 CAS 版本（`>= 0`，`0` 有效）；在写锁内通过绕过缓存的后端 stat 校验 |
| `wait` | Body | boolean | 否 | `false` | 是否等待文件摘要与向量刷新完成（符合条件的父目录刷新仍异步执行） |
| `defer_processing` | Body | boolean | 否 | `false` | 优先于 `wait`；只提交正文（及可选快照）不派发索引（状态 `"deferred"`，后续调用 `reindex()`） |
| `processing_mode` | Body | string | 否 | `"semantic_and_vectors"` | `"semantic_and_vectors"` 或 `"vectors_only"`（拒绝已移除的 `regenerate_semantics`/`revectorize`） |
| `use_snapshot` | Body | boolean | 否 | `false` | 在内容锁内为写入文件保存快照 |
| `tags` | Body | string[] | 否 | `null` | 随首次向量 upsert 写入的显式 `k=v` 标签；省略或 `[]` 配 `replace` 保留已有标签 |
| `tag_mode` | Body | string | 否 | `"replace"` | `"replace"`、`"append"` 或 `"clear"`（`clear` 清除已有标签并忽略 `tags`） |
| `acl` | Body | object | 否 | `null` | 目标文件直接 ACL，需 `manage` 权限，见[ACL API](acl.md) |
| `resolve_conflicts` | Body | boolean | 否 | `false` | 标记本次编辑为人工冲突解决 |
| `timeout` | Body | float | 否 | `null` | 已废弃，兼容接受并忽略；请在 HTTP 客户端配置超时 |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测数据 |

**契约规则**：
- **CAS（`expected_timestamp_version`）**：版本不一致或文件缺失会在落盘正文、快照或任务前返回 `409 CONFLICT`，`details` 含 `{"conflict_type": "timestamp_version_mismatch", "expected_timestamp_version": ..., "actual_timestamp_version": ...}`（缺失或不可用时为 `null`）。拒绝字符串、布尔、浮点与负数；目录目标在 CAS 前返回 `400 INVALID_ARGUMENT`。
- **目标与扩展名**：自动创建缺失父目录。新建文件仅允许文本扩展名（`.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.toml`、`.py`、`.js`、`.ts`）。已安装 Skill（含 `resources/` 与 `memories/`）须通过[Skills API](skills.md)修改。已存在的 `.abstract.md`/`.overview.md` 可修改正文（仅提交正文保留 OKF 元数据，提交完整 OKF 须与存量一致；仅重建目录 L0/L1 向量），不能通过公共 API 新建。如果 URI 中的空白会被归一化为另一个写入目标（例如 `a b.md` 变为 `a_b.md`），会在修改任何内容前返回 `INVALID_ARGUMENT`；请先重命名文件或明确指定目标。MCP `edit` 也遵循这一规则。
- **任务与延迟处理**：仅 `wait=false` 且 `defer_processing=false` 时创建持久任务并返回 `task_id`（通过 `GET /api/v1/tasks/{task_id}` 轮询）。`defer_processing=true` 禁止组合生效的 `tags`/`acl` 更新或 `resolve_conflicts=true`。只保存文件的命名空间（`viking://system/`）返回 `"skipped"` 且不支持 `reindex()`。正文提交后若索引失败，已写入正文仍可读。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/write \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uri": "viking://resources/docs/api.md",
    "content": "# Updated API\n\nFresh content.",
    "mode": "replace",
    "expected_timestamp_version": 1796601600123,
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md",
    "root_uri": "viking://resources/docs",
    "context_type": "resource",
    "mode": "replace",
    "written_bytes": 29,
    "content_updated": true,
    "semantic_status": "queued",
    "vector_status": "queued",
    "queue_status": null,
    "task_id": "tsk_01j9x"
  }
}
```

**返回字段**：`uri`、`root_uri`、`context_type`、`mode`、`written_bytes`、`content_updated`、`semantic_status` / `vector_status`（异步为 `"queued"`，`wait=true` 为 `"complete"`，`defer_processing=true` 为 `"deferred"`，只保存文件命名空间为 `"skipped"`）、`queue_status`，以及 `task_id`（仅在 `wait=false` 且 `defer_processing=false` 时返回，轮询 `GET /api/v1/tasks/{task_id}` 至 `completed`）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`409 CONFLICT`（CAS 冲突或锁竞争）。

**SDK**：Python `client.write(uri, content, mode=..., wait=..., options=...)` · TypeScript `client.write(uri, content, options)` · Go `client.Write(ctx, uri, content, opts)`

---

### 批量写入文件

`POST /api/v1/content/batch-write` · 权限：`USER / ADMIN`

在同一已存在的 Resource 或 Memory 目录（`root_uri`）下，持所有目标文件的精确锁批量写入，并在写完后合并执行一次语义与向量刷新。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `root_uri` | Body | string | 是 | — | 包含全部目标的已存在 Resource 或 Memory 目录 |
| `operations` | Body | array | 是 | — | 写入项列表（`root_uri` 下的规范 URI 不可重复且须属同一 context type，见下表） |
| `wait` | Body | boolean | 否 | `true` | 是否等待 `content_batch_write` 任务完成（`false` 返回 `task_id`） |
| `use_snapshot` | Body | boolean | 否 | `false` | 释放锁前将成功写入合并保存为一个快照 |
| `processing_mode` | Body | string | 否 | `"semantic_and_vectors"` | 整批统一模式（`"semantic_and_vectors"` 或 `"vectors_only"`） |
| `defer_processing` | Body | boolean | 否 | `false` | 正文提交后直接完成任务、不派发索引队列（拒绝生效的 `tags`/`acl` 与 `resolve_conflicts=true`） |
| `skip_conflicts` | Body | boolean | 否 | `false` | 跳过 CAS、存在性或目录校验失败的目标并写入 `conflicts`，兼容项继续写入 |
| `timeout` | Body | float | 否 | `null` | 已废弃，兼容接受并忽略；请在 HTTP 客户端配置超时 |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测数据 |

**单个写入项（`operations[]`）**

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `uri` | string | 是 | — | `root_uri` 下的目标文件 URI（Resource 允许任意安全扩展名；Memory 仅限文本扩展名） |
| `content` | string | 条件必填 | — | UTF-8 文本；与 `content_base64` 二选一 |
| `content_base64` | string | 条件必填 | — | Base64 编码字节（仅 Resource 目标支持） |
| `mode` | string | 否 | `"replace"` | `"replace"`、`"append"`、`"create"` 或 `"upsert"`（`replace`/`create`/`upsert` 均覆盖或创建） |
| `expected_sha256` | string | 否 | `null` | 已有字节的小写 64 位十六进制 SHA-256，可与 `expected_timestamp_version` 组合 |
| `expected_timestamp_version` | integer | 否 | `null` | 非负整数版本时间戳，在整批锁内于任意写入前校验 |
| `if_absent` | boolean | 否 | `false` | 仅目标不存在时创建；不可与 `expected_sha256`、`expected_timestamp_version` 或 `append` 同用 |
| `resolve_conflicts` | boolean | 否 | `false` | 仅对已有 Resource Markdown 的 `replace`/`create` 生效（更新 `has_conflict`/`conflict_num` 标签） |
| `tags` | string[] | 否 | `null` | 该文件的 `k=v` 检索标签，随首次向量 upsert 写入 |
| `tag_mode` | string | 否 | `"replace"` | `"replace"`、`"append"` 或 `"clear"` |
| `acl` | object | 否 | `null` | 该文件直接 ACL，需 `manage` 权限 |

**契约规则**：先获取整批目标精确锁并完成全部 CAS/存在性/目录校验再写入；目录目标返回 `400 INVALID_ARGUMENT`（开启 `skip_conflicts=true` 时计入 `conflicts` 并跳过）。同目录下不同文件可并行写入；父目录刷新按直接父目录异步合并提交一次。只保存文件的命名空间无论 `defer_processing` 取值均返回 `"skipped"`。若正文已提交但异步刷新入队失败，请用最终正文以 `replace`/`create`/`upsert` 重试，切勿盲目重放 `append`。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch-write \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "root_uri": "viking://resources/wiki",
    "operations": [
      {
        "uri": "viking://resources/wiki/new.md",
        "content": "# New page\n",
        "mode": "upsert",
        "if_absent": true
      }
    ],
    "wait": false
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "root_uri": "viking://resources/wiki",
    "created": ["viking://resources/wiki/new.md"],
    "updated": [],
    "unchanged": [],
    "semantic_status": "queued",
    "vector_status": "queued",
    "queue_status": null,
    "task_id": "tsk_01j9z"
  }
}
```

**返回字段**：`root_uri`、`created`、`updated`、`unchanged`、可选 `conflicts`（`skip_conflicts=true` 时保留 CAS 详情）、`semantic_status`、`vector_status`、`queue_status`，以及 `task_id`（`wait=false` 时返回，轮询 `GET /api/v1/tasks/{task_id}`；`wait=true` 时省略并返回 `"complete"`）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：Python `client.batch_write(root_uri, operations, wait=..., options=...)` · TypeScript `client.batchWrite(rootUri, operations, options)` · Go `client.BatchWrite(ctx, rootURI, operations, opts)`

## 目录索引与标签

### 确保目录索引

`POST /api/v1/content/ensure_directory_index` · 权限：`USER / ADMIN`（需目录写权限）

仅当 `.abstract.md` 与 `.overview.md` 均缺失时用 `fallback_abstract` 创建兜底 L0，随后不调用 LLM 为当前目录已有摘要层补齐向量索引，不改动已有摘要与标签，也不处理子目录。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | — | 已存在的 Resource、Memory 或 Skill 目录 URI（拒绝会话与只保存文件命名空间） |
| `fallback_abstract` | Body | string | 是 | — | 非空 L0 文本，仅在 `.abstract.md` 与 `.overview.md` 均缺失时写入 |
| `wait` | Body | boolean | 否 | `true` | 是否等待所有已有摘要层可读（`false` 将缺失索引入队并返回 `task_id`） |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测数据 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/ensure_directory_index \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uri": "viking://resources/project/",
    "fallback_abstract": "Compiled project documentation",
    "wait": true
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project",
    "created_abstract": true,
    "indexed_levels": [0],
    "vector_status": "complete"
  }
}
```

**返回字段**：`uri`、`created_abstract`（是否写入了兜底 L0）、`indexed_levels`（响应时已可读的摘要层，如 `[0]` 或 `[0, 1]`）、`vector_status`；`wait=false` 且有索引入队时附带 `task_id`（通过 `GET /api/v1/tasks/{task_id}` 轮询）。常见错误：`400 INVALID_ARGUMENT`（非目录、不支持的命名空间、空或格式非法摘要）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.ensure_directory_index(uri, fallback_abstract, wait=...)` · TypeScript `client.ensureDirectoryIndex(uri, fallbackAbstract, options)` · Go `client.EnsureDirectoryIndex(ctx, uri, fallbackAbstract, opts)`

---

### 设置检索标签

`POST /api/v1/content/set_tags` · 权限：`USER / ADMIN`

为单个文件或目录设置显式 `k=v` 检索标签（供[检索 API](retrieval.md)过滤使用）。兼容别名 `POST /api/v1/fs/attrs/set_tags` 行为完全一致，当前 SDK 默认走该别名路径。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | — | 目标文件或目录 Viking URI |
| `tags` | Body | string[] | 否 | `null` | `k=v` 列表；`append` 模式另支持按序有限十进制算术 `k+=number`/`k-=number`（缺失键按 `0` 计算，允许负值；读改写非原子）。`mode="clear"` 时忽略 |
| `mode` | Body | string | 否 | `"replace"` | `"replace"` 覆盖标签，`"append"` 按键按序合并/运算，`"clear"` 清除全部标签 |
| `recursive` | Body | boolean | 否 | `false` | 目标为目录时是否递归更新下级文件 |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测数据 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/set_tags \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uri": "viking://resources/project/",
    "tags": ["team=search", "env=prod"],
    "mode": "replace",
    "recursive": true
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project/",
    "updated_uris": ["viking://resources/project/guide.md"],
    "root_uri": "viking://resources/project/",
    "context_type": "resource",
    "tags": ["team=search", "env=prod"],
    "mode": "replace",
    "success_count": 1,
    "skipped_count": 0,
    "failed_count": 0,
    "tags_updated": true
  }
}
```

**返回字段**：`uri`、`updated_uris`（实际更新的语义记录 URI）、`root_uri`、`context_type`、`tags`、`mode`、`success_count`、`skipped_count`、`failed_count`、`tags_updated`。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.set_tags(uri, tags=..., mode=..., recursive=..., options=...)` · TypeScript `client.setTags(uri, tags, options)` · Go `client.SetTags(ctx, uri, tags, opts)`

---

### 批量设置检索标签

`POST /api/v1/content/batch_set_tags` · 权限：`USER / ADMIN`

单次请求为 1–50 个去重后的 URI 批量更新显式检索标签，并对每个目标隔离错误。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uris` | Body | string[] | 是 | — | 1–50 个目标文件或目录 Viking URI（按输入顺序规范化并去重） |
| `tags` | Body | string[] | 否 | `null` | `k=v` 列表（`append` 模式支持 `k+=number`/`k-=number`）；`mode="clear"` 时忽略 |
| `mode` | Body | string | 否 | `"replace"` | `"replace"`、`"append"` 或 `"clear"` |
| `recursive` | Body | boolean | 否 | `false` | 对 `uris` 中的目录是否递归更新下级文件 |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测数据 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch_set_tags \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uris": [
      "viking://resources/project/a.md",
      "viking://resources/project/b.md"
    ],
    "tags": ["used_count+=1"],
    "mode": "append"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "items": [
      {
        "uri": "viking://resources/project/a.md",
        "updated_uris": ["viking://resources/project/a.md"],
        "root_uri": "viking://resources/project",
        "context_type": "resource",
        "tags": ["used_count=1"],
        "mode": "append",
        "success_count": 1,
        "skipped_count": 0,
        "failed_count": 0,
        "tags_updated": true
      }
    ],
    "failed": [
      {
        "uri": "viking://resources/project/b.md",
        "error": {
          "code": "NOT_FOUND",
          "message": "Resource not found: viking://resources/project/b.md"
        }
      }
    ]
  }
}
```

**返回字段**：`items`（逐项更新结果；目标无语义记录仍计入成功且 `tags_updated: false`）、`failed`（真实失败项 `{uri, error: {code, message}}`）。常见错误：`400 INVALID_ARGUMENT`（`uris` 超出 1–50 或 `mode` 非法）。

**SDK**：Python `client.batch_set_tags(uris, tags=..., mode=..., recursive=..., options=...)` · TypeScript `client.batchSetTags(uris, tags, options)` · Go `client.BatchSetTags(ctx, uris, tags, opts)`

## 相关文档

- [资源与 Watch API](resources.md) · [HTTP API 与 SDK 约定](overview.md) · [文件系统 API](filesystem.md)
- [检索 API](retrieval.md) · [系统与任务 API](system-and-ops.md) · [安全与隐私](../../concepts/security-and-privacy.md)
