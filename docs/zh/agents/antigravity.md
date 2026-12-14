---
description: "为 Antigravity 添加跨项目、跨会话的持久上下文。Antigravity 桌面应用和 agy CLI 从同一个目录加载插件，一次安装两者都能用。安装完成后，OpenViking Hook 会在会话启动和每轮的第一次模型调用前注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用…"
---

# Antigravity

为 Antigravity 添加跨项目、跨会话的持久上下文。Antigravity 桌面应用和 `agy` CLI 从同一个目录加载插件，一次安装两者都能用。安装完成后，OpenViking Hook 会在会话启动和每轮的第一次模型调用前注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。

## 安装

前置条件：Node.js 18+（Windows 上为 22+），以及 Antigravity 应用或 `agy`。安装过程中会引导配置 OpenViking 连接信息；询问要接入哪些 Agent 时选择 **Antigravity**。`agy` 在 `PATH` 中或 `~/.gemini/config` 存在时会默认选中它。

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

已经用 `ov config` 保存过连接时，可以不经询问直接安装：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --yes --harness antigravity
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --harness antigravity
```

:::

安装后重启 Antigravity 应用，或开启新的 `agy` 会话生效。

安装完成后，在 Antigravity 中新开一个会话，让它按 https://docs.openviking.net/agents/zh/onboarding.md 执行。它会检查连接，并带你完成首次使用，详见[一键接入](../getting-started/agent-onboarding.md)。

## 安装内容

安装器把插件写到 `~/.gemini/config/plugins/openviking-memory/`，这个目录完全归 OpenViking 所有：

- `plugin.json` 与 `hooks.json`：生命周期 Hook 与 URI 保护。Antigravity 的 `hooks.json` 自成一套格式（顶层 key 是 hook 的名字），不能直接复用 Claude Code 的 `hooks.json`。
- `mcp_config.json`：OpenViking MCP 服务 `openviking`，以 stdio 代理形式提供（含 `search`、`read`、`remember`、`add_skill` 等工具）。如果 `~/.gemini/config/mcp_config.json` 已定义名称中带 `openviking` 的服务，安装器保留你的服务，不写这个文件，避免每个工具出现两次。
- `skills/`：`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` 五个 skill，每个也可以用 `/<name>` 调用。

Hook 与 MCP 代理从 `~/.openviking/agent-integrations/antigravity/` 下的运行时启动。如果插件目录已存在且不是 OpenViking 写入的，安装器保留它并停止。

hook 与 MCP 从 `~/.openviking/ovcli.conf` 读取同一份凭据。`OPENVIKING_URL` 与 `OPENVIKING_API_KEY` 可覆盖该文件，按插件的配置位于 `plugin.antigravity` 下（见[插件配置](../reference/config/client.md#插件配置)）。会话在 OpenViking 中记为 `ag-<conversation id>`。

## 验证

1. 运行 `node ~/.openviking/agent-integrations/antigravity/scripts/ov-memory-doctor.mjs`，确认报告中没有 ✗。
2. 开启新的 `agy` 会话，确认 `~/.gemini/antigravity-cli/log/` 下的日志出现 `loaded 1 named hooks`。
3. 告诉 Antigravity 一条测试偏好。记忆抽取完成后，新建会话询问它。

## 宿主特有的行为

Antigravity 注册 `SessionStart`、`PreInvocation`、`Stop`，外加作用于所有工具的 `PreToolUse` URI 保护。其余行为与所有共享流程的宿主一致，见[能力参考](plugin-development.md#shared-baseline)。

- **每轮只召回一次**。Antigravity 在每次模型调用前都运行 `PreInvocation`，包括工具循环中的每次调用和后台任务、子代理消息引起的被动唤醒。插件只在一个用户轮的第一次模型调用时召回，上下文以 `injectSteps` 中的 `systemMessage` step 返回，会留在对话中。
- **没有会话结束和压缩 hook**。插件无法在会话结束或压缩前提交，会话中的对话由服务端的自动提交策略提交：待提交 token 达到阈值时，或空闲 30 分钟后。空闲提交需要服务端开启 `memory.session_auto_commit.enabled`，火山引擎托管的 OpenViking 服务默认已开启。插件从 transcript 的 checkpoint 中发现压缩，在下一次提问时重新发送 profile。
- **URI 保护不检查 shell 命令**。位置参数（名称以 `Path`、`File` 或 `Directory` 结尾的参数）是 `viking://` URI 时，文件工具调用被拒绝；`run_command` 不检查，也不附加提示。
- `Stop` 不携带消息文本。捕获读取 transcript 中已完成的 step，旁边有未截断的 `transcript_full.jsonl` 时优先读它。
- 不采集子代理。

## 升级与卸载

重新运行安装命令即可升级。卸载：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness antigravity
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness antigravity
```

:::

卸载移除插件目录和运行时文件。插件目录不是 OpenViking 写入的时，卸载会保留它。

## 故障排查

| 现象 | 原因与处理 |
|------|------------|
| 安装器在插件目录处停止 | `~/.gemini/config/plugins/openviking-memory` 已存在且不是 OpenViking 写入的。移走它后重新运行安装器。 |
| 每个 OpenViking 工具出现两次 | 你自己的 `mcp_config.json` 和插件都定义了 OpenViking 服务。重新运行安装器，它会保留你的服务并去掉插件的那一份。 |
| Windows 上安装器提示 hook 需要更新版本的 agy | Node.js 不在 `PATH` 中，hook 用完整路径启动 `node.exe`，这需要 agy 1.5.8 及以上或 Antigravity 应用 2.33.0 及以上。升级 agy，或把 Node.js 加入 `PATH`，然后重新运行安装器。 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL/API Key，然后开启新会话。 |
| 需要详细诊断 | 以 `OPENVIKING_DEBUG=1` 启动 `agy`，查看 `~/.openviking/logs/antigravity-hooks.log`。从程序坞打开的桌面应用读不到 shell 中设置的环境变量。 |

## 参见

- [能力参考](plugin-development.md)
- [认证](../operate/security/authentication.md)
- [源码：examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
