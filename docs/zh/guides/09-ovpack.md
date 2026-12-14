# OVPack 导入导出

OVPack（v3）是 OpenViking 的可恢复内容包格式，用于迁移或备份 `viking://` 下受支持的内容树。`.ovpack` ZIP 归档保存用户文件、语义伴随文件（`.abstract.md`、`.overview.md`）、可迁移索引标量以及可选的 dense 向量快照，并由带校验和的 manifest 校验完整性。

维护窗口停写、异步归档下载及隔离恢复演练见[备份与恢复运维手册](./ovpack-backup-runbook.md)；完整 HTTP 与 SDK 接口签名见 [OVPack API](../api/14-ovpack.md)。

> **完整性与加密边界**：OVPack 既不是裸 ZIP 拷贝，也不是可信发布格式。导入会在变更目标前校验 manifest、文件/目录集合及校验和；若攻击者可同时篡改内容和 manifest，需依赖外部签名、传输安全与访问控制。存储加密**不会**加密导出包——导出经透明解密层读取并以明文写入普通 ZIP，请独立保护 `.ovpack` 的存储与传输安全。

## 支持范围

| 流程 | 允许的调用方 | 范围 |
| --- | --- | --- |
| `export` / `import` | `ROOT`、`ADMIN` 或 `USER`（需源读、目标写权限） | `viking://resources/...`、`viking://user/...` 或 `viking://agent/...` 下的单个包根 |
| `backup` / `restore` | 仅 `ROOT` 或 `ADMIN`，且账号内仅单个活跃管理员 | 当前账号下的命名空间根集合：`viking://resources`、所有 `viking://user/{user_id}` 与 `viking://agent` |

关键范围与权限边界：

- **命名空间根**：`backup`/`restore` 打包当前账号支持的 scope root（指命名空间根，不表示内容公开可读）。备份包只能用 `restore` 恢复，普通 `import` 会拒绝。
- **单管理员 HTTP 限制**：`/api/v1/pack/backup` 与 `/api/v1/pack/restore` 当前仅允许仅含单个活跃 admin 用户的账号（`user_count == 1`）调用；多用户账号、非唯一管理员或未注册账号统一返回 `403`（`OVPack backup and restore are not supported for multi-user accounts`）。
- **账号、密钥与 ACL**：数据备份包不包含用户账号和服务端 API Key 注册表，但包含用户文件（含可能存放外部凭据的 privacy 配置）。公开备份不保存路径 ACL，恢复沿用目标 ACL；CLI、API 和 SDK 均不开放 ACL 备份/恢复参数或 `type` 参数。
- **Session 与排除的运行态数据**：Session 通过 `viking://user/{user_id}/sessions/{session_id}` 迁移（`viking://session/...` 别名不属于 OVPack v3 scope），仅恢复文件状态且不触发向量化。`temp`、`queue`、`upload`、锁文件、watch control 文件、`.relations.json` 等内部/运行态数据不在迁移范围内。
- **与主备存储（V1 → V2）配合**：V2 启动会将 V1 primary 导入分区 metadata 并移除 V1 伴随文件，但不清理 backup 中的多余旧文件。首次 V2 启动前须停服所有实例并做完整备份；导入开始后不支持原地回滚（须恢复导入前备份以回退 V1）。启动后用普通文件 API 验证 primary 内容并通过 Prometheus 监控 backup lag。详见[主备存储指南](./13-multi-write-storage.md)。

## 导出、导入与路径规则

`ov import` 的第二个参数是**目标父目录**，而不是最终 root URI：

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack
ov import ./exports/my-project.ovpack viking://resources/imported/
# 导入结果为 viking://resources/imported/my-project
```

替换已有 root 前，请先备份目标并确认允许删除其整棵子树：

```bash
ov import ./exports/my-project.ovpack viking://resources/imported/ --on-conflict overwrite
```

跨服务迁移时，导出使用源端凭据，导入使用单独配置的目标 CLI 配置（`OPENVIKING_CLI_CONFIG_FILE=./target.ovcli.conf`）或目标 SDK 客户端；导出期间建议暂停写入以便校验，完成后检查队列与一致性（`ov wait` / `client.wait_processed()` 与 `ov system consistency <uri>`）。

**路径与 scope 规则**：

- 普通子树包必须导入同 scope 的父目录，并保留包根名称。
- 顶级 scope 包（`viking://resources`、`viking://agent`）只能导入 `viking://`；覆盖已有 `resources` 或 `agent` 根需要 `ROOT` 角色（`ov import ./exports/resources.ovpack viking:// --on-conflict overwrite`）。
- 固定结构目录应导入对应父目录以避免路径段重复：
  - 用户记忆：导出 `viking://user/default/memories` → 导入 `viking://user/default/`。
  - Session：导出 `viking://user/alice/sessions/sess_123` → 导入 `viking://user/alice/sessions/`。
- 跨 scope 导入（如 `resources` 导入 `user`、`user` session 导入 `resources`）及自嵌套（将 `sess_123` 导入 `.../sessions/sess_123/`）均会被拒绝。

## Dense 向量快照与一致性检查

默认导出不保存 dense 向量，导入后由目标环境重新向量化。源端与目标端 embedding 配置完全一致时，可显式包含 dense 快照以加速冷迁移：

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack --include-vectors
ov import ./exports/my-project.ovpack viking://resources/imported/ --vector-mode auto
```

| `--vector-mode` | 行为 |
| --- | --- |
| `auto` | 默认值。包内存在且 embedding 元数据兼容时直接恢复 dense 快照，否则重新向量化。 |
| `recompute` | 忽略包内 dense 快照，始终重新向量化。 |
| `require` | 必须恢复兼容 dense 快照；缺失、不完整或模型/维度不兼容均报错。 |

兼容性校验比较 embedding 的 `provider`、`model`、`input`、query/document 参数与 `dimensions`。快照**仅支持纯 dense 索引**：若 `VectorIndex.IndexType` 为 hybrid，`--include-vectors` 会直接拒绝导出；导入到 hybrid 环境时，`auto` 会重新向量化，`require` 会报错。

导出 dense 快照前，OpenViking 会自动执行**一致性检查**，确认范围内应索引内容均已有向量记录；存在缺失时拒绝导出（错误详情仅携带 1 条缺失 key 以控制日志体积）。排查数据状态时可手动执行：

```bash
ov system consistency viking://resources/my-project
```

该接口（`POST /api/v1/system/consistency`；Python `client.check_consistency(uri=...)`；Go `client.CheckConsistency(ctx, uri)`）仅返回摘要与最多 20 条缺失记录。

## 全量备份和恢复

全量迁移请勿使用 `ov export viking://`，应使用 `ov backup` 与 `ov restore`：

```bash
ov backup ./backups/openviking.ovpack
```

### 多文件分片与下载限速

当打包数据超过单文件上限（默认 `256MB`，由服务端 `pack.max_single_file_bytes` 配置）时，服务端会拒绝单文件模式并要求启用分片。传入 `--max-part-size`（未指定大小时默认 `256MB`）可输出 OVPack v3 多文件分片目录（`manifest.json` + `part-0001.ovpack`…），单个大于阈值的业务文件独占一个分片。`import` 与 `restore` 自动识别单个 `.ovpack` 文件或分片目录 / `manifest.json`：

```bash
ov export viking://resources/my-project ./exports/my-project --max-part-size 256MB
ov backup ./backups/openviking --max-part-size 256MB --max-download-mbps 20

ov import ./exports/my-project viking://resources/imported/
ov restore ./backups/openviking --on-conflict overwrite
```

`--max-download-mbps` 限制客户端下载速率（默认 **20 MB/s**；`0` 表示不限速；仅限 CLI 参数，不支持写入 `ovcli.conf`）。支持小数，单位为 MB/s（1 MB = 1,000,000 字节）；单次操作的分片、重试和 manifest 按响应字节共享同一限速预算（不同客户端或并发操作独立计量）。分块背压仍可能有短时网络缓冲突发；不限制服务端读盘、压缩、向量导出及仅提交不下载的任务；主动等待不计入 `timeout`。

备份是在线逐文件读取，**不是**同一时刻的原子快照；要求严格一致时应在备份窗口暂停写入。

### 目标账号初始化与恢复（API Key 模式）

API Key 模式下，新目标必须在恢复**之前**创建账号与管理员身份（root key 可创建该身份，但不能调用租户级 pack API）。先选用一个不在备份包中的用户 ID 作为恢复操作用户创建账号：

```bash
curl -f -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"account_id": "acme", "admin_user_id": "restore-operator"}'
```

将返回的 `user_key` 写入专用目标客户端配置（`restore.ovcli.conf`）：

```json
{
  "url": "http://localhost:1933",
  "api_key": "<target-admin-user-key>"
}
```

创建账号已会生成 scope 目录，因此即使新账号没有业务数据，`--on-conflict fail` 也会拒绝恢复。确认目标**仅包含新建账号的预置内容**后，再使用 `overwrite` 恢复：

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking.ovpack --on-conflict overwrite
```

若目标账号已存在，直接使用其 admin key，勿重复创建；若已有业务数据，先暂停写入、备份目标并比对路径后再决定是否 `overwrite`（或换用干净目标）。恢复完成后，再按备份中的 `user_id` 注册其余用户（用户目录存在不代表账号已注册；目标会生成新 API Key，不会恢复源 key），并用各目标用户 key 验证读取后再切换流量。

## SDK 与 HTTP API 速查

完整请求/返回结构与异步任务轮询见 [OVPack API](../api/14-ovpack.md)。队列结束本身不证明索引重建成功，仍需检查任务错误与一致性结果。

| 操作 | HTTP 接口 | Python（`SyncHTTPClient`） | Go（`Client`） |
| --- | --- | --- | --- |
| 导出 | `POST /api/v1/pack/export`（直接返回文件流） | `export_ovpack(uri, to, include_vectors=False)` | `ExportOVPack(ctx, uri, to, &PackOptions{...})` |
| 导入 | `POST /api/v1/resources/temp_upload` → `POST /api/v1/pack/import` | `import_ovpack(file_path, parent, on_conflict="fail", vector_mode="auto")` | `ImportOVPack(ctx, filePath, parent, &ImportPackOptions{...})` |
| 备份 | `POST /api/v1/pack/backup`（直接返回文件流） | `backup_ovpack(to, include_vectors=False)` | `BackupOVPack(ctx, to, &PackOptions{...})` |
| 恢复 | `POST /api/v1/resources/temp_upload` → `POST /api/v1/pack/restore` | `restore_ovpack(file_path, on_conflict="fail", vector_mode="auto")` | `RestoreOVPack(ctx, filePath, &ImportPackOptions{...})` |

HTTP 导入与恢复须先通过 `POST /api/v1/resources/temp_upload` 上传本地 `.ovpack` 获取 `temp_file_id`，再携带 `temp_file_id`（导入还需 `parent`）以及 `on_conflict`、`vector_mode` 调用 pack 接口。

## 冲突策略、覆盖机制与重试规则

`on_conflict` 在目标 root（或备份声明的 scope root）已存在时生效。无论选择哪种策略，都会在冲突判断和写入**之前**完成 manifest、文件、校验和与向量元数据校验——损坏包即使使用 `skip` 也会失败。

| 值 | 行为 |
| --- | --- |
| `fail` | 默认值。目标 root（或任一备份声明 scope root）已存在时返回 `409 CONFLICT`。 |
| `overwrite` | 用包内容替换目标 root / 声明 scope，删除其中包内不存在的旧路径并重建索引。 |
| `skip` | 直接返回已有 root URI，不写入内容；跳过整棵 root 或整次恢复，而非逐文件合并。 |

运维保证与限制：

- **写入前校验与暂存**：多分卷 import/restore 会在变更前校验全部分片、跨分片路径与总计数；已验证分片在应用完成前保留在临时磁盘，每次仅打开一个 ZIP 读取句柄。准备阶段失败不会修改目标内容。
- **覆盖机制**：仅准备文件元数据与向量 ID（内存占用与目标规模成正比），不复制旧文件或导出旧向量。未加密存储先比对大小再读明文算校验和，加密存储直接比对明文；内容一致的文件跳过写入，无校验和文件直接写入。替换前先清旧向量，全部文件和同步向量应用后删除旧独有路径；文件与目录类型冲突会先删除冲突路径及其后代。目标显式 ACL 规则在索引元数据中保留，其占位向量随索引恢复或重算更新。
- **不支持自动回滚**：覆盖重要数据前请先执行 `ov backup` 或恢复到干净目标。开始写入后的失败、取消或进程崩溃可能留下部分内容或索引，须用同一包重新发起 `ov import` / `ov restore --on-conflict overwrite` 补齐替换。任务保留 `target_may_be_partial: true` 直至包括后台索引在内的终态成功（`files_written: true` 不代表索引完成）；初始写入状态记录失败会在修改内容前退出。
- **范围与并发**：全量恢复仅替换备份声明的 scope（不创建或写入 `viking://user` 聚合目录），多分卷在全部文件应用后才提交向量重算。Pack 任务锁仅互斥 pack 任务，不阻断普通业务读写或任务取消；恢复窗口须由调用方暂停业务写入。

## OVPack v3 格式、索引字段与校验

OVPack v3 是带单个包根目录的标准 ZIP（可用普通解压工具查看，但手动修改会破坏 manifest 校验）：

```text
my-project/
├── files/                     # 与 OpenViking 一致的相对路径内容（不再对点文件做 _._ 转义）
│   ├── notes.txt
│   ├── .abstract.md
│   └── .overview.md
└── _ovpack/                   # 内部元数据（不作为用户内容导入）
    ├── manifest.json          # kind="openviking.ovpack"、format_version=3、root、entries、content_sha256、index
    ├── index_records.jsonl    # 每行一条索引记录（覆盖文件、目录及 path="" 的根目录）
    └── dense.f32              # 连续 little-endian float32 数组（仅 --include-vectors 时存在）
```

`index_records.jsonl` 中的 `vector.dense.offset` 是 **float 数组偏移**而非字节偏移：`offset=0, dimensions=1024` 表示从第 0 个 float 读取 1024 个 `float32`。

**索引字段**：

- **导出的可迁移标量**：`type`、`context_type`、`level`、`name`、`description`、`tags`、`abstract`。
- **目标端重新生成**（不从包中恢复）：`id`、`uri`、`account_id`、`owner_user_id`、`owner_space`、`created_at`、`updated_at`、`active_count`。用户归属按 `viking://user/{user_id}` 路径重建。

**导入校验项**（均在写入前执行）：

1. 所有 ZIP 成员位于同一包根下，不含绝对路径、反斜杠、盘符或 `..`。
2. 存在 `<root>/_ovpack/manifest.json`，且 `kind` 为 `openviking.ovpack`、`format_version` 为 `3`。
3. `root.name` 与 ZIP 根目录及 `root.uri` 末段一致。
4. manifest 声明的文件与目录集合与 ZIP 完全一致；各文件 `size`、`sha256` 及整体 `content_sha256` 均匹配。
5. `_ovpack/index_records.jsonl` 与可选 `_ovpack/dense.f32` 匹配 manifest 的 hash、数量和维度。
6. source scope 与 target scope 一致，`user` 等结构化 scope 保持 root 层级不变。

**版本兼容**：当前仅接受 OVPack v3。旧版无 manifest 包和 OVPack v2 包均会被拒绝（须先在可信旧环境导入后重新导出为 v3）；未来版本也不会静默兼容。

## 常见错误

| 错误 | 原因 | 处理方式 |
| --- | --- | --- |
| `403` `...not supported for multi-user accounts` | 账号存在多用户、调用方非唯一管理员或账号未注册 | 仅在单管理员账号下执行 `backup`/`restore`（其余用户在恢复后注册）。 |
| `Missing ovpack manifest` | 旧版无 manifest 包 | 在可信环境重新导出为 v3。 |
| `Unsupported ovpack format_version` | 包为 v2 或当前不支持的新版本 | 升级 OpenViking 或重新导出为 v3。 |
| `sha256 does not match manifest` | 文件或内部索引内容被改动 | 丢弃该包或从可信源重新导出。 |
| `ovpack entries do not match manifest` | ZIP 缺文件/目录或混入多余条目 | 丢弃该包或重新导出。 |
| `source scope does not match target scope` | 跨 scope 导入（如 `user` 导入 `resources`） | 导入到同 scope 的父目录。 |
| `source path is incompatible with target path` | 结构化 scope 的 root 层级发生变化 | 导入到对应的系统父目录。 |
| `Top-level scope ovpack packages must be imported to viking://` | 顶级 scope 包导入了非根父目录 | 改为导入 `viking://`。 |
| `Backup ovpack packages must be restored` | 用普通 `import` 导入备份包 | 改用 `ov restore`。 |
| `Resource already exists` | `on_conflict=fail` 下目标 root 已存在 | 换目标父目录、用 `--on-conflict skip`，或备份后用 `--on-conflict overwrite`。 |
| `incomplete OpenViking vector index snapshot` | `--include-vectors` 导出时缺少索引记录 | 执行 `ov system consistency <uri>`，等待处理完成或重新 reindex。 |
| `dense vector snapshot is incompatible` | 包内 embedding 元数据与目标配置不兼容 | 改用 `--vector-mode recompute` 或统一 embedding 配置。 |

大包导入较慢时，导入会保留包内语义伴随文件；若 embedding 兼容可使用 `--include-vectors` 减少重算，或按目录拆分多包分批导入。

## 相关文档

- [备份与恢复运维手册](./ovpack-backup-runbook.md) — 维护窗口、异步下载与隔离恢复演练
- [OVPack API](../api/14-ovpack.md) — HTTP 接口、异步任务与 SDK 签名
- [主备存储指南](./13-multi-write-storage.md) — V1 → V2 迁移备份说明
- [加密指南](./08-encryption.md) — 迁移至加密存储环境
