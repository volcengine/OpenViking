---
description: "为 GitHub Copilot 添加跨项目、跨会话的持久上下文。安装完成后，OpenViking Hook 会在会话启动和用户提交问题时注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。"
---

# GitHub Copilot

为 GitHub Copilot 添加跨项目、跨会话的持久上下文。安装完成后，OpenViking Hook 会在会话启动和用户提交问题时注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。

本集成已在 Linux 上用 Copilot CLI 1.0.119 实测。GitHub 文档称 VS Code 和 GitHub Copilot 应用与 CLI 使用同一套 hook 格式，但它们尚未与本集成一起测试过。

## 安装

前置条件：Node.js 18+（Windows 上为 22+），以及 GitHub Copilot CLI。安装过程中会引导配置 OpenViking 连接信息；询问要接入哪些 Agent 时选择 **GitHub Copilot**。`~/.copilot`（或 `$COPILOT_HOME`）存在时会默认选中它。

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

安装后新建一个 Copilot 会话生效。

安装完成后，在 Copilot 中新开一个会话，让它按 https://docs.openviking.net/agents/zh/onboarding.md 执行。它会检查连接，并带你完成首次使用，详见[一键接入](../getting-started/agent-onboarding.md)。

## 安装内容

安装器写入 `$COPILOT_HOME`（默认 `~/.copilot`）下 Copilot 的用户配置：

- `hooks/openviking-copilot.json`：生命周期 Hook 与 URI 保护。Copilot 加载用户 hook 文件时不弹出信任确认。
- `mcp-config.json`：OpenViking MCP 服务 `openviking`，以 stdio 代理形式提供（含 `search`、`read`、`remember`、`add_skill` 等工具）。Copilot 以 `openviking-<tool>` 的名字把这些工具提供给模型，例如 `openviking-search`。文件中的其他服务保持不变。
- `skills/`：`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` 五个 skill。

Hook 与 MCP 代理从 `~/.openviking/agent-integrations/copilot/` 下的运行时启动。安装器不需要 `copilot` 可执行文件，也不安装 Copilot 插件。

hook 与 MCP 从 `~/.openviking/ovcli.conf` 读取同一份凭据。`OPENVIKING_URL` 与 `OPENVIKING_API_KEY` 可覆盖该文件，按插件的配置位于 `plugin.copilot` 下（见[插件配置](../reference/config/client.md#插件配置)）。会话在 OpenViking 中记为 `cp-<session id>`。

## 验证

1. 运行 `node ~/.openviking/agent-integrations/copilot/scripts/ov-memory-doctor.mjs`，确认报告中没有 ✗。
2. 新建 Copilot 会话，确认 `openviking-*` 工具可用。
3. 告诉 Copilot 一条测试偏好，用 `/exit` 结束会话。记忆抽取完成后，在同一工作区新建会话询问它。

## 宿主特有的行为

Copilot 注册 `sessionStart`、`userPromptSubmitted`、`agentStop`、`preCompact`、`sessionEnd`，外加作用于 `view|create|edit|grep|glob|bash|powershell` 的 `preToolUse` URI 保护。捕获、提交、召回、离线队列等共享行为见[能力参考](plugin-development.md)。

- 会话开场上下文作为一条独立的前置用户消息送达模型。召回内容放在 `<system_reminder>` 中追加到提问之后。捕获读取用户原样输入的提问，召回的记忆不会被再次捕获。
- `agentStop` 只捕获不提交。`preCompact` 与 `sessionEnd` 捕获并提交，默认在分离的 worker 中进行，hook 可以立即返回。因此 Copilot 可能在 `preCompact` 的提交完成之前就发出压缩摘要请求；这不会丢失内容，因为 Copilot 只向 transcript 追加。由于压缩会移除会话开场消息，profile 与会话历史提示会随下一次提问重新发出。两者之间按服务端的自动提交策略提交。
- Copilot 在 `agentStop` 触发后稍晚才把这一轮写进 transcript。交互式 TUI 中，分离的捕获进程读取时这一轮已经完整；headless `-p` 运行中，回复随 `sessionEnd` 的捕获发出，在提交之前。插件不等待 Copilot 的最后一次写入：如果 `sessionEnd` 的捕获在 Copilot 写完之前读取 transcript（测试中未出现），最后一轮要等会话被恢复后才会捕获。
- `sessionEnd` 在 `/exit` 和 headless `-p` 运行结束时触发。在 `--acp` 下它在每次提问之后都会触发，所以每次提问都会提交。在第一次提问之前就关闭的会话没有 `sessionEnd`。
- `sessionEnd` 不带 transcript 路径；插件读取 `$COPILOT_HOME/session-state/<session id>/events.jsonl`，这是在 Copilot CLI 上观察到的目录布局，不是公开接口。
- URI 保护拒绝对 `viking://` URI 调用 `view`、`create`、`edit`、`grep`、`glob`，并给出调用对应 `openviking-<tool>` 的示例。带有 `viking://` URI 的 Shell 命令（`bash`、`powershell`）照常运行，模型会收到一条指明 OpenViking 工具的提示。
- Copilot 对 `preToolUse` hook 按失败即拒绝处理：hook 命令本身失败时（例如运行时被删除），Copilot 会拒绝这七个工具。hook 超时则放行该调用。
- 恢复会话（`--resume`、`--continue`）时，Copilot 用新的会话开场上下文替换之前的那一条，所以每次恢复会话时插件都随它重新发送 profile 与会话历史提示，即使 profile 没有变化。
- 模型自己把会话传给 `session_history`。
- 子代理不注入召回，也不被捕获。

经过实测的宿主契约与 transcript 格式记录在 [`hosts/copilot/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/copilot/DESIGN.md)。

## 升级与卸载

重新运行安装命令即可升级。卸载：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness copilot
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness copilot
```

:::

卸载只移除 OpenViking 的 hook、`openviking` MCP 服务、它安装的 skill 以及运行时文件，其他配置保持不变。

## 故障排查

| 现象 | 原因与处理 |
|------|------------|
| hook 没有运行 | 新建会话。如果设置了 `COPILOT_HOME`，运行安装器时使用相同的值，文件才会写到 Copilot 读取的位置。 |
| `view`、`create`、`edit`、`grep`、`glob`、`bash`、`powershell` 全部被拒绝 | URI 保护的 hook 命令执行失败，Copilot 将其视为拒绝。运行体检，然后重新运行安装器。 |
| 安装器提示无法安全更新 `mcp-config.json` | Copilot 允许该文件中有注释，但安装器只编辑纯 JSON。删除注释后重新运行安装器。 |
| 安装器警告存在另一个 OpenViking hook 文件 | Copilot 会加载 `$COPILOT_HOME/hooks/` 下的所有文件，两个文件都会运行。删除警告中指出的那个文件。 |
| skill 列出两次 | 未设置 `COPILOT_HOME` 时，Copilot 还会读取 `~/.agents/skills`。删除那里的重复副本。 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL/API Key，然后新建会话。 |
| 需要详细诊断 | 以 `OPENVIKING_DEBUG=1` 启动 Copilot，查看 `~/.openviking/logs/copilot-hooks.log`。 |

## 参见

- [能力参考](plugin-development.md)
- [认证](../operate/security/authentication.md)
- [源码：examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- [Copilot hooks 配置](https://docs.github.com/en/copilot/reference/hooks-configuration)
