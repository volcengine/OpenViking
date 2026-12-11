---
description: OpenViking 服务端、网关、SDK 与 Agent 插件的安全升级检查单、不兼容变更及必做迁移说明。
---

# 升级与迁移指南

本页提供通用的安全升级流程，以及近期与待发布版本中需要人工介入的不兼容变更与迁移步骤。完整逐版本记录请见 [GitHub Releases](https://github.com/volcengine/OpenViking/releases)；企业私有化 `ovadmin`/Operator 升级流程见[企业私有化部署](private-deployment.md)。

## 安全升级检查单

升级任何自建部署前，按以下顺序操作：

1. **停止写入并排空后台队列：** 暂停外部写入、Watch 与批量导入，等待后台任务排空：
   ```bash
   ov system wait
   ov status
   ```
2. **完成可恢复备份：** 用 `ov backup` 导出租户数据（见[备份与恢复](../storage/backup-and-restore.md)），并快照 workspace 卷、外部数据库、`ov.conf` 及本地加密密钥。切勿将历史版本的破坏性清理指令套用到无关升级。
3. **核对不兼容变更与配置弃用：** 对照下文迁移项及目标版本 GitHub Releases，确认配置字段重命名、接口移除及插件最低版本要求。
4. **升级服务端与客户端：**
   ```bash
   # Python 安装
   pip install --upgrade openviking openviking-sdk
   npm install -g @openviking/cli

   # Docker 安装（保留已有 /app/.openviking 挂载卷）
   docker stop openviking
   docker pull ghcr.io/volcengine/openviking:latest
   docker rm openviking
   # 使用原有挂载与参数重新执行 docker run
   ```
5. **健康检查与业务验收：** 执行 `openviking-server doctor`，确认 `GET /health` 与 `GET /ready` 正常，抽检存量账号的读取与检索，并按需单独升级 Agent 插件。

## 待发布版本必做迁移（Unreleased）

### 服务端、存储与 API

#### 移除 0.3.x 旧会话迁移（不兼容变更）

- 已删除旧迁移实现、`ov admin migrate`（含 `--cleanup`）及 Python、TypeScript、Go SDK 的对应方法。
- `POST /api/v1/admin/migrate` 仅保留入口，调用时返回 `400 / INVALID_ARGUMENT` 且不创建任务。
- **必做操作：** 仍持有 0.3.x `viking://agent/...` 或 `viking://session/...` 遗留数据的部署，必须先在 **v0.4.5** 完成迁移与清理后再升级。已迁移会话不受影响。

#### 火山引擎 KMS `key_file` 生效（需手动迁移）

- `encryption.volcengine_kms.key_file` 现对服务端和网关同时生效（旧版会忽略该字段并固定使用 `~/.openviking/openviking-volcengine-root-key.enc`）。
- **必做操作：** 若配置了自定义 `key_file`，升级前务必将原有 `~/.openviking/openviking-volcengine-root-key.enc` 移至配置路径；当配置路径不存在而默认路径存在时，服务将拒绝启动。

#### Watch API 行为变更（不兼容变更）

- 带 `watch_interval > 0` 重新导入不再更新或恢复已有 Watch。暂停状态的原生 Watch 仍独占目标路径，冲突复用返回 `409 Conflict`。
- Connector Watch 支持共享目标，重复导入会创建新的独立 Watch（重试非幂等）；按 URI 命中多个 Watch 时返回 `409`。一次性 Connector 导入（`watch_interval <= 0`）不影响已有 Watch。
- **必做操作：** 将依赖重新导入来更新 Watch 的脚本改为 `PATCH /api/v1/watches/{task_id}`（传 `is_active: true` 恢复），或先删后建；共享目标统一按 `task_id` 管理（见[资源与内容 API](../../reference/api/resources-and-content.md)）。

#### Working Memory 默认关闭（行为变更）

- 会话 commit 仍保存原文并提取长期记忆，但默认不再生成 Working Memory（WM）/ checkpoint 摘要。
- 旧版在序列化策略时会省略默认值 `WM=true`，因此这类历史策略在升级后将默认解析为 `false`；单次提交如需生成 WM，可通过新增的 `enable_working_memory` 布尔参数按需开启，无需修改其他策略字段。
- **必做操作：** 需单独升级已安装的 Agent 插件——新版默认关闭归档摘要自动注入，也不再自动接管上下文历史与压缩，改由宿主自行管理（VikingBot 仍会显式请求 WM）。详见[记忆与会话](../../guides/features/memory-and-sessions.md)。

#### 策略布尔值与外部 Peer 身份标识

- 记忆策略开关传入字符串 `"false"` 时，现可正确关闭记忆提取；旧版的类布尔字符串会触发弃用警告，请迁移为标准 JSON 布尔值。
- 日志导入中含多语种字符（非纯 ASCII）的标识现改用无损的 `ext-<base64>` ID，并保留 `ext-` 命名空间（与之冲突的 ASCII 标识同样会进行编码）。系统不会自动读取旧版经有损规范化生成的 Peer 目录，需由运维确认归属后再决定是否迁移。

### OpenViking 网关

| 变更领域 | 变更说明 | 升级操作 |
| --- | --- | --- |
| 会话 TTL | `session_ttl_seconds`（下限 `3600`，默认 **`86400` / 1 天**）取代 `session_ttl_days`（原 30 天；Helm Chart 不再覆写为 7 天） | 将 `session_ttl_days` 替换为 `session_ttl_seconds`；需保留超过 1 天请显式调大 |
| 对话保存与提交 | 每轮回复完成后立即写入 OpenViking（不再延迟 10 分钟或后台重试）；写入失败时标记 `capture_status: "failed"` 与 `capture_reason`，并在下一轮补写。移除 `retrying`/`paused`/`lost`、`kind: capture`、`capture_retry_at`、`capture_concurrency` 与 `capture_delivery_records`。`keep_recent_messages` 改为精确保留条数；`openviking_auto_commit: true` 改为委托服务端自动提交（需服务端开启 `memory.session_auto_commit.enabled: true`） | 更新监控与告警规则以适配 `capture_issues: {"failed": n}`。共享存储滚动升级期间，旧副本遇到新副本处理过的对话时，在替换前会不带记忆直接转发；如需回退旧版本，须使用全新的网关存储 |
| 默认工具与请求头 | 未保存 `default` Profile 的账号，以及省略 `disabled_tools` 的管理 API 请求，现默认启用**全部**工具（含 `forget`、`set_acl`）。`X-OpenViking-Context` 仅能收窄可用工具范围（`gateway_tools` 无法重新启用已禁用工具） | 设置 `default_profile.disabled_tools` 或保存 `default` Profile 以保留原有工具限制 |
| 文件请求日志 | `file` 输出改为按小时轮转（`request_log_rotation_interval_hours`，`request_log_backup_count` 默认 168 份），命名格式 `requests.jsonl.YYYY-MM-DD_HH`（UTC）；忽略 `request_log_max_bytes` | 更新日志采集文件名匹配规则，并手动清理旧的 `requests.jsonl.1`–`.4` |

其他新增能力包括独立 Helm Chart（`deploy/helm/openviking-gateway`）、Redis 存储、`X-OpenViking-Upstream-URL` 请求头、75 秒 keep-alive、15 秒 SSE 心跳、监听公网地址时的启动重试，以及拒绝返回 402/403 的无效密钥。详见[网关运维](../../guides/gateway/operations.md)与 [Studio 管理](../../guides/gateway/studio-management.md)。

### SDK 与 Agent 插件

#### LangChain 与 LangGraph 导入路径（不兼容变更）

- 服务端已移除 `openviking.integrations.langchain` 且无兼容占位模块。
- **必做操作：** 安装 `langchain-openviking`（LangGraph 使用 `pip install "langchain-openviking[langgraph]"`），将导入前缀从 `openviking.integrations.langchain` 改为 `langchain_openviking`。LangGraph Store 的非语义 `search()` 与 `list_namespaces()` 现会向上传播权限/不可用错误（缺失根路径仍返回空）。详见[Agent 框架集成](../../guides/agents/frameworks.md)。

#### 编码 Agent 插件合并与工作区 Peer 派生（不兼容变更）

- Claude Code 与 Codex 插件现已合并，统一由 `examples/agent-hook-plugin` 发布 v1.0.0。**升级后 Codex 会提示重新信任 hooks**（重新信任前，记忆召回与对话捕获均不会运行）。
- 不再支持 OpenCode 1.x（升级到 OpenCode 2 或固定 `@openviking/opencode-plugin@2026.11.26`）；`@openviking/dsh-memory-plugin` 1.0 需要 DSH `0.1.7-rc.2+`（旧版 DSH 固定 `@0`）。
- 会话内提交改由服务端自动提交策略触发（**要求服务端 0.4.13+**）；`commitTokenThreshold` 默认由 `20000` 升至 `100000`，新增 `commitIdleSeconds`（`1800`），移除 `commitTurnThreshold` 与 `commitKeepRecentCount`。
- 工作区 Peer 默认改为 `peer.source: "git"`（归一化 `origin` URL 或仓库根路径；非 git 目录默认不带 Peer，可通过 `.openviking/config.json` 写入 `{"version": 1, "peer": {"id": "my-project"}}` 指定）。需沿用目录派生时设置 `peer.source: "cwd"` 或 `OPENVIKING_PEER_SOURCE=cwd`。

#### pi 扩展 0.4.0 工具集变更（不兼容变更）

- 移除 7 个手写 `viking_*` REST 工具，改为服务端 MCP 工具并统一加 `openviking_` 前缀（如 `viking_search` → `openviking_search`），无旧名别名期。
- **必做操作：** 更新 `--tools` / `--exclude-tools` 中的精确工具名，将 `read(level="abstract"|"overview")` 替换为 `openviking_search(mode="context", detail="overview")`，并将 Root API Key（在 `/mcp` 上返回 `403` 且不注册任何工具）换为 User 或 Admin Key。详见 [pi 扩展升级说明](https://github.com/volcengine/OpenViking/blob/main/examples/pi-coding-agent-extension/README.md#upgrading-from-03x)。

## 历史版本关键升级注意事项

| 变更项 | 升级要求 |
| --- | --- |
| 旧 Docker 镜像（`/app/data`） | 旧容器将 `./data` 解析在 `/app/.openviking` 挂载卷之外；删除旧容器前先将 `/app/data` 拷入 `~/.openviking/data` |
| `.openviking.pid` → `.openviking.lock` | 使用本地向量后端升级时，必须先停止所有旧版进程再启动新版 |
| 旧版 Console `8020` 端口（`v0.3.18+`） | 将反代与书签迁至 1933 端口的 Web Studio（`/studio`） |
| Redis `command_timeout_ms: 0` | Server、RAGFS 与 Gateway 均已拒绝显式 `0`，请改为正数（如 `5000`） |
| API Key 哈希（`v0.3.13+`） | `encryption.api_key_hashing.enabled` 默认为 `false`，如需 Argon2id 哈希需显式开启 |

## 相关文档

- [自建服务部署](self-hosted.md) 与 [企业私有化部署](private-deployment.md)
- [备份与恢复运维手册](../storage/backup-and-restore.md)
- [加密与公网访问](../security/encryption-and-proxy.md)
