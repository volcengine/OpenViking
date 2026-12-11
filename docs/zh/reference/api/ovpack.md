---
description: OVPack 导出、导入、账号备份、恢复、异步下载以及 OpenViking Assets 解析与预检的 HTTP 与 SDK 接口参考。
---

# OVPack 与 Assets API

使用 `.ovpack` 归档打包、迁移、备份和恢复 OpenViking 数据，并在资源入库前校验 `openviking-assets/1` Manifest。操作流程见[OVPack 指南](../../guides/features/ovpack.md)、[备份与恢复手册](../../operate/storage/backup-and-restore.md)和[资源指南](../../guides/features/resources.md)。

## 接口总览

| 方法 | 路径 | 说明 | 角色 / 鉴权 |
|---|---|---|---|
| `POST` | `/api/v1/pack/export` | 将指定 URI 子树导出为 `.ovpack`（单文件或分片） | ROOT、ADMIN、USER（受 URI ACL 约束） |
| `POST` | `/api/v1/pack/import` | 将已上传的 `.ovpack` 导入目标父级 URI | ROOT、ADMIN、USER（受 URI ACL 约束） |
| `POST` | `/api/v1/pack/backup` | 导出仅用于恢复的整账号备份包 | ROOT 或 ADMIN |
| `POST` | `/api/v1/pack/restore` | 将备份包恢复到当前账号对应作用域 | ROOT 或 ADMIN |
| `GET` | `/api/v1/pack/download/{task_id}` | 下载异步单文件导出/备份任务产物 | 须与任务提交者同身份 |
| `GET` | `/api/v1/pack/download/{task_id}/manifest` | 下载异步分片任务的 `manifest.json` | 须与任务提交者同身份 |
| `GET` | `/api/v1/pack/download/{task_id}/parts/{part_index}` | 下载异步分片任务的单个 `.ovpack` 分片 | 须与任务提交者同身份 |
| `POST` | `/api/v1/openviking-assets/resolve` | 解析并校验 `openviking-assets/1` Manifest | 标准服务端鉴权 |
| `POST` | `/api/v1/openviking-assets/preflight` | 只读 `git ls-remote` 预检仓库与 ref 可达性 | 标准服务端鉴权 |

**异步执行与隐藏文件规则：**
- 四个打包接口默认等待完成（`wait=true`）。传 `"wait": false` 立即返回 `result.task_id`，通过 `GET /api/v1/tasks/{task_id}` 轮询至 `completed` 并处理 `failed`/`cancelled`。
- 异步导入和恢复需在 `POST /api/v1/resources/temp_upload` 上传时指定 `upload_mode=shared`。异步导出/备份完成后返回 `download_path`、`filename` 和 `size`（字节），产物保留 24 小时。
- 导出与备份会保留范围内的隐藏文件；以 `.` 开头的文件与目录子树跳过向量校验、快照和恢复期索引重建（普通目录下的 `.abstract.md` 和 `.overview.md` 仍用于 L0/L1）。

## 导出 OVPack

`POST /api/v1/pack/export` 将 `viking://` 子树打包为 OVPack v3 ZIP（`<root>/files/` 存放用户文件，`<root>/_ovpack/manifest.json` 记录单文件 `size`/`sha256` 与整包 `content_sha256`，`<root>/_ovpack/index_records.jsonl` 存放标量索引，可选 `<root>/_ovpack/dense.f32`）。运行态字段（`id`、`uri`、`account_id`、`created_at`、`updated_at`、`active_count`）在导入时重新生成。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `uri` | string | 是 | — | 要导出的 Viking URI |
| `include_vectors` | bool | 否 | `false` | 导出纯 dense float32 向量快照；底层为 hybrid 索引时拒绝 |
| `max_part_size` | int | 否 | `null` | 多分片模式单片最大字节数（如 `268435456`）；省略为单文件模式，上限为 `pack.max_single_file_bytes`（默认 256 MB） |
| `wait` | bool | 否 | `true` | 传 `false` 转为异步并返回 `task_id` |

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/pack/export \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/my-project/","include_vectors":false}' \
  --output my-project.ovpack
```

**Python SDK**
```python
out = client.export_ovpack("viking://resources/my-project/", "./my-project.ovpack", include_vectors=False)
```

**TypeScript SDK**
```typescript
const out = await client.exportOVPack("viking://resources/docs/", "./docs.ovpack", true);
```

**Go SDK**
```go
out, err := client.ExportOVPack(ctx, "viking://resources/my-project/", "./my-project.ovpack", &openviking.PackOptions{IncludeVectors: false})
```

**响应**：`wait=true` 时直接返回 `Content-Type: application/zip` 字节流（不使用标准响应格式）；`wait=false` 时返回 `{"status":"ok","result":{"task_id":"..."}}`。

## 导入 OVPack

`POST /api/v1/pack/import` 导入通过 `POST /api/v1/resources/temp_upload` 上传的普通 `.ovpack` 包（拒绝备份包）。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `temp_file_id` | string | 条件必填 | `null` | 单文件上传 ID（与多分片参数互斥） |
| `manifest_temp_file_id` | string | 条件必填 | `null` | 多分片 `manifest.json` 上传 ID（需搭配 `part_temp_file_ids`） |
| `part_temp_file_ids` | string[] | 条件必填 | `null` | 按 `part_index` 排序的各分片 `.ovpack` 上传 ID 列表 |
| `parent` | string | 是 | — | 目标父级 URI（顶层 `resources`/`agent` 包必须导入到 `viking://`） |
| `on_conflict` | string | 否 | `"fail"` | `fail`（返回 `409 CONFLICT`）、`overwrite`（替换目标根）或 `skip`（目标根级跳过） |
| `vector_mode` | string | 否 | `"auto"` | `auto`（兼容则恢复 dense 快照，否则重算）、`recompute` 或 `require` |
| `wait` | bool | 否 | `true` | 传 `false` 异步执行（上传需 `upload_mode=shared`） |

**校验与 ACL 规则：**
- 不再接受已废弃的 `vectorize`、`force` 参数。
- 缺少 manifest、`format_version != 3`、`context_type` 与目标路径不匹配、文件/目录缺失或多余、大小或 `sha256`/`content_sha256` 校验失败时拒绝导入。
- dense 向量兼容性比对 provider、model、输入模式、query/document 参数与维度。Session 文件（`viking://user/{user_id}/sessions/...`）不触发向量化；`.abstract.md`/`.overview.md` 作为伴随语义文件恢复，`.relations.json` 与 `_ovpack/` 内部文件被排除。
- 开启 ACL 时，导入新路径需 `parent` 的 `write`，覆盖已有目录需该目录的 `manage`（覆盖 `viking://resources` 或 `viking://agent` 根需要 `ROOT`）。

**HTTP API**
```bash
TEMP_ID=$(curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" -F "file=@./my-project.ovpack" | jq -r '.result.temp_file_id')
curl -X POST http://localhost:1933/api/v1/pack/import \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d "{\"temp_file_id\":\"$TEMP_ID\",\"parent\":\"viking://resources/imported/\",\"on_conflict\":\"fail\",\"vector_mode\":\"auto\"}"
```

**Python SDK**
```python
uri = client.import_ovpack("./my-project.ovpack", "viking://resources/imported/", on_conflict="fail", vector_mode="auto")
```

**TypeScript SDK**
```typescript
const uri = await client.importOVPack("./docs.ovpack", "viking://resources/", { onConflict: "fail", vectorMode: "auto" });
```

**Go SDK**
```go
uri, err := client.ImportOVPack(ctx, "./my-project.ovpack", "viking://resources/imported/", &openviking.ImportPackOptions{OnConflict: "fail", VectorMode: "auto"})
```

**响应**（成功返回 `200 OK`；`on_conflict="fail"` 冲突时返回 `409 CONFLICT`，含 `error.code: "CONFLICT"` 和 `error.details.resource`）：
```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/imported/my-project/"
  }
}
```

## 账号备份

`POST /api/v1/pack/backup`（仅限 `ROOT` 或 `ADMIN`）将当前账号导出为仅限 `restore` 的 `.ovpack` 备份包，包含 `viking://resources`、所有 `viking://user/{user_id}`（含 `sessions` 及可能包含外部密钥的 privacy 配置目录）和 `viking://agent`，不含 `temp`、`queue`、用户账号及 OpenViking API Key。

- ZIP 包不加密；备份逐文件读取在线数据，不保证原子时间点快照，强一致场景请在备份窗口暂停写入。
- 请求字段：`include_vectors`（bool，默认 `false`；hybrid 索引拒绝导出向量）、`max_part_size`（int，可选）和 `wait`（bool，默认 `true`）。

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/pack/backup \
  -H "Content-Type: application/json" -H "X-API-Key: your-admin-key" \
  -d '{"include_vectors":false}' --output openviking-backup.ovpack
```

**Go SDK**
```go
out, err := client.BackupOVPack(ctx, "./openviking-backup.ovpack", &openviking.PackOptions{IncludeVectors: true})
```

**响应**：`wait=true` 时返回 `Content-Type: application/zip` 字节流与 `Content-Disposition: attachment; filename="openviking-backup.ovpack"`；`wait=false` 时返回 `{"status":"ok","result":{"task_id":"..."}}`。

## 恢复备份

`POST /api/v1/pack/restore`（仅限 `ROOT` 或 `ADMIN`）将 `POST /api/v1/pack/backup` 生成的备份包恢复到当前账号对应作用域根目录。请求参数与 `import` 一致：`temp_file_id`（或 `manifest_temp_file_id` + `part_temp_file_ids`）、`on_conflict`（`fail`/`overwrite`/`skip`，默认 `fail`）、`vector_mode`（`auto`/`recompute`/`require`，默认 `auto`）和 `wait`（默认 `true`）。

**覆盖与失败契约：**
- `on_conflict="overwrite"` 替换备份声明的作用域：缺失路径创建，同名路径覆盖，声明作用域内目标独有的旧路径删除；未声明的作用域及被排除的运行态/控制文件保留。
- **不自动备份或回滚旧数据**：覆盖恢复前请自行先备份目标。恢复中断后，使用同一备份包重新发起 `overwrite` 恢复即可。
- 异步任务在包括索引在内的终态成功前，可能持续报告 `target_may_be_partial: true`。
- `on_conflict="skip"` 仍为作用域根目录级跳过，但返回前同样完整校验 manifest、内容 checksum 和向量元数据，损坏的备份包始终失败。
- 恢复不创建用户账号、不恢复 API Key；迁移到新环境后需按相同 `user_id` 创建用户并签发新 API Key。新版服务端兼容仅含 `resources` 和 `user` 的 v3 备份；含 `agent` 的备份需支持该作用域的服务端。

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/pack/restore \
  -H "Content-Type: application/json" -H "X-API-Key: your-admin-key" \
  -d '{"temp_file_id":"tmp_123","on_conflict":"overwrite","vector_mode":"auto","wait":false}'
```

**Go SDK**
```go
uri, err := client.RestoreOVPack(ctx, "./openviking-backup.ovpack", &openviking.ImportPackOptions{OnConflict: "overwrite", VectorMode: "require"})
```

**响应**（`wait=true`；`uri` 为恢复后的公开作用域根）：
```json
{
  "status": "ok",
  "result": {
    "uri": "viking://"
  }
}
```

## 下载异步归档

异步 `export` 或 `backup` 任务达到 `completed` 后，使用提交任务的同一身份下载产物（下载备份另需 `ROOT` 或 `ADMIN` 角色）。产物自任务完成起保留 24 小时。

- `GET /api/v1/pack/download/{task_id}` — 流式下载单文件任务的 `application/zip`。
- `GET /api/v1/pack/download/{task_id}/manifest` — 获取多分片任务 manifest JSON（`manifest.download_path`）。
- `GET /api/v1/pack/download/{task_id}/parts/{part_index}` — 流式下载对应分片并按 `parts[].sha256` 校验。

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249 \
  -H "X-API-Key: your-key" --output backup.ovpack
```

**状态码**：`200` 文件流或 JSON；`412` 任务尚未完成；`404` 任务不存在、属于其他身份或产物已过期。

## OpenViking Assets API

供自定义客户端在资源入库前校验 `openviking-assets/1` Manifest 的只读接口；不会克隆仓库、创建资源或启动同步任务。

### 解析 Manifest

`POST /api/v1/openviking-assets/resolve` 解析并校验单文件 Manifest（内联 `catalog`）或搭配 `catalog_yaml` 的 Manifest，返回标准化资产计划。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `manifest_yaml` | string | 是 | — | Manifest 完整 YAML（`1`–`4,000,000` 字符） |
| `catalog_yaml` | string | 否 | `null` | Catalog 完整 YAML（`1`–`4,000,000` 字符）；按名选资产时必填，内联 `catalog` 时禁止传入 |
| `manifest_label` | string | 否 | `"manifest.yaml"` | 错误信息中使用的 Manifest 标签（`1`–`1,024` 字符） |
| `catalog_label` | string | 否 | `"catalog.yaml"` | 错误信息中使用的 Catalog 标签（`1`–`1,024` 字符） |

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/openviking-assets/resolve \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"manifest_yaml":"protocol: openviking-assets/1\ncatalog:\n  - name: openviking\n    connector: git\n    watch_interval: 1440\n    params:\n      repo_url: https://github.com/volcengine/OpenViking\n      branch: main\n"}'
```

**响应**（`asset_id` 是由连接器、规范化 `locator` 与 `git_ref` 派生的 12 位稳定标识；`watch_interval` 单位为分钟；单文件 Manifest 的 `catalog` 回显 `manifest_label`）：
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

**错误**：YAML 语法错误、未知字段、`protocol` 非 `openviking-assets/1`、非空 `include`、`catalog`/`catalog_yaml` 冲突或缺失、引用不存在资产、连接器/URL/ref 非法或资产身份重复时返回 `400 INVALID_ARGUMENT`（字段校验详情见 `error.details.validation_errors`）。

### 预检 Git 仓库权限

`POST /api/v1/openviking-assets/preflight` 在服务端运行只读 `git ls-remote` 校验仓库与 ref 可读性。传入 `commit` 时仅验证远端 `HEAD` 可读，精确 SHA 在入库 fetch/checkout 阶段校验。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `name` | string | 是 | — | 资产名称 |
| `connector` | string | 是 | — | 当前必须为 `"git"` |
| `repo_url` | string | 是 | — | Git clone URL |
| `branch` | string | 否 | `null` | 要验证的 branch 或 tag；省略时验证远端 `HEAD` |
| `commit` | string | 否 | `null` | 40 位十六进制 commit SHA，与 `branch` 互斥 |
| `auth_config.username` | string | 否 | `"oauth2"` | HTTP Basic 用户名 |
| `auth_config.token` | string | 否 | `null` | 一次性 Git token，通过子进程环境传递，不持久化，且不回退到服务端凭据助手 |

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/openviking-assets/preflight \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"name":"private-repo","connector":"git","repo_url":"https://github.com/example/private-repo","branch":"main","auth_config":{"username":"oauth2","token":"ghp_example"}}'
```

**响应**：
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

**错误**：`403 PERMISSION_DENIED`（仓库不存在、凭据无效或无读取权限）、`404 NOT_FOUND`（仓库可读但指定 branch/tag 不存在）、`503 UNAVAILABLE`（DNS、网络或 Git 命令不可用）、`504 DEADLINE_EXCEEDED`（超过 15 秒）。

## 相关文档

- [OVPack 指南](../../guides/features/ovpack.md)
- [备份与恢复手册](../../operate/storage/backup-and-restore.md)
- [资源与 OpenViking Assets 指南](../../guides/features/resources.md)
- [资源与内容 API](content.md)
- [后台任务 API](system-and-ops.md)
- [HTTP API 与 SDK 约定](overview.md)
