# 内容

内容 API 负责读取 L0/L1/L2 内容、写入文本，以及维护内容对应的语义和向量索引。

## API 参考

### abstract()

读取 L0 摘要，不包括 OKF 文件头。目录摘要的默认字符上限为 256；字符数不等于 token 数。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | Viking URI（必须是目录） |


**Python SDK**

```python
abstract = client.abstract(uri="viking://resources/docs/")
print(f"Abstract: {abstract}")
# Output: "Documentation for the project API, covering authentication, endpoints..."
```

**TypeScript SDK**

```typescript
const abstract = await client.abstract("viking://resources/docs/");
console.log(abstract);
```

**Go SDK**

```go
abstract, err := client.Abstract(ctx, "viking://resources/docs/")
if err != nil {
    return err
}
fmt.Println(abstract)
```

**HTTP API**

```
GET /api/v1/content/abstract?uri={uri}
```

```bash
curl -X GET "http://localhost:1933/api/v1/content/abstract?uri=viking://resources/docs/" \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov abstract viking://resources/docs/
```


**响应**

```json
{
  "status": "ok",
  "result": "Documentation for the project API, covering authentication, endpoints..."
}
```

---

### overview()

读取 L1 概览，适用于目录，不包括 okf 文件头。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | Viking URI（必须是目录） |


**Python SDK**

```python
overview = client.overview(uri="viking://resources/docs/")
print(f"Overview:\n{overview}")
```

**TypeScript SDK**

```typescript
const overview = await client.overview("viking://resources/docs/");
console.log(overview);
```

**Go SDK**

```go
overview, err := client.Overview(ctx, "viking://resources/docs/")
if err != nil {
    return err
}
fmt.Println(overview)
```

**HTTP API**

```
GET /api/v1/content/overview?uri={uri}
```

```bash
curl -X GET "http://localhost:1933/api/v1/content/overview?uri=viking://resources/docs/" \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov overview viking://resources/docs/
```


**响应**

```json
{
  "status": "ok",
  "result": "## docs/\n\nContains API documentation and guides..."
}
```

---

### read()

读取 L0/L1/L2 文件完整文本内容。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | Viking URI（如 `viking://resources/docs/api.md`）或 32 字符十六进制向量记录 `id`（由 `stat()` 返回） |
| offset | int | 否 | 0 | 起始行号（0 开始） |
| limit | int | 否 | -1 | 读取的行数，`-1` 表示读到结尾 |
| with_meta | bool | 否 | false | 读取包含 `timestamp_version` 的存储元信息；Python 用 `with_meta`，TypeScript 用 `withMeta`，Go 用 `ReadMeta()`，CLI 用 `--with-meta` |
| raw | bool | 否 | false | 跳过默认脱敏和 MEMORY_FIELDS 过滤，并按 Privacy 配置还原 Skill、Session 占位符；实时上下文节点只返回已存储的定义，不执行工具。Python 中使用 `client.read_raw(uri)`。 |

**说明**

- 完整读取实时上下文（`raw=false`、`offset=0`、`limit=-1`）时，返回节点定义和正文指引，并在 `## Live Result` 下追加工具执行结果；分页读取不执行工具。
- `read()` 只接受文件 URI。传入已存在的目录时返回 `INVALID_ARGUMENT`（HTTP `400`）。HTTP 响应的 `details` 包含 `expected: "file"`、`actual: "directory"` 和目标 `resource` URI，客户端可据此改用目录列表接口，无需解析错误消息。
- `read()`（含 `raw=true`）会按常见二进制拓展名拦截二进制文件（图片、音视频、PDF、Office 文档、压缩包、可执行文件等），返回 `INVALID_ARGUMENT`（HTTP `400`）与 `details: {"resource": "<uri>", "expected": "text", "actual": "binary"}`，并提示改用 `GET /api/v1/content/download` 或 `ov get` 下载原文件。文本格式（如 `.svg` 和 `.ts`）不受影响。
- 除 Viking URI 外，还可以传入 `stat()` 返回的 32 字符十六进制文件 `id`。服务端通过向量索引查找对应 URI 并执行相同的权限校验。由于索引是异步生成的，新返回的 ID 可能暂时无法解析；对应向量记录被删除后，按 ID 查询也会失败。这两种情况下，服务端都会返回 `NOT_FOUND`，并提示数据可能尚未索引或已经删除。
- 公开 URI 参数接受 `resources`、`user` 和 `agent` 作用域。访问 session 文件时，使用 `viking://user/{user_id}/sessions/{session_id}/messages.jsonl`，或表示当前用户的 `viking://~/sessions/{session_id}/messages.jsonl`。旧的 `viking://session/...` 以及 `temp`、`queue` 等内部作用域会返回 `INVALID_URI`。
- 敏感信息的处理：默认读取（`raw=false`）保留已有占位符，并按 `privacy.mode` 对残留的已登记明文脱敏；普通文件仅在 `auto_strict` 下自动脱敏。当 `raw=true` 时，跳过自动脱敏，并在 `privacy.restore=true` 时自动还原 Skill、Session 中的占位符（只影响返回内容，不修改存储文件），详见[隐私配置](../concepts/13-privacy.md)。

**Python SDK**

```python
content = client.read(uri="viking://resources/docs/api.md")
print(f"Content:\n{content}")

result = client.read("viking://resources/docs/api.md", with_meta=True)
if result.meta["timestamp_version"] is not None:
    client.write(
        "viking://resources/docs/api.md", result.content + "\nUpdated.",
        options={"expected_timestamp_version": result.meta["timestamp_version"]},
    )
```

**TypeScript SDK**

```typescript
const content = await client.read("viking://resources/docs/api.md", 0, -1);
console.log(content);

const result = await client.read("viking://resources/docs/api.md", 0, -1, {
  withMeta: true,
});
if (result.meta.timestampVersion !== null) {
  await client.write("viking://resources/docs/api.md", result.content + "\nUpdated.", {
    expectedTimestampVersion: result.meta.timestampVersion,
  });
}
```

**Go SDK**

```go
content, err := client.Read(ctx, "viking://resources/docs/api.md", 0, -1)
if err != nil {
    return err
}
fmt.Println(content)

result, err := client.ReadMeta(ctx, "viking://resources/docs/api.md", 0, -1)
if err != nil {
    return err
}
if result.Meta.TimestampVersion != nil {
    _, err = client.Write(ctx, "viking://resources/docs/api.md", result.Content+"\nUpdated.", &openviking.WriteOptions{
        ExpectedTimestampVersion: result.Meta.TimestampVersion,
    })
    if err != nil {
        return err
    }
}
```

**HTTP API**

```
GET /api/v1/content/read?uri={uri}&with_meta=true
```

```bash
curl -X GET "http://localhost:1933/api/v1/content/read?uri=viking://resources/docs/api.md&with_meta=true" \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov read viking://resources/docs/api.md
ov read viking://resources/docs/api.md --with-meta -o json
# 用上一步返回的 meta.timestamp_version 做条件写入。
ov write viking://resources/docs/api.md --content "Updated." --expected-timestamp-version 1796601600123
```


**响应**

```json
{
  "status": "ok",
  "result": "# API Documentation\n\nFull content of the file...",
  "meta": {
    "timestamp_version": 1796601600123
  }
}
```

`meta.timestamp_version` 是底层文件修改时间对应的 Unix 毫秒时间戳整数。
默认 `meta` 为 `null`；设置 `with_meta=true` 后，先绕过缓存读取新鲜元数据，再读取正文。
普通读取不会为版本信息增加 stat。按行截取、Privacy
还原和可见内容投影仍返回底层文件的版本；实时 MCP 输出替换内容时，版本为 `null`。

Python 和 TypeScript 的 `read()` 默认返回字符串；设置 `with_meta=True` 或
`withMeta: true` 后返回 `ReadResult`，包含 `content` 和 `meta`，当前为
`meta["timestamp_version"]`（TypeScript 为 `meta.timestampVersion`）。
Go 保留返回字符串的 `Read()`，使用 `ReadMeta()` 返回 `ReadResult`。
版本不可用时为 `None` / `null` / `nil`，
不能用于版本校验；省略 `expected_timestamp_version` 就是不带版本条件的写入。
版本过期时返回 `CONFLICT`（HTTP 409），SDK 保留冲突详情。文件元数据也包含
`timestamp_version`，原有 `modTime` 格式保持不变。本地文件保留毫秒精度；
S3 使用后端现有的秒级修改时间乘以 1000，同一秒内的多次修改可能得到相同版本。
它不是唯一修订标识。读取不锁定写入，因此元数据和正文不保证来自同一个原子快照。

---

### write()

写入文件，并自动刷新相关语义与向量。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | 要写入的文件 URI |
| content | str | 是 | - | 要写入的新内容 |
| mode | str | 否 | `replace` | `replace` 覆盖已有文件、缺失时创建；`append` 追加已有文件、缺失时创建；`create` 是 `replace` 的兼容别名 |
| wait | bool | 否 | `false` | 是否等待后台语义/向量刷新完成 |
| use_snapshot | bool | 否 | `false` | 在内容锁内为写入文件保存快照|
| defer_processing | bool | 否 | `false` | 对支持索引的命名空间，只保存正文，不派发语义或向量处理；FILE_ONLY 处理行为不变 |
| timeout | float | 否 | None | 已废弃：仅为兼容旧请求保留，传入值会被忽略；HTTP 超时使用客户端配置 |
| tags | string[] | 否 | 未设置 | 写入文件的显式检索标签，例如 `["team=search", "env=prod"]` |
| tag_mode | string | 否 | `replace` | 标签更新方式：`replace` 覆盖、`append` 按 key 合并、`clear` 清空已有标签且不要求传 `tags` |
| resolve_conflicts | bool | 否 | false | 解决冲突 |
| expected_timestamp_version | integer | 否 | None | 写入前要求版本匹配带版本读取返回的时间戳版本 |

**说明**

- `expected_timestamp_version` 在写锁内通过绕过缓存的后端 stat 校验。版本变化或目标缺失时返回 `CONFLICT`（HTTP 409），不会写正文、快照或索引任务。不传、`null` 或 `""` 时保持原有逻辑；`0` 是有效版本。
- 时间戳 CAS 失败的 `details` 包含 `conflict_type="timestamp_version_mismatch"`、`expected_timestamp_version` 和 `actual_timestamp_version`（目标缺失或版本不可用时为 null）。批量返回的 `conflicts` 也保留这些信息。
- 已安装 Skill 的文件通过 Skill 专用接口修改，包括包内 `resources/` 和 `memories/` 目录下的文件。此规则适用于 `wait` 和 `defer_processing` 的全部组合。
- `replace`、`append` 和作为兼容别名的 `create` 都会在目标缺失时创建文件；`append` 会以传入内容作为新文件的初始内容，其他情况下 `create` 与 `replace` 完全相同。目录始终会被拒绝。
- 使用任意模式创建缺失文件时，都只允许以下文本类扩展名：`.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.toml`、`.py`、`.js`、`.ts`。所有写入模式都会自动创建父目录。
- 已存在的 `.abstract.md` / `.overview.md` 可以修改正文，但不能通过公共 API 创建；只提交正文时会保留现有 OKF metadata，提交完整 OKF 时 metadata 必须与存量值一致。未知 metadata 字段会静默丢弃。sidecar 正文写入只重建该目录实际存在的 L0/L1 向量，不触发语义重新生成。
- 只有 `wait=false` 且 `defer_processing=false` 时，单文件写入才会登记文件写入任务。接口保存正文后返回任务编号 `task_id`。
- 设置 `wait=true` 后，接口在本次请求内保存文件、生成该文件的摘要并更新搜索索引，完成后返回。目录摘要沿用原有的累计变化阈值。达到阈值时，接口将父目录刷新作为独立任务提交到语义队列。入队后即可返回，由后台更新目录摘要。
- `defer_processing=true` 优先于 `wait`。接口只保存正文，并在指定 `use_snapshot=true` 时在同一写锁内保存快照。支持索引的目录会返回 `semantic_status=deferred` 和 `vector_status=deferred`。需要通过搜索找到新内容时，可执行 `reindex()`。推迟处理不能与实际生效的标签或访问权限更新、`resolve_conflicts=true` 合用。
- 两种直接写入方式都省略 `task_id`。`viking://system/` 等只保存文件的目录会将两项索引状态都标记为 `skipped`，此类目录不支持重建索引。
- 可通过 `processing_mode` 选择要执行的索引工作。接口会拒绝已经移除的 `regenerate_semantics` 和 `revectorize` 参数。
- 如果正文已保存，随后刷新文件自身的索引失败，接口会返回错误，已写入的正文仍可读取。
- 提供非空 `tags` 时，标签会在该文件首次向量 upsert 时写入，而非在处理完成后再单独更新。省略 `tags`，或显式传 `tags: []` 配合 `tag_mode: "replace"`，都不会修改已有标签。使用 `tag_mode: "clear"` 可清空全部已有标签，且 `clear` 会忽略同时传入的标签值。
- `resolve_conflicts=true` 表示编辑目的是进行冲突解决。


**Python SDK**

```python
result = client.write(
    uri="viking://resources/docs/api.md",
    content="# Updated API\n\nFresh content.",
    mode="replace",
    options={"tags": ["team=search", "env=prod"], "tag_mode": "replace"},
)
print(result["root_uri"])
```

**TypeScript SDK**

```typescript
await client.write("viking://resources/docs/new.md", "# New document\n", {
  tags: ["team=search", "env=prod"],
  tagMode: "replace",
});
```

**Go SDK**

```go
result, err := client.Write(
    ctx,
    "viking://resources/docs/api.md",
    "# Updated API\n\nFresh content.",
    &openviking.WriteOptions{
        Mode: "replace",
        Tags: []string{"team=search", "env=prod"},
        TagMode: "replace",
    },
)
if err != nil {
    return err
}
fmt.Println(result["root_uri"])
```

**HTTP API**

```
POST /api/v1/content/write
```

```bash
curl -X POST "http://localhost:1933/api/v1/content/write" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "uri": "viking://resources/docs/api.md",
    "content": "# Updated API\n\nFresh content.",
    "mode": "replace",
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

**CLI**

```bash
ov write viking://resources/docs/api.md \
  --content $'# Updated API\n\nFresh content.' \
  --tags team=search,env=prod \
  --tag-mode replace
```


**`wait=true` 且刷新完成时的响应**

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
    "semantic_status": "complete",
    "vector_status": "complete",
    "queue_status": null
  }
}
```

---

### batch_write()

在一个 Resource 或 Memory 目录下写入多个文件；全部写完后，再统一刷新一次受影响的语义与向量索引。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `root_uri` | string | 是 | - | 包含所有写入目标的已存在 Resource 或 Memory 目录 |
| `operations` | array | 是 | - | 要校验并执行的文件写入 |
| `wait` | boolean | 否 | `true` | 是否等待语义/向量刷新 |
| `use_snapshot` | boolean | 否 | `false` | 释放内容锁前，将成功写入的文件合并保存为一个快照 |
| timeout | float | 否 | None | 已废弃：仅为兼容旧请求保留，传入值会被忽略；HTTP 超时使用客户端配置 |
| `telemetry` | boolean/object | 否 | `false` | 是否返回操作遥测信息 |
| `processing_mode` | string | 否 | `semantic_and_vectors` | 整批统一的处理模式：`semantic_and_vectors` 或 `vectors_only` |
| `defer_processing` | boolean | 否 | `false` | 对支持索引的命名空间，只保存文件，不派发语义和向量处理；后处理由调用方安排。FILE_ONLY 处理行为不变 |
| `skip_conflicts` | boolean | 否 | `false` | 保留 revision 或存在性校验冲突的目标，返回冲突详情，同时继续执行兼容的 operation |

每个 operation 包含：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `uri` | string | 是 | 位于 `root_uri` 下的目标文件 URI |
| `content` | string | 条件必填 | UTF-8 文本；与 `content_base64` 必须且只能提供一个 |
| `content_base64` | string | 条件必填 | Base64 编码的字节；Memory 目标不支持 |
| `mode` | string | 否 | `replace`（默认）、`append`、`create` 或 `upsert` |
| `expected_sha256` | string | 否 | 要求已有文件字节匹配指定的小写 SHA-256 digest |
| `expected_timestamp_version` | integer | 否 | 在批量锁内、任何写入之前校验文件时间戳版本；不传、`null` 或 `""` 时不校验 |
| `if_absent` | boolean | 否 | 仅在目标不存在时创建；不能与 `expected_sha256`、`expected_timestamp_version` 或 `append` 同时使用 |
| `resolve_conflicts` | boolean | 否 | 将这次替换标记为对已有 Resource Markdown 的人工冲突解决 |
| `tags` | string[] | 否 | - | 该文件的显式检索标签 |
| `tag_mode` | string | 否 | `replace` | 该文件标签写入方式：`replace`、`append` 或 `clear` |
| `acl` | object | 否 | - | 该文件的直接 ACL；需要该文件的 manage 权限 |

**说明**

- 不设置 operation 数量、单文件大小或总内容大小的应用层上限。
- 所有目标必须是 `root_uri` 下的文件、属于同一 context type，且 canonical URI 不能重复。
- Resource 目标允许任意安全文件扩展名；Memory 目标仍使用文本扩展名白名单，且不接受二进制内容。
- `create`、`replace`、`upsert` 是“写成请求最终正文”的兼容写法：文件存在时覆盖，缺失时创建。`append` 在文件存在时追加，文件缺失时以请求正文创建文件。
- `processing_mode` 对整个 batch 生效，不能在不同 operation 中混用语义模式；`vectors_only` 不刷新父目录语义，只维护变化文件的向量。
- `tags`、`tag_mode` 与 `acl` 按 operation 生效；tags 会随该文件首次向量 upsert 写入，`clear` 不要求传 `tags` 并会忽略同时传入的标签值。
- `expected_sha256` 和 `if_absent` 会在整批目标锁持有期间校验。设置 `skip_conflicts=true` 后，校验失败的目标会进入 `conflicts` 且不会被覆盖；权限、传输和实际写入失败仍然报错。
- `expected_timestamp_version` 使用相同的冲突处理方式，整批校验完成后才开始写入；可与 `expected_sha256` 合用，要求两项校验都通过。
- `resolve_conflicts=true` 会比较新旧 Markdown、保留冲突历史，并更新 `has_conflict` 与 `conflict_num` 标签。它对 `replace` 及其兼容别名 `create` 生效，只接受文本正文，且不能与 `defer_processing` 同时使用；目标不存在、不是 Resource Markdown，或 mode 为 `append` / `upsert` 时仍按普通写入处理。
- 整批先获取所有目标文件的精确锁，再校验并写入。同一目录下不同文件的写入可以并行，同一文件的写入以及父目录删除、移动仍会冲突。文件锁保护批量写入及其关联的处理，目录刷新另行执行。
- 批量写入按直接父目录安排独立刷新。同一批对同一父目录的变更合计一次提交。父目录刷新沿用 `write()` 的规则。
- 底层 I/O 中途失败时，本批次较早完成的写入仍可能已经可见。
- 已存在的 `.abstract.md` / `.overview.md` 可以 replace 或 append；系统会保留并校验受保护的 OKF metadata，并只重建对应目录实际存在的 L0/L1 向量。
- `semantic_status` 和 `vector_status` 表达此次批量写入所跟踪的语义和向量工作。父目录刷新在独立的后台任务中完成。
- 每个成功请求都会创建一个持久化 `content_batch_write` Task。未启用延迟处理时，会向 QueueFS 的 `ContentWrite` 队列写入一条根消息；默认 SQLite QueueFS 会持久化该消息，显式配置 `backend=memory` 时进程退出后不保留。`wait=false` 在入队后返回 `task_id`，`wait=true` 等待 Task 终态并移除 `task_id`。
- 对支持索引的命名空间，设置 `defer_processing=true` 后不会产生 `ContentWrite`、`Semantic` 或 `Embedding` QueueFS 消息；正文提交后 Task 会被直接完成。`wait=false` 返回已经处于终态的 `task_id`，`wait=true` 读取相同终态结果并移除 `task_id`。同时设置 `use_snapshot=true` 时，会在 Task 完成前为成功写入的文件生成一次快照。调用方需另行安排后处理，例如执行 `reindex()`；该模式拒绝实际的 tags/ACL 更新及 `resolve_conflicts=true`。
- FILE_ONLY 批写在 `defer_processing` 为 true 或 false 时都保持原有行为：语义/向量状态为 `skipped`，仍通过一条 `ContentWrite` 根消息完成 Task，不执行索引处理。`wait=false` 在入队后返回，`wait=true` 等待该 Task 完成。命名空间及参数校验仍然生效，FILE_ONLY 目标不支持 reindex。
- 若正文已提交但异步刷新入队失败，正文不会回滚。可使用相同最终正文通过 `replace`、`create` 或 `upsert` 重写；不要直接重放已经成功过的 `append`，否则会重复追加。

**Python SDK**

```python
result = client.batch_write(
    root_uri="viking://resources/wiki",
    operations=[
        {
            "uri": "viking://resources/wiki/new.md",
            "content": "# 新页面\n",
            "mode": "upsert",
        },
        {
            "uri": "viking://resources/wiki/existing.md",
            "content": "# 更新后的页面\n",
            "mode": "replace",
            "resolve_conflicts": True,
        },
    ],
    wait=True,
)
```

**TypeScript SDK**

```typescript
const result = await client.batchWrite("viking://resources/wiki", [
  {
    uri: "viking://resources/wiki/new.md",
    content: "# New page\n",
    mode: "upsert",
  },
]);
console.log(result);
```

**Go SDK**

```go
content := "# New page\n"
result, err := client.BatchWrite(ctx, "viking://resources/wiki", []openviking.BatchWriteOperation{
    {URI: "viking://resources/wiki/new.md", Content: &content, Mode: "upsert"},
}, nil)
if err != nil {
    return err
}
fmt.Println(result)
```

**HTTP API**

```
POST /api/v1/content/batch-write
```

```bash
curl -X POST http://localhost:1933/api/v1/content/batch-write \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "root_uri": "viking://resources/wiki",
    "operations": [
      {
        "uri": "viking://resources/wiki/new.md",
        "content": "# 新页面\n",
        "mode": "upsert"
      }
    ],
    "wait": true
  }'
```

**`wait=true` 且刷新完成时的响应**

```json
{
  "status": "ok",
  "result": {
    "root_uri": "viking://resources/wiki",
    "created": ["viking://resources/wiki/new.md"],
    "updated": [],
    "unchanged": [],
    "semantic_status": "complete",
    "vector_status": "complete",
    "queue_status": {
      "Semantic": {
        "processed": 1,
        "error_count": 0,
        "errors": []
      }
    }
  }
}
```

CLI 当前不直接提供批量写入命令。

---

### download()

以原始字节流下载文件，适用于图片、PDF 和其他非文本内容。响应使用 `application/octet-stream`，并通过 `Content-Disposition` 返回文件名。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `uri` | string | 是 | 要下载的文件 URI |

**Python SDK**

```python
from pathlib import Path

Path("logo.png").write_bytes(
    client.download_bytes("viking://resources/images/logo.png")
)
```

**TypeScript SDK**

```typescript
import { writeFile } from "node:fs/promises";

const bytes = await client.downloadBytes("viking://resources/images/logo.png");
await writeFile("logo.png", bytes);
```

**Go SDK**

```go
// Requires the os package.
data, err := client.DownloadBytes(ctx, "viking://resources/images/logo.png")
if err != nil {
    return err
}
if err := os.WriteFile("logo.png", data, 0600); err != nil {
    return err
}
```

**HTTP API**

```http
GET /api/v1/content/download?uri={uri}
```

```bash
curl --get http://localhost:1933/api/v1/content/download \
  -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/images/logo.png" \
  --output logo.png
```

**CLI**

```bash
ov get viking://resources/images/logo.png ./logo.png
```

**响应**

成功时返回 HTTP `200` 和文件原始字节，不使用标准 JSON 响应包：

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Disposition: attachment; filename*=UTF-8''logo.png

<binary body>
```

`ov get <uri> <local-path>` 通过上述 HTTP API 下载文件并写入本地路径。

---

### ensure_directory_index()

确保一个既有目录的语义索引就绪，保留已有 L0/L1 内容和标签。仅当 `.abstract.md` 和 `.overview.md` 都不存在时，使用 `fallback_abstract` 创建 L0。已有摘要保持不变，只补缺失索引，不调用 LLM。目标为文件、namespace 不支持语义索引、摘要为空或格式损坏、无权限时返回错误。

**Python SDK**

```python
result = client.ensure_directory_index(
    uri="viking://resources/project/",
    fallback_abstract="This is the compile generated folder",
    wait=True,
)
client.set_tags(
    uri="viking://resources/project/",
    tags=["compile_target=true"],
    mode="append",
    recursive=False,
)
```

TypeScript 对应 `client.ensureDirectoryIndex(uri, fallbackAbstract, { wait: true })`；Go 对应 `client.EnsureDirectoryIndex(ctx, uri, fallbackAbstract, nil)`，默认等待索引就绪。

**HTTP API**

```http
POST /api/v1/content/ensure_directory_index
Content-Type: application/json

{
  "uri": "viking://resources/project/",
  "fallback_abstract": "This is the compile generated folder",
  "wait": true
}
```

`uri` 和非空的 `fallback_abstract` 必填。`wait` 默认 `true`，返回时确认已有摘要对应的全部索引层可读取。`wait=false` 时缺失索引进入队列，结果包含 `task_id`；`indexed_levels` 只列出响应时已经可读取的层。接口检查目录写权限，不处理子目录。

**响应**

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

---

### set_tags()

设置用于检索过滤的显式标签。`replace` 替换已有标签，`append` 按输入顺序执行 `k=v`、`k+=number`、`k-=number`，`clear` 清空已有标签。算术操作使用有限十进制数，key 不存在时按 0 处理，结果允许为负数；该过程是读改写，不保证并发原子性。对目录设置 `recursive=true` 时会更新目录下的文件。

**Python SDK**

```python
result = client.set_tags(
    uri="viking://resources/project/",
    tags=["team=search", "env=prod"],
    mode="replace",
    recursive=True,
)

batch = client.batch_set_tags(
    ["viking://resources/project/a.md", "viking://resources/project/b.md"],
    ["used_count+=1"],
    mode="append",
)
```

**TypeScript SDK**

```typescript
const result = await client.setTags(
  "viking://resources/project/",
  ["team=search", "env=prod"],
  { mode: "replace", recursive: true },
);
const batch = await client.batchSetTags(
  ["viking://resources/project/a.md", "viking://resources/project/b.md"],
  ["used_count+=1"],
  { mode: "append" },
);
```

**Go SDK**

```go
result, err := client.SetTags(
    ctx,
    "viking://resources/project/",
    []string{"team=search", "env=prod"},
    &openviking.SetTagsOptions{Mode: "replace", Recursive: true},
)
batch, err := client.BatchSetTags(
    ctx,
    []string{"viking://resources/project/a.md", "viking://resources/project/b.md"},
    []string{"used_count+=1"},
    &openviking.SetTagsOptions{Mode: "append"},
)
```

**HTTP API**

```http
POST /api/v1/content/set_tags
POST /api/v1/content/batch_set_tags
Content-Type: application/json
```

```bash
curl -X POST http://localhost:1933/api/v1/content/set_tags \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "uri":"viking://resources/project/",
    "tags":["team=search","env=prod"],
    "mode":"replace",
    "recursive":true
  }'
```

`POST /api/v1/fs/attrs/set_tags` 是等价兼容路径，当前 Python、TypeScript、Go SDK 和 CLI 使用该路径。

批量接口接受 1～50 个 URI，返回 `items` 和 `failed`。目标没有语义记录时仍属于成功项，`tags_updated=false`；只有真实异常进入 `failed`。

**CLI**

```bash
ov set-tags viking://resources/project/ \
  --tags team=search,env=prod \
  --mode replace \
  --recursive

ov attrs batch-set-tags \
  viking://resources/project/a.md viking://resources/project/b.md \
  --tags used_count+=1 --mode append
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project/",
    "updated_uris": [
      "viking://resources/project/guide.md"
    ],
    "root_uri": "viking://resources/project/",
    "context_type": "resource",
    "tags": [
      "team=search",
      "env=prod"
    ],
    "mode": "replace",
    "success_count": 1,
    "skipped_count": 0,
    "failed_count": 0,
    "tags_updated": true
  }
}
```

`updated_uris` 是实际更新的语义记录 URI；目录递归更新时，`success_count`、`skipped_count` 和 `failed_count` 汇总各目标的处理结果。

---

### reindex()

对已经存储在 OpenViking 中的现有内容，校验并修复语义产物和/或向量索引。对于 resource 和 skill，reindex 会比较正式内容与已有向量记录：缺失或过期的记录会被重建，内容已不存在的孤儿向量会被删除，状态一致的记录会被跳过。只有完整读取两边状态后才允许删除；需要无条件重建现有内容时使用 `force=true`，但完整性检查仍会执行。

这个接口面向已有的 `viking://...` 内容，不负责导入新文件。常规导入请使用 [Resources](02-resources.md)。

**认证**

- `api_key` 模式下，共享区 `viking://resources/...` 需要 admin key；普通 user key 只能重建自己的 `viking://user/<user_id>/...`，也可以使用等价的 `viking://~/...` 家目录别名。root key 不能访问租户级数据 API。
- Python HTTP client / CLI：使用当前认证身份发起请求

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | 要重新索引的 Viking URI |
| mode | str | 否 | `vectors_only` | 重建模式：`vectors_only` 或 `semantic_and_vectors` |
| wait | bool | 否 | `true` | 是否等待任务完成 |
| force | bool | 否 | `false` | 是否跳过内容指纹比较并强制重新处理范围内全部 resource/skill 文件和目录 level |
| recursive | bool | 否 | `true` | 是否递归处理下级内容；resource/skill 的两种重建模式都遵守该参数 |
| tags | list[str] | 否 | `null` | 写入本次成功重建的全部向量记录。省略或空数组配合 `replace` 时保留已有 tags |
| tag_mode | str | 否 | `replace` | 标签写入模式：`replace`、`append` 或 `clear`；`clear` 不要求传 `tags` 并清空已有标签 |

HTTP 请求体会忽略未知字段，便于客户端与服务端在字段演进期间兼容。`uri` 可以使用其他 content API 支持的 OpenViking 路径变量，服务端会先解析再校验。

**支持的 URI 范围**

- `viking://`
- `viking://user`
- `viking://user/<user_id>`
- `viking://resources`
- `viking://resources/...`
- `viking://user/<user_id>/memories/...`
- `viking://user/<user_id>/skills`
- `viking://user/<user_id>/skills/<skill_name>`

`reindex()` 不支持会话命名空间。请求 `viking://session/...` 或
`viking://user/<user_id>/sessions/...` 会被拒绝；重建更大的 user 命名空间时，
session 子树会被跳过。

具体 user 根的 namespace reindex 会处理 `resources`、skill package、memory shard、peer 的 resources/memories，以及其他已索引的直属文件和自定义一级目录。宽范围操作使用分页浅层发现，跳过 session、privacy、内部 settings 与存储控制子树。带 actor-peer 视图的请求应指定明确可见的内容目标，因为更大的 namespace 无法提供完整的正式内容视图。

namespace 会结合正式内容和已有向量记录发现目标，并按受支持的 URI 前缀一次读取、复用完整的轻量向量记录清单，因此可以清理已经缺失的内容根。可重试错误或记录数量变化最多触发三次整份重读；读取不完整时不执行删除。直接请求已经缺失的目标仍返回 `NOT_FOUND`，应从仍存在的父范围或 namespace 清理其残留向量；具体内容请求不会扩大到兄弟范围。

memory 使用原文件的 L2，不再生成虚拟 `#chunk_NNNN` 记录。reindex 会清理全部孤儿记录和历史 chunk；显式文件请求也会清理自身旧 chunk。原 memory 文件处理失败时保留其已有 L2，名称类似 chunk URI 的真实文件也不会被误删。

memory 目录 L0/L1 分别要求有效且非空的 `.abstract.md`/`.overview.md` 来源。确认来源缺失或为空时删除该 level 的旧记录；IO 或格式错误时保留旧记录，增加 `failed_records` 并报告 warning。另一 level 与健康文件继续处理。

`semantic_and_vectors` 模式中，memory 目录目标先清理孤儿记录，再复用与 `add_resources` 相同的处理流程，并等待相关语义和向量任务完成。精确 memory 文件目标只重建自身 L2 和清理历史 chunk，不重新生成目录语义。

**模式说明**

- `vectors_only`：比较当前内容指纹与向量记录指纹，只重建缺失或过期的 L0/L1/L2；不会重写 `.abstract.md` 和 `.overview.md`
- `semantic_and_vectors`：先修复语义产物，再更新对应的 L0/L1/L2 向量

对于 `resource` 和 `skill`，`semantic_and_vectors` 会刷新目录/文件语义产物，包括 `.abstract.md` 和 `.overview.md`。对于 `memory`，它会重建当前已持久化 memory 子树的语义和向量。

resource/skill 的两种模式共用一次正式内容扫描和一次轻量向量记录读取。每个来源只读取一次，并在后续处理中复用。`force=true` 会跳过指纹相等判断并重新处理范围内全部可用 level；完整性检查仍然执行。

对 resource/skill 目录设置 `recursive=false` 时，两种模式都只处理目标目录自身的 L0/L1。直接子项只用于聚合目标目录，不会被扫描或重建。namespace 重建按子树执行，使用目录中已有的摘要和概览补建命名空间根目录的 L0/L1，并要求 `recursive=true`。memory 仍使用原有 reindex 链路。

传入非空 `tags` 时，标签会随 reindex 生成的向量记录在同一次写入中保存，不会在完成后额外调用 `set_tags`。目录或 namespace reindex 会把标签应用到本次成功重建的目录 L0/L1 和叶子 L2 记录。`replace` 覆盖已有标签，`append` 按 key 合并；`replace` 配合空数组时不修改已有标签。`clear` 不要求传 `tags`，会清空已有标签；即使同时传入标签值也会忽略。

子树 reindex 不是事务性操作。如果部分记录因缺少语义来源或 embedding 失败而未重建，只有成功写入的记录会更新标签。

**Python SDK**

```python
result = client.reindex(
    uri="viking://resources",
    mode="vectors_only",
    wait=False,
    options={
        "tags": ["team=search", "env=prod"],
        "tag_mode": "replace",
    },
)
print(result)
```

```python
result = client.reindex(
    uri="viking://user/default/skills",
    mode="semantic_and_vectors",
    force=True,
    wait=False,
)
print(result["status"])
```

**TypeScript SDK**

```typescript
console.log(await client.reindex("viking://resources/docs/", {
  force: true,
  tags: ["team=search"],
  tagMode: "append",
}));
```

**Go SDK**

传入非 `nil` 的 `ReindexOptions` 时，省略 `Wait` 使用 Go 的布尔零值 `false`；
只有 `opts=nil` 时 SDK 才会应用 `wait=true` 的默认值。

```go
result, err := client.Reindex(ctx, "viking://resources", &openviking.ReindexOptions{
    Mode: "vectors_only",
    Force: true,
    Tags: []string{"team=search"},
    TagMode: "replace",
})
if err != nil {
    return err
}
fmt.Println(result["status"])
```

**HTTP API**

```
POST /api/v1/content/reindex
```

不存在 `/api/v1/maintenance/reindex` 端点。请使用 `/api/v1/content/reindex`。

```bash
curl -X POST http://localhost:1933/api/v1/content/reindex \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{
    "uri": "viking://resources",
    "mode": "vectors_only",
    "wait": false,
    "force": true,
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

**CLI**

```bash
ov reindex viking://resources --mode vectors_only \
  --force --tags team=search,env=prod --tag-mode replace
```

使用 `--tag-mode clear` 且无需传 `--tags` 即可清空已有标签：

```bash
ov reindex viking://resources --mode vectors_only --tag-mode clear
```

```bash
ov reindex viking://user/default/skills --mode semantic_and_vectors --wait false
```

**异步响应（`wait=false`）**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources",
    "mode": "vectors_only",
    "object_type": "resource",
    "status": "accepted",
    "task_id": "task_xxx"
  }
}
```

使用返回的 task 查询后台任务：

```bash
curl -X GET http://localhost:1933/api/v1/tasks/task_xxx \
  -H "X-API-Key: your-admin-key"
```

Reindex 后台任务的 `task_type` 为 `admin_reindex`，`resource_id` 等于请求中的 `uri`，也可以这样列出：

```text
GET /api/v1/tasks?task_type=admin_reindex&resource_id=viking://resources
```

任务记录持久化在 `/local/{account_id}/_system/tasks/{user_id}/{task_id}.json`，服务重启后仍可查询。

**结果字段**

| 字段 | 说明 |
|------|------|
| status | 同步完成时为 `completed`，后台执行时为 `accepted` |
| uri | 解析路径变量后的请求 URI |
| object_type | 推断出的目标类型，例如 `resource`、`skill`、`memory`、`user_namespace`、`skill_namespace` 或 `global_namespace` |
| mode | 实际执行的 reindex 模式 |
| scanned_records | 被检查的记录或语义源数量 |
| rebuilt_records | 成功重建的向量记录数量 |
| deleted_records | 已确认没有对应内容并删除的向量记录数量 |
| unsupported_records | 因没有可用向量来源而跳过的记录数量 |
| failed_records | 重建失败的记录数量 |
| duration_ms | 同步执行耗时，单位毫秒 |
| warnings | 可恢复的单条记录级 warning |
| task_id | 后台任务 ID，仅 `wait=false` 时返回 |

**行为说明**

- Reindex 不会删除整个向量集合；它覆盖有效内容的向量记录，并只删除已确认没有对应内容的记录。
- 同一个 URI 和 owner 同时只能运行一个 reindex 任务。对同一目标的并发请求会返回 conflict。
- 对 resource 文件，文本文件在没有 summary 时可以使用文件正文；非文本文件需要已生成的 summary 或已有向量记录 fallback，否则会计为 unsupported。

**当前限制**

- Reindex 会使用当前系统中“尽可能可恢复”的输入进行重建，不保证所有场景都能逐字节回放历史当时的 embedding 输入。
- Memory 的 semantic reindex 基于当前已持久化的 memory 树，不会重建最初按时间顺序执行的记忆抽取流水线。

---

## 相关文档

- [文件系统](03-filesystem.md) - 目录与文件操作
- [检索](06-retrieval.md) - 语义搜索与模式搜索
- [后台任务](17-tasks.md) - 跟踪异步 reindex 任务
