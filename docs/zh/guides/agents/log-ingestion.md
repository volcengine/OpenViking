---
description: 使用 openviking-server ingest 离线回填或持续监听本地 Agent 对话日志并导入 OpenViking 会话，无需修改原 Agent。
---

# 本地 Agent 日志导入

`openviking-server ingest` 读取本地 Agent 对话日志，将消息导入 OpenViking 会话并提交触发记忆提取。支持一次性历史回填和持续增量监听，无需改动对应 Agent 或安装插件。

命令运行在日志所在机器上，通过 SDK 连接本地或远程 OpenViking 服务。

源码：[`openviking/ingest`](https://github.com/volcengine/OpenViking/tree/main/openviking/ingest)

## 默认关闭

该功能默认关闭（总开关与各 harness 开关均为 `false`），必须显式开启：

- 总开关 `ingest.enabled` 默认为 `false`。
- 每个 harness 的 `enabled` 默认为 `false`，未列出的 harness 不会被扫描。
- 存量回填需手动执行，并支持 `--dry-run`（仅统计、不写入）与 `--since`（限定时间窗口）先行验证范围。

## 支持的 Harness

> 这里的 harness 指 Claude Code、Codex 等整套 Agent 应用，区别于 OpenViking 的 tool（工具调用）概念。

| Harness | 状态 | 默认日志路径 | 说明 |
|---|---|---|---|
| `claude_code` | 支持 | `~/.claude/projects/*/*.jsonl` | 仅追加写入的（append-only）JSONL，字节偏移游标 |
| `codex` | 支持 | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | 仅追加写入的 JSONL |
| `workbuddy` | 支持 | `~/.workbuddy/projects/*/*.jsonl` | 仅追加写入的 JSONL；剥离注入的系统提醒，仅保留 `<user_query>` |
| `hermes` | 支持 | `~/.hermes/sessions/*.jsonl` | 群聊 Agent，user peer 取原始用户名 |
| `openclaw` | 支持 | `~/.openclaw/agents/*/sessions/*.jsonl` | 群聊 Agent，user peer 取原始用户名 |
| `opencode` | 实验性 | `~/.local/share/opencode/opencode.db` | SQLite 按 `(time, id)` 轮询；不支持旧版文件存储 |
| `mimo` | 实验性 | `~/.local/share/mimocode/mimocode.db` | SQLite 按 `(time, id)` 轮询；跳过 `part.synthetic` 文本与 `agent_id != main` |
| `cursor` | 暂缓 | `~/Library/Application Support/Cursor/User/**/state.vscdb` | 无文档且随版本频繁变动的 KV 二进制数据，暂未实现 |

## 在 `ov.conf` 中启用

先在运行 `openviking-server ingest` 的同一 shell 中导出连接变量（配置加载器会展开 `$VAR` 引用，未设置的变量会保留为字面字符串）。认证部署请使用租户绑定的 User 或 Admin API Key：

```bash
export OPENVIKING_URL="http://localhost:1933"
export OPENVIKING_API_KEY=""  # 仅用于本地 dev；认证部署请填写 User/Admin Key。
```

在 `ov.conf` 中添加 `ingest` 配置段（完整字段见[服务端配置](../../reference/config/server.md)）：

```json
{
  "ingest": {
    "enabled": true,
    "server_url": "$OPENVIKING_URL",
    "api_key": "$OPENVIKING_API_KEY",
    "account": "default",
    "user": "default",
    "harnesses": {
      "claude_code": { "enabled": true, "mode": "both" },
      "codex": { "enabled": true, "mode": "backfill" },
      "workbuddy": { "enabled": true, "mode": "both" },
      "opencode": { "enabled": false, "mode": "watch", "experimental": true },
      "mimo": { "enabled": false, "mode": "watch", "experimental": true },
      "hermes": { "enabled": false, "mode": "both", "user_field": "sender" },
      "openclaw": { "enabled": false, "mode": "both", "user_field": "sender" }
    }
  }
}
```

常用配置项：

- `mode`：`off` | `backfill`（一次性回填）| `watch`（持续监听增量）| `both`。
- `paths`：覆盖默认扫描路径（可配置多个）。
- `user_field`：群聊 harness 中存放原始用户名的字段名，用作 user 侧 `peer_id`。
- `commit`：提交策略，含 `commit_token_threshold`、`commit_idle_seconds`、`keep_recent_count`。
- 环境变量覆盖：`OPENVIKING_INGEST_ENABLED`、`OPENVIKING_INGEST_SERVER_URL`、`OPENVIKING_INGEST_API_KEY`。`server_url` 留空时依次回退至 `OPENVIKING_URL` 与 `http://localhost:1933`。

## 常用命令

```bash
# 查看已注册 harness 及其生效配置
openviking-server ingest list-sources

# 先预演（dry-run）：仅统计将回填的会话和消息数，不写入
openviking-server ingest backfill --dry-run

# 仅回填指定 harness 在某日期之后启动的会话
openviking-server ingest backfill --harness claude_code --since 2026-06-01

# 正式回填全部已启用 harness
openviking-server ingest backfill

# 持续监听新增日志并增量重放（前台阻塞）
openviking-server ingest watch --harness claude_code

# 按各 harness 配置的 mode 执行（先回填再监听）
openviking-server ingest run

# 查看游标导入进度
openviking-server ingest status
```

`--reset` 会在重放前删除并重建对应 OpenViking 会话，但不会删除此前已抽取的长期记忆。正常重跑会从持久化游标续传，并依据服务端消息数核对中断批次。请保留游标库，避免多进程同时重放或其他写入方并发修改同一会话，切换服务或用户时勿沿用同一游标库。

## `peer_id` 生成规则

每条导入消息都附带 `peer_id`，用于分别建立人类与模型画像：

- **assistant 轮次**：`{harness}/{model}`（provider 有效（非空且非默认值）时为 `{harness}/{provider}/{model}`），如 `claude_code/claude-opus-4-8`。
- **user 轮次**：单用户开发型 harness（`claude_code`、`codex`、`opencode`）取会话工作目录所在 Git 仓库的 `user.email` / `user.name`，无 Git 仓库时回退为 `ingest.user`；群聊 harness（`hermes`、`openclaw`）取 `user_field` 指定的原始用户名。

包含非 ASCII 字符（如中文或混合文字）的标识会编码为无碰撞的 `ext-<base64>` 形式；`ext-` 命名空间为编码身份保留，清理后规范化为 `ext-` 前缀的 ASCII 标识也会被编码。OpenViking 不会为旧版可能存在命名冲突的目录自动建立别名，迁移存量数据前需由运维人员确认归属。

## 工作原理

每个 harness 适配器将原始日志规范化为标准消息，由重放器执行 `ensure_session → 批量追加（每批 ≤ 100 条）→ commit`。会话 ID 确定且幂等：`import__{harness}__{native_session_id}`。记忆抽取仅在服务端收到 **commit** 时触发。

- **Backfill**：枚举全部会话，从游标读至末尾后逐会话提交一次。
- **Watch**：采用定时轮询与持久化游标（`~/.openviking/ingest/state.db`），JSONL 使用字节偏移游标（兼容半行、截断与轮转），SQLite 使用只读且兼容 WAL 的 `(time, id)` 游标，在休眠或重启后自动续传与恢复。

## 成本与隐私

- 每次提交都会触发服务端 LLM 记忆抽取。建议先 `--dry-run`、用 `--since` 收窄范围并分批启用 harness。
- 本地日志可能包含凭据或敏感文件内容，导入前请确认 `server_url` 指向受信任的部署。
- 默认导入仅保留 user/assistant 文本，不保留工具调用输入输出。如需实时召回与结构化工具捕获，请改用运行时插件（[编程 Agent 集成](./coding-agents.md)或[Agent 框架与扩展](./frameworks.md)）。

## 相关文档

- [选择 Agent 接入方式](./overview.md)
- [插件架构与开发规范](./plugin-development.md)
- [服务端配置](../../reference/config/server.md)
