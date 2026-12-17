# 本地元数据从 File 迁移到 SQLite

本目录提供 Account、Task/Work、Watch 和 Compile 的离线迁移工具。
每次运行都先在工作目录的临时子目录中建库、读回并检查，
只有 `--execute` 才会将新数据库放到正式路径。源文件、源队列和原配置保留。
成功时 stdout 输出 JSON 结果；进度和诊断输出到 stderr。失败退出码为 1。

## 适用范围

- 单机、本地文件布局。支持工作目录下的 `viking/`、`local/` 和直接位于工作目录中的旧文件布局。
  目标目录须支持同一文件系统内的硬链接，且有足够空间容纳临时数据库。
- Account 保留账号、角色、用户组、成员关系、冻结文件与删除状态。原明文 API Key 转成 SQLite
  使用的不可逆摘要。旧 File 的 Argon2id 哈希原样导入，保留凭据指纹，无需提供原 Key 或重发 Key。
  SQLite 按原结构化 Key 中的账号、用户定位活动凭据，再验证完整 Key。每用户仅有一个活动 Key，
  登录不会转换哈希；新建或主动轮换的 Key 使用现有 SQLite 凭据格式。
  预检查核对哈希结构、参数、归属和逐字读回；真正的认证需要在升级后用原 Key 验证。
  损坏或超出验证预算的哈希会停止迁移，不发布数据库。预算支持 File 的历史参数：
  Argon2id v19、内存至多 64 MiB、至多 3 次迭代、至多 4 个并行通道。
- Watch 使用原调度恢复规则，主文件缺失时读取备份。用目标密钥加密私密状态并回读校验。
- Compile 保留配置的创建时间、最后更新人和运行历史。Task/Work 复用
  [已有迁移工具](../task_store/migrate_file_to_sqlite.py)，导入任务、事件并从队列重建待执行 Work。
  File 没有持久化的已完成 Work 历史无法恢复，这是源存储的预期边界；已保存的任务、事件和队列中待执行 Work 仍会迁移。
  若只有默认路径的 SQLite 任务库且没有旧任务目录，
  工具校验并保留这个库。
- SQLite 仅适用于单实例。远程 AGFS、自定义 SQL 表名或路径、跨服务合库不在本工具范围内。

## 升级步骤

1. 逐个核对所有服务进程实际使用的工作目录、服务名和四类后端。未显式配置 Task 时，有历史任务目录的工作区用 File，其他工作区可能已用 SQLite。本工具也支持保留默认路径下已有的 SQLite Task 库。
2. 停止 API、队列消费者、调度器和其他写入进程。备份工作目录、原配置和解密密钥。迁移工具使用工作目录锁，不能代替停服。
3. 在原配置的副本 `sqlite.conf` 中保留 `service_name`、`storage.workspace`、AGFS、QueueFS 和解密设置。使用原来的绝对工作目录。移除三个独立 storage 后端和 `server.account_store.provider`。账号策略仅保留 `bootstrap_default_account` 和 `params.read_only=false`（均可省略）；移除 File 的 `watch_enabled` 和 `watch_interval_seconds`。SQLite 不支持账号只读模式。把下面的选项合入 `storage`。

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

7. 在恢复写流量前，验证已有 API Key、错误 Key 拒绝、权限、任务事件、Watch 私密状态和 Compile 历史。
   Argon2 部署还应核对凭据指纹及已有 OAuth token；OAuth 数据库沿用原工作目录，工具不迁移或重发 OAuth token。
   用户主动轮换或撤销 Key 后，原 Key 及其派生 OAuth token 应失效。
   记录各部署的配置来源、验证结果、负责人和回退点。保留原文件和备份直到验证结束。

目标已存在时，工具会核对数据并标记 `reused`，不会覆盖目标。冲突时保留双方数据，
先确认哪份是权威数据。新库逐文件发布，进程异常退出可能只发布部分库。保持停服并以相同输入重跑。
切换后尚无新写入时，可停服并恢复原配置。已有新写入时，先备份并核对两端增量，直接回切会丢失这些更新。
