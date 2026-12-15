# OVPack

OVPack API 用于导入、导出、备份和恢复 OpenViking 数据。

## 全量备份（仅 ROOT）

全量备份包含所有已注册账号的身份、用户组、账号设置、内容、ACL、冻结文件策略、
MCP 文档和 live-context 绑定。部署配置、API Key、watch 控制文件和派生关系不在包内。
恢复保留目标已有 API Key 和目标独有身份，替换已保存账号的内容范围、设置和 MCP 文档。
设置和 MCP 连接信息可能包含秘密，应按源存储的要求保护备份。

以下接口均同步执行，仅支持具备账号管理能力的鉴权模式，并要求 ROOT。
`api_key` 模式使用 ROOT API Key。完整 HTTP 路由如下：

| 方法 | 路径 | 输入 | 返回 |
|---|---|---|---|
| POST | `/api/v1/pack/full-dump/backup` | JSON `{"include_vectors":true,"max_part_size":268435456}`，或 `{}` 使用默认值 | 下载 `openviking-full-dump.zip` |
| POST | `/api/v1/pack/full-dump/upload` | Multipart `file`，可选 `upload_mode=local\|shared` | `result.temp_file_id` |
| POST | `/api/v1/pack/full-dump/restore` | JSON `{"temp_file_id":"...","maintenance":true}` | `result.restored=true` |

默认包含向量；`max_part_size` 限制内部 OVPack 分片，不限制外层 ZIP。
ZIP 仅使用未压缩的普通文件，根目录包含 `full-dump.json`。恢复拒绝压缩条目、重复路径、
符号链接和不安全路径，并在修改账号前验证所有逻辑包及校验和。
解压前限制最多 100,000 个条目（包含清单）、64 MiB 中央目录、32 MiB `full-dump.json`。
归档文件必须与清单完全一致，多余或缺失文件均拒绝；在这些限制内支持 ZIP64。备份执行相同限制。
local 和 shared 上传均受 `temp_upload.shared_max_size_bytes` 限制，默认 512 MiB；
`max_part_size` 不会改变外层 ZIP 的上传上限。
恢复在成功或提供者失败后删除解压目录和 shared 下载产生的本地临时副本。
上传源文件保留至临时存储 TTL 清理，文件仍存在时可使用相同 `temp_file_id` 重试；
TTL 清理为尽力执行，`ttl_seconds=0` 会禁用过期清理。
打包期间需为备份目录和 ZIP 预留磁盘空间，
ZIP 完成后立即删除备份目录，下载期间只保留 ZIP。正常完成、断连、发送失败和取消时均执行清理。
进程被强制终止仍需运维清理残留；恢复也需预留暂存空间。
客户端和代理超时应覆盖整个操作。这些接口不支持 `wait=false` 或任务下载。

跨账号 CLI 操作使用 `ov backup --full` 和 `ov restore --full`，仍然仅允许 ROOT 执行；
`--sudo` 在全量模式下选择 ROOT Key。不带 `--full` 时保持原有 OVPack 行为。
全量备份默认包含向量，可用 `--include-vectors=false` 排除。
全量模式要求 `--wait=true`。普通备份和全量备份均支持 `--max-download-mbps`
（默认 20 MB/s，设为 0 则不限速）。全量恢复不接受 `--on-conflict` 或 `--vector-mode`。
CLI 和 Python/Go/TypeScript SDK 的全量备份下载统一使用以下目标路径规则：
空路径表示当前目录；已有目录下写入 `openviking-full-dump.zip`；文件路径没有 `.zip`
后缀时追加（例如 `name.bin` → `name.bin.zip`）；自动创建缺失的父目录。
SDK 返回实际路径，CLI 的 `file` 字段返回该路径。
TypeScript `restoreFullDump` 要求 `fs.openAsBlob`（建议 Node.js 20+）进行文件支持的上传。
缺少该能力会在上传前报错，不再将整份 ZIP 读入 Buffer；其他 SDK 方法保留既有的
Node.js 18 兼容行为。服务端上传大小上限仍然生效。

备份前停止所有写入、后台任务及外部存储写入，以保证一致性。恢复期间一直停止写入，
直到成功或完成重试。`maintenance=true` 只是调用者声明，不会自动暂停任务。
恢复可能在失败前部分生效，不提供跨提供者事务回滚；保持 ZIP 不变并在停写状态下重试。

```bash
ov backup ./full-dump.zip --full --sudo --max-part-size 256MB
ov restore ./full-dump.zip --full --sudo --maintenance
```

`--sudo` 使用配置中的 `root_api_key`；当前 API Key 已是 ROOT 时可省略。

Python 异步和同步客户端提供 `backup_full_dump(path, include_vectors=True,
max_part_size=None)`、`restore_full_dump(path, maintenance=True)`。
Go 提供 `BackupFullDump(ctx, path, opts)`（nil opts 默认包含向量）、
`RestoreFullDump(ctx, path, true)`；TypeScript 提供
`backupFullDump(path, true, {maxPartSize})`、`restoreFullDump(path, true)`。
传入明确的本地 ZIP 文件路径。备份返回路径，恢复返回 `{"restored":true}`，
SDK 自动使用专用 ROOT 上传接口。

### backup_full_dump

`POST /api/v1/pack/full-dump/backup` 将所有已注册账号打包为全量备份 ZIP 下载。
仅允许 ROOT 执行，调用前停止所有写入。

| JSON 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| include_vectors | boolean | 否 | true | 包含兼容的向量快照 |
| max_part_size | integer | 否 | null | 内部 OVPack 分片最大字节数，必须为正数；不限制外层 ZIP |

请求体必须为 JSON 对象，`{}` 使用默认值，不接受未知 JSON 字段。
成功返回 HTTP 200，`Content-Type: application/zip`，附件文件名为
`openviking-full-dump.zip`，不使用标准 JSON 响应包。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/pack/full-dump/backup \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"include_vectors":true,"max_part_size":268435456}' \
  --output full-dump.zip
```

### upload_full_dump

`POST /api/v1/pack/full-dump/upload` 暂存全量备份 ZIP，供恢复接口使用。
仅允许 ROOT 执行，全量备份应使用此专用上传接口。

| Multipart 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| file | file | 是 | - | 全量备份 ZIP |
| upload_mode | string | 否 | `temp_upload.default_mode` | `local` 或 `shared`；共享模式要求已配置共享存储 |

两种上传模式均受前述上传大小限制。成功返回标准 JSON 响应包，其中包含临时文件 ID：

```json
{"status":"ok","result":{"temp_file_id":"uploaded-file-id"}}
```

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/pack/full-dump/upload \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -F "file=@full-dump.zip" \
  -F "upload_mode=local"
```

### restore_full_dump

`POST /api/v1/pack/full-dump/restore` 从已上传 ZIP 恢复所有已备份账号。
仅允许 ROOT 执行，直到成功或完成重试前持续停止所有写入，接口不会自动暂停写入。

| JSON 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| temp_file_id | string | 是 | - | 全量备份上传接口返回的非空临时文件 ID |
| maintenance | boolean | 是 | - | 必须为 `true`，声明写入持续停止 |

不接受未知 JSON 字段。成功返回标准 JSON 响应包：

```json
{"status":"ok","result":{"restored":true}}
```

恢复失败可能已部分生效。临时文件仍存在时可使用同一份未修改的上传文件重试，
重试期间继续停止写入。逻辑恢复前和恢复期间均遵循前述 ZIP 校验与清理规则。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/pack/full-dump/restore \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"temp_file_id":"uploaded-file-id","maintenance":true}'
```

## 异步执行

本节仅适用于普通导出、导入、备份和恢复，不适用于全量备份接口。
这四个接口默认在当前请求中返回文件或 URI。请求 JSON 显式传 `"wait": false` 时，返回
`result.task_id`，使用 `GET /api/v1/tasks/{task_id}` 查询处理结果。
异步导入和恢复通过 `POST /api/v1/resources/temp_upload` 上传文件时传
`upload_mode=shared`。文件写入和所需的索引完成后，任务结果返回 URI。

异步导出和备份完成后，任务结果包含 `download_path`、`filename` 和 `size`（字节数）。
提交者使用原有鉴权向 `download_path` 发起 GET 请求下载包，包随成功任务保留 24 小时。
CLI 的 `export`、`backup`、`import`、`restore` 默认等待。
传 `--wait false` 时，命令输出任务 ID 后退出，可用 `ov task status <task_id>` 查结果。
异步导出和备份省略本地输出路径，例如 `ov export viking://resources/project --wait false`。

## API 参考

备份和导出会保留包内的隐藏文件。以 `.` 开头的文件和目录子树跳过向量校验、快照和恢复重算。
普通目录下的 `.abstract.md` 和 `.overview.md` 仍用于该目录的 L0/L1。

### export_ovpack

将资源树导出为 `.ovpack` 文件。

#### 1. API 实现介绍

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

**代码入口**：
- `openviking/server/routers/pack.py:export_ovpack` - HTTP 路由
- `openviking/service/pack_service.py` - 核心服务实现
- `crates/ov_cli/src/handlers.rs:handle_export` - CLI 处理

#### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | string | 是 | - | 要导出的 Viking URI |
| include_vectors | boolean | 否 | false | 导出纯 dense 向量快照；底层 index type 为 hybrid 时会拒绝 |
| max_part_size | integer | 否 | - | 启用多文件分片模式时的单片最大字节数（例如 `268435456`）；未传时按单文件导出，超 `pack.max_single_file_bytes`（默认 256MB）会报错提示分片 |
| wait | boolean | 否 | true | 是否等待处理完成；传 `false` 立即返回 `task_id` |

**权限要求**：ROOT、ADMIN 或 USER

#### 3. 使用示例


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

**CLI**

```bash
# 导出资源
ov export viking://resources/my-project/ ./exports/my-project.ovpack

# 导出 dense 向量快照
ov export viking://resources/my-project/ ./exports/my-project.ovpack --include-vectors
```


**响应示例**

此接口直接返回文件流（`Content-Type: application/zip`），不返回 JSON 包装体。

---

### import_ovpack

导入 `.ovpack` 文件。

#### 1. API 实现介绍

将 `.ovpack` 文件导入到指定位置，用于恢复或迁移数据。ROOT、ADMIN 和 USER 角色均可使用，仍受常规 URI 访问控制约束。

**处理流程**：
1. 验证用户权限
2. 解析上传的 `.ovpack` 文件
3. 校验 manifest 元数据、路径、文件和目录集合、文件大小和 checksum
4. 应用 `on_conflict`
5. 导入资源到目标位置，并按 `vector_mode` 恢复兼容向量或安排重新向量化

**代码入口**：
- `openviking/server/routers/pack.py:import_ovpack` - HTTP 路由
- `openviking/service/pack_service.py` - 核心服务实现
- `crates/ov_cli/src/handlers.rs:handle_import` - CLI 处理

#### 2. 接口和参数说明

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

#### 3. 使用示例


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

**CLI**

```bash
# 导入 .ovpack 文件
ov import ./exports/my-project.ovpack viking://resources/imported/

# 显式冲突策略
ov import ./exports/my-project.ovpack viking://resources/imported/ --on-conflict overwrite

# 要求恢复兼容 dense 向量快照
ov import ./exports/my-project.ovpack viking://resources/imported/ --vector-mode require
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

### backup_ovpack

Live Context 挂载处理留待未来 `dump all data` / full 编排采用，不提供对外选项：普通 data
备份不读取挂载索引，普通恢复保留目标索引。内部能力默认关闭，全量编排仍未实现。

公开备份不采集路径 ACL，也不开放 ACL 参数。

将当前账号的内容备份为只能通过 restore 恢复的 `.ovpack` 文件。备份包含
`viking://resources`、所有 `viking://user/{user_id}` 和 `viking://agent`。Session 会通过 user 命名空间下的
`user/{user_id}/sessions` 一起包含，不包含 `temp`、`queue` 等内部运行态数据，也不包含
用户账号或用于登录 OpenViking 的 API Key。用户 privacy 配置目录会包含在备份中，其中可能有外部服务密钥。
该接口仅允许 ROOT 或 ADMIN 对只有一个管理员用户的账号调用，多用户账号会被拒绝。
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

### restore_ovpack

公开的数据恢复沿用目标 ACL，不开放 ACL 恢复参数。

将 `backup_ovpack` 生成的备份包恢复到目标账号内对应的 URI 根目录。普通 import 不接受备份包。
向量处理遵循 `vector_mode`；user 命名空间下的 session 文件只恢复文件状态，不触发向量化。
该接口仅允许 ROOT 或 ADMIN 对只有一个管理员用户的账号调用，多用户账号会被拒绝。
恢复范围为当前账号下包内所有用户路径。

`on_conflict=overwrite` 替换备份声明的 scope：缺失路径会创建，同路径会覆盖，这些 scope 内
包中没有的旧路径会删除；其他 scope 和被排除的运行态、控制文件保留。不自动备份或回滚旧内容，
需要保底时先备份目标。中断后使用相同包重新发起 overwrite 恢复。任务可能保留
`target_may_be_partial: true`，直到包括索引在内的终态成功。
`skip` 仍是 scope root 级跳过，但返回前也会完整校验 manifest、内容 checksum 和向量元数据。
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

### 下载异步导出或备份文件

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

## 相关文档

- [OVPack 指南](../guides/09-ovpack.md) - 格式、迁移和操作流程
- [快照](11-snapshot.md) - 工作区版本管理
- [临时上传](02-resources.md#temp-upload) - 上传待导入的包
