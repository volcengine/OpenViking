# OpenClaw

> **推荐通过 [OpenViking 网关](../guides/15-gateway.md) 接入。** 关掉下面的插件，把模型的 Base URL 指向网关、API Key 换成网关密钥，网关会为新用户消息召回上下文并保存对话。[上游](../gateway/07-upstreams.md#upstreams)要自带服务商 API Key，订阅登录无法走网关。配置见[把客户端接入 OpenViking 网关](../gateway/03-connect-clients.md#openclaw-and-hermes)，从零开始见[网关快速上手](../gateway/02-quickstart.md)，两种方式的取舍见[网关还是插件](../guides/15-gateway.md#gateway-or-plugin)，官网介绍见 [openviking.ai/gateway](https://openviking.ai/gateway)。

为 [OpenClaw](https://github.com/openclaw/openclaw) 添加持久上下文。安装完成后，OpenClaw 会自动保存对话中的有用上下文，并在每次回复前召回相关上下文。

源码：[examples/openclaw-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin)

## 前置条件

| 组件 | 版本要求 |
| --- | --- |
| Node.js | >= 22 |
| OpenClaw | >= 2026.8.1 |

插件需要连接到一个正在运行的 OpenViking 服务——参见 [部署指南](../guides/03-deployment.md)。

<details>
<summary><b>从旧版 <code>memory-openviking</code> 升级？</b></summary>

旧插件不兼容，请先清理：

```bash
curl -fsSL https://raw.githubusercontent.com/volcengine/OpenViking/main/examples/openclaw-plugin/upgrade_scripts/cleanup-memory-openviking.sh -o cleanup-memory-openviking.sh
bash cleanup-memory-openviking.sh
```

</details>

## 安装

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
openclaw openviking setup --base-url https://openviking.example.com --api-key sk-xxx --json
openclaw gateway restart
```

`setup` 向导写入配置并激活插件。安装完成后开始对话——OpenClaw 会自动采集和召回上下文。

<details>
<summary><b>备用方案：通过 <code>ov-install</code> 安装</b></summary>

当 ClawHub 不可用时：

```bash
npm install -g openclaw-openviking-setup-helper
ov-install --base-url https://openviking.example.com
```

常用参数：

| 参数 | 含义 |
| --- | --- |
| `--workdir PATH` | OpenClaw 数据目录（默认 `~/.openclaw`） |
| `--plugin-version=VER` | 插件版本：npm 版本、dist-tag 或 Git ref |
| `--base-url URL` | OpenViking 服务地址 |
| `--api-key KEY` | OpenViking API Key |
| `--peer-role ROLE` | 上下文归属：`none`、`assistant` 或 `sender` |
| `--uninstall` | 卸载插件 |

完整参数列表见 [安装指南](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/INSTALL.md)。

</details>

## 选择上下文归属

`peer_role` 决定对话关联谁的上下文。peer 用于组织同一已认证 OpenViking 用户内的上下文，不是不同用户之间的授权边界。

| 值 | 上下文路径 | 行为 |
| --- | --- | --- |
| `sender`（默认） | `viking://user/<user_id>/peers/<sender_id>/memories/...` | 用户消息带发送者的 peer；助手和工具消息不带。召回和工具使用当前发送者身份。 |
| `assistant` | `viking://user/<user_id>/peers/<assistant_id>/memories/...` | 助手消息和自动召回使用 agent peer。OpenClaw 的连接解析器不提供 agent ID，所以 MCP 工具不带 agent peer。 |
| `none` | `viking://user/<user_id>/memories/...` | 不附加 peer。升级保留显式配置的 `none`。 |

例如：

```bash
openclaw openviking setup --base-url https://openviking.example.com --api-key sk-xxx --peer-role sender --json
```

旧值 `person` 仍作为 `sender` 的别名兼容；新配置使用 `sender`。`peer_prefix` 仅在 `peer_role` 为 `assistant` 时生效：为由 agent ID 得到的 peer ID 添加前缀；sender 的 peer ID 不加前缀。切换归属不会搬迁已有上下文。

`sender` 模式下，主人的消息和其他发送者一样使用自己的发送者 ID。同一个人在不同渠道可能拥有不同 ID：一个渠道 peer 下的上下文不会被另一个渠道召回。召回始终包含用户共享根目录，插件不合并跨渠道身份。

## 自动行为

OpenClaw 使用共享 OpenViking flow 处理召回、profile、采集、提交和离线队列。对话历史和压缩继续由 OpenClaw 管理。

- **提问前：** `before_prompt_build` 通过 `prependContext` 添加 `<openviking-context>`。首次提问包含用户 profile 和目录；某个 peer 首次出现时补充其 profile。OpenClaw 为重试重建本轮提示词时，插件复用同一上下文块。压缩后可重新注入 profile 上下文。
- **每轮结束后：** 将新消息发送到 OpenViking 会话。受支持的 OpenClaw 宿主通过 `commitTurn` 投递已接纳的轮次；独立 runner 仍可使用 `afterTurn`。`commitTurn` 的轮次只在服务端接收后确认，否则 OpenClaw 把它留在 outbox 里重新投递。投递为至少一次：确认丢失可能产生重复消息，即使轮次 ID 稳定也一样。
- **会话中：** 服务端按会话的 token 阈值和空闲策略提交。插件也在压缩前、重置和会话结束时提交。空闲提交需要服务端开启 `memory.session_auto_commit.enabled`；见[捕获与提交](./16-capability-reference.md#捕获与提交)。
- **服务不可用时：** 召回不注入上下文；`commitTurn` 投递的轮次留在 OpenClaw 的 outbox 里，直到服务端接收；独立 runner 经 `afterTurn` 的写入进入插件自己的离线队列，在会话开始时重放。

自动召回需要 `plugins.entries.openviking.hooks.allowConversationAccess`，setup 会写入该授权。手工配置缺少授权时，重新运行 setup；`assemble()` 不再提供召回回退路径。

插件保留 `contextEngine` 槽位以接收可靠的轮次投递。`assemble()` 原样返回宿主消息，`compact()` 委托 OpenClaw。已保存的会话历史通过 `openviking__session_history` 读取；插件不再用 OpenViking 归档重建模型历史。

## 工具

OpenClaw 直接连接服务端 `/mcp`，工具名和参数由服务端提供，例如 `openviking__search`、`openviking__read`、`openviking__remember`、`openviking__add_skill` 和 `openviking__session_history`。工具列表包含写入和删除能力；通过 OpenClaw 的 `tools.deny` 或 `mcp.servers.openviking.toolFilter` 选择工具。

只有 OpenClaw 提供带发送者 ID 的请求者时才有工具。没有发送者的运行（包括定时任务、心跳和子代理）以及 CLI 后端没有 OpenViking MCP 工具；自动召回和采集仍按插件的生命周期设置运行。

`add_resource` 的本地文件和目录打包已移除。仍可使用远程 URL 和服务端上传流程；仅提供本地路径不会上传客户端文件。

## 升级说明

- 更新插件前先升级到 **OpenClaw 2026.8.1 或更高版本**。新装和未设置的 `peer_role` 默认使用 `sender`；显式设置的 `none` 保持不变。
- 将提示词和 skill 中的旧工具名改为服务端 MCP 名称。例如，用 `openviking__search` 检索、`openviking__remember` 显式保存、`openviking__session_history` 读取已存会话。旧工具列表及 `/add-resource`、`/add-skill`、`/ov-search` 命令已删除。
- `contextManagementMode=openviking` 仍可解析，但按 OpenClaw 原生历史和压缩运行，并给出迁移提示。`commitTokenThresholdRatio`、`commitRetentionMode` 和 `commitKeepRecentCount` 不再控制提交，改用服务端会话策略。
- `enabledTools`、`disabledTools` 和 `enableAddResourceTool` 已退役，改用上述宿主工具控制项。插件解析器会接管已有的 `mcp.servers.openviking` 同名服务器；自行配置过该条目的用户应检查它。
- `/ov-recall-trace`、`/ov-query-config`、`ov_recall_trace` 和 `/api/openviking/recall-traces*` 已删除。`runtimeQueryConfigPath` 文件中的覆盖不再生效，排查使用 `debug` 日志。
- `recallTargetTypes`、`recallResources`、`recallMaxInjectedChars`、`ingestReplyAssist*`、`agentExperience`、`traceRecall*`、`runtimeQueryConfigPath`、`targetUri` 和 `logFindRequests` 也已退役。旧配置键保留解析并给出提示，确保已有配置可以加载。
- 已有 OpenViking 会话 ID 保持不变；升级前等待在 OpenClaw outbox 中的轮次仍会交给新的 `commitTurn`。

## 验证

```bash
openclaw openviking status
```

一键检查插件注册、服务端连通性和版本兼容性。追加 `--json` 获取机器可读结果。

<details>
<summary><b>手动验证</b></summary>

确认插件占用了 `contextEngine` 槽位：

```bash
openclaw config get plugins.slots.contextEngine
# 期望输出：openviking
```

先按 HEALTHCHECK.md 启用 Gateway 的 `/v1/responses` 端点，再从 OpenViking 源码目录执行全链路检查。该命令会发起真实模型请求并写入测试对话：

```bash
python examples/openclaw-plugin/health_check_tools/ov-healthcheck.py
```

详见 [HEALTHCHECK.md](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/health_check_tools/HEALTHCHECK.md)。

</details>

<details>
<summary><b>配置</b></summary>

插件配置位于 `plugins.entries.openviking.config`，通常 setup 已经写好。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:1933` | OpenViking 服务端点 |
| `apiKey` | 空 | OpenViking API Key |
| `peer_role` | `sender` | `none`、`assistant` 或 `sender`；旧值 `person` 作为 `sender` 的别名兼容 |
| `peer_prefix` | 空 | agent peer ID 的可选前缀；仅在 `peer_role` 为 `assistant` 时使用 |
| `autoRecallTimeoutMs` | `15000` | 整个 auto-recall 流程的外层超时（毫秒）；本地嵌入硬件较慢时可调大（取值范围 1000–300000） |

```bash
openclaw config set plugins.entries.openviking.config.baseUrl https://openviking.example.com
openclaw config set plugins.entries.openviking.config.apiKey your-api-key
```

</details>

## 卸载

```bash
curl -fsSL https://raw.githubusercontent.com/volcengine/OpenViking/main/examples/openclaw-plugin/upgrade_scripts/uninstall-openclaw-plugin.sh -o uninstall-openviking.sh
bash uninstall-openviking.sh
```

## 参见

- [集成能力参考](./16-capability-reference.md)
- [完整安装指南](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/INSTALL.md) — 所有安装路径与参数
- [插件设计说明](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/README.md) — 架构、身份与路由、hook 生命周期
- [Agent 操作指南](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/INSTALL-AGENT.md) — 给代用户执行安装的 agent 看
