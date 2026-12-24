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

   需要 pi、Node.js 22.19.0+ 和 npm。

2. 安装器会依次询问以下信息：要安装的 harness（勾选 **pi**）、OpenViking 凭据。连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   旧版安装器连接 BytePlus 时使用**自定义 URL**。请使用所选实例的 API Key：

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## 步骤2：验证

1. 启动 `pi`，确认底部状态栏显示 `OV · ↩…`，且没有 `tools ✗`。
2. 输入 `/viking` 命令，确认显示当前 session 映射和已注册的 `openviking_*` 工具数量。
3. 新开会话，询问之前提到过的信息，确认召回生效。

## 步骤3：开始使用

在 pi 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 问题 | 处理 |
|---|---|
| 扩展没加载 | 检查 `~/.pi/agent/extensions/openviking/index.ts` 是否存在；不存在就重新执行安装。不要再用 `pi install` 注册，否则会加载两遍 |
| `/viking` 命令出现两个 | 运行 `pi remove ~/.pi/agent/extensions/openviking`，删掉多余的 `packages` 条目 |
| 连接失败 / 401 | 检查 `~/.openviking/ovcli.conf` 和 API Key |
| 状态栏显示 `tools ✗` | 运行 `/viking` 查看握手错误；`/mcp` 拒绝 root API Key，请改用 user key |
| 需要诊断 | 运行 `node $HOME/.pi/agent/extensions/openviking/scripts/ov-memory-doctor.mjs` |

## 参考

- 源码：[examples/pi-coding-agent-extension](https://github.com/volcengine/OpenViking/tree/main/examples/pi-coding-agent-extension)
- 完整文档：[pi](https://docs.openviking.net/zh/agents/pi)
