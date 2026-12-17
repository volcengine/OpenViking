# 本地元数据从 File 迁移到 SQLite

迁移 Account、Task/Work、Watch 和 Compile，适用于本地单实例和默认数据库路径。

先停止所有写入进程并备份。复制原配置为 `sqlite.conf`，保留工作目录、服务名、AGFS、QueueFS 和解密设置。
删除 `server.account_store.provider` 及 `storage.task_store/watch_store/compile_store`，
移除账号参数 `watch_enabled`、`watch_interval_seconds`，不要启用账号只读模式。
在 `storage` 中加入：

```json
{
  "meta_store": {
    "provider": "sqlite",
    "params": {"encryption_key": "${OV_META_STORE_KEY}"}
  }
}
```

安装 SQLite 依赖，将 `OV_META_STORE_KEY` 设为 Base64 编码的 32 字节密钥，迁移与服务启动使用同一份密钥。
在仓库根目录执行：

```bash
# 预检查，不发布数据库
python -m scripts.maintenance.meta_store.migrate_file_to_sqlite --config sqlite.conf
# 核对输出 counts 后执行迁移
python -m scripts.maintenance.meta_store.migrate_file_to_sqlite --config sqlite.conf --execute
```

成功后用 `sqlite.conf` 启动，验证原 Key、权限、任务、Watch、Compile 和已有 OAuth token。

源文件和队列保留；相同目标标记 `reused`，冲突则停止。四库逐个发布，中断后保持停服并按相同输入重跑。
旧 Argon2id 哈希和指纹原样保留，无需提供或重发 Key；损坏或不支持的哈希会阻止迁移。
迁移后请尽快轮换旧 Argon2id Key。对外提供服务时，建议在网关限制认证请求速率，避免耗尽校验并发名额。
已有默认 SQLite Task 库会校验并保留；File 从未保存的已完成 Work 历史无法恢复。
没有 QueueFS 且确认无待执行 Work 时，可加 `--skip-queue-works`。切换后有新写入时，不要直接恢复旧配置。
