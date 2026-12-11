# OVPack 导入导出

OVPack 是 OpenViking 的可恢复内容包格式，用来迁移或备份 `viking://` 下受支持的内容树。
它保存文件内容、语义侧边文件、可迁移的索引标量，以及可选的 dense 向量快照。

维护窗口停写、异步归档完成判定、下载及隔离恢复演练步骤见
[备份与恢复运维手册](./ovpack-backup-runbook.md)。

OVPack 不是裸 ZIP 拷贝，也不是可信发布格式。导入会校验 manifest、文件列表、目录列表和
checksum，保证包内容没有偏离 manifest；如果攻击者能同时篡改文件和 manifest，仍需要依赖
外部签名、传输安全和访问控制。

存储加密不会加密导出的备份包。导出会经过透明解密层读取文件，再把明文内容写入普通 ZIP 归档。应独立保护 `.ovpack` 文件的存储和传输；拿到归档即可读取内容，无需源存储的密钥。

## 支持范围

普通 `export/import` 处理一个包根：

- `viking://resources/...`
- `viking://user/...`
- `viking://agent/...`

全量迁移使用单独的 `backup/restore`，它会把支持的 scope root 一起打进备份包。这里指命名空间根，不表示内容对所有人公开：

- `viking://resources`
- 当前账号下所有 `viking://user/{user_id}` 内容
- `viking://agent`

`backup/restore` 仅允许 ROOT 或 ADMIN 调用，并以账号为边界访问所有用户内容。
使用 `ov backup <file.ovpack> --type account` 保存当前账号的用户 ID、
用户角色（user/admin/global）、用户组、组成员关系及冻结文件设置；
默认 `--type data` 只保存数据，账号和数据分别备份。
API Key、密钥哈希、OAuth token、ROOT 密钥、服务配置
和插件角色定义不包含在身份快照中；没有账号存储的嵌入式/dev 部署可生成内容备份，
但显式要求备份账号时会报错。
用户文件仍属于内容树，包括可能存放外部凭证的 privacy 配置，因此需要保护归档。

Session 通过 user 命名空间一起迁移，路径为
`viking://user/{user_id}/sessions/{session_id}`。`viking://session/...`
别名不属于 OVPack v3 的导入/导出 scope。

`temp`、`queue`、`upload`、锁文件、watch control 文件、`.relations.json` 等内部或运行态数据
不属于 OVPack 迁移范围。

## 与主备存储配合

V2 启动会把当前 V1 primary 文件导入分区 metadata，并删除 V1 sidecar。
导入不会删除 backup 中多余的旧文件。首次 V2 启动前，应停服所有实例并创建
完整备份。

导入开始后不支持原地回滚。要恢复 V1，必须恢复导入前的完整备份。启动后使用
普通文件 API 验证 primary 内容，并通过 Prometheus 指标观察 backup lag。

更多说明见 [主备存储指南](./13-multi-write-storage.md)。

## 快速开始

### 导出和导入资源目录

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack
ov import ./exports/my-project.ovpack viking://resources/imported/
```

导入参数是目标父目录，不是最终 root。假设包根名是 `my-project`，上面的导入结果是：

```text
viking://resources/imported/my-project
```

需要替换已有 root 时，先备份目标，并确认允许删除其整个子树：

```bash
ov import ./exports/my-project.ovpack viking://resources/imported/ --on-conflict overwrite
```

### 导出向量快照

默认导出不保存 dense 向量，导入后由目标环境重新向量化：

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack
ov import ./exports/my-project.ovpack viking://resources/imported/
```

如果确认导出环境和导入环境使用同一 embedding 配置，可以显式导出 dense 向量快照：

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack --include-vectors
ov import ./exports/my-project.ovpack viking://resources/imported/ --vector-mode auto
```

`--vector-mode` 控制导入时如何处理包内向量：

| 值 | 行为 |
| --- | --- |
| `auto` | 默认值。若包内有 dense 快照且 embedding 元数据兼容，则直接恢复；否则重新向量化。 |
| `recompute` | 忽略包内 dense 快照，始终重新向量化。 |
| `require` | 必须恢复兼容 dense 快照；没有快照、快照不完整、模型或维度不兼容都会报错。 |

兼容性校验会比较包内记录的 embedding provider、model、input、query/document 参数和维度。
当前 OVPack 向量快照只支持纯 dense 索引；如果底层向量索引的 `VectorIndex.IndexType` 是 hybrid，`--include-vectors` 会直接拒绝导出。导入到 hybrid index 环境时，`auto` 会重新向量化，`require` 会报错。

导出 dense 向量快照前，OpenViking 会先做数据一致性检查。也就是检查导出范围内按系统规则
应该进入向量索引的内容，是否已经有对应索引记录。缺失时会拒绝导出，避免生成不完整的
迁移包。

可以单独调用一致性检查来调试当前数据状态：

```bash
ov system consistency viking://resources/my-project
```

接口只返回摘要和最多 20 条缺失记录，不返回完整 expected 列表。`--include-vectors`
导出失败时，错误 details 只携带 1 条缺失 key，避免错误日志过大。

Python SDK：

```python
report = client.check_consistency(uri="viking://resources/my-project")
print(report["ok"], report["missing_records"])
```

Go SDK：

```go
report, err := client.CheckConsistency(ctx, "viking://resources/my-project")
if err != nil {
    return err
}
fmt.Println(report["ok"], report["missing_records"])
```

HTTP API：

```bash
curl -X POST http://localhost:1933/api/v1/system/consistency \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"uri":"viking://resources/my-project"}'
```

### 全量备份和恢复

全量迁移不要用 `export viking://`；使用专门的备份包：

```bash
ov backup ./backups/openviking.ovpack
```

当导出或备份数据超过单文件上限（默认 `256MB`，可通过服务端 `pack.max_single_file_bytes` 配置）时，服务端会拒绝单文件打包并提示使用多文件分片模式。`export` 和 `backup` 均支持传入 `--max-part-size` 输出 OVPack v3 多文件分片目录（`manifest.json` + `part-0001.ovpack`…），单个大于阈值的业务文件会独占一个分片：

```bash
# 多文件分片导出与备份（默认每片 256MB，也可指定如 128MB）
ov export viking://resources/my-project ./exports/my-project --max-part-size 256MB
ov backup ./backups/openviking --max-part-size 256MB

# 导入与恢复自动识别单个 .ovpack 文件或多文件目录 / manifest.json
ov import ./exports/my-project viking://resources/imported/
ov restore ./backups/openviking --on-conflict overwrite
```

备份包只能通过 `restore` 恢复，不能通过普通 `import` 导入到任意父目录。

客户端可限制导出和备份的下载速度：

```bash
ov backup ./backups/openviking --max-part-size 256MB --max-download-mbps 20
ov export viking://resources/my-project ./exports/my-project.ovpack --max-download-mbps 10
```

导出和备份下载默认限速 **20 MB/s**；用 `--max-download-mbps` 覆盖速度，
或用 `--max-download-mbps 0` 取消限速。此选项仅通过 CLI 设置，不支持 `ovcli.conf` 配置。
单位为 MB/s（1 MB = 1,000,000 字节），支持小数。每次操作的所有分片、重试和 manifest 共用限速预算，
按下载包的响应内容字节计量；多个客户端或并发操作分别限速。
客户端通过分块读取和等待施加背压，网络缓冲仍可能出现短时突发。
此选项不限制服务端打包时的文件读取、压缩或向量导出开销，也不影响仅提交任务而不下载的操作。
限速时 `timeout` 仍约束连接、等待响应头及每次网络读取等待，主动限速等待不计入读取超时。

备份是在线逐文件读取，不是同一时刻的原子快照。备份期间仍在变化的内容可能来自不同时间点；
需要严格一致性时，应由使用方在备份窗口暂停写入。

API Key 模式下，新目标必须在恢复**之前**具备 account 和管理员身份。root key 可以创建这个身份，但不能调用租户级 pack API。先将 `OPENVIKING_ROOT_API_KEY` 设置为目标 root key，再调用目标服务创建 account，并选择一个不在备份包中的用户 ID 作为恢复操作用户：

```bash
curl -f -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"account_id": "acme", "admin_user_id": "restore-operator"}'
```

把返回的 `user_key` 作为 `api_key` 写入专用的目标客户端配置，例如 `restore.ovcli.conf`：

```json
{
  "url": "http://localhost:1933",
  "api_key": "<target-admin-user-key>"
}
```

创建 account 已会生成 scope 目录。因此，即使新 account 还没有业务数据，`fail` 也会拒绝恢复；使用不同的恢复操作用户不能避开这个 scope 级检查。确认目标**只有新建 account 的预置内容**后，再使用 `overwrite`：

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking.ovpack --on-conflict overwrite
```

如果目标 account 已存在，使用它的 admin key，不要重复创建。如果其中已有业务数据，不要直接照抄这条恢复命令：先暂停写入、备份目标，并比对包内路径和目标内容，明确允许覆盖或删除的内容，或使用独立的干净目标。`overwrite` 会替换同路径内容，并删除备份声明 scope 内包中没有的旧路径；文件与目录的类型冲突可能删除已有子树。`fail` 检查 scope 根是否存在，不是逐文件冲突预检；`skip` 在 scope 已存在时跳过整次恢复。每次备份/恢复均以 account 为边界；其他 account 需要使用对应身份分别处理。

使用 `--type` 选择 data 或 account，分别生成数据包或账号包，数据向量快照按需附带。
`--type full` 仅预留，当前会抛出 `OVPack type full is not implemented`（尚未实现）。

manifest 声明 `data` 或 `account` 与校验；账号保存到
`_ovpack/account.jsonl`，大快照按顺序分片。数据和可选向量沿用原有结构。
账号分片按 `--max-part-size` 的 80% 载荷目标延伸到完整行，随后按原始上限检查
最终 ZIP 大小；超限时在发布前重拆，超大单行使用字节片段兜底。
恢复先拼接再解析；上限不足以容纳 ZIP 元数据时明确报错。
本地分片输出接受预建空目录，先临时生成完整 bundle 再发布；失败后清理本次产物，
允许同路径重试。已有非空目录和同路径并发导出仍会被拒绝。
备份默认 data，恢复省略类型时按包推断。data 默认不带向量。
采集没有跨存储快照事务，需要一致性时仍须暂停身份和内容写入。

分别备份和恢复账号与数据：

```bash
ov backup ./backups/account.ovpack --type account
ov backup ./backups/openviking.ovpack
# 切换到另一实例中同名账号的管理员配置后：
ov restore ./backups/account.ovpack
ov restore ./backups/openviking.ovpack --on-conflict overwrite
# 更换 Embedding 模型：重算向量。
ov restore ./backups/openviking.ovpack --vector-mode recompute --on-conflict overwrite
```

账号操作要求配置账号存储及 ROOT 或 ADMIN 权限，无需初始化内容和向量存储。
账号操作支持现有异步任务，产物传输仍使用配置的临时存储。
account 备份接受省略、false 或 null 的 `include_vectors`，true 返回 HTTP 400。
account 恢复显式传入 `on_conflict` / `vector_mode` 返回 HTTP 400（包括 null）。
账号恢复在当前目标账号补建缺失用户并恢复角色、组成员关系和冻结设置。
JSONL 的 `account_id` 必须与当前认证账号一致，ROOT 也不能绕过；
可以恢复到另一实例中的同名账号，跨账号恢复在读取目标状态前拒绝。目标已有用户的 API Key 保留，角色修改会即时影响
其授权。补建的用户没有 API Key；通过管理员的 regenerate-key API 生成目标密钥后再切换客户端。
显式 data 恢复不会回放账号元数据。恢复时显式指定的类型必须与包内类型一致。

身份恢复是合并：目标后来新增的用户和组保留；包内同名组的成员会精确恢复为快照列表，
包内用户恢复为保存的角色。内容仍按 `on_conflict` 处理。因此 T1 备份 A，T2 删除 A、
创建 B，T3 overwrite 恢复后，A 身份和数据恢复，B 身份保留；B 在声明 scope 内的
包外数据会删除。A 的旧密钥不会重新生效。

完整 JSONL 文件、身份结构和引用在修改注册表前校验；在首次身份修改前
执行一次账号状态、删除状态和权限预检，并复用读取结果恢复身份。ADMIN 不得通过恢复
创建 GLOBAL 用户、改变其冻结设置或增删其组成员关系；GLOBAL 不能原地转换为其他角色，
ROOT 也不能绕过该限制。恢复不会降级正在执行的 ADMIN 操作人。
普通冻结设置仍要求 USER 目标。恢复在身份之后复用原子冻结写入核心，
回放 ADMIN 历史冻结记录；GLOBAL 历史记录仅允许 ROOT 回放。
路径校验、每人最多十条及活跃用户检查仍生效，冻结设置继续约束适用的内容写入。
单包沿用现有大小上限，较大快照使用分片。
成员关系逐条保存，空组也保留。维护读取包含完整账号，不会按用户数量截断。
备份批量读取用户角色、冻结设置和待删除状态，存在待删除用户时拒绝备份。
FileStore 只重读一次持久化用户文件。MySQL/PostgreSQL 使用游标分批读取用户、组和成员关系，
默认每批 1,000 行，每批结束后归还数据库连接；账号状态检查不统计用户总数。
`server.account_store.params.maintenance_batch_size` 配置批大小，
`maintenance_concurrency` 限制同一存储实例的同时维护读取数（默认 1，备份和恢复预检共用）。
RedisMySQL 将这两个选项放在 `server.account_store.params.mysql` 内，维护读取绕过 Redis。
等待并发名额不占用数据库连接，在线鉴权不使用这个限流器；多个 worker/实例各自计数。
完整结果仍在内存中组装，批大小不是账号总量或进程内存上限。多次读取不构成原子快照。
备份和恢复期间也应暂停身份管理写入。注册表和内容没有跨存储事务或自动回滚，
建用户、改角色、建组使用强类型批量方法，每批最多 100 条且整批原子；
组成员差集复用按组接口，每次最多 100 人；冻结变更也使用强类型原子批量接口，每批最多 100 条。
恢复先完成所有多余冻结的解除，再添加缺失冻结；每个冻结批次只读改写一次文件注册表，或提交一个 SQL 事务。
每批提交成功后异步等待 100ms，等待期间不持有该批事务和锁。
运维必须跨同步调用、任务和实例串行执行账号恢复；不提供后端级恢复互斥或整次事务。
失败可能留下部分身份修改；排除原因后使用同一 OVPack 提交新的请求，省略 on_conflict。
每次重新读取最新状态并计算剩余差集。fail/overwrite/skip 仍只适用于数据恢复。

## Python SDK

跨部署迁移时，导出和备份使用源端身份，导入和恢复使用单独配置的目标客户端。下方全量恢复示例以已完成上述目标 account 初始化和覆盖检查为前提。队列结束不证明索引重建成功，仍需检查错误和一致性结果。

```python
from openviking_sdk import SyncHTTPClient


def migrate_project():
    client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
    client.initialize()
    try:
        client.export_ovpack(
            uri="viking://resources/my-project",
            to="./exports/my-project.ovpack",
            include_vectors=False,
        )

        imported_uri = client.import_ovpack(
            file_path="./exports/my-project.ovpack",
            parent="viking://resources/imported/",
            on_conflict="fail",
            vector_mode="auto",
        )
        print(imported_uri)
        print(client.wait_processed())
        print(client.check_consistency(uri=imported_uri))
    finally:
        client.close()
```

数据备份和恢复：

```python
client.backup_ovpack(to="./backups/account.ovpack", type="account")
client.backup_ovpack(
    to="./backups/openviking.ovpack",
    include_vectors=True,
)
client.restore_ovpack(file_path="./backups/account.ovpack")
client.restore_ovpack(
    file_path="./backups/openviking.ovpack",
    on_conflict="overwrite",
    vector_mode="auto",
)
```

## Go SDK

```go
outPath, err := client.ExportOVPack(
    ctx,
    "viking://resources/my-project",
    "./exports/my-project.ovpack",
    &openviking.PackOptions{IncludeVectors: false},
)
if err != nil {
    return err
}

importedURI, err := client.ImportOVPack(
    ctx,
    outPath,
    "viking://resources/imported/",
    &openviking.ImportPackOptions{
        OnConflict: "fail",
        VectorMode: "auto",
    },
)
if err != nil {
    return err
}
fmt.Println(importedURI)
```

全量备份：

```go
backupPath, err := client.BackupOVPack(
    ctx,
    "./backups/openviking.ovpack",
    &openviking.PackOptions{Type: "data", IncludeVectors: true},
)
if err != nil {
    return err
}

restoredURI, err := client.RestoreOVPack(
    ctx,
    backupPath,
    &openviking.ImportPackOptions{
        OnConflict: "overwrite",
        VectorMode: "auto",
    },
)
if err != nil {
    return err
}
fmt.Println(restoredURI)
```

账号元数据备份使用 `&openviking.PackOptions{Type: "account"}`，恢复使用
`&openviking.ImportPackOptions{Type: "account"}`，不传数据选项。
`Type: "full"` 为保留值，返回 UNIMPLEMENTED。

## HTTP API

HTTP 导出接口直接返回文件流；HTTP 导入和恢复必须先上传本地 `.ovpack`，再用
`temp_file_id` 调用 pack 接口。

导出：

```bash
curl -f -X POST http://localhost:1933/api/v1/pack/export \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"uri":"viking://resources/my-project","include_vectors":false}' \
  --output my-project.ovpack
```

导入：

```bash
TEMP_FILE_ID=$(
  curl -fsS -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-admin-key" \
    -F "file=@./exports/my-project.ovpack" \
  | jq -er ".result.temp_file_id"
)

curl -f -X POST http://localhost:1933/api/v1/pack/import \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"parent\": \"viking://resources/imported/\",
    \"on_conflict\": \"fail\",
    \"vector_mode\": \"auto\"
  }"
```

全量备份：

```bash
curl -f -X POST http://localhost:1933/api/v1/pack/backup \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"include_vectors":true}' \
  --output openviking-backup.ovpack
```

## 冲突策略

`on_conflict` 只在导入 root 已存在时生效。

| 值 | 行为 |
| --- | --- |
| `fail` | 默认值。目标 root 已存在时返回 `409 CONFLICT`。 |
| `overwrite` | 用包内容替换已有 root 并重建索引；中断后用 overwrite 重跑补齐。 |
| `skip` | 目标 root 已存在时直接返回该 URI，不写入任何包内容。 |

单文件和多分卷 import/restore 都在修改目标前校验包完整性及向量兼容性。
多分卷还会检查全部分片、跨分片路径一致性及总计数。已验证的本地分片一直保留到应用
结束，需要足以容纳整个上传 bundle 的临时磁盘；每次只打开一个 ZIP 读取句柄。

覆盖只准备文件元数据和向量 ID，不复制旧文件或导出旧向量。未加密时先检查同路径文件
大小，大小相同才读取明文计算校验和；加密时直接比较明文，避免使用密文长度。
相同文件跳过写入，没有校验和的文件直接写入。
元数据与向量 ID 仍占用与目标规模成正比的内存。替换前清理旧向量，全部文件和同步向量
应用后删除旧独有路径；文件与目录类型冲突会先删除冲突路径及其后代。准备失败不改变目标内容。
替换语义向量时保留目标显式 ACL 规则的索引元数据，其占位向量随索引恢复或重算更新。

不提供自动回滚，也没有回滚选项。覆盖重要数据前，请自行执行 `ov backup`，或恢复到干净目标。
开始写入后的失败、取消或进程崩溃可能留下部分内容或索引；使用相同包重新发起
`ov import` 或 `ov restore --on-conflict overwrite` 补齐替换。
任务保留 `target_may_be_partial: true`，直到包括后台索引在内的终态成功；
`files_written: true` 本身不代表索引已完成。初始写入状态记录失败会在修改内容前退出。

全量恢复只替换备份声明的 scope，并删除这些 scope 内包中没有的旧路径；
其他 scope 和被排除的运行态、控制文件保留。不创建或写入 `viking://user` 聚合目录本身。
`skip` 跳过整棵已有 root 或整次恢复，不是逐文件合并。多分卷在全部文件应用后才提交索引重算。
Pack 任务锁用于互斥 import/restore 任务，不提供禁止普通业务读写或禁止取消的维护态。
恢复窗口应由调用方暂停业务写入，结束后确认任务成功和索引一致性。

无论使用哪种冲突策略，都会先完整校验 manifest、文件、checksum 和向量元数据。损坏的包
即使使用 `skip` 也会报错，不会返回成功。

## 包结构

OVPack v3 是标准 ZIP。ZIP 内部有一个包根目录：

```text
my-project/
my-project/files/
my-project/files/notes.txt
my-project/files/.abstract.md
my-project/files/.overview.md
my-project/_ovpack/
my-project/_ovpack/index_records.jsonl
my-project/_ovpack/dense.f32                # 仅 --include-vectors 且存在可导出向量时出现
my-project/_ovpack/manifest.json
```

`files/` 下保存用户内容，路径与 OpenViking 中的相对路径完全一致，不再对点文件做 `_._` 转义。
`_ovpack/` 下保存 OVPack 内部文件，不参与用户内容导入。

下方 manifest 仅示意格式，含占位 checksum，不能作为有效包导入。manifest 保存包结构、文件 checksum 和内部索引文件的 checksum，不直接内嵌每个文件的索引记录：

```json
{
  "kind": "openviking.ovpack",
  "format_version": 3,
  "root": {
    "name": "my-project",
    "uri": "viking://resources/my-project",
    "scope": "resources"
  },
  "entries": [
    {"path": "", "kind": "directory"},
    {
      "path": "notes.txt",
      "kind": "file",
      "size": 5,
      "sha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    }
  ],
  "content_sha256": "b2a6e9582119c7510d68e3446de3e71a486934bf450d68f65596259ed1cf7997",
  "index": {
    "records": {
      "path": "_ovpack/index_records.jsonl",
      "count": 2,
      "sha256": "..."
    },
    "dense": {
      "path": "_ovpack/dense.f32",
      "count": 1,
      "dtype": "float32",
      "byte_order": "little",
      "dimensions": 1024,
      "sha256": "...",
      "embedding": {
        "provider": "volcengine",
        "model": "doubao-embedding-vision-251215",
        "input": "multimodal",
        "dimensions": 1024
      }
    }
  }
}
```

`entries[].path == ""` 表示包根目录本身。多层目录使用相对路径，例如：

```json
[
  {"path": "", "kind": "directory"},
  {"path": "docs", "kind": "directory"},
  {"path": "docs/a.md", "kind": "file", "size": 12, "sha256": "..."}
]
```

`index_records.jsonl` 一行一条索引记录，覆盖文件、目录、根目录：

```jsonl
{"record_id":"r000001","path":"","kind":"directory","level":0,"text":"root abstract","scalars":{"abstract":"root abstract","context_type":"resource","level":0}}
{"record_id":"r000002","path":"notes.txt","kind":"file","level":2,"scalars":{"abstract":"note summary","tags":"demo"},"vector":{"dense":{"offset":0,"dimensions":1024}}}
```

`dense.f32` 是连续 little-endian float32 数组。`index_records.jsonl` 中的 `vector.dense.offset`
是 float 数组偏移，不是字节偏移。示例中 `offset=0, dimensions=1024` 表示从第 0 个 float
开始读取 1024 个 float。

## 索引字段

默认会导出可迁移的索引标量：

```text
type, context_type, level, name, description, tags, abstract
```

这些字段不会从包里直接恢复，而是在目标环境重新生成：

```text
id, uri, account_id, owner_user_id, owner_space,
created_at, updated_at, active_count
```

用户归属从 `viking://user/{user_id}` 路径重建；`--type account` 的 OVPack 保存身份快照，
export/import 和数据 backup/restore 不迁移身份。API Key 不属于身份快照。

如果使用 `--include-vectors`，会额外导出纯 dense 向量和 embedding 元数据。导入时即使恢复
dense 快照，也会按目标 URI、目标账号和当前时间重建运行态字段。hybrid index 当前不支持
向量快照导出。

## 导入校验

导入会先完整校验，再写入目标环境。核心校验包括：

1. ZIP 成员必须都在同一个包根下，不能包含绝对路径、反斜杠、盘符或 `..`。
2. 必须存在 `<root>/_ovpack/manifest.json`。
3. `kind` 必须是 `openviking.ovpack`，`format_version` 必须等于当前支持版本。
4. `root.name` 必须和 ZIP 根目录一致，`root.uri` 的末段也必须和 `root.name` 一致。
5. manifest 声明的文件集合、目录集合必须和 ZIP 内容一致，不能缺失也不能混入额外内容。
6. 每个文件的 `size` 和 `sha256` 必须匹配实际内容。
7. `content_sha256` 必须匹配按路径排序后的文件清单。
8. `_ovpack/index_records.jsonl` 和可选 `_ovpack/dense.f32` 必须匹配 manifest 中的 hash、数量和维度。
9. source scope 和 target scope 必须一致；`user` 这类结构化 scope 还要求 root 层级一致。
10. 校验通过前不会写入包内容；冲突策略也在写入前处理。

典型拒绝示例：

```text
INVALID_ARGUMENT: Missing ovpack manifest
INVALID_ARGUMENT: ovpack file sha256 does not match manifest
INVALID_ARGUMENT: ovpack entries do not match manifest
INVALID_ARGUMENT: ovpack source scope does not match target scope
INVALID_ARGUMENT: ovpack package does not contain a dense vector snapshot
```

## 导入路径规则

普通子树包导入到同 scope 的父目录，并保留包根：

```bash
ov export viking://resources/a ./exports/a.ovpack
ov import ./exports/a.ovpack viking://resources/imported/
```

结果：

```text
viking://resources/imported/a
```

顶级目录包只能导入到 `viking://`。覆盖已存在的 `resources` 或 `agent` 根需要 ROOT 权限。

```bash
ov export viking://resources ./exports/resources.ovpack
ov import ./exports/resources.ovpack viking:// --on-conflict overwrite
```

以下导入会被拒绝：

```bash
# resources 包不能导入 user
ov import ./exports/a.ovpack viking://user/alice/

# user session 子树不能导入 resources
ov import ./exports/sess_123.ovpack viking://resources/

# session 子树不能把自身路径当父目录，否则会变成 sessions/sess_123/sess_123
ov import ./exports/sess_123.ovpack viking://user/alice/sessions/sess_123/
```

## 记忆和 Session

记忆目录有固定结构。导入时把包导入到对应目录的父目录，避免产生重复路径。

用户记忆：

```bash
ov export viking://user/default/memories ./exports/user-memories.ovpack
ov import ./exports/user-memories.ovpack viking://user/default/ --on-conflict overwrite
```

Session 数据：

```bash
ov export viking://user/alice/sessions/sess_123 ./exports/sess_123.ovpack
ov import ./exports/sess_123.ovpack viking://user/alice/sessions/ --on-conflict overwrite
```

Session 只恢复文件状态，不触发向量化。

结果：

```text
viking://user/alice/sessions/sess_123
```

## 旧包和未来版本

当前实现只接受 OVPack v3。旧版无 manifest 包没有文件集合、目录集合和 checksum 信息，无法判断
是否被删改或混入内容，因此默认拒绝。需要迁移旧包时，应先在可信旧环境中导入，再用当前版本
重新导出为 OVPack v3。

OVPack v2 包也会被当前 OpenViking 拒绝。导入旧包前，需要先用当前版本服务重新导出。

未来版本包也不会静默兼容。处理方式是升级 OpenViking，或在支持该版本的环境中重新导出为当前
支持格式。

## 常见错误

| 错误 | 常见原因 | 处理方式 |
| --- | --- | --- |
| `Missing ovpack manifest` | 旧版无 manifest 包 | 在可信环境重新导出为 v3。 |
| `Unsupported ovpack format_version` | 包格式版本不是当前支持版本 | 升级 OpenViking 或重新导出。 |
| `sha256 does not match manifest` | 文件或内部索引内容被改动 | 丢弃该包，或从可信源重新导出。 |
| `ovpack entries do not match manifest` | ZIP 中缺文件/目录，或混入额外文件/目录 | 丢弃该包，或重新导出。 |
| `source scope does not match target scope` | 跨 scope 导入，例如 user 导入 resources | 导入到同 scope 的父目录。 |
| `source path is incompatible with target path` | 结构化 scope 的 root 层级会改变 | 导入到正确系统父目录。 |
| `Top-level scope ovpack packages must be imported to viking://` | 将顶级 scope 包导入了非根父目录 | 改为导入 `viking://`。 |
| `Backup ovpack packages must be restored` | 用普通 import 导入 backup 包 | 使用 `ov restore`。 |
| `Resource already exists` | 目标 root 已存在 | 换用新的目标父目录；用 `--on-conflict skip` 保留已有 root；或备份目标后用 `--on-conflict overwrite` 替换。 |
| `incomplete OpenViking vector index snapshot` | 使用 `--include-vectors` 时，导出范围内应索引内容缺少索引记录 | 先执行 `ov system consistency <uri>` 定位问题，再等待处理完成或重新 reindex。 |
| `dense vector snapshot is incompatible` | 包内 embedding 元数据和当前配置不一致 | 用 `--vector-mode recompute`，或换到兼容配置。 |

## 常见问题

**OVPack 可以手动解压查看吗？**

可以。OVPack 是 ZIP 文件，可以用普通解压工具查看。不要手动修改后再导入，修改会破坏
manifest 校验；如果同时修改 manifest 和内容，则需要依赖外部签名和可信来源判断。

**为什么不默认导出向量？**

向量只在 embedding 模型、输入模式、参数和维度完全兼容时才可直接复用。默认重新向量化更稳；
需要冷迁移加速时，再显式使用 `--include-vectors` 和 `--vector-mode auto/require`。

**大包导入很慢怎么办？**

导入保留包内语义侧边文件；未恢复兼容 dense 快照时，会提交向量重算。大包迁移可以使用 `--include-vectors` 减少重算，或按目录
拆成多个 OVPack 分批导入。
