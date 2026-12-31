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

   需要 Node.js 18+（Windows 上为 22+）。建议使用 Codex 0.145+，更早的版本不会提交会话的最后一段。

2. 安装器会依次询问以下信息：要安装的 harness（勾选 **Codex**）、OpenViking 凭据。连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   旧版安装器连接 BytePlus 时使用**自定义 URL**。请使用所选实例的 API Key：

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## 步骤2：验证

1. 启动 Codex。首次启动会显示类似下面的 hook 审阅提示（具体界面随版本变化），选 **Trust all and continue**：

   ```text
   Hooks need review
   N hooks are new or changed.
   Hooks can run outside the sandbox after you trust them.

     1. Review hooks
   > 2. Trust all and continue
     3. Continue without trusting (hooks won't run)
   ```

   如果跳过了提示或选了第 3 项，打开 `/hooks`（Codex 桌面版在**设置 → Hooks**），检查 OpenViking 的命令，再信任并开启需要使用的 hooks。在 `/plugins` 中确认 `openviking-memory` 已启用。新增或变更的 hooks 需要重新检查。
2. 确认 OpenViking MCP 工具可用，让 Codex 调用只读工具 `list`。这一步验证工具连接；自动召回还需开启 `UserPromptSubmit`，对话采集需开启 `Stop`。
3. 在已有记忆的工作目录中询问之前保存的信息，检查 hook 输出或调试日志。召回内容类似：

   ```text
   • UserPromptSubmit hook (completed)
     hook context: <openviking-context source="auto-recall" format="digest">
       OpenViking memory digest:
   ```

   新账号可能还没有 profile 或相关上下文可注入。会话提交时机和完整验证步骤见下方文档。

## 步骤3：开始使用

在 Codex 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 问题 | 处理 |
|---|---|
| 鉴权失败 | 检查 `~/.openviking/ovcli.conf` 的 `api_key`，重启 Codex |
| 连接失败 | `ov health` |
| `Hooks need review`，或 Hook 不生效 | `/hooks` 里信任并开启，`/plugins` 里确认插件已启用 |
| 需要日志 | `OPENVIKING_DEBUG=1`，看 `~/.openviking/logs/codex-hooks.log` |
| 需要诊断 | 在会话中运行 `$ov-memory-doctor` skill |

Windows 上，`~` 是 `%USERPROFILE%`；在 PowerShell 中用 `$env:OPENVIKING_DEBUG = '1'` 设置环境变量。

## 参考

- 原理博客：[OpenViking for coding agents](https://blog.openviking.ai/post/openviking-coding-agent/)
- 源码：[examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- 完整文档：[Codex](https://docs.openviking.net/zh/agents/codex)
