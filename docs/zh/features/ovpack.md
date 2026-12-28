---
description: 使用 OVPack v3 导出、导入和跨服务迁移上下文子树或全账号数据，复用稠密向量快照并安全处理覆盖冲突。
---

# OVPack 导入导出

**OVPack**（v3）是 OpenViking 用于迁移与备份 `viking://` 目录树的归档格式：标准 ZIP 包内含业务文件、L0/L1 伴随文件、可迁移标量、可选稠密向量快照与带 SHA-256 校验和的 manifest。

生产维护窗口备份演练见[备份与恢复运维手册](../operate/storage/backup-and-restore.md)；HTTP 与 SDK 签名见[OVPack 与 Assets API](../reference/api/ovpack.md)。

> **安全提示**：导出包始终为**明文 ZIP**（不受服务端静态加密保护），且包含用户文件与 privacy 配置，请独立保护归档存储与传输。

## 权限与打包范围

要求服务端开启 API Key 认证（`server.auth_mode: "api_key"` 且配置 `root_api_key`）。

| 命令 | 调用权限 | 打包范围 |
| --- | --- | --- |
| `ov export` / `ov import` | `USER` 或 `ADMIN`（源读 + 目标父目录写） | 单个目录根：`viking://resources/...`、`viking://user/...` 或 `viking://agent/...` |
| `ov backup` / `ov restore` | 仅单用户账号的 `ROOT` 或 `ADMIN` | `resources`、全部 `user/{id}`（含 sessions）、`agent`、MCP 注册表与实时上下文挂载记录 |

范围边界：
- **不包含**：运行态文件（`temp`/`queue`/`upload`/锁/watch 控制文件）、账号与 API Key 注册表、路径 ACL（恢复沿用目标 ACL）、快照 Git 历史。
- **仅支持 OVPack v3**：v2 或旧版无 manifest 包须在旧环境重新导出为 v3。
- **Session 恢复**：随 `viking://user/{user_id}/sessions/{session_id}` 迁移，导入仅恢复文件状态，不触发向量化。

## 子目录导出与跨服务迁移

`ov import` 的第二个参数是**目标父目录**（源与目标 scope 必须一致；顶级 scope 包须导入 `viking://`）：

```bash
# 从服务 A 导出
OPENVIKING_CLI_CONFIG_FILE=./ov-a.conf \
  ov export viking://resources/project-x ./project-x.ovpack

# 导入到服务 B（--vector-mode recompute 兼容不同 Embedding 模型）
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov mkdir viking://resources/imported
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf \
  ov import ./project-x.ovpack viking://resources/imported \
  --on-conflict fail --vector-mode recompute

# 等待索引完成并验证检索
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov wait
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov find "关键结论" --uri viking://resources/imported/project-x
```

结构化目录须导入对应父目录（如 `viking://user/alice/memories` → `viking://user/alice/`），避免路径段重复。

## 迁移实时上下文节点

`ov export` 原样保存节点文件，并将挂载记录写入 `_ovpack/live_context_nodes.jsonl`，与账号 backup/restore 共用格式及完整性校验。只导出目录内实际归档文件对应、且引用当前用户私有工具或共享 agent 工具的记录，不包含孤立记录。引用其他用户私有工具的节点仅导出可读文件，回导时不恢复其挂载关系；账号 `backup` 仍保存全部用户的挂载记录。分片包的元数据放在第一片，计入分片大小预算。
工具 URI 不会自动改写，MCP 注册和凭据也不会随包迁移；执行节点前需在目标环境注册相应 MCP。
没有实际导出的挂载记录时，`export` 不生成该 JSONL 文件，也不声明 `backup_files`，保持普通包与旧版 OVPack v3 的兼容性。包含挂载记录的包需要使用支持该元数据格式的服务端导入。

单文件和分片 `ov import` 都会在写入前校验 JSONL 记录及其与归档文件的对应关系，再将节点 URI 映射到实际目标路径。`user_id`、`created_at`、`input_revision`、参数及节点配置保持原样。导入导出不连接远端 MCP，也不刷新工具版本；私有工具引用必须属于当前导入用户，也允许引用共享 agent 工具。
导入后可通过 `ov mcps mounts` 查看可用性，执行时校验工具与参数。没有 JSONL 元数据的旧包按普通文件导入，不再从文件头重建挂载记录；迁移挂载关系需从源端重新导出。

`--on-conflict skip` 跳过已有目标，不补建挂载记录。覆盖导入会清理被普通文件替换或已删除节点的记录。
单个文件写入失败时恢复其原挂载记录；已完成的文件和记录保留，修复原因后可重新覆盖导入。

## 稠密向量快照与一致性检查

默认导出不含向量，目标端自动重算。若两端使用**完全一致的纯稠密（dense）Embedding 配置**（provider、model、维度与参数相同），可携带向量快照加速冷迁移（Hybrid 索引不支持）：

```bash
ov system consistency viking://resources/project-x   # 导出前核对索引完整性
ov export viking://resources/project-x ./project-x.ovpack --include-vectors
ov import ./project-x.ovpack viking://resources/imported --vector-mode auto
```

| `--vector-mode` | 行为 |
| --- | --- |
| `auto`（默认） | 有兼容 dense 快照直接恢复，否则重算 |
| `recompute` | 忽略包内向量，始终重算 |
| `require` | 强制使用兼容 dense 快照；缺失或不兼容直接报错 |

## 全账号备份、分片与恢复

全账号迁移必须使用 `ov backup` / `ov restore`（超过单文件上限 `pack.max_single_file_bytes` 默认 256MB 时传 `--max-part-size` 分片；下载默认限速 `20` MB/s，`--max-download-mbps 0` 不限速）：

```bash
ov backup ./backups/acme --max-part-size 256MB --max-download-mbps 20
ov restore ./backups/acme --on-conflict overwrite
```

普通 `backup` 和 `backup --full` 中每个账号的数据包均保存 MCP 注册信息及全部实时上下文挂载记录（包括孤立记录）。全部注册表合并为 `_ovpack/mcps.json`：`agent` 保存共享注册表，`user/{user_id}` 保存各用户私有注册表，每项保留完整的 `version`、`servers` 等字段。没有注册表时写入 `{}`。挂载记录位于 `_ovpack/live_context_nodes.jsonl`，manifest 的 `backup_files` 清单保存文件路径、大小和 SHA-256。分片时这些内部文件只放在第一片，计入分片大小预算；超出第一片预算则报错。

全量备份的 `full-dump.json` 升级为 v3，仅保存账号身份、设置与文件清单。旧版全量备份、文件条目内嵌挂载记录和旧的注册表分文件格式均不再接受，请重新备份。全量恢复先校验所有账号的元数据，其中注册表 owner 按备份中的用户名单校验，通过后才开始写入。已删除用户路径下的历史挂载记录在备份和恢复时均原样保留，不重新创建这些用户或其私有注册表。全量恢复保留目标独有用户的私有注册表，普通恢复仍替换整个注册表集合。

`restore` 保留 `user_id`、`created_at`、`input_revision`、参数及 Privacy 引用，不连接远端 MCP，不按目标工具重建挂载记录。tool 文件和已持久化的 Privacy 凭据随业务文件恢复；外部凭据服务与远端 MCP 服务本身不在备份范围内。源端已有的工具缺失、节点缺失或 `REVIEW` 状态不会被自动修复。

恢复到 API Key 认证服务：Root Key 不可直接调租户 pack 接口。先创建单用户目标账号，管理员的 `user_id` 必须与源端一致，再用其 Admin Key 执行 `ov restore --on-conflict overwrite`；账号与 API Key 不自动恢复。

备份与恢复期间须暂停所有写入，包括 MCP 注册、挂载与 Privacy 修改。恢复先完成业务文件，再替换注册表文件集合，最后在 SQLite 事务内替换挂载记录。空 JSONL 会清除目标旧记录；旧普通包未声明 `backup_files` 时沿用文件恢复行为，不清空注册表与挂载记录。文件、注册表与数据库之间没有全局事务，失败后保持停写，用同一归档 `overwrite` 重试。

## 冲突策略与校验

| `--on-conflict` | `ov import` | `ov restore` |
| --- | --- | --- |
| `fail`（默认） | 目标已存在报 `409 CONFLICT` | scope 根、非空注册表或挂载记录存在即拒绝 |
| `overwrite` | 替换已有目录并重建索引 | 替换文件及附属数据，并**删除声明 scope 内包中不存在的目标独有路径** |
| `skip` | 跳过整个 root（不逐文件合并） | 有冲突即整次跳过 |

- **写前整包校验**：修改目标前自动验证单根、路径安全、manifest v3、逐文件 SHA-256、内部备份文件、注册表结构与 owner、JSONL 记录及向量兼容性；重复节点 URI 直接报错。
- **无自动回滚**：覆盖重要数据前务必先备份；写入中途失败或取消可用同一包以 `--on-conflict overwrite` 重跑补齐。任务完成前标记 `target_may_be_partial: true`，待后台索引彻底完成才算结束。
- **标量保留**：`type`、`context_type`、`level`、`name`、`description`、`tags`、`abstract` 保留；运行态 ID/时间戳/归属字段在目标端重建。

## 常见错误

| 错误 | 处理方式 |
| --- | --- |
| `Missing ovpack manifest` / `Unsupported ovpack format_version` | 在旧环境重新导出为 OVPack v3 |
| `sha256 does not match manifest` | 包已损坏或被篡改，重新导出 |
| `source scope does not match target scope` | 导入到同 scope 父目录（顶级包导入 `viking://`） |
| `Backup ovpack packages must be restored` | 改用 `ov restore` 而非 `ov import` |
| `incomplete OpenViking vector index snapshot` | 跑 `ov system consistency <uri>` 补齐索引 |
| `dense vector snapshot is incompatible` | 改用 `--vector-mode recompute` 或统一 Embedding 配置 |

## 相关文档

- [备份与恢复运维手册](../operate/storage/backup-and-restore.md) · [OVPack 与 Assets API](../reference/api/ovpack.md)
- [快照与版本管理](snapshots.md) · [身份认证配置](../operate/security/authentication.md)
