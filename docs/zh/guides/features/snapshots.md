---
description: 为选定目录树保存不可变快照、查看历史与差异、使用正向提交安全恢复旧版本，并配置 .ovgitignore、S3 存储与路径日志索引。
---

# 快照与版本管理

快照将选定范围内的文件树保存为不可变版本。多版本管理默认开启（`git.enabled: true`），由内嵌在 Rust RAGFS 中的 [gitoxide](https://github.com/Byron/gitoxide) 驱动，以 `account_id` 为粒度透明维护逻辑 Git 仓库——请勿用外部 `git` 工具直接操作内部目录。

快照仅对文件树做版本管理，**不会**保存未提交改动、被排除文件、ACL 或历史向量索引（`restore` 写回文件后会按需异步重建索引）。注意区分职责：`snapshot commit` 保存文件版本，`session commit` 用于归档对话并提取记忆。

各接口完整参数与响应格式见[快照、OVPack 与 Assets API](../../reference/api/snapshots-and-ovpack.md)。

## 快速上手：提交、比对、预览与恢复

先按[CLI 与 Studio](../../getting-started/cli-and-studio.md)连接服务，在独立目录中跑通 **提交 → 修改 → 查看差异 → 预览 → 恢复 → 验证检索** 流程：

```bash
# 1. 写入第一版并提交
ov mkdir viking://resources/onboarding-versions-v1
ov write viking://resources/onboarding-versions-v1/plan.md \
  --mode create --content "反馈每周五导出。" --wait
ov snapshot commit -m "onboarding v1" --paths viking://resources/onboarding-versions-v1 -o json
# 记录返回的 commit_oid 为 <v1>

# 2. 修改并提交第二版
ov write viking://resources/onboarding-versions-v1/plan.md \
  --content "反馈每周一导出。" --wait
ov snapshot commit -m "onboarding v2" --paths viking://resources/onboarding-versions-v1 -o json
# 记录返回的 commit_oid 为 <v2>

# 3. 查看历史版本内容与差异
ov snapshot show <v1> --path viking://resources/onboarding-versions-v1/plan.md
ov snapshot diff viking://resources/onboarding-versions-v1/plan.md --from <v1> --to <v2>

# 4. 恢复前先用 --dry-run 预览改动范围
ov snapshot restore <v1> viking://resources/onboarding-versions-v1 --dry-run -o json

# 5. 执行恢复，确认正文与历史
ov snapshot restore <v1> viking://resources/onboarding-versions-v1 -m "restore onboarding v1" -o json
ov read viking://resources/onboarding-versions-v1/plan.md
ov snapshot log --paths viking://resources/onboarding-versions-v1 -o json
```

如果恢复涉及索引文件变更，响应会返回后台重建索引的 `task_id`，等待任务完成后再验证检索：

```bash
ov task status <task_id>
ov find "反馈什么时候导出？" --uri viking://resources/onboarding-versions-v1
```

Python SDK（`client.snapshot.*`）最小示例：

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

root = "viking://resources/snapshot-demo"
client.write(uri=f"{root}/guide.md", content="# Guide\n\nv1\n", mode="create")
client.wait_processed()
v1 = client.snapshot.commit(message="v1 initial import", paths=[root])

client.write(uri=f"{root}/guide.md", content="# Guide\n\nv2\n", mode="replace")
client.wait_processed()
client.snapshot.commit(message="v2 update", paths=[root])

# 先预览计划，确认后再改 dry_run=False 执行
print(client.snapshot.restore(project_dir=root, source_commit=v1["commit_oid"], dry_run=True))
client.close()
```

## 核心语义

### 提交范围与并发加锁

`USER` / `ADMIN` 调用方必须为 `commit`/`log` 指定 `paths`、为 `restore` 指定 `project_dir`、为 `show` 指定文件 `path`；仅本地 `ROOT` 允许省略范围参数。

| `commit(paths=...)` 输入 | 行为 |
| --- | --- |
| 现存文件 URI | 处理该文件 |
| 现存目录 URI | 递归处理当前文件，并记录该子树中已删除文件的变更 |
| 缺失 URI | 记录该路径及其子树从上一次快照中删除（此前不存在则无改动） |
| `[]` | 显式空范围，不产生改动 |
| `None` / 省略 | 整棵账号树（仅限 `ROOT`） |

局部提交沿用分支上一次快照作为基础，范围外文件保持原版本。删除文件后，必须在下次 `paths` 中包含被删除 URI 或其父目录——从 `paths` 中省去该 URI 会漏记删除。

非 ROOT 的显式路径提交按运行时 PathLock 提供方（Provider）选择锁模式：
- **现存文件 / 目录**：申请 `Exact` 或 `Tree` 锁。
- **缺失路径**：Filesystem PathLock 跳过该目标加锁（避免为存锁文件而创建业务目录），逻辑路径提供方（Redis / SQLite / PostgreSQL / memory）申请 `Tree` 锁。
- 快照并非任意并发 I/O 的全局原子视图——如需内容一致的快照检查点，先完成目标范围内的写入再提交。详见[可靠性与事务](../../concepts/reliability.md)及[服务端配置](../../reference/config/server.md)。

### 正向提交恢复（Forward-Commit Restore）

`restore` 采用**正向提交**语义：读取 `source_commit` 内容，将差异写回 `project_dir`，并在**当前 HEAD 之上追加一条新提交**（父提交是恢复前的 HEAD，而非 `source_commit`）。

- `project_dir` 之外的文件不受影响。
- 若选定范围内的 `source_commit` 与 HEAD 树完全一致，即使工作区有未提交改动，也会返回 `result: "noop"` 且不生成新提交。
- 恢复受当前 ACL 约束，并可能覆盖 `project_dir` 内的未提交改动，务必先执行 `--dry-run`。

## 使用 `.ovgitignore` 排除文件

账号根目录下的 `.ovgitignore`（UTF-8 文本，上限 64 KiB）用于按账号相对路径（如 `*.log`、`build/`、`/cache/**`）排除无需纳入 `commit` 快照的文件，并与系统内置排除规则（`_system`、`tasks`、向量索引派生文件等）叠加生效。

规则与限制：
- `.ovgitignore` 自身**永远不会被排除**（确保规则变更可追溯），也不会进入向量索引。
- 规则**仅在 `commit` 时生效**；`restore`、`show`、`log` 以历史提交内容为准。
- 忽略空行与 `#` 注释行；**不支持** `!` 取反与反斜杠转义（出现会导致 `commit` 报错）。
- 新增规则命中历史已跟踪文件时，下次 `commit` 会将其移出新快照（不删工作区文件）。

```bash
ov snapshot ignore-set --content "*.log" -o json
ov snapshot ignore-get -o json
ov snapshot ignore-delete -o json
```

Python SDK 对应方法为 `client.snapshot.set_gitignore(content=...)`、`get_gitignore()` 与 `delete_gitignore()`。

## 存储后端、垃圾回收与路径日志索引

`git.backend` 支持 `local` 或 `s3`，未显式配置时**自动继承 `storage.agfs.backend`**（`memory` 映射为 `local`）。修改 `git` 配置后需重启 OpenViking 服务。

### 本地与 S3 对象存储

- **本地后端**：`git.local.base_dir` 留空时，对象与引用保存在 `{storage.workspace}/.ovgit/{account_id}/`。`.ovgit` 为内部目录，不通过 `viking://` 暴露。做物理备份时需先暂停写入并同时复制工作区与 `.ovgit`（[OVPack](./ovpack.md) 只导出当前内容，不含快照历史）。
- **S3 后端**：数据存放在 `{prefix}/{account}/...`（默认 `prefix: ".ovgit"`，`cas_mode: "native"` 使用 S3 `If-Match` 条件写）。未显式填写 `bucket`、`region`、`endpoint`、`access_key`、`secret_key` 时自动继承 `storage.agfs.s3.*`（`bucket` 与 `region` 必填）。MinIO 通常设 `use_path_style: true`，火山引擎 TOS 等虚拟主机风格设 `false`。

仓库配置示例：[ov.conf.git-local.example](https://github.com/volcengine/OpenViking/blob/main/examples/snapshot/ov.conf.git-local.example) 与 [ov.conf.git-s3-tos.example](https://github.com/volcengine/OpenViking/blob/main/examples/snapshot/ov.conf.git-s3-tos.example)。

### 垃圾回收（`git.snapshot.gc`）

- `git.snapshot.gc.enabled` 默认为 `true`，宽限期 `grace_seconds` 默认 `3600`（最低 `600`）。
- 使用 S3 时，物理回收要求存储桶**从未启用版本控制**（启动时通过 `GetBucketVersioning` 探测）。写入节点会刷新超过 300 秒的复用对象，因此在开启版本控制的桶上即使关闭本地 GC 仍可能产生新版本。
- 多实例共享对象存储时，可使用 `git.snapshot.gc.scheduler: "expiry"`，要求各实例时钟同步、宽限期与 expiry 命名空间/共享缓存一致，且需先升级所有过期事件发布节点（expiry publisher）与队列工作节点（queue worker）。

### 按路径查询的日志索引（`git.snapshot.log`）

`git.snapshot.log` 用于加速 `snapshot/log?paths=...` 查询，不影响快照提交内容或响应结构：

| 提供方（Provider） | 适用场景 | 配置要点 |
| --- | --- | --- |
| `sqlite` | 单机（默认） | 默认存于 `{storage.workspace}/_system/snapshot/log/snapshot_log.db`，可用绝对路径 `sqlite.path` 覆盖 |
| `mysql` | 多实例 | 先执行 `openviking/service/sql/snapshot_log_mysql_init.sql` 建表，授予 `snapshot_log`、`snapshot_commit`、`snapshot_log_generation` 权限并配置 `OPENVIKING_SNAPSHOT_LOG_DSN` |
| `postgres` | 多实例（PG 14+） | 先执行 `openviking/service/sql/snapshot_log_postgres_init.sql`，授予表 DML 及自增序列 `USAGE` 权限并配置 `OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN` |
| `none` | 关闭索引 | 回退到 Git 历史扫描（最多扫描 1,000 个候选提交） |

PostgreSQL 路径索引配置示例（`ov.conf`）：

```json
{
  "git": {
    "enabled": true,
    "snapshot": {
      "log": {
        "provider": "postgres",
        "postgres": {
          "dsn_env": "OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN",
          "max_connections": 16,
          "connect_timeout_ms": 3000,
          "operation_timeout_ms": 3000
        }
      }
    }
  }
}
```

多实例运行注意点：
- 索引记录与追加锁均按顶层 `service_name`（1–64 个 ASCII 字母/数字/`.`/`_`/`-`）隔离，多个部署可安全共享同一数据库。
- 服务启动时不自动建表或迁移；若数据库不可用或缺少表，该实例会禁用索引并回退到最多 1,000 个候选提交的扫描（恢复数据库后需重启实例）。
- PostgreSQL 驱动已内置于 Rust 扩展绑定中，无需额外安装 PostgreSQL 扩展或 Python 可选依赖；`operation_timeout_ms` 会同时配置 `statement_timeout` 与 `lock_timeout`；索引支持最长 128 字节的分支名与 2,048 字节的路径，追加索引超时后会转入后台异步回填。

## 相关文档

- [快照、OVPack 与 Assets API](../../reference/api/snapshots-and-ovpack.md) — HTTP、SDK 与 CLI 完整参考
- [服务端配置](../../reference/config/server.md) — `git`、PathLock 与存储后端字段
- [OVPack 导入导出](./ovpack.md) — 跨环境导出与导入当前上下文内容
- [存储与缓存](../../operate/storage/storage-and-cache.md) — 多写存储与 S3 配置
- [可靠性与事务](../../concepts/reliability.md) — PathLock 协议与并发模型
