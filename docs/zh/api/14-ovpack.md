# OVPack

OVPack API 用于导入、导出、备份和恢复 OpenViking 数据。

## 异步执行

四个接口默认在当前请求中返回文件或 URI。请求 JSON 显式传 `"wait": false` 时，返回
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

将当前账号的内容备份为只能通过 restore 恢复的 `.ovpack` 文件。备份包含
`viking://resources`、所有 `viking://user/{user_id}` 和 `viking://agent`。Session 会通过 user 命名空间下的
`user/{user_id}/sessions` 一起包含，不包含 `temp`、`queue` 等内部运行态数据。
`type=account` 只保存账号注册表。
用户 privacy 配置目录会包含在数据备份中，
其中可能有外部服务密钥。该接口仅允许 ROOT 或 ADMIN 调用。
设置 `include_vectors=true` 时，会额外导出兼容的纯 dense 向量快照；底层 index type 为 hybrid 时会拒绝导出向量快照。

ZIP 包含导出文件的内容，本身不提供备份加密。含 `agent` 的备份需要支持该范围的服务端来恢复。新版服务端仍可恢复仅含 `resources` 和 `user` 的 OVPack v3 备份。

备份是在线逐文件读取，不保证同一时刻的原子快照。需要严格一致性时，调用方应在备份窗口暂停写入。

数据备份无需配置账号存储，异步和分片备份也是如此。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| type | string | 否 | data | `data` 或 `account`；`full` 预留，返回 501 UNIMPLEMENTED |
| include_vectors | boolean | 否 | false | data 可选 dense 快照；account 接受 false 或 null，true 返回 400 |
| max_part_size | integer | 否 | - | data 为 v3 每片未压缩载荷的目标字节数；account 为每片最终 ZIP 的最大字节数 |
| wait | boolean | 否 | true | 传 false 提交异步备份 |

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
ov backup ./backups/account.ovpack --type account
ov backup ./backups/account-sharded --type account --max-part-size 256MB
```

`type` 选择业务域：`data`（备份默认）或 `account`。
`full` 仅预留：备份和恢复均在任务入队或写入前返回 HTTP 501 `UNIMPLEMENTED`，
错误信息为 `OVPack type full is not implemented`（full 尚未实现）。
两者复用现有 OVPack 字节流、v3 分片和异步任务接口。
data 的 `include_vectors` 默认为 false；account 备份接受省略、false 或 null，
传入 true 返回 HTTP 400。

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

### 账号包

在现有接口通过 `type=account` 选择账号。账号操作要求当前账号的 ROOT 或 ADMIN
权限及已配置的账号存储。账号操作不访问内容与向量库；异步下载沿用现有产物存储。

```text
POST /api/v1/pack/backup
POST /api/v1/pack/restore
```

备份请求：

```json
{"type":"account","wait":false}
```

```json
{"type":"account","max_part_size":268435456,"wait":false}
```

恢复省略 `type` 时按 manifest 推断，显式指定的类型必须与包内类型一致。
`on_conflict` 和 `vector_mode` 仅用于数据；显式指定 `type=account` 时传入
任一参数（包括 null）均在入队前返回 HTTP 400。省略类型的异步恢复由 worker
读取包并校验，非法参数记录为任务失败；提交任务时不下载上传文件。

```json
{"temp_file_id":"<id>","wait":false}
```

```json
{"temp_file_id":"<id>","type":"data","on_conflict":"overwrite","vector_mode":"recompute","wait":false}
```

manifest 记录业务 `type` 与校验。`_ovpack/account.jsonl` 不耦合向量记录；
分片按顺序存储账号片段，校验各片段及拼接后的完整快照。
旧数据包未声明 `type` 时按 data 处理。账号包不包含内容、向量或 ACL 记录。

账号分片以 `max_part_size * 0.8` 作为载荷目标，并延伸到完整 JSONL 行的末尾。
最终 ZIP 必须不超过原始 `max_part_size`，超限候选在发布前重新拆分。
单条记录仍超限时可拆为字节片段，恢复先按序拼接，再解码和校验完整快照。
limit 小到无法容纳 ZIP 元数据时明确报错；bundle manifest 保留原始 limit。

本地分片导出与备份接受调用方预建的空目录，先临时写入，完成后最后发布 manifest。
失败时清理本次产物，可对同一路径重试；非空目录或同目录并发导出会被拒绝，保留已有文件。

文件格式示例（组记录必须先于该组的成员记录）：

```jsonl
{"kind":"openviking.account","version":1,"account_id":"source"}
{"type":"user","user_id":"alice","role":"user","frozen_files":[]}
{"type":"group","group_id":"team"}
{"type":"membership","group_id":"team","user_id":"alice"}
```

恢复在注册表写入前完整校验文件。单包沿用现有大小上限，较大快照使用分片。
拒绝凭证和额外记录字段，保留空组。
已有用户密钥和目标独有用户/组保留；快照用户恢复角色，快照组恢复精确成员。
补建用户没有 API Key。快照 account_id 必须与当前认证账号一致，ROOT 也不能绕过；
可恢复到另一实例中的同名账号，跨账号恢复在读取目标状态前拒绝。
首次修改前直接从账号存储读取目标状态，绕过 Redis 缓存，每批最多写入 100 条，
每批提交成功后异步等待 100ms。
冻结变更同样每批最多 100 条且整批原子；先解除所有多余冻结，再添加缺失冻结。
每个冻结批次只读改写一次文件注册表，或提交一个 SQL 事务。
读取和写入不组成原子事务。运维必须跨调用方和实例串行执行账号恢复，并暂停身份管理写入；
不提供后端级恢复互斥。中断可能留下部分身份修改；排除原因后提交新的恢复请求，
使用同一文件且省略 on_conflict，每次重新读取状态并计算剩余差集。
fail/overwrite/skip 只用于数据包。
GLOBAL 和冻结设置限制见 [指南](../guides/09-ovpack.md)。

```bash
ov backup ./backups/account.ovpack --type account
ov restore ./backups/account.ovpack
ov restore ./backups/account-sharded
```

SDK 沿用现有方法：Python `backup_ovpack(to, type="account")`，
Go `BackupOVPack(ctx, to, &PackOptions{Type: "account"})`，
TypeScript `backupOVPack(to, undefined, {type: "account"})`；
恢复方法也接受可选类型。

账号恢复先完整校验包，再恢复用户和组，最后应用冻结设置。数据单独备份和恢复。

---

### restore_ovpack

将 `backup_ovpack` 生成的备份包恢复到目标账号内对应的 URI 根目录。普通 import 不接受备份包。
向量处理遵循 `vector_mode`；user 命名空间下的 session 文件只恢复文件状态，不触发向量化。
该接口仅允许 ROOT 或 ADMIN 调用，并恢复当前账号下包内所有用户路径。

`on_conflict=overwrite` 替换备份声明的 scope：缺失路径会创建，同路径会覆盖，这些 scope 内
包中没有的旧路径会删除；其他 scope 和被排除的运行态、控制文件保留。不自动备份或回滚旧内容，
需要保底时先备份目标。中断后使用相同包重新发起 overwrite 恢复。任务可能保留
`target_may_be_partial: true`，直到包括索引在内的终态成功。
`skip` 仍是 scope root 级跳过，但返回前也会完整校验 manifest、内容 checksum 和向量元数据。
损坏的备份不会因为 `skip` 而返回成功。

数据恢复不修改账号注册表，也不读取旁边的账号快照文件。
账号恢复只恢复身份和冻结设置。
身份合并及冻结文件限制见 [OVPack 指南](../guides/09-ovpack.md)。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| temp_file_id | string | 否 | - | 单文件备份 `.ovpack` 临时上传文件 ID（与多文件参数互斥） |
| manifest_temp_file_id | string | 否 | - | 多文件备份 `manifest.json` 的临时上传文件 ID（需与 `part_temp_file_ids` 同时传入） |
| part_temp_file_ids | string[] | 否 | - | 按 `part_index` 顺序排列的各分片 `.ovpack` 临时上传文件 ID 列表 |
| type | string | 否 | 包内类型 | `data` 或 `account`；必须与包内类型一致；`full` 返回 501 UNIMPLEMENTED |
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
