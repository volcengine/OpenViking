# 本地元数据从 File 迁移到 SQLite

迁移 Account、Task/Work、Watch 和 Compile，适用于本地单实例和默认数据库路径。
仅支持本地 File 源（AGFS `local` / `local_to_nas`）。Task 已使用默认 `task_store/tasks.db`
且不存在旧 File Task 目录时，工具会校验库完整性和 `service_name` 后复用；不支持其他混合后端迁移。

先确认 Task 的实际后端；Task 已使用 SQLite 时，不要改为 `meta_store.provider=file`，否则已有任务会不可见。
停止所有写入进程并备份。复制原配置为 `sqlite.conf`，保留服务名、AGFS、QueueFS 和解密设置。
必须显式设置 `storage.workspace` 为原服务实际工作目录，即使原配置使用默认目录。
删除 `server.account_store.provider` 及 `storage.task_store/watch_store/compile_store`。
`server.account_store.params` 只允许 `{}` 或 `{"read_only": false}`，其他后端参数全部移除。
在 `storage` 中加入：

```json
{
  "workspace": "<原服务实际工作目录>",
  "meta_store": {
    "provider": "sqlite",
    "params": {"encryption_key": "${OV_META_STORE_KEY}"}
  }
}
```

将 `OV_META_STORE_KEY` 设为 Base64 编码的 32 字节密钥，迁移与服务启动使用同一份密钥。
在仓库根目录执行：

```bash
# 安装当前版本及 SQLite 依赖
python -m pip install '.[sqlite]'
# 预检查，不发布数据库
python -m scripts.maintenance.meta_store.migrate_file_to_sqlite --config sqlite.conf
# 核对输出 counts 后执行迁移
python -m scripts.maintenance.meta_store.migrate_file_to_sqlite --config sqlite.conf --execute
```

成功后用 `sqlite.conf` 启动，验证原 Key、权限、任务、Watch、Compile 和已有 OAuth token。

源文件和队列保留；相同目标标记 `reused`，冲突则停止。四库逐个发布，中断后保持停服并按相同输入重跑。
旧 Argon2id 哈希和指纹原样保留，无需提供或重发 Key；损坏或不支持的哈希会阻止迁移。
迁移后请尽快轮换旧 Argon2id Key。对外提供服务时，建议在网关限制认证请求速率，避免耗尽校验并发名额。
File 从未保存的已完成 Work 历史无法恢复。
没有 QueueFS 且确认无待执行 Work 时，可加 `--skip-queue-works`。切换后有新写入时，不要直接恢复旧配置。
