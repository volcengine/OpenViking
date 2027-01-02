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

   需要 Node.js 18+（Windows 上为 22+），并且 `qodercli` 或国内版 `qoderclicn` 在 `PATH` 中。

2. 安装器会依次询问以下信息：要安装的 harness（勾选 **Qoder CLI**）、OpenViking 凭据。连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   请使用所选实例的 API Key：

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## 步骤2：验证

1. 新建一个 `qodercli` 会话（国内版为 `qoderclicn`）。
2. 运行 `qodercli plugins list`，确认 `openviking-memory@openviking` 已启用。
3. 在会话中确认 `openviking` MCP 服务已连接。

## 步骤3：开始使用

在 Qoder 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 问题 | 处理 |
|---|---|
| 插件列表中没有它 | 确认 `qodercli` 在 `PATH` 中，重新执行安装，然后新建会话 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL 和 API Key，然后新建会话 |
| `-p` 运行中 MCP 工具请求授权 | 为 `openviking` MCP 服务添加权限规则，或使用更宽松的权限模式 |
| Windows 上 hook 依赖 Git Bash | 升级到 Qoder CLI 1.1.88 或更新版本，然后重新执行安装 |
| 需要日志 | 以 `OPENVIKING_DEBUG=1` 启动 Qoder，查看 `~/.openviking/logs/qoder-hooks.log` |

Windows 上，`~` 是 `%USERPROFILE%`；在 PowerShell 中用 `$env:OPENVIKING_DEBUG = '1'` 设置环境变量。

## 参考

- 源码：[examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- 完整文档：[Qoder CLI](https://docs.openviking.net/zh/agents/qoder)
