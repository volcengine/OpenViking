# OpenViking for OpenClaw

OpenViking 为 OpenClaw 提供自动记忆召回、对话采集和服务端 MCP 工具。对话历史与压缩由 OpenClaw 管理。要求 **OpenClaw 2026.8.1 或更高版本**，以及 与宿主兼容的 Node.js（OpenClaw 2026.8.1 要求 22.22.3+）。

## 快速开始

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
openclaw openviking setup --base-url http://my-server:1933 --api-key <API_KEY> --json
openclaw gateway restart
openclaw openviking status --json
```

setup 会选择 `openviking` context-engine 槽位，并为自动召回授予对话访问权限。如果已有显式拒绝，setup 会保留它；自动召回需要 `plugins.entries.openviking.hooks.allowConversationAccess: true`。服务端需要提前启动，详见 [安装指南](./INSTALL-ZH.md)。

## 工作方式

| 时机 | 行为 |
| --- | --- |
| 回复之前 | 共享 flow 通过 `before_prompt_build` 召回记忆、资源和 profile。同一轮重建提示词时复用已得到的上下文。 |
| 一轮结束 | 主会话的 `commitTurn`，或独立 runner 的 `afterTurn`，将新增消息发给 OpenViking 会话。 |
| 压缩、重置、会话结束之前 | 提交待处理消息；OpenClaw 继续负责自己的历史组装与压缩。 |
| 模型主动用工具 | OpenClaw 使用当前请求者的身份连接服务端 `/mcp`。 |

服务端按会话策略触发抽取。空闲提交需要服务端开启 `memory.session_auto_commit.enabled`。`openviking__remember` 成功表示已提交后台抽取，不代表新记忆已经生成。

`commitTurn` 只在服务端接收该轮后确认；否则抛错，由 OpenClaw 把该轮留在 outbox 里重新投递。投递保证为至少一次：确认丢失时可能重复消息，稳定的 turn ID 不代表服务端已经支持去重。

## 工具

工具名称、参数和可用范围由当前服务端决定，常见工具包括：

| 工具 | 用途 |
| --- | --- |
| `openviking__find`、`openviking__search` | 检索记忆、资源、技能。 |
| `openviking__read`、`openviking__list` | 读取精确 `viking://` URI、浏览目录。 |
| `openviking__remember` | 将明确的事实、偏好提交给记忆抽取。 |
| `openviking__session_history` | 查找、读取原始会话消息；需要显式提供 session。 |
| `openviking__add_resource`、`openviking__add_skill` | 按服务端支持的来源导入资源、技能。 |

要检查当前任务适用的规则，请按 [`openviking-rule-search` 技能](./skills/openviking-rule-search/SKILL.md) 的指引，使用已获授权的 Python SDK 或可信 HTTP 客户端，以当前请求者的身份访问同一服务端。仅靠内置 MCP 无法检查规则。

调用时以宿主展示的 schema 为准。插件不再打包上传本地文件，远端服务不能直接读取 OpenClaw 所在机器的路径。

工具策略分类是 `bundle-mcp`，也属于 `group:plugins`。使用 OpenClaw 的 `tools.deny` 或 `mcp.servers.openviking.toolFilter` 限制工具；沙箱策略还会额外过滤。没有发送人的合成运行和 CLI 后端拿不到这组按请求者连接的工具。

## 身份与配置

`peer_role` 默认是 `sender`：用户消息归属于发送人，主人自己的消息同样处理；助手和工具消息不带发送人 peer。自动召回包含用户共享记忆和当前发送人的记忆。不同渠道的发送人 ID 不会自动合并，主人在不同渠道的 peer 记忆也相互独立。

显式配置的 `none` 保留。`assistant` 模式的召回和采集继续使用 agent peer 及可选 `peer_prefix`，但 MCP 工具不带 agent peer，因为连接解析器拿不到 agent ID。切换模式不会迁移已有记忆。

配置仍来自 `openclaw.json` 和插件原有环境变量，不读取共享 `ovcli.conf` 的 plugin 配置或工作区覆盖。采集状态、离线队列位于 OpenClaw 状态目录，与编码宿主的插件隔离。

消息和工具请求发往配置的 OpenViking 服务端，后续模型处理由服务端配置决定。API key、租户身份通过请求头传递；推荐使用 SecretRef，勿将凭据写进日志或报告。

## 升级

升级前阅读[迁移参考](./docs/openviking-plugin-reference.md#upgrade-from-the-legacy-plugin)。托管上下文、插件手写工具、召回 trace、运行时查询覆盖已经删除。旧 `contextManagementMode: "openviking"` 仍可解析，会提示并按 native 运行。

如果已有独立的 `mcp.servers.openviking` 条目，插件解析器会接管这个名字；请先给独立服务器改名。

## 文档

- [安装、升级、卸载](./INSTALL-ZH.md)
- [Agent 安装指南](./INSTALL-AGENT.md)
- [配置与迁移](./docs/openviking-plugin-reference.md)
- [运维与开发](./docs/openviking-openclaw-plugin-guide.md)
- [MCP 与 Gateway RPC](./docs/openviking-websocket-rpc-api.md)

开启 debug 后，共享 flow 的诊断日志位于 `$OPENCLAW_STATE_DIR/openviking/debug.log`（默认 `~/.openclaw/openviking/debug.log`）；同时检查 Gateway 日志中的插件提示。
