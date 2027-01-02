## 步骤1：安装

1. 在终端执行如下安装命令：

   ```bash
   curl -fsSL https://openviking.ai/install | bash
   # AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
   ```

   Windows 上在 PowerShell 中执行（Beta）：

   ```powershell
   irm https://openviking.ai/install.ps1 | iex
   ```

   需要 Node.js 18+（Windows 上为 22+），建议使用最新稳定版 Cursor。

2. 安装器会依次询问以下信息：要安装的 harness（勾选 **Cursor**）、OpenViking 凭据。连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   旧版安装器连接 BytePlus 时使用**自定义 URL**。请使用所选实例的 API Key：

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## 步骤2：验证

1. 完全退出并重启 Cursor。
2. 打开 **Cursor Settings → Tools & MCPs**，确认 `openviking` 已连接。
3. 打开 **Cursor Settings → Hooks**，确认 OpenViking hooks 执行 `scripts/hook.mjs` 和 `scripts/uri-guard.mjs`。

## 步骤3：开始使用

在 Cursor 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 问题 | 处理 |
|---|---|
| Hook 没跑 | 完全退出 Cursor，重启，再建会话 |
| 同一个事件运行了多个 OpenViking hook | Cursor 可能导入了旧版 Claude Code 插件：移除安装器报告的旧 OpenViking 插件 id，重启 Cursor |
| Windows 上所有 hook 都被拒绝 | 把 Cursor 的默认终端配置从 Git Bash 改成 PowerShell；`cursor-agent` 从 PowerShell 启动 |
| 连接 / 鉴权失败 | 检查 `~/.openviking/ovcli.conf`，重启 Cursor |
| 需要日志 | `OPENVIKING_DEBUG=1`，看 `~/.openviking/logs/cursor-hooks.log` |
| 需要诊断 | 运行 `node $HOME/.openviking/agent-integrations/cursor/scripts/ov-memory-doctor.mjs` |

Windows 上，`~` 是 `%USERPROFILE%`；在 PowerShell 中用 `$env:OPENVIKING_DEBUG = '1'` 设置环境变量。

## 参考

- 源码：[examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- 完整文档：[Cursor](https://docs.openviking.net/zh/agents/cursor)
