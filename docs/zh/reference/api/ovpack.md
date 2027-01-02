---
description: OVPack 导出、导入、账号备份、恢复、异步下载以及 OpenViking Assets 解析与预检的 HTTP 与 SDK 接口参考。
---

# OVPack 与 Assets API

使用 `.ovpack` 归档打包、迁移、备份和恢复 OpenViking 数据，并在资源入库前校验 `openviking-assets/1` Manifest。

- **异步执行**：四个 `/api/v1/pack/*` 接口默认等待完成（`wait=true`）。传入 `"wait": false` 立即返回 `result.task_id`，再通过 `GET /api/v1/tasks/{task_id}` 轮询至 `completed` 并处理 `failed`/`cancelled`。异步导入和恢复须在 `POST /api/v1/resources/temp_upload` 上传时指定 `upload_mode=shared`。异步导出/备份产物自任务完成起保留 24 小时。
- **包格式与隐藏文件**：OVPack v3 ZIP 将用户文件存于 `<root>/files/`、元数据存于 `<root>/_ovpack/`（`manifest.json`、`index_records.jsonl` 与可选 `dense.f32`）。运行态字段（`id`、`uri`、`account_id`、`created_at`、`updated_at`、`active_count`）在导入时重新生成。导出与备份会保留范围内的隐藏文件，但以 `.` 开头的文件与目录子树跳过向量校验、快照和恢复期索引重建（普通目录下的 `.abstract.md` 与 `.overview.md` 仍用于 L0/L1）。
- **接口约定**：JSON 响应遵循[HTTP API 与 SDK 约定](overview.md)中的标准响应格式。操作流程见[OVPack 指南](../../features/ovpack.md)、[备份与恢复手册](../../operate/storage/backup-and-restore.md)和[资源指南](../../features/resources.md)。

## OVPack 导出与导入

导出/导入暂不支持实时上下文迁移。节点文件按普通文件处理，不迁移挂载记录；需要保留挂载关系时请使用备份/恢复。

### 导出 OVPack

`POST /api/v1/pack/export` · 权限：`USER / ADMIN / ROOT`（受 URI ACL 约束）

将指定 `viking://` 子树打包为 OVPack v3 单文件 ZIP 流或多分片归档包。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | `string` | 是 | — | 要导出的 Viking URI |
| `include_vectors` | Body | `boolean` | 否 | `false` | 导出纯 dense float32 向量快照；底层为 hybrid 索引时拒绝 |
| `max_part_size` | Body | `integer` | 否 | `null` | 多分片模式单片最大字节数（如 `268435456`）；省略为单文件模式，上限为 `pack.max_single_file_bytes`（默认 256 MiB） |
| `wait` | Body | `boolean` | 否 | `true` | 是否等待完成；传 `false` 转为异步并返回 `task_id` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/pack/export \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/my-project/","include_vectors":false,"wait":false}'
```

**返回示例**（`wait=false`；通过 `GET /api/v1/tasks/{task_id}` 轮询至 `completed`）

```json
{
  "status": "ok",
  "result": {
    "task_id": "ceee086a-542a-4e03-90d7-3381d872d249",
    "status": "accepted"
  }
}
```

**返回字段**：`wait=false` 时通过 `GET /api/v1/tasks/{task_id}` 轮询至 `completed`（处理 `failed`/`cancelled`）；单文件任务完成后返回 `download_path`、`filename` 与 `size`（字节），多分片任务返回 `manifest.download_path` 及 `parts[].{part_index,filename,size,sha256,download_path}`。`wait=true` 且未传 `max_part_size` 时直接返回 `Content-Type: application/zip` 字节流（不使用标准响应格式）；`wait=true` 且传 `max_part_size` 时返回包含 `task_id`、`kind: "openviking.ovpack.bundle"`、`manifest` 与 `parts[]` 的 JSON。常见错误：`400 INVALID_ARGUMENT`（hybrid 索引开启 `include_vectors`、超单文件上限或未知字段）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.export_ovpack(uri, to, include_vectors=..., max_part_size=...)` · TypeScript `client.exportOVPack(uri, to, includeVectors, options)` · Go `client.ExportOVPack(ctx, uri, to, opts)`

### 导入 OVPack

`POST /api/v1/pack/import` · 权限：`USER / ADMIN / ROOT`（新路径需 `parent` 的 `write`；覆盖已有目录需该目录 `manage`；覆盖 `viking://resources` 或 `viking://agent` 根需 `ROOT`）

导入通过 `POST /api/v1/resources/temp_upload` 上传的普通 `.ovpack` 包（拒绝备份包）。拒绝已废弃的 `vectorize`/`force` 字段，以及缺少 manifest、`format_version != 3`、`context_type` 不匹配或大小/`sha256`/`content_sha256` 校验失败的归档。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `parent` | Body | `string` | 是 | — | 目标父级 URI（顶层 `resources`/`agent` 包必须导入到 `viking://`） |
| `temp_file_id` | Body | `string` | 条件必填 | `null` | 单文件上传 ID（与多分片参数互斥） |
| `manifest_temp_file_id` | Body | `string` | 条件必填 | `null` | 多分片 `manifest.json` 上传 ID（需搭配 `part_temp_file_ids`） |
| `part_temp_file_ids` | Body | `string[]` | 条件必填 | `null` | 按 `part_index` 排序的各分片 `.ovpack` 上传 ID 列表 |
| `on_conflict` | Body | `string` | 否 | `"fail"` | `fail`（返回 `409 CONFLICT`）、`overwrite`（替换目标根）或 `skip`（目标根级跳过） |
| `vector_mode` | Body | `string` | 否 | `"auto"` | `auto`（兼容则恢复 dense 快照，否则重算）、`recompute` 或 `require` |
| `wait` | Body | `boolean` | 否 | `true` | 传 `false` 异步执行（上传须指定 `upload_mode=shared`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/pack/import \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"temp_file_id":"tmp_123","parent":"viking://resources/imported/","on_conflict":"fail","vector_mode":"auto","wait":false}'
```

**返回示例**（`wait=false`；任务完成或 `wait=true` 时返回 `{"uri": "viking://resources/imported/my-project/"}`）

```json
{
  "status": "ok",
  "result": {
    "task_id": "a7b8c9d0-1234-4567-89ab-cdef01234567",
    "status": "accepted"
  }
}
```

**返回字段**：通过 `GET /api/v1/tasks/{task_id}` 轮询至 `completed`（处理 `failed`/`cancelled`）获取 `result.uri`（`wait=true` 时直接返回 `{"uri": "..."}`）。dense 向量兼容性比对 provider、model、输入模式、query/document 参数与维度；Session 文件（`viking://user/{user_id}/sessions/...`）不触发向量化；`.abstract.md`/`.overview.md` 作为伴随语义文件恢复，`.relations.json` 被排除。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`409 CONFLICT`（`on_conflict="fail"` 冲突时返回 `error.details.resource`）。

**SDK**：Python `client.import_ovpack(file_path, parent, on_conflict=..., vector_mode=...)` · TypeScript `client.importOVPack(source, parent, options)` · Go `client.ImportOVPack(ctx, filePath, parent, opts)`

## 账号备份与恢复

### 全量备份与恢复（仅 ROOT）

全量备份与恢复面向**全部已注册账号**（含身份与用户组、账号配置、内容、ACL、冻结文件策略、MCP 文档与 Live Context 挂载绑定；不含部署配置、API Key、Watch 控制文件与派生关系——恢复保留目标已有 API Key、目标独有身份及其私有 MCP 注册表，替换已保存账号的内容、设置与 MCP 文档）。账号身份数据写入 `full-dump.json`（v3，紧凑 JSON，默认上限 256 MiB，由 `pack.full_dump_manifest_max_bytes` 控制）。MCP 文档与挂载记录分别写入每个账号数据包的 `_ovpack/mcps.json` 和 `_ovpack/live_context_nodes.jsonl`，与普通备份共用格式。旧版全量备份须重新生成。

全量接口仅允许 `ROOT` 调用，固定异步执行并返回 HTTP `202`（`{"status":"ok","result":{"task_id":"...","status":"accepted"}}`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/admin/full-backup` | JSON `{"max_part_size": 268435456}`（仅接受可选 `max_part_size`，固定异步含向量；传 `wait`/`include_vectors` 返回 `400`） |
| GET | `/api/v1/tasks/{task_id}` | 查询进度；备份完成返回 `result.download_path`，恢复完成返回 `result.restored=true` |
| GET | `/api/v1/pack/download/{task_id}` | 复用下载接口：分片与全量备份返回 `result.files[]`（`path`、`size`、`sha256`、`download_path`）；`/manifest` 下 `full-dump.json`，`/parts/{part_index}` 按 1 起序号下各文件 |
| POST | `/api/v1/admin/full-restore/upload` | Multipart `file`，固定使用 ROOT 管理暂存区 `viking://upload/.full-restore/`（拒绝 `upload_mode=local`，普通用户 temp 上传不可用于全量恢复），返回 `result.temp_file_id`（`full_restore_...`）。恢复任务成功后删除暂存文件，失败时保留以便重试 |
| POST | `/api/v1/admin/full-restore` | JSON `{"wait": false, "manifest_temp_file_id": "full_restore_...", "part_temp_file_ids": ["full_restore_..."]}`（按文件相对路径 ASCII 升序排列；拒绝 `wait=true`、`on_conflict`、`vector_mode`） |

- **限制与停写**：全量备份默认不限总大小与文件数（可选正数上限 `pack.full_dump_max_bytes` / `pack.full_dump_max_files`），单文件上限仍为 512 MiB（`temp_upload.shared_max_size_bytes`）。全量恢复目前仅支持启用独占工作区进程锁的本地 VikingFS 部署。提交备份或恢复前及整个排队执行期间须全程停写（写入阶段失败可能标记 `target_may_be_partial: true`，无自动回滚或重放，确认原任务终止后用同一归档重试）。
- **`trusted` 模式 ROOT 查询**：仅携带 Root API Key（省略账号/用户/角色头）即可完成上传、全量备份/恢复、任务查询与下载；恢复上传与提交须保持同一 owner。
- **CLI（全量操作使用 HTTP API 或 CLI；语言 SDK 提供账号级备份/恢复）**：

```bash
ov backup --full --sudo --max-part-size 256MB
ov task status <backup-task-id> --sudo
ov restore ./full-dump.ovpack --full --sudo        # 或传入目录 ./backup-directory
ov task status <restore-task-id> --sudo
```

### 备份账号

`POST /api/v1/pack/backup` · 权限：`ADMIN / ROOT`

将当前账号导出为仅用于恢复的 `.ovpack` 备份包，包含 `viking://resources`、所有 `viking://user/{user_id}`（含 `sessions` 及可能保存外部服务凭据的 privacy 配置目录）和 `viking://agent`，不含 `temp`、`queue`、用户账号及 OpenViking API Key。单账号备份仅允许 `ROOT` 或 `ADMIN` 对只有一个管理员用户的账号调用，多用户账号会被拒绝（全账号备份请由 `ROOT` 调用 `POST /api/v1/admin/full-backup`）。公开单账号备份包含 MCP 注册表（`_ovpack/mcps.json`）与全部 Live Context 挂载记录（`_ovpack/live_context_nodes.jsonl`），包括孤立记录；不采集路径 ACL，也不开放 ACL 或挂载参数。ZIP 包不加密且逐文件读取在线数据，备份期间须暂停所有写入，包括 MCP 注册、挂载与 Privacy 修改。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `include_vectors` | Body | `boolean` | 否 | `false` | 导出纯 dense float32 向量快照；hybrid 索引拒绝导出向量 |
| `max_part_size` | Body | `integer` | 否 | `null` | 多分片模式单片最大字节数；省略为单文件模式 |
| `wait` | Body | `boolean` | 否 | `true` | 是否等待完成；传 `false` 转为异步并返回 `task_id` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/pack/backup \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"include_vectors":false,"wait":false}'
```

**返回示例**（`wait=false`；通过 `GET /api/v1/tasks/{task_id}` 轮询至 `completed`）

```json
{
  "status": "ok",
  "result": {
    "task_id": "ceee086a-542a-4e03-90d7-3381d872d249",
    "status": "accepted"
  }
}
```

**返回字段**：异步、同步与分片响应契约与[导出 OVPack](#导出-ovpack)一致。`wait=true` 且未传 `max_part_size` 时返回 `Content-Type: application/zip` 字节流与 `Content-Disposition: attachment; filename="openviking-backup.ovpack"`。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`。

**SDK**：Python `client.backup_ovpack(to, include_vectors=..., max_part_size=...)` · TypeScript `client.backupOVPack(to, includeVectors, options)` · Go `client.BackupOVPack(ctx, to, opts)`

### 恢复备份

`POST /api/v1/pack/restore` · 权限：`ADMIN / ROOT`

将 `POST /api/v1/pack/backup` 生成的备份包恢复到当前账号对应作用域根目录。仅允许 `ROOT` 或 `ADMIN` 对只有一个管理员用户的账号调用，多用户账号会被拒绝。公开的数据恢复沿用目标 ACL，并从归档恢复 MCP 注册表与 Live Context 挂载记录，不开放 ACL 或挂载恢复参数。使用 `on_conflict=overwrite` 时，替换完整注册表集合及恢复作用域内的挂载记录，保留原始挂载字段与 Privacy 引用，不连接远端 MCP；空快照清除目标对应元数据。未声明 `backup_files` 的旧普通备份只恢复文件，保留目标注册表与挂载记录。数据恢复不创建用户账号、不恢复 API Key，迁移至新环境后需按相同 `user_id` 创建账号并签发新 API Key。新版服务端兼容仅含 `resources` 和 `user` 的 v3 备份；含 `agent` 的备份需支持该作用域的服务端。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `temp_file_id` | Body | `string` | 条件必填 | `null` | 单文件上传 ID（与多分片参数互斥） |
| `manifest_temp_file_id` | Body | `string` | 条件必填 | `null` | 多分片 `manifest.json` 上传 ID（需搭配 `part_temp_file_ids`） |
| `part_temp_file_ids` | Body | `string[]` | 条件必填 | `null` | 按 `part_index` 排序的各分片 `.ovpack` 上传 ID 列表 |
| `on_conflict` | Body | `string` | 否 | `"fail"` | `fail`（返回 `409 CONFLICT`）、`overwrite`（替换声明作用域）或 `skip`（作用域根目录级跳过） |
| `vector_mode` | Body | `string` | 否 | `"auto"` | `auto`、`recompute` 或 `require` |
| `wait` | Body | `boolean` | 否 | `true` | 传 `false` 异步执行（上传须指定 `upload_mode=shared`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/pack/restore \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"temp_file_id":"tmp_123","on_conflict":"overwrite","vector_mode":"auto","wait":false}'
```

**返回示例**（`wait=false`；任务完成或 `wait=true` 时返回 `{"uri": "viking://"}`）

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f3c1e2a-9b4d-4c81-a2f0-112233445566",
    "status": "accepted"
  }
}
```

**返回字段**：通过 `GET /api/v1/tasks/{task_id}` 轮询至 `completed`（处理 `failed`/`cancelled`）获取 `result.uri`（`"viking://"`）。`on_conflict="overwrite"` 会替换备份声明的作用域（缺失路径创建、同名路径覆盖、声明作用域内目标独有旧路径删除，未声明作用域与排除的运行态/控制文件保留），**不自动备份或回滚旧数据**——覆盖恢复前请先备份目标，中断后使用同一备份包重新发起 `overwrite` 恢复即可。异步任务在包括索引在内的终态成功前可能持续报告 `target_may_be_partial: true`。`on_conflict="skip"` 在完整校验 manifest、内容 checksum 和向量元数据后才执行作用域根级跳过（损坏的备份包始终失败）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`409 CONFLICT`、`412 FAILED_PRECONDITION`。

**SDK**：Python `client.restore_ovpack(file_path, on_conflict=..., vector_mode=...)` · TypeScript `client.restoreOVPack(source, options)` · Go `client.RestoreOVPack(ctx, filePath, opts)`

## 异步归档下载

### 下载单文件归档

`GET /api/v1/pack/download/{task_id}` · 权限：`USER / ADMIN / ROOT`（须与提交任务同身份；备份产物须 `ADMIN / ROOT`）

流式下载已完成的单文件异步导出或备份任务生成的 `.ovpack` ZIP 归档（自完成起保留 24 小时）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | `string` | 是 | — | 已完成的单文件导出或备份任务 ID |

**请求示例**

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249 \
  -H "X-API-Key: your-key" \
  --output archive.ovpack
```

**返回示例**

```http
HTTP/1.1 200 OK
Content-Type: application/zip
Content-Disposition: attachment; filename*=UTF-8''my-project.ovpack
Content-Length: 1048576

<ovpack binary stream>
```

**返回字段**：原始 `application/zip` 二进制流（不使用标准响应格式）。常见错误：`400 INVALID_ARGUMENT`（多分片任务请改用 manifest/分片端点）、`403 PERMISSION_DENIED`（下载备份无 `ADMIN`/`ROOT` 权限）、`404 NOT_FOUND`（任务不存在、属于其他身份或已过期）、`412 FAILED_PRECONDITION`（任务尚未完成）。

**SDK**：由各语言 SDK 的导出与备份方法自动调用。

### 下载分片任务 Manifest

`GET /api/v1/pack/download/{task_id}/manifest` · 权限：`USER / ADMIN / ROOT`（须与提交任务同身份；备份产物须 `ADMIN / ROOT`）

下载已完成的多分片（`max_part_size`）导出或备份任务的 `manifest.json` 描述文件。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | `string` | 是 | — | 已完成的多分片导出或备份任务 ID |

**请求示例**

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249/manifest \
  -H "X-API-Key: your-key"
```

**返回示例**（原始 `manifest.json`，不使用标准响应格式）

```json
{
  "kind": "openviking.ovpack.bundle",
  "format_version": 3,
  "bundle_id": "b1c2d3e4f5a6",
  "root": {
    "name": "my-project"
  },
  "max_part_size": 268435456,
  "total_parts": 2,
  "total_files": 120,
  "total_bytes": 419430400,
  "total_dense_count": 0,
  "parts": [
    {
      "part_index": 1,
      "filename": "part-0001.ovpack",
      "size": 268400000,
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "content_sha256": "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      "file_count": 70,
      "has_dense": false
    }
  ]
}
```

**返回字段**：原始 `application/json` 附带 `Content-Disposition` 附件头；`parts[]` 按从 1 开始的顺序给出各分片及 `sha256`/`content_sha256` 校验值。常见错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`（非分片任务、任务不存在、属于其他身份或已过期）、`412 FAILED_PRECONDITION`。

**SDK**：由各语言 SDK 的多分片导出与备份方法自动调用。

### 下载分片归档

`GET /api/v1/pack/download/{task_id}/parts/{part_index}` · 权限：`USER / ADMIN / ROOT`（须与提交任务同身份；备份产物须 `ADMIN / ROOT`）

流式下载已完成的多分片导出或备份任务的单个 `.ovpack` 分片；下载后应按 manifest 中的 `parts[].sha256` 校验完整性。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | `string` | 是 | — | 已完成的多分片导出或备份任务 ID |
| `part_index` | Path | `integer` | 是 | — | 从 1 开始的分片序号（对应 `parts[].part_index`） |

**请求示例**

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249/parts/1 \
  -H "X-API-Key: your-key" \
  --output part-0001.ovpack
```

**返回示例**

```http
HTTP/1.1 200 OK
Content-Type: application/zip
Content-Disposition: attachment; filename*=UTF-8''part-0001.ovpack
Content-Length: 268400000

<ovpack part binary stream>
```

**返回字段**：所请求分片的原始 `application/zip` 二进制流。常见错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`（`part_index` 不存在、任务缺失、属于其他身份或已过期）、`412 FAILED_PRECONDITION`。

**SDK**：由各语言 SDK 的多分片导出与备份方法自动调用。

## OpenViking Assets

供自定义客户端在资源入库前校验 `openviking-assets/1` Manifest 的只读接口；两个端点均不会克隆仓库、创建资源或启动同步任务。

### 解析资产 Manifest

`POST /api/v1/openviking-assets/resolve` · 权限：`USER / ADMIN / ROOT`

解析并校验自包含 Manifest（内联 `catalog`）或搭配 `catalog_yaml` 的 Manifest，返回标准化资产计划。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `manifest_yaml` | Body | `string` | 是 | — | Manifest 完整 YAML（`1`–`4,000,000` 字符） |
| `catalog_yaml` | Body | `string` | 否 | `null` | Catalog 完整 YAML（`1`–`4,000,000` 字符）；按名选择资产时必填，内联 `catalog` 时禁止传入 |
| `manifest_label` | Body | `string` | 否 | `"manifest.yaml"` | 错误信息中使用的 Manifest 标签（`1`–`1,024` 字符） |
| `catalog_label` | Body | `string` | 否 | `"catalog.yaml"` | 错误信息中使用的 Catalog 标签（`1`–`1,024` 字符） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/openviking-assets/resolve \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"manifest_yaml":"protocol: openviking-assets/1\ncatalog:\n  - name: openviking\n    connector: git\n    watch_interval: 1440\n    params:\n      repo_url: https://github.com/volcengine/OpenViking\n      branch: main\n"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "protocol": "openviking-assets/1",
    "manifest": "manifest.yaml",
    "catalog": "manifest.yaml",
    "assets": [
      {
        "name": "openviking",
        "connector": "git",
        "repo_url": "https://github.com/volcengine/OpenViking",
        "branch": "main",
        "auth_ref": null,
        "watch_interval": 1440.0,
        "locator": "github.com/volcengine/OpenViking",
        "git_ref": "main",
        "asset_id": "a1b2c3d4e5f6"
      }
    ]
  }
}
```

**返回字段**：`asset_id` 为由连接器、规范化 `locator` 与 `git_ref` 派生的 12 位稳定标识；`watch_interval` 单位为分钟；自包含 Manifest 的 `catalog` 回显 `manifest_label`。常见错误：`400 INVALID_ARGUMENT`（字段校验详情见 `error.details.validation_errors`），涵盖 YAML 语法错误、未知字段、`protocol` 非法、非空 `include`、`catalog`/`catalog_yaml` 冲突或缺失、引用不存在资产、连接器/URL/ref 非法或资产身份重复。

**SDK**：Python `client.resolve_openviking_assets(manifest_yaml, options=...)` · TypeScript `client.resolveOpenVikingAssets(manifestYaml, options)` · Go `client.ResolveOpenVikingAssets(ctx, manifestYAML, opts)`

### 预检 Git 仓库权限

`POST /api/v1/openviking-assets/preflight` · 权限：`USER / ADMIN / ROOT`

在服务端运行只读 `git ls-remote` 校验仓库与 ref 可读性。传入 `commit` 时仅验证远端 `HEAD` 可读，精确 SHA 在入库 fetch/checkout 阶段校验。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Body | `string` | 是 | — | 资产名称（`1`–`256` 字符） |
| `connector` | Body | `string` | 是 | — | 连接器类型，当前必须为 `"git"` |
| `repo_url` | Body | `string` | 是 | — | Git clone URL（`1`–`8,192` 字符） |
| `branch` | Body | `string` | 否 | `null` | 要验证的 branch 或 tag（`1`–`1,024` 字符）；省略时验证远端 `HEAD` |
| `commit` | Body | `string` | 否 | `null` | 40 位十六进制 commit SHA，与 `branch` 互斥 |
| `auth_config.username` | Body | `string` | 否 | `"oauth2"` | HTTP Basic 用户名（`1`–`256` 字符） |
| `auth_config.token` | Body | `string` | 否 | `null` | 一次性 Git token，通过子进程环境传递，不持久化且不回退到服务端凭据助手 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/openviking-assets/preflight \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"name":"private-repo","connector":"git","repo_url":"https://github.com/example/private-repo","branch":"main","auth_config":{"username":"oauth2","token":"ghp_example"}}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "private-repo",
    "connector": "git",
    "locator": "github.com/example/private-repo",
    "git_ref": "main",
    "accessible": true
  }
}
```

**返回字段**：`locator`（规范化仓库定位符）、`git_ref`（校验的 ref）、`accessible`（可读时为 `true`）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`（仓库不存在、凭据无效或无读取权限）、`404 NOT_FOUND`（仓库可读但 branch/tag 不存在）、`503 UNAVAILABLE`（DNS、网络或 Git 命令不可用）、`504 DEADLINE_EXCEEDED`（超过 15 秒）。

**SDK**：Python `client.preflight_openviking_asset(name, repo_url, options=...)` · TypeScript `client.preflightOpenVikingAsset(name, repoUrl, options)` · Go `client.PreflightOpenVikingAsset(ctx, name, repoURL, opts)`

## 相关文档

- [OVPack 指南](../../features/ovpack.md)
- [备份与恢复手册](../../operate/storage/backup-and-restore.md)
- [资源与 OpenViking Assets 指南](../../features/resources.md)
- [资源与内容 API](content.md)
- [后台任务 API](system-and-ops.md)
- [HTTP API 与 SDK 约定](overview.md)
