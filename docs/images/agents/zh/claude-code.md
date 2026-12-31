## 步骤1：安装

由于 Claude Code 安全策略限制，可能无法自动完成配置，推荐在终端中手动执行以下步骤。

1. 在终端执行如下安装命令：

   ```bash
   curl -fsSL https://openviking.ai/install | bash
   # AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
   ```

   Windows 上在 PowerShell 中执行（Beta）：

   ```powershell
   irm https://openviking.ai/install.ps1 | iex
   ```

   需要 Claude Code 2.0+ 和 Node.js 18+（Windows 上为 22+）。

2. 安装器会依次询问以下信息：要安装的 harness（勾选 **Claude Code**）、OpenViking 凭据、是否开启 Statusline 状态栏。
3. 连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   旧版安装器连接 BytePlus 时使用**自定义 URL**。请使用所选实例的 API Key：

   ```text
   {{OPENVIKING_API_KEY}}
   ```

4. OpenViking StatusLine 是输入框下方的一行状态提示栏，用于实时展示 OpenViking 上下文插件的运行状态。可根据个人需要选择「开启」或「跳过」。状态提示栏示例如下：

   ```text
   OV ✓ │ Fable 5 · ctx 42% │ ↩ 6 mem · 50ms │ ✎ 573/20k · 2 arch
   ```

## 步骤2：验证

1. 重启 Claude Code。
2. 执行 `/plugins` 命令，确认 installed 列表中显示 `openviking-memory` 已安装，且 `openviking` MCP 已连接：

   ```text
   User
     ❯ openviking-memory Plugin · openviking · ✔ enabled
       └ openviking MCP · ✔ connected
   ```

3. 执行 `/mcp`，确认 OpenViking 显示为 connected。工具数量随服务端版本变化：

   ```text
   Built-in MCPs (always available)
     ❯ plugin:openviking-memory:openviking · ✔ connected
   ```

4. 执行 `/openviking-memory:ov` 命令，确认服务状态正常：

   ```text
   OpenViking — https://api.vikingdb.cn-beijing.volces.com/openviking  (✓ /health 85ms)
   ```

## 步骤3：开始使用

在 Claude Code 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 问题 | 处理 |
|---|---|
| 插件未激活 | 重跑安装，或检查 `~/.openviking/ovcli.conf` |
| 召回为空 | `ov health` |
| 401 / 403 | 检查鉴权凭据 |
| 需要日志 | `OPENVIKING_DEBUG=1`，看 `~/.openviking/logs/cc-hooks.log` |

Windows 上，`~` 是 `%USERPROFILE%`；在 PowerShell 中用 `$env:OPENVIKING_DEBUG = '1'` 设置环境变量。

## 参考

- 原理博客：[OpenViking for coding agents](https://blog.openviking.ai/post/openviking-coding-agent/)
- 源码：[examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- 完整文档：[Claude Code](https://docs.openviking.net/zh/agents/claude-code)
