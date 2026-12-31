## 步骤1：安装

1. 在终端执行以下安装命令：

   ```bash
   curl -fsSL https://openviking.ai/install | bash
   # AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
   ```

   Windows 上在 PowerShell 中执行（Beta）：

   ```powershell
   irm https://openviking.ai/install.ps1 | iex
   ```

   需要 Node.js 18+（Windows 上为 22+）。

2. 安装器会依次询问以下信息：要安装的 harness（勾选 **GitHub Copilot**）、OpenViking 凭据。连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   请使用所选实例的 API Key：

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## 步骤2：验证

1. 新建一个 Copilot 会话，确认 `openviking-*` 工具可用。
2. 运行 `node $HOME/.openviking/agent-integrations/copilot/scripts/ov-memory-doctor.mjs`，确认报告中没有 ✗。
3. 告诉 Copilot 一条测试偏好，用 `/exit` 结束会话。记忆抽取完成后，在同一工作区新建会话询问它。

## 步骤3：开始使用

在 Copilot 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 问题 | 处理 |
|---|---|
| Hook 未执行 | 新建会话；如果设置了 `COPILOT_HOME`，用相同的值重新执行安装 |
| 安装器提示无法安全更新 `mcp-config.json` | 删除该文件中的注释，然后重新执行安装 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL 和 API Key，然后新建会话 |
| 需要日志 | 以 `OPENVIKING_DEBUG=1` 启动 Copilot，查看 `~/.openviking/logs/copilot-hooks.log` |

Windows 上，`~` 是 `%USERPROFILE%`；在 PowerShell 中用 `$env:OPENVIKING_DEBUG = '1'` 设置环境变量。

## 参考

- 源码：[examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- 完整文档：[GitHub Copilot](https://docs.openviking.net/zh/agents/copilot)
