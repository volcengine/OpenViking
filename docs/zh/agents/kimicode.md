---
description: "为 Kimi Code CLI 添加跨项目、跨会话的持久上下文。安装完成后，OpenViking Hook 会在用户提交问题时注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。"
---

# Kimi Code

为 Kimi Code CLI 添加跨项目、跨会话的持久上下文。安装完成后，OpenViking Hook 会在用户提交问题时注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。

## 安装

前置条件：Node.js 18+（Windows 上为 22+），以及 Kimi Code CLI。安装过程中会引导配置 OpenViking 连接信息；询问要接入哪些 Agent 时选择 **Kimi Code**。`kimi` 在 `PATH` 中或 `~/.kimi-code` 存在时会默认选中它。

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

安装后新建一个 Kimi Code 会话生效。

安装完成后，在 Kimi Code 中新开一个会话，让它按 https://docs.openviking.net/agents/zh/onboarding.md 执行。它会检查连接，并带你完成首次使用，详见[一键接入](../getting-started/agent-onboarding.md)。

## 安装内容

本集成是 Kimi Code 的原生托管插件。安装器在 `$KIMI_CODE_HOME/plugins/managed/openviking-memory/`（Kimi home 默认为 `~/.kimi-code`）下组装一份自包含插件，并且只更新 `plugins/installed.json` 中的 `openviking-memory` 记录，不动其他插件，也不修改 Kimi 旧式的 `config.toml` 或 `mcp.json`。插件包含：

- 生命周期 Hook 与 URI 保护。
- OpenViking MCP 服务 `openviking`，以 stdio 代理形式提供（含 `search`、`read`、`remember`、`add_skill` 等工具）。
- `openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` 五个 skill。

如果你在 Kimi Code 中关闭了这个插件，升级后它仍保持关闭。

hook 与 MCP 从 `~/.openviking/ovcli.conf` 读取同一份凭据。`OPENVIKING_URL` 与 `OPENVIKING_API_KEY` 可覆盖该文件，按插件的配置位于 `plugin.kimicode` 下（见[插件配置](../reference/config/client.md#插件配置)）。会话在 OpenViking 中记为 `kc-<session id>`。

## 验证

1. 确认 Kimi home 下 `plugins/installed.json` 中有 `openviking-memory` 记录，并且插件在 Kimi Code 中已启用。
2. 新建会话，让 Kimi Code 使用 `ov-memory-doctor` skill 做一次体检。
3. 告诉 Kimi Code 一条测试偏好并正常结束会话。记忆抽取完成后，在同一工作区新建会话询问它。

## 宿主特有的行为

Kimi Code 注册 `SessionStart`、`UserPromptSubmit`、`Stop`、`PreCompact`、`SessionEnd`、`Interrupt`，外加作用于 `Read|Glob|Grep` 的 `PreToolUse` URI 保护。其余行为与所有共享流程的宿主一致，见[能力参考](plugin-development.md#shared-baseline)。

- **profile 在首次提问时注入**。只有 `UserPromptSubmit` 的输出能到达模型，所以会话开场上下文随第一次提问送达，而不是在会话启动时。上下文以纯文本输出，不是 JSON。
- **`session_history` 需要模型传入会话**。MCP 服务无法得知是哪个会话在调用它。
- **取消的轮次也会提交**。取消一轮后 Kimi 触发 `Interrupt` 而不是 `Stop`；插件像会话结束一样同步捕获并提交，全部 OpenViking 请求共用 2 秒预算。捕获慢时，提交留给同一会话的下一次提交。
- **会话启动时最多重放 2 条离线队列记录**。Kimi 会丢弃带额外字段的 hook 条目，所以这个上限写在插件里，而不是 hook 清单里。
- URI 保护只检查文件读取工具，shell 命令和写入不检查。
- 捕获读取会话的 `wire.jsonl`。
- 不采集子代理。

经过实测的宿主契约与版本记录在 [`hosts/kimicode/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/kimicode/DESIGN.md)。

## 升级与卸载

重新运行安装命令即可升级。卸载：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness kimicode
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness kimicode
```

:::

卸载会移除托管插件、它在 `installed.json` 中的记录以及运行时文件，其他插件保持不变。

## 故障排查

| 现象 | 原因与处理 |
|------|------------|
| 没有召回 | 插件可能在 Kimi Code 中被关闭。在 Kimi Code 中启用 `openviking-memory`，然后新建会话。 |
| 安装器提示插件安装不完整 | 重新运行安装器。 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL/API Key，然后新建会话。 |
| 需要详细诊断 | 以 `OPENVIKING_DEBUG=1` 启动 Kimi Code，查看 `~/.openviking/logs/kimicode-hooks.log`。 |

## 参见

- [能力参考](plugin-development.md)
- [认证](../operate/security/authentication.md)
- [源码：examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
