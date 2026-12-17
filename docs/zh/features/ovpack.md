---
description: 使用 OVPack v3 导出与导入子目录或全账号数据、跨 OpenViking 服务迁移上下文、复用稠密向量快照并安全处理冲突。
---

# OVPack 导入导出

**OVPack**（v3）是 OpenViking 用于迁移或备份 `viking://` 内容树的可恢复归档格式。`.ovpack` ZIP 包包含业务文件、伴随语义文件（`.abstract.md`、`.overview.md`）、可迁移索引标量以及可选的稠密（dense）向量快照，并通过带校验和的 manifest 防止内容不一致或损坏。

生产维护窗口停写、异步打包下载与隔离恢复演练步骤见[备份与恢复运维手册](../operate/storage/backup-and-restore.md)；HTTP、Python 与 Go SDK 完整签名见[快照、OVPack 与 Assets API](../reference/api/ovpack.md)。

> **安全提示**：服务端存储加密**不会**加密导出的 `.ovpack` 包——导出经由透明解密层读取并以明文写入标准 ZIP。请独立保护归档文件的存储与传输安全；若需防范同时篡改文件与 manifest，请使用外部签名与受控来源。

## 前置条件与支持范围

OVPack 导入导出要求服务端启用 API Key 认证（`server.auth_mode: "api_key"` 且已配置 `server.root_api_key`，见[身份认证](../operate/security/authentication.md)）。

| 流程 | 允许调用方 | 范围 |
| --- | --- | --- |
| `export` / `import` | User 或 Admin（需源目录读权限、目标父目录写权限） | 单个包根：`viking://resources/...`、`viking://user/...` 或 `viking://agent/...` |
| `backup` / `restore` | 仅 `ROOT` 或 `ADMIN`，且账号内仅有单个 `ADMIN` 用户（多用户账号会被拒绝） | 组合打包：`viking://resources`、当前账号下所有 `viking://user/{user_id}`（含 sessions）及 `viking://agent` |

范围边界：
- Session 随 `viking://user/{user_id}/sessions/{session_id}` 迁移（不支持 `viking://session/...` 别名），导入时仅恢复文件状态，不触发向量化。
- 运行态内部文件（`temp`、`queue`、`upload`、锁文件、watch 控制文件、`.relations.json`）不在包内，且数据备份包不包含用户账号和服务端 API Key 注册表。用户文件（含可能存有外部凭据的 privacy 配置）**在包内**，请妥善保管归档。
- 公开备份不保存路径 ACL，恢复沿用目标 ACL；CLI、API 和 SDK 不开放 ACL 备份/恢复参数。Live Context 挂载处理仅保留默认关闭的内部能力（供未来全量编排采用）：普通 data 备份不读取挂载索引，普通恢复保留目标索引且不对外暴露挂载选项（内部显式启用时在文件恢复后原子替换已恢复 scope 的挂载索引、不复制共享 SQLite；使用内部 `restore_live_context=True` 恢复不含绑定的旧包时会清空目标账号已恢复 scope 下的现有绑定）。
- 当前仅接受 **OVPack v3**；旧版无 manifest 包和 v2 包需先在可信旧环境导入后重新导出为 v3。
- 主备存储从 V1 升级到 V2 前需停服所有实例并执行完整备份，导入开始后不支持原地回滚（见[存储与缓存](../operate/storage/storage-and-cache.md)）。

## 导出、导入与跨服务迁移

### 同服务内导出与导入

`ov import` 的第二个参数是**目标父目录**，而非最终 root URI：

```bash
ov export viking://resources/onboarding-zh-v1 ./lighthouse.ovpack

ov mkdir viking://resources/onboarding-transfer-v1
ov import ./lighthouse.ovpack viking://resources/onboarding-transfer-v1 --vector-mode recompute
# 最终生成 viking://resources/onboarding-transfer-v1/onboarding-zh-v1
```

等待后台向量处理完成后，核对文件与检索效果：

```bash
ov tree viking://resources/onboarding-transfer-v1/onboarding-zh-v1
ov read viking://resources/onboarding-transfer-v1/onboarding-zh-v1/project/project.md
ov wait
ov find "灯塔试点开始前要准备什么？" \
  --uri viking://resources/onboarding-transfer-v1/onboarding-zh-v1
```

若 `ov wait` 超时（它会等待服务队列中的排队任务），可用 `ov status` 查看进度并稍后重试。

### 从服务 A 迁移到服务 B

两套服务无需直连——运行 CLI 的主机用两份独立配置文件（`ov-a.conf`、`ov-b.conf`）中转下载与上传：

```json
{
  "url": "https://openviking-a.example.com",
  "api_key": "your-service-a-user-key"
}
```

收紧配置文件权限并确认连通性后执行迁移：

```bash
chmod 600 ./ov-a.conf ./ov-b.conf
OPENVIKING_CLI_CONFIG_FILE=./ov-a.conf ov health
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov health

# 从 A 导出（导出期间建议暂停对该目录写入以便比对）
OPENVIKING_CLI_CONFIG_FILE=./ov-a.conf ov export viking://resources/onboarding-zh-v1 ./lighthouse-a-to-b.ovpack

# 导入到 B 并重新计算向量（兼容两端不同的 Embedding 模型）
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov mkdir viking://resources/from-a-v1
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov import ./lighthouse-a-to-b.ovpack viking://resources/from-a-v1 \
  --on-conflict fail --vector-mode recompute

# 在 B 校验文件、索引与检索
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov wait
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov find "灯塔试点开始前要准备什么？" \
  --uri viking://resources/from-a-v1/onboarding-zh-v1
```

### 路径与 Scope 规则

- 源与目标 scope 必须一致（`resources` 包不能导入 `user`，反之亦然）。
- 顶级 scope 包（如 `viking://resources`）只能导入到 `viking://`；覆盖既有 `resources` 或 `agent` 根需要 `ROOT` 权限。
- 结构化目录需导入对应父目录，避免产生重复路径段：
  - `viking://user/default/memories` → 导入到 `viking://user/default/`
  - `viking://user/alice/sessions/sess_123` → 导入到 `viking://user/alice/sessions/`

## 稠密向量快照与一致性检查

默认导出不携带稠密向量，导入时由目标环境重新向量化。若确认两端使用**完全一致的纯稠密（dense）Embedding 配置**（provider、model、input、query/document 参数与维度），可显式携带向量快照加速冷迁移：

```bash
ov export viking://resources/my-project ./my-project.ovpack --include-vectors
ov import ./my-project.ovpack viking://resources/imported/ --vector-mode auto
```

| `--vector-mode` | 行为 |
| --- | --- |
| `auto`（默认） | 存在兼容 dense 快照时直接恢复，否则重新向量化 |
| `recompute` | 忽略包内向量，始终重新向量化 |
| `require` | 必须恢复兼容 dense 快照；缺失、不完整或配置不匹配直接失败 |

- Hybrid 向量索引（`VectorIndex.IndexType` 为 hybrid）**不支持** `--include-vectors`。导入到 hybrid 环境时，`auto` 会重算，`require` 会报错。
- 导出向量前会自动检查索引完整性；也可单独调用排查（返回摘要及最多 20 条缺失记录）：

```bash
ov system consistency viking://resources/my-project
```

## 全账号备份、分片打包与下载限速

全量迁移不要用 `ov export viking://`，应使用 `ov backup` / `ov restore`（普通 `ov import` 会拒绝备份包）：

```bash
# 单文件备份（受服务端 pack.max_single_file_bytes 限制，默认 256MB）
ov backup ./backups/openviking.ovpack

# 超过单文件阈值时使用多文件分片打包
ov backup ./backups/openviking --max-part-size 256MB --max-download-mbps 20
ov export viking://resources/my-project ./exports/my-project --max-part-size 256MB

# import 与 restore 自动识别单个 .ovpack 文件或多文件目录 / manifest.json
ov restore ./backups/openviking --on-conflict overwrite
```

运维要点：
- **下载限速**：`export` 与 `backup` 默认限速 **20 MB/s**（`1 MB = 1,000,000` 字节），传 `--max-download-mbps 0` 取消限速。该参数仅通过 CLI 控制，作用于单次操作的所有分片与重试，主动限速等待不计入网络读超时。
- **在线读取一致性**：`ov backup` 逐文件读取在线数据，不保证并发写入期间的事务一致性（文件与单独读取的元数据可能来自不同时间点）；要求严格一致时需在备份窗口暂停写入。
- **恢复到 API Key 认证服务**：Root Key 不能直接调用租户级 pack 接口。若是全新账号，先用 `OPENVIKING_ROOT_API_KEY` 创建目标账号及不在备份包内的管理员用户，将返回的 `user_key` 写入独立 CLI 配置文件，确认只有初始空目录后执行 `ov restore --on-conflict overwrite`（创建账号会自动生成空的 scope 目录，默认的 `fail` 会拒绝恢复）。若是已有业务数据的存量账号，直接使用其 Admin Key（不要重复创建账号），先暂停写入、备份目标并比对路径以确认允许覆盖或删除的范围，或改用干净目标。恢复完成后，再按相同 `user_id` 注册其余用户（目标服务端会签发新 API Key，不会复用源密钥）。

```bash
curl -f -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"account_id": "acme", "admin_user_id": "restore-operator"}'
```

## 冲突策略、替换机制与包校验

| `--on-conflict` | 普通 `import` | 全量 `restore` |
| --- | --- | --- |
| `fail`（默认） | 目标 root 已存在时返回 `409 CONFLICT` | scope 根存在即拒绝 |
| `overwrite` | 用包内容替换已有 root 并重建索引；中断后用 `overwrite` 重跑补齐 | 替换同路径内容，并**删除备份声明 scope 内包中没有的目标独有路径**（其他 scope 及被排除的运行态/控制文件保留；不写入 `viking://user` 聚合目录本身） |
| `skip` | root 级跳过（直接返回已有 URI，不逐文件合并） | scope 已存在时跳过整次恢复 |

**写入前校验与分片暂存：**
- 单文件与多分卷 `import`/`restore` 都在**修改目标前**完成整包完整性与向量兼容性校验（即使使用 `skip`，损坏包也会报错）。校验涵盖单一包根、路径安全（禁止绝对路径、反斜杠与 `..`）、`<root>/_ovpack/manifest.json`（`kind: "openviking.ovpack"`、`format_version: 3`）、文件/目录清单一致、逐文件 `size`/`sha256`、`content_sha256`、`_ovpack/index_records.jsonl` 及可选 `_ovpack/dense.f32`（little-endian float32 数组，按 float 元素偏移读取）。
- 多分卷还会检查全部分片、跨分片路径一致性与总计数。已校验的本地分片保留到应用结束（需准备足以容纳整个上传 bundle 的临时磁盘空间），每次仅打开一个 ZIP 读取句柄；索引重算在全部分片文件应用完成后才提交。

**覆盖机制与无回滚重试：**
- `overwrite` 仅准备文件元数据和向量 ID，不复制旧文件也不导出旧向量（元数据与向量 ID 仍占用与目标规模成正比的内存）；准备阶段失败不改变目标内容。
- 未加密存储先比对同路径文件大小，大小一致再读明文校验和；加密存储直接比较明文而不依赖密文长度。内容相同的文件跳过写入，无校验和的文件直接写入。
- 替换前先清理旧向量；文件与目录类型冲突会先删除冲突路径及其后代；全部包文件与同步向量应用完成后再删除目标独有旧路径。替换语义向量时保留目标显式 ACL 规则的索引元数据，其占位向量随索引恢复或重算更新。
- **不提供自动回滚**：覆盖重要数据前，请先执行 `ov backup` 或恢复到干净目标。初始写入状态记录失败会在任何修改前退出；开始写入后的失败、取消或进程崩溃可能留下部分内容或索引，此时用同一包重新发起 `ov import` 或 `ov restore --on-conflict overwrite` 补齐替换即可。任务会保留 `target_may_be_partial: true` 直至包括后台索引在内的终态成功（仅 `files_written: true` 不代表索引完成）。
- **并发边界**：Pack 任务锁仅互斥 `import`/`restore` 任务，不构成阻止普通业务读写或任务取消的维护态。恢复窗口请由调用方外部暂停业务写入，结束后确认任务成功与索引一致。

可迁移标量（`type`、`context_type`、`level`、`name`、`description`、`tags`、`abstract`）会保留；运行态字段（`id`、`uri`、`account_id`、`owner_user_id`、`owner_space`、`created_at`、`updated_at`、`active_count`）在目标环境重新生成。

## 常见错误

| 错误 | 原因 | 处理方式 |
| --- | --- | --- |
| `Missing ovpack manifest` / `Unsupported ovpack format_version` | 旧版无 manifest 包或 v2 包 | 在兼容环境重新导出为 OVPack v3 |
| `sha256 does not match manifest` / `entries do not match manifest` | 包损坏或被手工修改 | 丢弃并从可信源重新导出 |
| `source scope does not match target scope` | 跨 scope 导入（如 `user` 导入 `resources`） | 导入到同 scope 的父目录 |
| `Top-level scope ovpack packages must be imported to viking://` | 顶级包导入了非根父目录 | 目标父目录改为 `viking://` |
| `Backup ovpack packages must be restored` | 用 `ov import` 导入备份包 | 改用 `ov restore` |
| `incomplete OpenViking vector index snapshot` | `--include-vectors` 发现导出范围内缺失索引记录 | 执行 `ov system consistency <uri>` 定位，等待索引完成或重建 |
| `dense vector snapshot is incompatible` | Embedding 模型、参数或维度不一致 | 改用 `--vector-mode recompute` 或统一配置 |

## 相关文档

- [备份与恢复运维手册](../operate/storage/backup-and-restore.md) — 生产备份窗口、异步任务与恢复演练
- [快照、OVPack 与 Assets API](../reference/api/ovpack.md) — HTTP、Python 与 Go SDK 接口参考
- [快照与版本管理](snapshots.md) — 基于 Git 的文件历史（OVPack 仅导出当前内容，不含快照历史）
- [身份认证](../operate/security/authentication.md) — 开启 `api_key` 模式与创建账号
- [存储与缓存](../operate/storage/storage-and-cache.md) — 主备存储 V1 升 V2 备份前置要求
