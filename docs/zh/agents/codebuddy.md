---
description: "为 CodeBuddy Code 添加跨项目、跨会话的持久上下文。安装完成后，OpenViking Hook 会在会话启动和用户提交问题时注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。"
---

# CodeBuddy Code

为 CodeBuddy Code 添加跨项目、跨会话的持久上下文。安装完成后，OpenViking Hook 会在会话启动和用户提交问题时注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。

## 安装

前置条件：Node.js 18+（Windows 上为 22+），以及 `codebuddy` CLI 在 `PATH` 中的 CodeBuddy Code。安装过程中会引导配置 OpenViking 连接信息；询问要接入哪些 Agent 时选择 **CodeBuddy Code**。

连接托管实例时，选择 **OpenViking 托管服务**，再选择服务商：

- **Volcengine**：输入服务 API Key，安装器会提供服务地址。
- **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](../operate/deployment/cloud-providers.md)。

旧版安装器连接 BytePlus 时使用**自定义 URL**。

服务运行在本机时选择 **自建 / 本地**（`http://127.0.0.1:1933`）。远程自建服务选择**自定义 URL**并填写其地址；已有连接时，此选项显示为**自定义 URL / 保持当前**。

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

:::

安装后新建 CodeBuddy 会话生效；运行中的会话可用 `/reload-plugins` 加载。

安装完成后，在 CodeBuddy 中新开一个会话，让它按 https://docs.openviking.net/agents/zh/onboarding.md 执行。它会检查连接，并带你完成首次使用，详见[一键接入](../getting-started/agent-onboarding.md)。

## 安装内容

安装器在 `~/.openviking/agent-integrations/codebuddy/marketplace/openviking-memory/` 下组装自包含插件，将其注册为名为 `openviking` 的本地 marketplace，并通过 CodeBuddy CLI 完成安装。插件包含生命周期 Hook、以 stdio 代理形式提供的 OpenViking MCP 服务（含 `search`、`read`、`remember`、`add_skill` 等工具），以及 `openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` 五个 skill。

hook 与 MCP 从 `~/.openviking/ovcli.conf` 读取同一份凭据。`OPENVIKING_URL` 与 `OPENVIKING_API_KEY` 可覆盖该文件，按插件的配置位于 `plugin.codebuddy` 下（见[插件配置](../reference/config/client.md#插件配置)）。会话在 OpenViking 中记为 `cb-<session id>`。

## 验证

1. 运行 `codebuddy plugin list`，确认 `openviking-memory@openviking` 已启用。
2. 新建一个交互式会话，确认 `openviking` MCP 服务已连接。
3. 告诉 CodeBuddy 一条测试偏好并正常结束会话。记忆抽取完成后，在同一工作区新建会话询问它。

## 宿主特有的行为

CodeBuddy 注册 `SessionStart`、`UserPromptSubmit`、`Stop`、`PreCompact`、`SessionEnd`，以及作用于 `Read|Write|Edit|Glob|Grep` 的 `PreToolUse` URI 保护。捕获、提交、召回、离线队列等共享行为见[能力参考](plugin-development.md)。

- `SessionEnd` **只在交互式 TUI 触发**。headless 会话（`-p`、`--input-format stream-json`）在每次 `Stop` 捕获，但没有会话结束时的提交。
- CodeBuddy Code 2.185.0 之前 `UserPromptSubmit` 只在 TUI 触发；从 2.185.0 起 headless `-p` 运行同样会触发。没有它就没有召回。
- 宿主自动生成的续写轮次不当作提问，不会触发召回。
- `SessionStart` 注入的上下文在压缩或 `--resume` 之后会丢失，因此画像和会话历史说明随下一次 `UserPromptSubmit` 送达。
- URI 保护不检查 Shell 命令：该宿主的 `PreToolUse` 只能拒绝，因此只匹配文件工具。
- 不采集子代理。

经过实测的宿主契约与 transcript 格式记录在 [`hosts/codebuddy/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/codebuddy/DESIGN.md)。

## 升级与卸载

重新运行安装命令即可升级。卸载：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness codebuddy
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness codebuddy
```

:::

卸载会移除插件、其本地 marketplace、CodeBuddy 缓存的副本以及运行时文件，其他配置保持不变。

## 故障排查

| 现象 | 原因与处理 |
|------|------------|
| headless 运行没有召回 | CodeBuddy Code 2.185.0 之前 `UserPromptSubmit` 只在交互式 TUI 触发，请升级或使用交互式会话。 |
| 插件列表中没有它 | 重新运行安装器并确认 `codebuddy` 在 `PATH` 中，然后新建会话。 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL/API Key，然后新建会话。 |
| 需要详细诊断 | 以 `OPENVIKING_DEBUG=1` 启动 CodeBuddy，查看 `~/.openviking/logs/codebuddy-hooks.log`。 |

## 参见

- [能力参考](plugin-development.md)
- [认证](../operate/security/authentication.md)
- [源码：examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
