# OVPack 备份与恢复运维手册

本手册用于在维护窗口备份一个账号，并在隔离目标中演练恢复。操作使用现有 OVPack v3
命令和 API。包范围、字段清单及接口细节见 [OVPack 指南](./09-ovpack.md) 和
[Pack API](../api/14-ovpack.md)。

执行顺序：停止新写入 → 排空已接纳工作 → 保持源数据不变并生成服务端归档 →
归档任务完成后恢复写入 → 下载 → 验证恢复。停写窗口包含排空和归档生成，
实际时长取决于负载。

## 1. 准备维护窗口

记录源账号、全部服务实例与 worker、操作人、服务端/CLI 版本、embedding 配置、
备份位置、排空截止时间，以及部署对应的停写/恢复操作。指定故障或操作人掉线时负责
恢复服务的人。

- 使用源账号的 ADMIN 身份。API Key 模式下，全局 root key 不能调用租户范围的 pack
  API。下载时仍需要原提交身份。
- 用 `ov backup --help`、`ov task status --help`、`ov restore --help` 确认 CLI
  支持对应参数。准备下载示例需要的 `curl`、`jq` 和 `shasum`。
- 预留服务端临时/归档存储及本地备份空间。Dense 数据、文件大小、压缩和临时文件都影响
  容量。256 MB 分片参数不是进程内存上限；大文件可能独占更大的分片。
- 独立的 `backup-account` JSONL 文件保存用户、角色、用户组、成员关系和冻结设置，
  数据包 manifest 不内嵌账号快照。
  API Key 注册表、服务配置及其他所需基础设施仍需另行备份。OVPack 包含受支持
  的 resources、用户内容（包括 session）及 agent 内容，不是全实例备份。
  即使源存储加密，导出包内容仍是明文。
- 本地使用空目录，操作证据放在包目录之外，不记录密钥。

按常规客户端配置让 `ov` 指向源服务。HTTP 示例中，`OV_BASE_URL` 为源地址（末尾不带
斜线）；通过凭证管理方式设置源账号管理员的 `OV_API_KEY`。

```bash
export OV_BASE_URL=http://localhost:1933
mkdir -p ./backup-evidence ./backups/openviking
```

## 2. 停止新写入，排空已有工作

使用部署已有的维护控制，在**所有实例**停止业务写入和新的修改任务提交。暂停 watch/
connector 生产者、定时 reindex、session commit、import/restore，以及直接通过
SDK/CLI/存储写入的客户端。暂停用户、角色、组成员和冻结设置的管理写入。
会修改备份数据的读触发标量/计数更新和其他维护工作也要暂停。

保留 worker，让此前已接纳工作及语义、embedding 派生工作和延后重试完成。
不要先停 worker，也不要在等待时拒绝这些派生工作。

OVPack 当前没有自动账号冻结命令。部署无法隔离一个账号的全部写入方时，在维护窗口
暂停所有相关写入方；保留可执行备份 API 的服务实例。

检查队列和任务：

```bash
ov system wait
ov observer queue
ov task list --status pending
ov task list --status running
ov task list --status cancelling

curl -fsS "$OV_BASE_URL/api/v1/observer/queue?scope=account&format=json" \
  -H "X-API-Key: $OV_API_KEY" \
  --output ./backup-evidence/queue-before.json

jq '.result.status | {summary, queues}' ./backup-evidence/queue-before.json
```

`ov system wait` 默认等待运行实例的队列，其他活跃账号可能延长等待。单账号维护时，
可用下面的账号级 HTTP 请求替换该命令，其余检查仍需执行：

```bash
curl -fsS -X POST "$OV_BASE_URL/api/v1/system/wait" \
  -H "X-API-Key: $OV_API_KEY" -H "Content-Type: application/json" \
  -d '{"scope":"account"}' \
  --output ./backup-evidence/wait-account.json

jq '.result' ./backup-evidence/wait-account.json
```

两种等待方式都只覆盖处理队列，不覆盖所有异步操作。检查其错误和账号队列计数。
任务列表受调用者可见范围及分页影响，一次列表不能证明全部用户的工作已完成。
需要时通过 [Tasks API](../api/17-tasks.md) 查询内部任务，并取得全部 worker 负责人的
确认。账号队列计数覆盖 pending/running 的非 Inline 工作；同步/Inline 写入、重试
及外部写入方需要额外确认。

只有已接纳写入及派生工作结束、账号队列 pending/in-progress 均为零、没有会重新写入
的延后重试、没有未解决失败时才继续。此后保持维护控制生效。
超过截止时间或排空失败时不要开始备份；解决工作，或按已记录的恢复步骤结束维护窗口。

## 3. 备份前检查源数据

按账号清单，对受支持的索引子树执行一致性检查，覆盖相关 resource、user 和 agent 路径：

```bash
ov system consistency viking://resources/my-project
```

ADMIN 的普通一致性请求也不能访问其他用户的 `viking://user/<uid>` 子树。
检查这些子树时，逐个切换到对应用户的源客户端配置和密钥，例如：

```bash
OPENVIKING_CLI_CONFIG_FILE=./source-alice.ovcli.conf \
  ov system consistency viking://user/alice/memories
```

按清单覆盖相关用户及路径。备份和下载仍使用原管理员身份；pack 的账号级维护权限
不会赋予普通一致性请求同样的访问范围。

要求 `ok=true`，并检查错误及缺失记录。非索引路径按命名空间策略处理。
缺记录或已知存在旧向量时，先修复受影响子树，再重新排空和检查：

```bash
ov reindex viking://resources/my-project --mode vectors_only --force
```

Reindex 会修改数据，并可能调用 embedding 服务。只有语义侧边文件也需重建时才使用
`semantic_and_vectors`，它会修改侧边文件。修复业务数据前查阅
[reindex 行为](../api/12-content.md)。

现有一致性检查发现缺失记录，不验证向量来源新鲜度。若验收要求来源对应，在保持停写时
运行部署已有、经过验证的审计流程：将记录 `md5` 分别与最终存储的 L2 正文字节、L0/L1
`.abstract.md`/`.overview.md` 的 UTF-8 字节核对。不支持或缺失指纹应记为审计失败。
当前没有能证明全部记录类别来源映射的内置 CLI 命令。

不能仅凭 `ok=true` 认证向量新鲜度，也不能凭 v3 包认证全部自定义业务字段已备份：
v3 导出的是可迁移标量白名单。所需字段不在白名单时，先安排独立、经过验证的导出，
再判断本备份是否满足需求。

## 4. 生成服务端归档

需要同步联合下载时，可用一条 CLI 命令和一个尚不存在的输出目录：

```bash
ov backup ./backups/full --include-account --include-vectors --max-part-size 256MB
```

结果包含 `full/account.jsonl`、`full/data/manifest.json` 及数据分片。
账号和数据均下载成功后才生成最终目录；仍须完成上文相同的停写与审计步骤。
恢复时用 `restore-account` 处理账号文件，用 `restore` 处理 `data/` 子目录。
联合选项要求 `--wait true`。

下方异步流程仍将账号采集与数据任务分别执行。
在身份和内容管理保持停写时，先把账号快照保存到分片目录之外并记录 checksum，
再异步提交带 dense 向量的数据分片备份：

```bash
mkdir -p ./backups
ov backup-account ./backups/account.jsonl
shasum -a 256 ./backups/account.jsonl
ov backup --include-vectors --max-part-size 256MB --wait false
```

`--wait false` 时不传本地输出路径。记录返回的 task ID，再设置供后续示例使用：

```bash
export OV_PACK_TASK_ID='<returned-task-id>'
ov task status "$OV_PACK_TASK_ID"

curl -fsS "$OV_BASE_URL/api/v1/tasks/$OV_PACK_TASK_ID" \
  -H "X-API-Key: $OV_API_KEY" \
  --output ./backup-evidence/task-status.json

jq '.result | {task_id, status, error, result}' \
  ./backup-evidence/task-status.json
```

以适当间隔重复查询。`pending`、`running`、`cancelling` 均不是完成；
`failed` 或 `cancelled` 表示本次尝试不能验收。停止轮询不会取消服务端任务。

恢复写入前，要求任务 `status=completed`、无任务错误，并且分片结果包含 manifest
和全部分片元信息：

```bash
jq -e '
  .result.status == "completed" and .result.error == null and
  .result.result.kind == "openviking.ovpack.bundle" and
  .result.result.manifest.download_path != null and
  (.result.result.parts | length) == .result.result.total_parts
' ./backup-evidence/task-status.json
```

不能凭 task ID、已出现的部分文件或队列为空恢复写入。归档生成期间若有写入方修改源数据，
即使归档任务成功也应废弃本次尝试。

## 5. 恢复源写入，再下载

第 4 步成功后记录归档完成时间，按部署步骤恢复暂停的写入方和生产者，检查正常读写。
保留完成任务元信息，用它定位已经生成的归档。客户端下载不应延长停写窗口。

使用原提交身份，在**任务完成后 24 小时内**下载。下面逐片下载示例将 curl 客户端速度
限制为 20,000,000 字节/秒，并用任务结果的 hash 校验 manifest 和分片。
在前述目录执行；命令失败会停止脚本。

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

普通同步 CLI 流程的 `--max-download-mbps` 默认 20 MB/s，`0` 表示不限速。
同步流程会一直等到下载完成；上述异步流程单独识别归档完成时刻。
不要为了下载前一任务而再次执行 `ov backup`。本手册不增加服务端吞吐限速；
归档期间监控 CPU、RSS、临时磁盘和共享存储负载。

## 6. 在隔离目标演练恢复

准备独立的目标账号/实例、兼容的 embedding 配置和专用目标管理员客户端配置。
按 [账号初始化说明](./09-ovpack.md#全量备份和恢复) 准备目标。初始化会创建 scope root，
所以新账号也可能被 `fail` 拒绝。确认目标只有可丢弃的初始化内容后才能使用 `overwrite`：

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore-account ./backups/account.jsonl
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking --on-conflict overwrite --vector-mode require
```

上述同步示例适用于能在配置的 HTTP 超时内完成的小包恢复，默认超时为 60 秒。
分片上传的动态超时单独计算，不会延长最终同步 restore POST 的超时。
大包演练建议改用异步提交：

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking --on-conflict overwrite --vector-mode require \
  --wait false

export OV_RESTORE_TASK_ID='<returned-restore-task-id>'
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov task status "$OV_RESTORE_TASK_ID"
```

使用同一目标管理员身份轮询，只有 `status=completed` 且无任务错误时，才开始验证或
恢复目标写入。`pending`、`running`、`cancelling` 不代表成功。同步请求超时后，
服务端可能仍在写入；重试、重新初始化目标或恢复写入前，先通过部署监控/控制确认操作
已停止。客户端超时本身不等于取消。

账号备份包用 `restore`，不用 `import`。`require` 在向量不兼容或缺失时拒绝恢复，
避免静默重新 embedding。恢复不提供现有业务账号原子替换保证。
目标保持停写；恢复失败可能留下部分数据。

`restore-account` 会补建用户并恢复角色、组成员和冻结设置；核对这些身份数据。
补建用户没有 API Key，先由管理员生成目标密钥再检查用户子树。已有密钥保留，
源 API Key 不会恢复。没有独立账号文件时，仍需按源 `user_id` 手动注册用户。
存在待删除用户时拒绝账号备份。账号恢复在完整 JSONL 校验后、首次注册表写入前，
直接按游标分批读取当前账号状态并预检一次（绕过 Redis）。SQL 存储默认每批 1,000 行，
每个存储实例最多同时执行 1 个维护读取，每批结束后归还连接。
通过 `server.account_store.params` 中的 `maintenance_batch_size` 和
`maintenance_concurrency` 配置；RedisMySQL 放在其 `mysql` 子配置内。
多个 worker 各自限流，下载带宽限制不控制这些查询；完整元数据仍在内存中组装。
身份管理也应保持停写：
这些读取与内容恢复没有共享事务。
恢复后的冻结限制可能阻止数据恢复。先通过管理员 API 解除相关文件限制，恢复数据后
再应用保存的冻结设置。账号 JSONL、其 checksum 和数据包作为独立产物一起保留。

核对恢复后的文件/侧边文件字节、manifest 文件与记录计数、代表性可迁移标量/tag、
向量是否可用，以及已知查询的检索结果。对恢复后的索引子树执行 `ov system consistency`。
检查其他用户子树时，使用对应目标用户的新密钥和客户端配置，不使用恢复管理员配置：

```bash
OPENVIKING_CLI_CONFIG_FILE=./target-alice.ovcli.conf \
  ov system consistency viking://user/alice/memories
```

按清单覆盖相关用户及路径，并用新密钥检查用户读权限。
要求 dense 逐字节保留时，通过经过验证的后端审计比较
规范化 float32 值；检索成功本身不能证明向量相等。

下载校验及所需恢复检查全部通过后，才能将备份标为已验收。

## 失败处理与交接

| 故障 | 运维动作 |
| --- | --- |
| 排空超时、工作未解决、参与方失联 | 不开始备份；解决工作或恢复服务后另约维护窗口 |
| 缺索引、向量不兼容/hybrid、缺所需标量 | 修复或安排独立导出，不能静默省略所需数据 |
| 归档期间源数据变化 | 废弃本次归档，重新停写并执行完整流程 |
| 归档失败、取消或操作人掉线 | 恢复前查任务状态；通过支持的任务控制或部署步骤终止活跃导出，并确认已停止 |
| 下载返回 `412` | 任务尚未完成；查状态，不能验收备份 |
| 下载返回 `404` | 核对提交身份及保留期；过期后需重新安排维护窗口备份 |
| 下载中断或 checksum 不匹配 | 保留期内重试同一完成归档；丢弃未经验证的本地文件 |
| 恢复请求超时 | 目标保持停写；确认服务端工作停止后才能重试或重新初始化 |
| 隔离恢复失败 | 目标不投入服务；确认恢复工作停止后，丢弃/重新初始化演练目标再尝试 |

取消权限取决于任务归属，ROOT 不能取消任务。不能把轮询超时视为导出已停止。
必须在终止活跃导出前恢复服务时，将本次尝试标为无效，并确保之后出现的结果不会被验收。

交接记录包含账号/版本/配置标识、各写入方停写确认、排空证据、task ID 及完成元信息、
checksum、备份位置、恢复结果、未解决限制、排空/归档/总停写耗时、峰值 RSS 和临时磁盘
用量。不记录密钥。
