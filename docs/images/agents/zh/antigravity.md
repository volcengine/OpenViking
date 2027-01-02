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

2. 安装器会依次询问以下信息：要安装的 harness（勾选 **Antigravity**）、OpenViking 凭据。连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   请使用所选实例的 API Key：

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## 步骤2：验证

1. 重启 Antigravity 应用，或开启新的 `agy` 会话。一次安装两者都能用。
2. 运行 `node $HOME/.openviking/agent-integrations/antigravity/scripts/ov-memory-doctor.mjs`，确认报告中没有 ✗。
3. 告诉 Antigravity 一条测试偏好。记忆抽取完成后，新建会话询问它。

## 步骤3：开始使用

在 Antigravity 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 问题 | 处理 |
|---|---|
| 安装器在插件目录处停止 | 移走 `~/.gemini/config/plugins/openviking-memory`，然后重新执行安装 |
| 每个 OpenViking 工具出现两次 | 重新执行安装；安装器会保留你自己配置的 OpenViking 服务，去掉插件的那一份 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL 和 API Key，然后新建会话 |
| 需要日志 | 以 `OPENVIKING_DEBUG=1` 启动 `agy`，查看 `~/.openviking/logs/antigravity-hooks.log` |

Windows 上，`~` 是 `%USERPROFILE%`；在 PowerShell 中用 `$env:OPENVIKING_DEBUG = '1'` 设置环境变量。

## 参考

- 源码：[examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- 完整文档：[Antigravity](https://docs.openviking.net/zh/agents/antigravity)
