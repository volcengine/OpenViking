---
description: 面向维护窗口的 OVPack v3 账号备份、校验下载与隔离恢复演练标准运维手册。
---

# 备份与恢复运维手册（OVPack）

本手册用于生产维护窗口内执行单账号 OVPack v3 备份与隔离恢复演练。归档格式、打包范围与 CLI 选项见 [OVPack 导入导出](../../features/ovpack.md) 与 [OVPack API](../../reference/api/ovpack.md)。

> **执行顺序**：停写 → 排空队列 → 一致性检查 → 服务端异步打包 → 恢复源写入 → 下载并校验 SHA-256 → 隔离目标演练恢复（仅前 4 步需要停写）。

## 1. 准备与停写排空

- 使用单用户源账号 **`ADMIN` 密钥**（API Key 模式下 `ROOT` 不可调用租户 pack API；下载阶段须保持同一身份），且另行备份账号/API Key 注册信息、`ov.conf` 与加密根密钥。普通 OVPack 已包含 MCP 注册表、tool 文件、已持久化的 Privacy 凭据与完整挂载记录，归档为明文。
- 在**所有实例**暂停写入方（watch、定时 reindex、session commit、SDK/CLI 写入、MCP 注册与挂载、Privacy 修改），**保留 worker 运行**以排空已受理的在途任务：

```bash
ov system wait
ov observer queue
ov task list --status pending
ov task list --status running
```

确认队列 pending/running 均为零且无未处理失败任务后再继续（超窗口截止时间直接中止并恢复业务，切勿带脏状态备份）。

## 2. 备份前一致性检查

对共享与个人索引子树检查完整性（个人子树需切换至对应用户密钥检查，备份与下载保持 `ADMIN` 身份）：

```bash
ov system consistency viking://resources/my-project
OPENVIKING_CLI_CONFIG_FILE=./source-alice.ovcli.conf \
  ov system consistency viking://user/alice/memories
```

要求 `ok=true` 且无缺失记录；如有缺失先执行 `ov reindex <uri> --mode vectors_only --force` 修复并重新排空。

## 3. 生成服务端归档并恢复源写入

异步提交带稠密向量的分片备份（`--wait false` 不传本地路径），轮询直至 `status=completed` 且 `error=null`：

```bash
ov backup --include-vectors --max-part-size 256MB --wait false
export OV_PACK_TASK_ID='<returned-task-id>'
ov task status "$OV_PACK_TASK_ID"
```

确认任务完成且全部 `parts` 就绪后**立即恢复源端业务写入**（归档期间若发生源写入则废弃该归档重跑）。

## 4. 下载并校验 SHA-256

使用**原提交身份在任务完成后 24 小时内**下载 `manifest.json` 及各分片并校验哈希（避免为下载再次触发 `ov backup`）：

```bash
curl -fsS "$OV_BASE_URL/api/v1/tasks/$OV_PACK_TASK_ID" \
  -H "X-API-Key: $OV_API_KEY" > ./task-status.json

# 读取 manifest.download_path 与 parts[].download_path，限速下载（如 --limit-rate 20000000）
# 并用 shasum -a 256 逐文件比对返回的 sha256 字段
```

## 5. 在隔离目标演练恢复

准备独立单用户账号/实例，管理员使用源端相同的 `user_id`，并配置一致的 Embedding。恢复不自动创建账号或签发原 API Key。确认目标仅有空 scope 根目录后用 `--vector-mode require` 异步恢复（拒绝静默重算）：

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking \
  --on-conflict overwrite --vector-mode require --wait false

OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf ov task status '<restore-task-id>'
```

任务 `completed` 后完成验收：
1. 抽检正文、标签、检索结果，并以目标用户新密钥运行 `ov system consistency` 确认 `ok=true`；
2. 用 `ov mcps list`、`ov mcps mounts` 核对注册表与挂载状态，并抽检一个可用节点的实际执行结果。恢复过程本身不调用远端 MCP，源端已有孤立记录或 `REVIEW` 状态会保留。

注册表及挂载 JSONL 只存于第一分片，大小计入该片预算。旧普通包没有 `backup_files` 清单时不会恢复或清空这两类数据，完整恢复需重新备份。恢复依次完成文件、注册表与挂载数据库，三者没有全局事务；空 JSONL 同样覆盖清理目标旧记录。

## 故障处理速查

| 现象 | 处理动作 |
| --- | --- |
| 排空超时或有未完成任务 | 中止备份，清理积压后另约窗口 |
| 归档期间发生源写入 | 废弃本次归档，重新停写重跑 |
| 下载返 `412` / `404` | `412` 任务未完成继续等待；`404` 核对提交身份或是否超出 24 小时保留期 |
| SHA-256 不匹配 | 保留期内重新下载该分片，丢弃损坏文件 |
| 隔离恢复失败或超时 | 保持目标停写，确认原任务已停止，用同一归档 `--on-conflict overwrite` 重试 |

## 相关文档

- [OVPack 导入导出](../../features/ovpack.md) · [OVPack 与 Assets API](../../reference/api/ovpack.md) · [升级与迁移指南](../deployment/upgrade.md)
