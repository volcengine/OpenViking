---
description: "为 ZCode 添加跨项目、跨会话的持久上下文。安装完成后，OpenViking Hook 会在会话启动和用户提交问题时注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。"
---

# ZCode

为 ZCode 添加跨项目、跨会话的持久上下文。安装完成后，OpenViking Hook 会在会话启动和用户提交问题时注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。

## 安装

前置条件：Node.js 18+（Windows 上为 22+），以及 ZCode。安装过程中会引导配置 OpenViking 连接信息；询问要接入哪些 Agent 时选择 **ZCode**。`zcode` 在 `PATH` 中或 `~/.zcode` 存在时会默认选中它。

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

安装后重启 ZCode 生效。

安装完成后，在 ZCode 中新开一个会话，让它按 https://docs.openviking.net/agents/zh/onboarding.md 执行。它会检查连接，并带你完成首次使用，详见[一键接入](../getting-started/agent-onboarding.md)。

## 安装内容

ZCode 从 `~/.zcode/cli/config.json` 读取 Hook 与 MCP 配置，安装器把 OpenViking 的条目合并进去：

- `hooks.enabled: true`，以及 `hooks.events` 下的生命周期 Hook 与 URI 保护。
- `mcp.servers.openviking`：以 stdio 代理形式提供的 OpenViking MCP 服务（含 `search`、`read`、`remember`、`add_skill` 等工具）。如果已有一个不是 OpenViking 写入的 `openviking` 服务，安装器保留它。
- `~/.zcode/skills/`：`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` 五个 skill。你修改过的 skill，或已有的同名非托管目录，在升级和卸载时保留。

Hook 与 MCP 代理从 `~/.openviking/agent-integrations/zcode/` 下的运行时启动。

hook 与 MCP 从 `~/.openviking/ovcli.conf` 读取同一份凭据。`OPENVIKING_URL` 与 `OPENVIKING_API_KEY` 可覆盖该文件，按插件的配置位于 `plugin.zcode` 下（见[插件配置](../reference/config/client.md#插件配置)）。会话在 OpenViking 中记为 `zc-<session id>`。

## 验证

1. 运行 `node ~/.openviking/agent-integrations/zcode/scripts/ov-memory-doctor.mjs`，确认报告中没有 ✗。
2. 重启 ZCode 并新建会话，确认 `openviking` MCP 服务已连接。
3. 告诉 ZCode 一条测试偏好。记忆抽取完成后，在同一工作区新建会话询问它。

## 宿主特有的行为

ZCode 注册 `SessionStart`、`UserPromptSubmit`、`Stop`，外加作用于 `Read|Glob|Grep` 的 `PreToolUse` URI 保护。其余行为与所有共享流程的宿主一致，见[能力参考](plugin-development.md#shared-baseline)。

- **没有会话结束和压缩事件**。插件无法在会话结束或压缩前提交，会话中的对话由服务端的自动提交策略提交：待提交 token 达到阈值时，或空闲 30 分钟后。空闲提交需要服务端开启 `memory.session_auto_commit.enabled`，火山引擎托管的 OpenViking 服务默认已开启。
- **URI 保护只检查文件读取**。ZCode 按严格 schema 校验 hook 输出，遇到不认识的字段会丢弃整个输出；shell 提示能否通过校验尚未验证，所以 matcher 不包含 shell 和写入工具。
- **会话开场上下文上限 20,000 字节**。ZCode 会丢弃超过 32 KB 的 hook 输出，超出上限时先去掉记忆索引，再去掉 skill 清单。
- 捕获读取 rollout 文件 `~/.zcode/cli/rollout/model-io-<session id>.jsonl`；该文件不存在时，回退到 Hook 载荷中携带的提问和回复。第一次捕获读取整个 rollout，所以在长时间运行的会话中安装会产生一次大上传。
- 不采集子代理。

## 升级与卸载

重新运行安装命令即可升级。卸载：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness zcode
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness zcode
```

:::

卸载只移除 OpenViking 的 Hook、`openviking` MCP 服务、它安装的 skill 以及运行时文件，其他配置保持不变。

## 故障排查

| 现象 | 原因与处理 |
|------|------------|
| Hook 没有运行 | Hook 配置被禁用或已过期。重新运行安装器并重启 ZCode。 |
| MCP 工具没有出现 | MCP 代理启动失败。检查 `~/.zcode/cli/config.json` 中 `mcp.servers.openviking` 的绝对路径命令。 |
| 同一轮被捕获两次 | 旧安装留下了重复的 Hook 条目。先卸载，再重新安装。 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL/API Key，然后重启 ZCode。 |
| 需要详细诊断 | 以 `OPENVIKING_DEBUG=1` 启动 ZCode，查看 `~/.openviking/logs/zcode-hooks.log`。 |

## 参见

- [能力参考](plugin-development.md)
- [认证](../operate/security/authentication.md)
- [源码：examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
