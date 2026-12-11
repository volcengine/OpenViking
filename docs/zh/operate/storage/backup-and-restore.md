---
description: 面向维护窗口的 OVPack v3 账号备份、校验下载与隔离恢复演练标准运维手册。
---

# 备份与恢复运维手册（OVPack）

本手册用于在维护窗口内通过 OVPack v3 备份单个 OpenViking 账号，并在隔离目标中演练恢复。包内容范围、manifest 字段与 API 契约见 [OVPack 导入导出](../../guides/features/ovpack.md)与[快照与 OVPack API](../../reference/api/snapshots-and-ovpack.md)。

**标准顺序：** 停止新写入 → 排空已受理的在途任务 → 源数据一致性检查 → 服务端生成归档 → 恢复源写入 → 下载并校验哈希 → 隔离目标演练恢复。只有排空和归档生成阶段需要停写。

## 1. 准备维护窗口

记录源账号、全部服务端/worker 实例、操作人、服务端与 CLI 版本、embedding 配置、本地备份路径、排空截止时间及停写/恢复步骤，并指定操作人连接中断时的接管人。

- **操作身份：** 使用源账号的 `ADMIN` 密钥（API Key 模式下 `ROOT` 不可调用租户 pack API），且下载阶段须保持同一提交身份。
- **工具与容量：** 确认 `ov backup --help`、`ov task status --help`、`ov restore --help`、`curl`、`jq`、`shasum` 可用；预留服务端临时磁盘和本地备份空间（`256MB` 分片参数不是内存上限，单个大文件可能产出更大分片）。
- **备份范围：** OVPack 涵盖受支持的 resources、用户内容（含 session）与 agent 内容，**不包含**账号注册表、API Key 注册表、`ov.conf` 及外部基础设施，需另行备份。即使开启了存储加密，导出包内容仍为**明文**。
- **目录规划：** 本地使用空目录存放分片，操作留痕保存在包目录之外，严禁记录任何凭据。

```bash
export OV_BASE_URL=http://localhost:1933
# 通过凭据管理系统为源账号 ADMIN 设置 OV_API_KEY
mkdir -p ./backup-evidence ./backups/openviking
```

## 2. 停止新写入并排空已受理的在途任务

通过部署维护开关在**所有实例**暂停写入任务（watch/connector 生产者、定时 reindex、session commit、import/restore、直连 SDK/CLI 写入及读触发的标量/计数更新）。保留 worker 运行以排空已受理的语义处理、embedding 派生任务与延迟重试——切勿先停 worker。

OVPack 无内置账号冻结命令；若无法仅隔离单账号写入方，请在窗口内暂停全部相关写入方，同时保留可用的 API 实例响应备份请求。

检查队列与任务状态：

```bash
# 单账号维护建议使用账号级 HTTP wait 替代全局 `ov system wait`
curl -fsS -X POST "$OV_BASE_URL/api/v1/system/wait" \
  -H "X-API-Key: $OV_API_KEY" -H "Content-Type: application/json" \
  -d '{"scope":"account"}' \
  --output ./backup-evidence/wait-account.json
jq '.result' ./backup-evidence/wait-account.json

ov observer queue
ov task list --status pending
ov task list --status running
ov task list --status cancelling

curl -fsS "$OV_BASE_URL/api/v1/observer/queue?scope=account&format=json" \
  -H "X-API-Key: $OV_API_KEY" \
  --output ./backup-evidence/queue-before.json
jq '.result.status | {summary, queues}' ./backup-evidence/queue-before.json
```

队列等待不覆盖同步/内联写入和全部内部任务，请结合[系统与运维 API](../../reference/api/system-and-ops.md)核查并向各 worker 负责人确认。仅当账号队列 pending/in-progress 均为零、无延迟重试与未处理的失败任务时继续；超过排空截止时间应中止并恢复业务，切勿带脏状态备份。

## 3. 备份前检查源数据一致性

对账号内的索引子树执行一致性检查。由于 `ADMIN` 的普通一致性请求不能访问其他用户的 `viking://user/<uid>` 子树，检查个人子树需切换至对应用户的客户端配置，而备份与下载仍保持使用 `ADMIN` 身份：

```bash
ov system consistency viking://resources/my-project

OPENVIKING_CLI_CONFIG_FILE=./source-alice.ovcli.conf \
  ov system consistency viking://user/alice/memories
```

要求返回 `ok=true` 且无缺失记录。若发现缺记录或已知向量陈旧，先修复再重新排空与检查（使用 `semantic_and_vectors` 前请先核对[资源与内容 API](../../reference/api/resources-and-content.md)）：

```bash
ov reindex viking://resources/my-project --mode vectors_only --force
```

注意：`ok=true` 仅检测缺失记录、不验证向量是否与最新原文内容一致，且 OVPack v3 仅导出可迁移标量白名单。若验收要求严格校验向量与原文的一致性或备份白名单外的自定义字段，请额外执行经验证的审计或导出流程。

## 4. 生成服务端归档

异步提交带稠密向量的分片备份（`--wait false` 时不传本地输出路径）：

```bash
ov backup --include-vectors --max-part-size 256MB --wait false
```

记录返回的 task ID 并轮询直至完成（`pending`/`running`/`cancelling` 均未完成；`failed`/`cancelled` 不可验收；停止轮询不会取消服务端任务）：

```bash
export OV_PACK_TASK_ID='<returned-task-id>'
ov task status "$OV_PACK_TASK_ID"

curl -fsS "$OV_BASE_URL/api/v1/tasks/$OV_PACK_TASK_ID" \
  -H "X-API-Key: $OV_API_KEY" \
  --output ./backup-evidence/task-status.json

jq -e '
  .result.status == "completed" and .result.error == null and
  .result.result.kind == "openviking.ovpack.bundle" and
  .result.result.manifest.download_path != null and
  (.result.result.parts | length) == .result.result.total_parts
' ./backup-evidence/task-status.json
```

不可仅凭 task ID、部分文件或空队列提前恢复写入。若归档期间发生源数据变更，即使任务成功也必须废弃本次归档。

## 5. 恢复源写入并下载校验

第 4 步通过后记录归档完成时间并立即恢复源端写入，避免客户端下载拉长停写窗口。

使用**原提交身份在任务完成后 24 小时内**下载，并逐个校验 SHA-256（不要为了下载再次提交 `ov backup`）：

```bash
set -e
jq '.result.result' ./backup-evidence/task-status.json \
  > ./backup-evidence/archive-result.json

manifest_path=$(jq -er '.manifest.download_path' ./backup-evidence/archive-result.json)
manifest_hash=$(jq -er '.manifest.sha256' ./backup-evidence/archive-result.json)
curl -fsS --limit-rate 20000000 "$OV_BASE_URL$manifest_path" \
  -H "X-API-Key: $OV_API_KEY" --output ./backups/openviking/manifest.json
printf '%s  %s\n' "$manifest_hash" ./backups/openviking/manifest.json \
  | shasum -a 256 -c -

jq -r '.parts[] | [.part_index, .download_path, .sha256] | @tsv' \
  ./backup-evidence/archive-result.json > ./backup-evidence/parts.tsv
while IFS="$(printf '\t')" read -r part_index download_path expected_hash; do
  part_file=$(printf './backups/openviking/part-%04d.ovpack' "$part_index")
  curl -fsS --limit-rate 20000000 "$OV_BASE_URL$download_path" \
    -H "X-API-Key: $OV_API_KEY" --output "$part_file"
  printf '%s  %s\n' "$expected_hash" "$part_file" | shasum -a 256 -c -
done < ./backup-evidence/parts.tsv
```

同步 CLI 模式下 `--max-download-mbps` 默认 `20` MB/s（`0` 表示不限速）。归档期间注意监控服务端 CPU、RSS、临时磁盘与共享存储负载。

## 6. 在隔离目标演练恢复

准备独立目标账号/实例、兼容的 embedding 配置以及目标管理员配置（`./restore.ovcli.conf`）。初始化账号会创建 scope 根目录，确认目标仅含可丢弃的初始内容后再使用 `--on-conflict overwrite`。

账号备份包必须使用 `ov restore`（而非 `ov import`），并指定 `--vector-mode require` 以拒绝不兼容或缺失的向量，避免静默重算：

```bash
# 小包恢复（在 HTTP 超时内完成，默认 60 秒）：
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking --on-conflict overwrite --vector-mode require

# 大包恢复（推荐异步）：
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking --on-conflict overwrite --vector-mode require \
  --wait false

export OV_RESTORE_TASK_ID='<returned-restore-task-id>'
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov task status "$OV_RESTORE_TASK_ID"
```

在任务变为 `status=completed` 且无错误前保持目标停写。同步请求超时不代表服务端已取消，重试或重置前须先确认服务端停止写入。

恢复完成后：

1. **按源 `user_id` 重新注册目标用户**（恢复出的用户目录不会自动创建账号注册信息，也不会恢复原 API Key）。
2. **校验内容与索引：** 核对正文与伴随文件的字节大小、manifest 计数、可迁移标量/标签、已知查询检索结果，并切换对应用户新密钥运行 `ov system consistency`：
   ```bash
   OPENVIKING_CLI_CONFIG_FILE=./target-alice.ovcli.conf \
     ov system consistency viking://user/alice/memories
   ```

下载校验与隔离恢复演练全部通过后，方可正式验收备份。

## 故障处理与交接清单

| 异常现象 | 运维处理动作 |
| --- | --- |
| 排空超时或存在未完成任务 | 不启动备份；处理积压或恢复业务后另约维护窗口 |
| 索引缺失、向量不兼容或缺少自定义标量 | 修复或安排独立导出，切勿静默跳过必需数据 |
| 归档期间源数据被修改 | 废弃该归档，重新停写并从第 2 步重跑 |
| 归档失败、取消或操作人连接中断 | 恢复前查任务状态；通过任务接口中止活跃导出并确认停止（`ROOT` 无法取消租户任务） |
| 下载返回 `412` | 任务尚未完成，继续检查任务状态 |
| 下载返回 `404` | 核对提交身份或是否超出 24 小时保留期；过期需重新备份 |
| 下载中断或 SHA-256 不匹配 | 保留期内重试同一归档，丢弃未校验通过的本地文件 |
| 隔离恢复超时或失败 | 保持目标离线；确认服务端停止后再清空/重建演练目标重试 |

交接材料应包含账号/版本/配置标识、停写确认、排空检查记录、task ID 与完成元数据、校验和、备份路径、恢复验证结果、各阶段耗时、峰值 RSS 及临时磁盘用量，并剔除所有凭据。
