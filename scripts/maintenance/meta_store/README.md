# 本地元数据从 File 迁移到 SQLite

只合并 File 配置时，设置 `storage.meta_store.provider = "file"` 即可，无需运行脚本。
切换存储引擎时，使用本目录的离线工具。每次运行都先在工作目录的临时子目录中建库、
读回并检查，只有 `--execute` 才会将新数据库放到正式路径。源文件、源队列和原配置保留。

## 适用范围

- 单机、本地文件布局。支持工作目录下的 `viking/`、`local/` 和直接位于工作目录中的旧文件布局。
  目标目录须支持同一文件系统内的硬链接，且有足够空间容纳临时数据库。
- Account 保留账号、角色、用户组、成员关系、冻结文件与删除状态。原明文 API Key 转成 SQLite
  使用的不可逆摘要。仅有 Argon2 哈希的账号无法直接转换，预检查会失败。单纯轮换后仍为 Argon2 的密钥也无法转换。
  这类部署应继续使用原后端，先完成凭据迁移或重发方案。
- Watch 使用原调度恢复规则，主文件缺失时读取备份。用目标密钥加密私密状态并回读校验。
- Compile 保留配置的创建时间、最后更新人和运行历史。Task/Work 复用
  [已有迁移工具](../task_store/migrate_file_to_sqlite.py)，导入任务、事件并从队列重建待执行 Work。
  File 没有持久化的已完成 Work 历史无法恢复。若只有默认路径的 SQLite 任务库且没有旧任务目录，
  工具校验并保留这个库。
- SQLite 仅适用于单实例。远程 AGFS、自定义 SQL 表名或路径、跨服务合库不在本工具范围内。

## 升级步骤

1. 逐个核对所有服务进程实际使用的工作目录、服务名和四类后端。未显式配置 Task 时，有历史任务目录的工作区用 File，其他工作区可能已用 SQLite。仅当四类都是 File 时才可直接合并为统一 File 配置。
2. 停止 API、队列消费者、调度器和其他写入进程。备份工作目录、原配置和解密密钥。迁移工具使用工作目录锁，不能代替停服。
3. 在原配置的副本 `sqlite.conf` 中保留 `service_name`、`storage.workspace`、AGFS、QueueFS 和解密设置。使用原来的绝对工作目录。移除三个独立 storage 后端和 `server.account_store.provider`，保留适用的账号策略。SQLite 不支持账号只读模式。把下面的选项合入 `storage`。

```json
{
  "meta_store": {
    "provider": "sqlite",
    "params": {"encryption_key": "${OV_META_STORE_KEY}"}
  }
}
```

4. 在已安装 SQLite 依赖的环境中，从安全的密钥来源向迁移进程和服务提供同一份 Base64 编码的 32 字节密钥。进入仓库根目录运行预检查。

```bash
python -m scripts.maintenance.meta_store.migrate_file_to_sqlite --config sqlite.conf
```

5. 按表核对 JSON 输出中的 `counts`。确认无待执行 Work 且确实没有 QueueFS 数据库时，可在两次命令中显式添加 `--skip-queue-works`。任何异常或数量不符都应先排查，勿启动新配置。
6. 使用同一份配置执行迁移。退出码为 0 后，核对结果，切换配置并启动单个实例。

```bash
python -m scripts.maintenance.meta_store.migrate_file_to_sqlite --config sqlite.conf --execute
```

7. 在恢复写流量前，验证已有 API Key、权限、任务事件、Watch 私密状态和 Compile 历史。记录各部署的配置来源、验证结果、负责人和回退点。保留原文件和备份直到验证结束。

目标已存在时，工具会核对数据并标记 `reused`，不会覆盖目标。冲突时保留双方数据，
先确认哪份是权威数据。新库逐文件发布，进程异常退出可能只发布部分库。保持停服并以相同输入重跑。
切换后尚无新写入时，可停服并恢复原配置。已有新写入时，先备份并核对两端增量，直接回切会丢失这些更新。

## 小规模性能基线

2026-12-17 在 macOS arm64、Python 3.11.16、本地磁盘上测量。每种后端独立启动三个
Python 进程，每轮使用全新工作目录，表中取三轮中位数。单进程串行创建 100 个账号，
每个账号含一名管理员、一个 Task、一个停用的 Watch 和一份 Compile 配置。
关闭并重开四类 Store 后，逐组读取账号、任务、Watch 和指定名称的 Compile 配置。
计时不含解释器启动、AGFS 初始化和迁移时间。

| 指标 | File | SQLite |
| --- | ---: | ---: |
| 空库初始化 | 13.14 ms | 68.43 ms |
| 400 次创建 | 2,444.83 ms | 501.21 ms |
| 已有数据重新装配 | 87.22 ms | 21.43 ms |
| 400 次读取 | 116.00 ms | 283.29 ms |
| 进程峰值 RSS | 135.42 MiB | 133.64 MiB |
| 进程磁盘读取 | 28 KiB | 4 KiB |
| 进程磁盘写入 | 8,244 KiB | 28,640 KiB |

峰值内存通过 `getrusage` 获取，磁盘数据为 `proc_pid_rusage` 计数差，受操作系统缓存影响。
File 的三轮数据均执行了离线迁移，并用四个 SQLite Store 分别读回了 100 组记录。
该样本没有待执行 Work，队列重建和运行历史另由自动化测试覆盖。
这些数字仅用于单机小样本对比，不能推算并发吞吐量或生产容量。
