---
description: 读取 L0/L1/L2 内容、下载原始字节、带 CAS 校验的单文件与批量写入，以及管理目录索引与检索标签的 HTTP API 与 SDK 参考。
---

# 内容 API

读取 L0/L1/L2 内容、下载原始二进制文件、使用乐观并发控制（CAS）执行单文件或批量写入，以及维护目录语义索引与检索标签。认证方式、客户端初始化、标准响应格式与错误码见 [HTTP API 与 SDK 约定](overview.md)。

## 端点总览

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/v1/content/abstract?uri={uri}` | 读取目录 L0 摘要或文件已存储的 L2 摘要 |
| GET | `/api/v1/content/overview?uri={uri}` | 读取目录 L1 概览 |
| GET | `/api/v1/content/read?uri={uri}` | 读取文本文件（L0/L1/L2），支持按行切片与 `timestamp_version` |
| GET | `/api/v1/content/download?uri={uri}` | 下载文件原始字节流（`application/octet-stream`） |
| POST | `/api/v1/content/write` | 写入单个文本文件，支持 CAS 与索引刷新 |
| POST | `/api/v1/content/batch-write` | 在同一目录下批量写入文件，支持 CAS 与合并索引刷新 |
| POST | `/api/v1/content/ensure_directory_index` | 摘要缺失时写入兜底 L0，并确保目录已有摘要层已建索引 |
| POST | `/api/v1/content/set_tags` | 为单个文件或目录设置检索标签 |
| POST | `/api/v1/content/batch_set_tags` | 为 1–50 个 URI 批量设置检索标签 |

## 读取摘要与概览

`GET /api/v1/content/abstract?uri={uri}` · `GET /api/v1/content/overview?uri={uri}`

- **`abstract`**（`uri`：必填文件或目录 Viking URI）：目录返回 `.abstract.md` 中的 L0 摘要（不含 OKF 文件头，默认上限 256 字符，非 token 数）；文件返回其 L2 向量记录中已存储的 `abstract`，不读取正文也不现场生成。文件 URI 不再回退到父目录——摘要未设置时返回 `""`，文件不存在或未建 L2 索引时返回 `NOT_FOUND`，且文件摘要可能滞后于最新正文。
- **`overview`**（`uri`：必填目录 Viking URI）：返回目录 `.overview.md` 中的 L1 概览（不含 OKF 文件头）。

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/content/abstract?uri=viking://resources/docs/" -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/content/overview?uri=viking://resources/docs/" -H "X-API-Key: your-key"
```

**Python SDK**

```python
abstract = client.abstract(uri="viking://resources/docs/")
overview = client.overview(uri="viking://resources/docs/")
```

**TypeScript SDK**

```typescript
const abstract = await client.abstract("viking://resources/docs/");
const overview = await client.overview("viking://resources/docs/");
```

**Go SDK**

```go
abstract, err := client.Abstract(ctx, "viking://resources/docs/")
overview, err := client.Overview(ctx, "viking://resources/docs/")
```

**响应**

两个端点均在 `result` 中返回摘要字符串：

```json
{"status": "ok", "result": "Documentation for the project API, covering authentication and endpoints."}
```

## 读取与下载文件

`GET /api/v1/content/read?uri={uri}` · `GET /api/v1/content/download?uri={uri}`

| 查询参数 | 类型 | 必填 | 默认值 | 适用范围与说明 |
|---|---|---|---|---|
| `uri` | string | `read` 必填；`download` 除非传签名 MCP `?token=` 否则必填 | — | 文件 Viking URI；`read` 还接受 32 位十六进制向量记录 `id`（由 `stat()` 返回） |
| `offset` | integer | 否 | `0` | 仅 `read`：起始行号（从 0 开始） |
| `limit` | integer | 否 | `-1` | 仅 `read`：读取行数（`-1` 表示读到末尾） |
| `with_meta` | boolean | 否 | `false` | 仅 `read`：读取前绕过缓存执行 stat 并返回 `meta.timestamp_version`（Python：`with_meta`，TS：`withMeta`，Go：`ReadMeta()`） |
| `raw` | boolean | 否 | `false` | 仅 `read`：跳过脱敏、`MEMORY_FIELDS` 过滤与实时上下文工具执行；`privacy.restore=true` 时还原 Skill/Session 占位符（Python：`client.read_raw(uri)`） |

**契约说明**：
- **目录与二进制拦截（`read`）**：传入目录返回 `400 INVALID_ARGUMENT`，`details` 为 `{"resource": "<uri>", "expected": "file", "actual": "directory"}`。已知二进制扩展名（图片、音视频、PDF、Office 文档、压缩包、可执行文件等）即使传 `raw=true` 也返回 `400 INVALID_ARGUMENT`，`details` 为 `{"resource": "<uri>", "expected": "text", "actual": "binary"}`；请改用 `GET /api/v1/content/download?uri={uri}`。`.svg`、`.ts` 等文本格式不受影响。
- **`with_meta` 与 `timestamp_version`**：HTTP 响应始终带 `meta`（默认 `null`）。开启 `with_meta=true` 时，`meta.timestamp_version` 由底层 `modTime` 派生为 Unix 毫秒整数（按行切片与隐私投影均保留；实时 MCP 输出或版本不可用时为 `null`）。S3 仅保留秒级精度且读取不阻塞写入，版本不是唯一修订号，元信息与正文也不是原子快照（需要字节级一致性时可在 `batch_write` 组合 `expected_sha256`）。Python/TS 开启后返回 `{content, meta}`（`meta["timestamp_version"]` / `meta.timestampVersion`）；Go 使用 `ReadMeta()`。
- **作用域、实时上下文、ID 与隐私**：公开 URI 支持 `resources`、`user`、`agent` 作用域（会话文件用 `viking://user/{user_id}/sessions/...` 或个人目录别名 `viking://~/sessions/...`；旧 `viking://session/...` 及 `temp`、`queue` 返回 `INVALID_URI`）。完整读取实时上下文（`raw=false`、`offset=0`、`limit=-1`）追加 `## Live Result`，分页读取不执行工具。32 位十六进制 `id` 通过异步向量索引解析（未索引或已删除返回 `NOT_FOUND`）。脱敏与还原规则（`privacy.mode`、`auto_strict`、`privacy.restore`）见[安全与隐私](../../concepts/security-and-privacy.md)。
- **下载响应**：`GET /api/v1/content/download?uri={uri}` 返回 HTTP `200` 与原始字节（`Content-Type: application/octet-stream`、`Content-Disposition: attachment; filename*=UTF-8''<filename>`），不使用标准响应格式。

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/content/read?uri=viking://resources/docs/api.md&with_meta=true" -H "X-API-Key: your-key"
curl --get "http://localhost:1933/api/v1/content/download" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/images/logo.png" -o logo.png
```

**Python SDK**

```python
doc = client.read(uri="viking://resources/docs/api.md", with_meta=True)
raw_bytes = client.download_bytes("viking://resources/images/logo.png")
```

**TypeScript SDK**

```typescript
const doc = await client.read("viking://resources/docs/api.md", 0, -1, { withMeta: true });
const rawBytes = await client.downloadBytes("viking://resources/images/logo.png");
```

**Go SDK**

```go
content, err := client.Read(ctx, "viking://resources/docs/api.md", 0, -1)
rawBytes, err := client.DownloadBytes(ctx, "viking://resources/images/logo.png")
```

**响应**

```json
{"status": "ok", "result": "# API Documentation\n\nFull content of the file.", "meta": {"timestamp_version": 1796601600123}}
```

## 单文件写入

`POST /api/v1/content/write`

写入文本文件并刷新关联的语义产物与向量索引。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `uri` | string | 是 | — | 目标文件 URI |
| `content` | string | 是 | — | UTF-8 文本内容 |
| `mode` | string | 否 | `"replace"` | `"replace"` 覆盖/创建；`"append"` 追加/创建；`"create"` 为 `"replace"` 兼容别名 |
| `expected_timestamp_version` | integer | 否 | `null` | 乐观并发 CAS 版本（非负整数，`0` 有效）；在写锁内通过绕过缓存的后端 stat 校验 |
| `wait` | boolean | 否 | `false` | 是否等待文件摘要与向量刷新完成（父目录刷新仍异步执行） |
| `defer_processing` | boolean | 否 | `false` | 优先于 `wait`；只落盘正文（及可选快照）不派发索引（状态 `"deferred"`，后续调用 `reindex()`） |
| `processing_mode` | string | 否 | `"semantic_and_vectors"` | `"semantic_and_vectors"` 或 `"vectors_only"`（拒绝已移除的 `regenerate_semantics`/`revectorize`） |
| `use_snapshot` | boolean | 否 | `false` | 在内容锁内为写入文件保存快照 |
| `tags` / `tag_mode` | string[] / string | 否 | `null` / `"replace"` | 随首次向量 upsert 写入的 `k=v` 标签；`"replace"`、`"append"` 或 `"clear"`（`clear` 忽略 `tags`） |
| `acl` / `resolve_conflicts` | object / bool | 否 | `null` / `false` | 目标文件直接 ACL；`resolve_conflicts=true` 标记人工冲突解决 |
| `timeout` / `telemetry` | float / bool | 否 | `null` / `false` | `timeout` 已废弃并忽略；`telemetry` 返回操作遥测数据 |

**契约说明**：
- **CAS（`expected_timestamp_version`）**：版本不一致或文件缺失在落盘正文、快照或任务前即返回 `409 CONFLICT`，`details` 含 `{"conflict_type": "timestamp_version_mismatch", "expected_timestamp_version": ..., "actual_timestamp_version": ...}`（缺失或不可用时为 `null`）。拒绝字符串、布尔、浮点与负数；目录目标在 CAS 前返回 `400 INVALID_ARGUMENT`。CacheFS 在 `v2` 命名空间保留毫秒精度（从 `v1` 写入节点滚动升级期间应绕过查询缓存直至全部写入节点升级完成）。
- **目标与扩展名限制**：自动创建父目录。新建文件仅允许文本扩展名（`.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.toml`、`.py`、`.js`、`.ts`）。已安装 Skill（含 `resources/` 与 `memories/`）须通过 [Skills API](skills.md) 修改。已存在的 `.abstract.md`/`.overview.md` 可修改正文（只提交正文保留 OKF 元数据，提交完整 OKF 须与存量一致；仅重建目录 L0/L1 向量），不能通过公共 API 新建。
- **任务与延迟处理**：仅 `wait=false` 且 `defer_processing=false` 时创建持久任务并返回 `task_id`（通过 `GET /api/v1/tasks/{task_id}` 轮询）。`defer_processing=true` 禁止组合生效的 `tags`/`acl` 更新或 `resolve_conflicts=true`。只保存文件的命名空间（`viking://system/`）返回 `"skipped"` 且不支持 `reindex()`。正文提交后若索引失败，已写入正文仍可读。

**HTTP API**

```bash
curl -X POST "http://localhost:1933/api/v1/content/write" \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/docs/api.md","content":"# Updated API\n","mode":"replace","expected_timestamp_version":1796601600123,"tags":["team=search"]}'
```

**Python SDK**

```python
res = client.write(uri="viking://resources/docs/api.md", content="# Updated API\n", mode="replace", options={"tags": ["team=search"], "tag_mode": "replace"})
```

**TypeScript SDK**

```typescript
const res = await client.write("viking://resources/docs/api.md", "# Updated API\n", { tags: ["team=search"], tagMode: "replace" });
```

**Go SDK**

```go
res, err := client.Write(ctx, "viking://resources/docs/api.md", "# Updated API\n", &openviking.WriteOptions{Mode: "replace", Tags: []string{"team=search"}, TagMode: "replace"})
```

**响应**

默认异步模式（`wait=false`）包含 `task_id`；同步模式（`wait=true`）省略 `task_id`：

```json
{
  "status": "ok",
  "result": {"uri": "viking://resources/docs/api.md", "root_uri": "viking://resources/docs", "context_type": "resource", "mode": "replace", "written_bytes": 14, "content_updated": true, "semantic_status": "complete", "vector_status": "complete"}
}
```

## 批量写入

`POST /api/v1/content/batch-write`

在同一个已存在的 Resource 或 Memory 目录（`root_uri`）下，持所有目标文件的精确锁批量写入并在写完后合并刷新一次语义与向量索引。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `root_uri` | string | 是 | — | 包含全部目标的已存在 Resource 或 Memory 目录 |
| `operations` | array | 是 | — | 待校验并执行的写入项（规范 URI 不可重复，须属同一 context type） |
| `wait` | boolean | 否 | `true` | 是否等待 `content_batch_write` 任务完成（`false` 返回 `task_id`） |
| `use_snapshot` | boolean | 否 | `false` | 释放锁前将成功写入合并保存为一个快照 |
| `processing_mode` | string | 否 | `"semantic_and_vectors"` | 整批统一模式（`"semantic_and_vectors"` 或 `"vectors_only"`） |
| `defer_processing` | boolean | 否 | `false` | 正文提交后直接完成任务、不派发索引队列（拒绝生效的 `tags`/`acl` 与 `resolve_conflicts=true`） |
| `skip_conflicts` | boolean | 否 | `false` | 跳过 CAS/存在性/目录校验失败的目标并写入 `conflicts`，兼容项继续写入 |
| `timeout` / `telemetry` | float / bool | 否 | `null` / `false` | `timeout` 已废弃并忽略；`telemetry` 返回操作遥测数据 |

**单个写入项（`operations[]`）**：`uri`（必填），`content`（UTF-8）与 `content_base64`（仅 Resource 支持）二选一，`mode`（`replace`/`append`/`create`/`upsert`，默认 `replace`），`expected_sha256`（小写 64 位十六进制），`expected_timestamp_version`（非负整数，可与 `expected_sha256` 合用），`if_absent`（bool，不能与 `expected_sha256`、`expected_timestamp_version` 或 `append` 同用），`resolve_conflicts`（bool，仅对已有 Resource Markdown 的 `replace`/`create` 生效并更新 `has_conflict`/`conflict_num`），`tags`、`tag_mode`、`acl`（需 `manage` 权限）。

**契约说明**：
- Resource 目标允许任意安全扩展名；Memory 目标仅支持文本扩展名与 UTF-8 `content`。无应用层条数或体积上限。
- 先获取整批目标精确锁并完成全部 CAS/存在性检查，再执行写入；目录目标返回 `INVALID_ARGUMENT`（开启 `skip_conflicts=true` 时计入 `conflicts` 并跳过）。同目录下不同文件可并行写入；父目录刷新按直接父目录异步合并提交一次。
- 只保存文件的命名空间无论 `defer_processing` 取值均返回 `"skipped"`。若正文已提交但异步刷新入队失败，请用最终正文以 `replace`/`create`/`upsert` 重试，切勿盲目重放 `append`。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch-write \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"root_uri":"viking://resources/wiki","operations":[{"uri":"viking://resources/wiki/new.md","content":"# New page\n","mode":"upsert"}],"wait":true}'
```

**Python SDK**

```python
res = client.batch_write(root_uri="viking://resources/wiki", operations=[{"uri": "viking://resources/wiki/new.md", "content": "# New page\n", "mode": "upsert"}], wait=True)
```

**TypeScript SDK**

```typescript
const res = await client.batchWrite("viking://resources/wiki", [{ uri: "viking://resources/wiki/new.md", content: "# New page\n", mode: "upsert" }]);
```

**Go SDK**

```go
body := "# New page\n"
res, err := client.BatchWrite(ctx, "viking://resources/wiki", []openviking.BatchWriteOperation{{URI: "viking://resources/wiki/new.md", Content: &body, Mode: "upsert"}}, nil)
```

**响应**

```json
{
  "status": "ok",
  "result": {"root_uri": "viking://resources/wiki", "created": ["viking://resources/wiki/new.md"], "updated": [], "unchanged": [], "semantic_status": "complete", "vector_status": "complete"}
}
```

## 目录索引与标签

`POST /api/v1/content/ensure_directory_index` · `POST /api/v1/content/set_tags` · `POST /api/v1/content/batch_set_tags`

| 端点 | 必填请求体字段 | 可选字段与行为 |
|---|---|---|
| `POST /api/v1/content/ensure_directory_index` | `uri`（已存在目录）、`fallback_abstract`（非空） | `wait`（默认 `true`；`false` 入队并返回 `task_id`）、`telemetry`。仅当 `.abstract.md` 与 `.overview.md` 均缺失时写入 L0；不调用 LLM 补齐缺失索引；仅作用于当前目录，需目录写权限。 |
| `POST /api/v1/content/set_tags` | `uri` | `tags`（`k=v`；`append` 另支持按序有限十进制 `k+=number`/`k-=number`，缺失键按 `0` 处理，读改写非原子）、`mode`（`"replace"`/`"append"`/`"clear"`）、`recursive`（默认 `false`）、`telemetry`。兼容别名：`POST /api/v1/fs/attrs/set_tags`。 |
| `POST /api/v1/content/batch_set_tags` | `uris`（1–50 个 URI） | 同 `tags`、`mode`、`recursive`、`telemetry`。返回 `{items, failed}`；目标无语义记录仍计为成功项（`tags_updated=false`），仅真实异常进入 `failed`。 |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/content/ensure_directory_index -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/project/","fallback_abstract":"Compiled docs","wait":true}'
curl -X POST http://localhost:1933/api/v1/content/set_tags -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/project/","tags":["team=search","env=prod"],"mode":"replace","recursive":true}'
curl -X POST http://localhost:1933/api/v1/content/batch_set_tags -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uris":["viking://resources/project/a.md","viking://resources/project/b.md"],"tags":["used_count+=1"],"mode":"append"}'
```

**Python SDK**

```python
client.ensure_directory_index(uri="viking://resources/project/", fallback_abstract="Compiled docs", wait=True)
client.set_tags(uri="viking://resources/project/", tags=["team=search", "env=prod"], mode="replace", recursive=True)
client.batch_set_tags(["viking://resources/project/a.md", "viking://resources/project/b.md"], ["used_count+=1"], mode="append")
```

**TypeScript SDK**

```typescript
await client.ensureDirectoryIndex("viking://resources/project/", "Compiled docs", { wait: true });
await client.setTags("viking://resources/project/", ["team=search", "env=prod"], { mode: "replace", recursive: true });
await client.batchSetTags(["viking://resources/project/a.md", "viking://resources/project/b.md"], ["used_count+=1"], { mode: "append" });
```

**Go SDK**

```go
_, _ = client.EnsureDirectoryIndex(ctx, "viking://resources/project/", "Compiled docs", nil)
_, _ = client.SetTags(ctx, "viking://resources/project/", []string{"team=search", "env=prod"}, &openviking.SetTagsOptions{Mode: "replace", Recursive: true})
_, _ = client.BatchSetTags(ctx, []string{"viking://resources/project/a.md", "viking://resources/project/b.md"}, []string{"used_count+=1"}, &openviking.SetTagsOptions{Mode: "append"})
```

**响应**

`ensure_directory_index` 返回 `{"uri", "created_abstract", "indexed_levels", "vector_status"}`；`set_tags` 返回：

```json
{
  "status": "ok",
  "result": {"uri": "viking://resources/project/", "updated_uris": ["viking://resources/project/guide.md"], "tags": ["team=search", "env=prod"], "mode": "replace", "success_count": 1, "skipped_count": 0, "failed_count": 0, "tags_updated": true}
}
```

## 相关文档

- [资源与 Watch API](resources.md) · [HTTP API 与 SDK 约定](overview.md) · [文件系统 API](filesystem.md)
- [检索 API](retrieval.md) · [系统与任务 API](system-and-ops.md) · [安全与隐私](../../concepts/security-and-privacy.md)
