# 版本管理指南

快照将指定范围内的文件树保存为不可变版本。使用 `commit` 保存版本、`log` 浏览历史、`show` 读取历史文件、`restore` 恢复已保存内容。底层由内嵌在 Rust RAGFS 中的 [gitoxide](https://github.com/Byron/gitoxide) 驱动，按 `account_id` 为每个账号透明维护一个逻辑 Git 仓库——切勿使用外部 `git` 命令直接操作它。

- 快照仅对文件树做版本控制；ACL 与向量索引不记录历史版本，未提交改动或被排除文件也不会保存。
- `client.snapshot.commit()` 保存文件树版本，而会话的 `session.commit()` 归档对话并执行记忆提取（部分记忆流程会在更新 experience 后调用快照，但不代表所有写入都会自动快照）。
- `restore` 对比 `source_commit` 与 `HEAD` 并将差异写回工作区，可能覆盖未提交改动；执行前务必先用 `dry_run` 预览。

> 完整 HTTP 接口、参数、ACL 权限与响应结构见 [多版本管理 API](../api/11-snapshot.md)。

## 提交范围与并发

`USER` 和 `ADMIN` 调用方必须为 `commit` 和 `log` 传入 `paths`，为 `restore` 传入 `project_dir`，为 `show` 传入文件 `path`；仅本地 `ROOT` 模式可省略这些范围参数。

| `commit(paths=...)` 输入 | 含义 |
| --- | --- |
| 现存文件 URI | 处理该文件 |
| 现存目录 URI | 递归处理当前文件，并记录此前快照中该子树内文件的删除 |
| 缺失 URI | 记录此前快照中该路径及其子树的删除；此前也不存在则无改动 |
| `[]` | 显式空范围，不产生改动 |
| `None` / 省略 | 整棵账号树（仅限 `ROOT`） |

局部提交沿用分支上一次快照作为基础，范围外文件保留原快照版本。删除文件或目录后，仍须在下次提交中传入被删 URI 或覆盖它的父目录（从 `paths` 中去掉会漏记删除）。路径末尾 `/` 不声明文件或目录类型，当前接口也无逐目标的显式类型参数。

非 `ROOT` 的显式路径提交先按当前状态选锁，再做范围鉴权与生成快照：

| 目标状态 | Filesystem PathLock | 逻辑路径 PathLock（Redis / SQLite / PostgreSQL / memory） |
| --- | --- | --- |
| 现有文件 | Exact | Exact |
| 现有目录 | Tree | Tree |
| 缺失路径 | 跳过该目标的锁 | Tree |

Filesystem 跳过缺失目标，避免仅因存放锁文件而创建业务目录或父目录链；该目标仍参与删除处理，但并发重建同一路径可能漏记或读到半写状态，需靠后续提交记录最终状态。逻辑路径提供方通过 native binding 查询实际运行时的 handle mode，无需创建业务目录即可申请 `Tree` 锁（`memory` 仅协调单客户端内操作）。租约有效期内，同一锁协调源上的冲突加锁会失败，但初始状态检查与加锁之间路径仍可能变化。`ROOT` 不走这段显式路径加锁流程。

快照不能视为任意并发 I/O 的全局原子视图；需要确定检查点时应先结束目标范围内的写入。锁仅协调参与 [PathLock 协议](../concepts/09-transaction.md) 的操作（SQLite/PostgreSQL PathLock 配置见 [服务端配置](../configuration/01-server.md)）。

## 使用流程与恢复

### CLI

```bash
# 1. 提交当前目录状态
ov snapshot commit -m "v1 initial import" --paths viking://resources/my_project -o json

# 2. 查看历史（最新在前）
ov snapshot log --paths viking://resources/my_project --limit 10 -o json

# 3. 读取历史提交中的文件（默认输出到 stdout，可用 --out-file 写入本地）
COMMIT_OID="<替换为上面返回的 commit_oid>"
ov snapshot show "$COMMIT_OID" --path viking://resources/my_project/guide.md
ov snapshot show "$COMMIT_OID" --path viking://resources/my_project/guide.md --out-file ./guide.md

# 4. 先预览恢复计划，确认后再应用
ov snapshot restore "$COMMIT_OID" viking://resources/my_project --dry-run -o json
ov snapshot restore "$COMMIT_OID" viking://resources/my_project -m "restore to v1" -o json
```

### Python SDK

```python
from uuid import uuid4
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()
root = f"viking://resources/snapshot-demo-{uuid4().hex[:8]}"

client.write(uri=f"{root}/guide.md", content="# Guide\n\nv1\n", mode="create")
print(client.wait_processed())
v1 = client.snapshot.commit(message="v1 initial import", paths=[root])
if not v1.get("commit_oid"):
    raise RuntimeError(f"No snapshot created: {v1}")

client.write(uri=f"{root}/guide.md", content="# Guide\n\nv2\n", mode="replace")
print(client.wait_processed())
client.snapshot.commit(message="v2 update", paths=[root])

for c in client.snapshot.log(limit=10, paths=[root]):
    print(c["oid"][:8], c["message"])

print(client.snapshot.show(v1["commit_oid"], path=f"{root}/guide.md"))
print(client.snapshot.restore(project_dir=root, source_commit=v1["commit_oid"], dry_run=True))
client.close()
```

请检查 `wait_processed()` 中是否存在错误（队列完成本身不代表索引一致），核对预览结果后再以 `dry_run=False` 调用 `restore`。HTTP 接口（`POST /api/v1/snapshot/commit`、`GET /log`、`GET /show`、`GET /diff`、`GET /diff-paths`、`POST /restore`）见 [多版本管理 API](../api/11-snapshot.md)。

### 正向恢复语义

`restore` 采用**正向恢复（forward-commit）**：读取 `source_commit` 内容，将差异应用到 `project_dir` 内（范围外文件不受影响），并在**当前 `HEAD` 之上追加新提交**（父提交为恢复前的 `HEAD`，而非 `source_commit`）。

- 当所选 `project_dir` 下 `source_commit` 与 `HEAD` 文件树相同时，返回 `result: "noop"` 且不创建新提交，即便工作区存在未提交改动。
- 涉及文件写入或删除时，响应返回 `task_id`，可通过 `GET /api/v1/tasks/{task_id}` 轮询后台向量索引重建进度（见 [可观测性](05-observability.md) 与 [API 概览](../api/01-overview.md)）。

## 使用 `.ovgitignore` 排除文件

账号根目录下的 `.ovgitignore` 用于在 `commit` 时排除匹配文件，并与内置系统剪枝规则（`_system`、`tasks`、向量索引派生文件等）叠加生效。

- `.ovgitignore` 本身永不被自身规则忽略（保证规则变更可追溯、可恢复），且不会进入向量索引/检索。
- 规则**仅影响 `commit`**；`restore`、`show`、`log` 以提交内容为准。若曾被跟踪的文件命中新规则，下次 `commit` 会将其从新快照移除，不会删除工作区文件。
- **规则语法**：基于账号相对 `/` 分隔路径（如 `*.log`、`build/`、`/cache/**`）的 UTF-8 glob 子集；忽略空行与 `#` 注释，自动裁剪首尾空白。**不支持** `!` 取反与 Git 反斜杠转义（出现会导致 `commit` 报 `invalid operation`）。文件上限 64 KiB（写入时预先校验）。

```bash
ov snapshot ignore-set --content "*.log" -o json   # 或 --file ./my-rules
ov snapshot ignore-get -o json
ov snapshot ignore-delete -o json
```

Python SDK 提供 `client.snapshot.set_gitignore(content=...)`、`get_gitignore()` 与 `delete_gitignore()`；`commit()` 响应的 `ignored` 字段报告跳过的候选路径数。HTTP 接口（`GET`/`PUT`/`DELETE /api/v1/snapshot/ignore`）见 [多版本管理 API](../api/11-snapshot.md)。

## 存储后端、垃圾回收与日志索引

多版本管理默认开启（`git.enabled: true`）。`git.backend` 可选 `local` 或 `s3`，省略时**继承 `storage.agfs.backend`**（`memory` 映射为 `local`）。修改 `git` 配置后必须重启服务端（重新初始化 HTTP SDK 客户端不会重载服务端配置）。

> 完整配置模板：[ov.conf.git-local.example](https://github.com/volcengine/OpenViking/blob/main/examples/snapshot/ov.conf.git-local.example) 与 [ov.conf.git-s3-tos.example](https://github.com/volcengine/OpenViking/blob/main/examples/snapshot/ov.conf.git-s3-tos.example)。

### 本地后端与 `.ovgit` 目录

推荐用于单机部署。将 `git.local.base_dir` 留空，使对象与引用默认落在 `{storage.workspace}/.ovgit/{account_id}/`：

```json
{
  "storage": { "workspace": "./data" },
  "git": {
    "enabled": true,
    "backend": "local",
    "default_branch": "main",
    "local": { "base_dir": "" },
    "snapshot": {
      "log": {
        "provider": "sqlite",
        "sqlite": { "path": "/data/openviking/_system/snapshot/log/snapshot_log.db" }
      }
    }
  }
}
```

```text
data/                      # storage.workspace
├── viking/                # 用户可见资源树（viking://）
└── .ovgit/                # 内部快照存储（不通过 viking:// 暴露）
    └── {account_id}/
        ├── objects/       # Git 对象（commit/tree/blob）
        ├── refs/heads/main
        └── HEAD           # "ref: refs/heads/main"
```

`.ovgit` 为内部目录，不通过 `viking://` 暴露，切勿用外部 `git` 操作。物理备份或迁移前应暂停写入，在同一检查点同时拷贝 workspace 与 `.ovgit`——[OVPack](09-ovpack.md) 仅导出当前内容，不包含快照历史。

### S3 后端与 CAS

将 Git 对象与引用存放在 S3 兼容对象存储（火山引擎 TOS、MinIO、AWS S3）的 `{prefix}/{account}/...` 下，不创建本地 `.ovgit`。启用 `s3` 后端时必须提供 `git.s3` 且 `bucket`、`region` 非空；`bucket`、`region`、`endpoint`、`access_key`、`secret_key` 省略时**自动继承 `storage.agfs.s3.*`**（凭据留空则回退至 SDK 默认凭据链）。

```json
{
  "storage": {
    "workspace": "./data"
  },
  "git": {
    "enabled": true,
    "backend": "s3",
    "default_branch": "main",
    "author_name": "viking-bot",
    "author_email": "bot@viking.local",
    "s3": {
      "bucket": "your-tos-bucket",
      "region": "cn-beijing",
      "endpoint": "https://tos-s3-cn-beijing.volces.com",
      "access_key": "<your-volcengine-ak>",
      "secret_key": "<your-volcengine-sk>",
      "prefix": ".ovgit",
      "use_path_style": false,
      "cas_mode": "native"
    },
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

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `git.enabled` / `git.backend` | `true` / 继承 `storage.agfs.backend` | 开启快照；`local` 或 `s3`（`memory` → `local`） |
| `git.default_branch` / `author_name` / `author_email` | `main` / `viking-bot` / `bot@viking.local` | 默认分支与提交者元信息 |
| `git.local.base_dir` | `""`（`{storage.workspace}/.ovgit`） | 本地 Git 存储目录 |
| `git.s3.bucket` / `region` / `endpoint` | 继承 `storage.agfs.s3.*`（`region` 默认 `us-east-1`，`endpoint` 默认 `""`） | S3 必填 bucket 与 region；标准 AWS S3 留空 endpoint |
| `git.s3.prefix` / `use_path_style` / `cas_mode` | `.ovgit` / `true` / `native` | 键前缀；`true` 为 path-style（MinIO），`false` 为 virtual-host（TOS）；`native` 使用 S3 条件写（`If-Match`） |
| `git.snapshot.gc.enabled` / `grace_seconds` / `scheduler` | `true` / `3600`（最小 `600`） / `local` | 删除快照后的后台物理回收；`local` 或 `expiry` |
| `git.snapshot.log.provider` | `sqlite` | 路径历史索引提供方：`sqlite`、`mysql`、`postgres` 或 `none` |
| `git.snapshot.log.sqlite.path` | `{storage.workspace}/_system/snapshot/log/snapshot_log.db` | 可选 SQLite 绝对路径 |
| `git.snapshot.log.{mysql,postgres}.*` | `max_connections: 16`、`connect_timeout_ms: 3000` | `dsn_env`（`OPENVIKING_SNAPSHOT_LOG_DSN` / `OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN`）；PG 额外提供 `operation_timeout_ms: 3000` |

### 垃圾回收（`git.snapshot.gc`）

- 同一账号两轮 GC 扫描间隔至少 1 小时（从上一轮结束计时）。
- S3 物理回收要求存储桶**从未启用版本控制**，并在启动时通过 `GetBucketVersioning` 校验（失败时查看告警、恢复权限并重启实例）。写入节点复用超过 300 秒的旧对象时会刷新修改时间以保障滚动更新期采用最短宽限期的节点安全回收；若桶开启了版本控制，即便关闭本地回收也会产生新对象版本。
- 多实例共享对象存储时使用 `scheduler: "expiry"`，要求各实例具备一致的 `grace_seconds`、同步时钟、相同 expiry 命名空间与共享缓存，并运行 publisher 和 queue worker。**务必先升级所有 expiry publisher 与 queue worker 再开启 `"expiry"`**（旧版本会丢弃未识别任务类型）。

### 按路径查询的日志索引（`git.snapshot.log`）

加速 `snapshot/log?paths=...` 查询而不改变提交内容或 API 响应：

| 提供方 | 适用场景 | 说明 |
| --- | --- | --- |
| `sqlite` | 单机部署（默认） | 位于 `{storage.workspace}/_system/snapshot/log/snapshot_log.db`，可通过绝对路径 `sqlite.path` 覆盖 |
| `mysql` | 多实例部署 | 先执行建表脚本，DSN 从 `git.snapshot.log.mysql.dsn_env` 读取 |
| `postgres` | 多实例部署（PG 14+） | 先执行建表脚本，DSN 从 `git.snapshot.log.postgres.dsn_env` 读取 |
| `none` | 关闭索引 | 回退到原有 Git 历史扫描（最多检查 1,000 个候选提交） |

- **MySQL**：先由迁移账号执行建表脚本（从含 `service_name` 的旧单表升级时会补建 `snapshot_commit`、`snapshot_log_generation` 与 `idx_snapshot_log_commit`），再授予运行账号表级权限并导出 `OPENVIKING_SNAPSHOT_LOG_DSN`：

```bash
mysql -h HOST -u MIGRATION_USER -p openviking < openviking/service/sql/snapshot_log_mysql_init.sql
export OPENVIKING_SNAPSHOT_LOG_DSN='mysql://user:password@host:3306/openviking'
```

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON openviking.snapshot_log TO 'runtime_user'@'app_host';
GRANT SELECT, INSERT, UPDATE, DELETE ON openviking.snapshot_commit TO 'runtime_user'@'app_host';
GRANT SELECT, INSERT, UPDATE ON openviking.snapshot_log_generation TO 'runtime_user'@'app_host';
```

- **PostgreSQL（14+）**：由管理员或迁移角色一次性建表，为运行角色授予 DML 权限、`snapshot_log` identity sequence 的 `USAGE` 权限以及 `snapshot_log_generation` 的 `SELECT, INSERT, UPDATE` 权限，并导出 `OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN`（自定义 schema 可通过 URL 编码的 `options=-c search_path=your_schema` 指定）。无需安装 PG 扩展或 Python extra（驱动内置于 Rust binding；独立 Rust 接入需启用 `ragfs/postgres`）：

```bash
psql "$OV_POSTGRES_ADMIN_DSN" -v ON_ERROR_STOP=1 -f openviking/service/sql/snapshot_log_postgres_init.sql
export OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN='postgresql://user:password@host:5432/openviking?sslmode=verify-full&sslrootcert=/etc/ssl/pg-ca.pem'
```

- **运行与多部署规则**：记录、索引与追加锁均按顶层 `service_name` 隔离（1–64 个 ASCII 字母/数字/`.`/`_`/`-`，`account` 上限 64 字节；同一部署副本共用相同名称，不同部署使用不同名称即可共用库）。启动时仅校验表结构、不会自动建表或迁移 MySQL/PostgreSQL——库不可用或缺表时该实例会关闭索引并回退至最多扫描 **1,000 个候选提交**（恢复后需重启实例）。切换提供方不会复制旧索引（查询按需触发后台回填）。PostgreSQL 通过 `statement_timeout` 与 `lock_timeout` 落实 `operation_timeout_ms`（写超时回滚并触发后台尽力回填），按服务/账号/分支使用事务 advisory lock 串行化原子提交（要求最新索引提交匹配预期父提交），支持最长 128 字节分支名与 2,048 字节路径。

## 相关文档

- [多版本管理 API](../api/11-snapshot.md) — HTTP、SDK 与 CLI 完整参考
- [服务端配置](../configuration/01-server.md) — `ov.conf` 与 PathLock 配置参考
- [主备存储指南](13-multi-write-storage.md) — 资源数据的多后端复制
- [OVPack 导入与导出](09-ovpack.md) — 当前内容的逻辑导出与导入
- [事务与 PathLock](../concepts/09-transaction.md) — PathLock 协议与并发模型
