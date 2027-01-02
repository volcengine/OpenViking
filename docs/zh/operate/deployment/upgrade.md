---
description: OpenViking 服务端、网关、SDK 与 Agent 插件的安全升级检查单与近期不兼容变更迁移说明。
---

# 升级与迁移指南

本页提供通用的安全升级流程，以及近期版本中需要人工介入的迁移事项。完整逐版本更新记录请直接查阅 [GitHub Releases](https://github.com/volcengine/OpenViking/releases)；企业私有化 `ovadmin`/Operator 升级见[企业私有化部署](private-deployment.md)。

## 安全升级检查单

升级任何自建部署前，按以下顺序操作：

1. **停止写入并排空后台队列：** 暂停外部写入、Watch 与批量导入，等待后台任务排空：
   ```bash
   ov system wait
   ov status
   ```
2. **完成可恢复备份：** 用 `ov backup` 导出租户数据（见[备份与恢复](../storage/backup-and-restore.md)），并快照 workspace 卷、外部数据库、`ov.conf` 及本地加密密钥。
3. **核对版本变更：** 对照目标版本的 [GitHub Releases](https://github.com/volcengine/OpenViking/releases) 与下文近期迁移项，确认配置字段或插件最低版本要求。
4. **升级服务端与客户端：**
   ```bash
   # Python / CLI
   pip install --upgrade openviking openviking-sdk
   npm install -g @openviking/cli

   # Docker（保留已有 /app/.openviking 挂载卷）
   docker stop openviking && docker pull ghcr.io/volcengine/openviking:latest && docker rm openviking
   # 使用原有挂载与参数重新执行 docker run
   ```
5. **健康检查与业务验收：** 执行 `openviking-server doctor`，确认 `GET /health` 与 `GET /ready` 正常，抽检存量账号的读取与检索，并按需单独升级 Agent 插件。

## 近期关键变更与迁移

### 快照 GC 调度 {#snapshot-gc-scheduling}

- 旧字段 `git.snapshot.gc.scheduler` 不再生效。Git 和 GC 均开启时（默认），服务端沿用已有 Expiry 存储；未指定时，在工作区创建 `_system/expiry/expiry.db`。即使其他功能未用 Expiry，`scheduler` 角色也会启动发布器（默认为独立进程），并需要有 `queue_worker` 消费任务。
- 自行嵌入服务且不启动独立发布器时，设置 `expiry.publisher_separate_process: false`，并运行 `scheduler` 和 `queue_worker` 角色。
- 多机部署先配置共享 Redis，升级全部发布器和队列工作节点后再恢复删除快照。保持存储、命名空间和分片数不变，已有 Expiry 任务可以接续。
- 待执行的 `local` 定时器不会随重启恢复。如需在升级前完成回收，先暂停删除快照，等待这些回收完成。否则，已删除的快照仍不可见，但物理对象可能一直占用空间，直到该账号下次执行 GC。

### 使用 HTTP Task Service 的 Compile 升级 {#compile-http-task-service}

当 `storage.meta_store.provider="http"` 时，请按以下顺序升级。旧版 Task Service 可能拒绝带有 `sync_status` 的请求并返回 HTTP 422，或让配置中的最近任务状态停留在 `queued`。

1. **检查远端存储。** 确认 Task Service 能保存和返回配置中的 `last_task_id`、`last_task_status` 及运行记录中的 `meta.token_usage`。使用 SQL 时，按服务端的升级说明补齐缺失列。存量配置未记录的值可为 `NULL`，无需回填历史任务。
2. **升级所有 Task Service 实例。** `POST /api/v1/inner/tasks/compile/runs/update` 需要支持布尔字段 `sync_status`，默认值为 `true`。更新成功且包含 `status` 时，只有 `task_id` 与配置的 `last_task_id` 一致才同步状态。传 `false` 时只更新运行记录。
3. **升级 OpenViking 并验证。** 运行一次已保存的 Compile 配置，确认配置的 `last_task_id` 指向本次运行，且 `last_task_status` 与该运行的最终状态一致。

### Working Memory 默认关闭迁移 {#working-memory-migration}

新版默认关闭 Working Memory（`working_memory.enabled=false`；commit 仍保存原文并提取长期记忆，仅跳过归档 `overview` 与 checkpoint 摘要）：

- **已持久化策略与在途队列**：旧版序列化会省略 `WM=true`，升级后缺少该字段的策略一律按 `false` 解析（如需保留请在 Studio 或策略 API 中显式开启）。新队列快照带 `memory_policy_version: 1`；无版本号的旧队列快照在恢复时仍沿用 `WM=true`，如需升级后零摘要生成请先排空队列。
- **单独升级 Agent 插件**：升级 Python 包不会更新已安装的宿主插件副本。更新并重启对应插件后再切回客户端原生历史（旧版 takeover 插件不兼容新默认值；pi / OpenClaw 需服务端确认 `effective_enable_working_memory: true` 才会使用摘要）。
- **历史视图与导出迁移**：关闭 WM 后，`GET /sessions/{id}/archives/{archive_id}` 返回原始 `messages`（`overview: ""`）；对于宿主侧已无完整记录的旧托管会话，先停写并用[历史导出工具](https://github.com/volcengine/OpenViking/blob/main/examples/session-history-export/README.md)导出。重新开启 WM 仅对后续 commit 生效，回滚前保留备份。

### 其他近期不兼容变更速查

| 变更项 | 影响与必做操作 |
| --- | --- |
| **Compile 定时调度时区** | 每日、每周计划从北京时间（UTC+8）改为使用 UTC，按小时间隔执行的计划不受影响。服务端会自动换算升级前已开启的计划，保持实际触发时间不变。升级前已暂停的计划无法自动识别原时区。重新开启时，请将原计划换算为 UTC 并显式提交 `update_schedule`。每周计划换算后若跨天，还需调整 `weekday`。原样回传旧计划会使实际执行时间推迟 8 小时。 |
| **火山引擎 KMS `key_file`** | `encryption.volcengine_kms.key_file` 现对服务端和网关均生效；配置了自定义路径时，升级前需将原有 `~/.openviking/openviking-volcengine-root-key.enc` 移至该路径，否则拒绝启动。 |
| **Watch API 语义** | 带 `watch_interval > 0` 重新导入不再更新或恢复已有 Watch（冲突返回 `409`）；请改用 `PATCH /api/v1/watches/{task_id}` 或先删后建，Connector 共享目标统一按 `task_id` 管理。 |
| **OpenViking 上下文 API（原名 OpenViking 网关）** | 地址前缀改为 `/context`；`/gateway` 将在不久后删除，请将客户端改用 `/context`。按路径分流的反代须转发 `/context`，上传和下载链接已改用该前缀。密钥、命令与配置名不变。 |
| **OpenViking 上下文 API 配置** | `session_ttl_seconds`（默认 `86400`）取代 `session_ttl_days`；每轮回复后立即写 OpenViking，告警需适配 `capture_issues: {"failed": n}`；未配置 `disabled_tools` 时默认启用全部工具；文件日志改按小时轮转（`requests.jsonl.YYYY-MM-DD_HH`）。 |
| **OpenViking 上下文 API 管理密钥** | 影响在 v0.5.1–v0.6.0 上以 `api_key` 模式开启上下文 API 且未设管理密钥的部署。模型请求与已签发密钥不受影响，但修改或测试上游、拉取模型列表、修改上下文配置、导入 VLM 配置会返回 `403 management_key_not_configured`。请设置 `gateway.management_key` 或 `OPENVIKING_GATEWAY_MANAGEMENT_KEY`（至少 32 字符）并重启，随后检查现有上游与上下文配置：此前账号内任意用户都能修改，且记录不含修改人。 |
| **LangChain / LangGraph** | 服务端已移除 `openviking.integrations.langchain`；请安装 `langchain-openviking` 并改用 `langchain_openviking` 导入前缀（推荐 `with_openviking_memory(..., history_factory=...)` 配合宿主原生历史）。 |
| **编码 Agent 插件与 pi 扩展** | Claude Code / Codex 插件合并为 `examples/agent-hook-plugin` v1.0（Codex 升级后需重新信任 hooks）；工作区 Peer 默认改用 `git` 派生（沿用目录请设 `peer.source: "cwd"`）；pi 扩展 0.4.0 改为 `openviking_*` 服务端 MCP 工具并拒绝 Root Key。 |

## 相关文档

- [自建服务部署](self-hosted.md) 与 [企业私有化部署](private-deployment.md)
- [备份与恢复运维手册](../storage/backup-and-restore.md)
- [加密与公网访问](../security/encryption-and-proxy.md)
