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

   需要 OpenCode 2.0.15+ 和 Node.js 18+（Windows 上为 22+）。

2. 安装器会依次询问以下信息：要安装的 harness（勾选 **OpenCode**）、OpenViking 凭据。连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   旧版安装器连接 BytePlus 时使用**自定义 URL**。请使用所选实例的 API Key：

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## 步骤2：验证

1. 重启 OpenCode。
2. 输入 `/mcps` 命令，确认列表中显示 `openviking connected`。
3. 在对话中明确要求调用 `openviking_search` 和 `openviking_read`，验证工具可用。自动召回由 hook 完成，不需要模型调用这些工具；可另开会话，询问已保存的信息来检查。

## 步骤3：开始使用

在 OpenCode 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 问题 | 处理 |
|---|---|
| 插件已安装，但没有任何反应 | 插件不支持 OpenCode 1.x：升级到 2.0.15+，或固定使用 `@openviking/opencode-plugin@2026.11.26` |
| 插件没加载 | 检查 `~/.config/opencode/plugins/openviking.js` 是否存在；不存在就重新执行安装 |
| 连错服务 / 401 | 检查 `~/.openviking/ovcli.conf` 和 API Key |
| 召回为空 | 确认云端实例里已有记忆 |
| 需要日志 | 查看 `~/.config/opencode/openviking/openviking-memory.log` |
| 需要诊断 | 运行 `node $HOME/.config/opencode/plugins/openviking/scripts/ov-memory-doctor.mjs` |

## 参考

- 源码：[examples/opencode-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/opencode-plugin)
- 完整文档：[OpenCode](https://docs.openviking.net/zh/agents/opencode)
