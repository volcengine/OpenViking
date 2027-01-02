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

   需要 Node.js 18+（Windows 上为 22+），以及支持 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`Stop`、`PostCompact` Hook 的 TRAE / TRAE CN 版本。

2. 安装器会依次询问以下信息：要安装的 harness（Trae 国际版勾选 **TRAE**，Trae 中国版勾选 **TRAE CN**，或勾选 **TraeCode CLI 2.0**）、OpenViking 凭据。连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   旧版安装器连接 BytePlus 时使用**自定义 URL**。请使用所选实例的 API Key：

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## 步骤2：验证

**TRAE / TRAE CN**：在「设置 → MCP → 已配置的 MCP Servers」中确认能够看到 `openviking` 条目即表示接入成功。

**TraeCode CLI 2.0**：启动 `trae-cli`，在 hook 审阅提示中选 **Trust all and continue**（具体界面随版本变化）：

```text
Hooks need review
N hooks are new or changed.
Hooks can run outside the sandbox after you trust them.

  1. Review hooks
> 2. Trust all and continue
  3. Continue without trusting (hooks won't run)
```

如果跳过了提示或选了第 3 项，在 `/hooks` 中检查并开启 OpenViking hooks。执行 `trae-cli plugin list` 确认插件已启用。新增或变更的 hooks 需要重新检查；不同版本支持的会话生命周期见完整文档。

MCP 条目可见只说明配置存在。让助手调用 OpenViking 的只读工具 `list` 验证连接；自动召回需另行检查：等之前的会话提交并处理完成后，在同一工作目录中新建会话，询问已保存的信息。

## 步骤3：开始使用

在 TRAE、TRAE CN 或 TraeCode CLI 2.0 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 问题 | 处理 |
|---|---|
| 没有自动召回 | 完全退出 TRAE，重启，再建会话 |
| TraeCode CLI 2.0 装了插件但不召回 | 启动时的 Hook 信任被跳过：`/hooks` 里信任并开启，`/plugins` 里确认插件已启用 |
| 连接 / 鉴权失败 | 检查 `~/.openviking/ovcli.conf`，重启客户端 |
| 需要日志 | `OPENVIKING_DEBUG=1`，看 `~/.openviking/logs/trae-hooks.log`、`trae-cn-hooks.log` 或 `codex-hooks.log`（TraeCode CLI 2.0） |
| 需要诊断 | TRAE 运行 `node $HOME/.openviking/agent-integrations/trae/scripts/ov-memory-doctor.mjs`，TRAE CN 把路径中的 `trae` 换成 `trae-cn`；TraeCode CLI 2.0 在会话中运行 `$ov-memory-doctor` skill |

Windows 上，`~` 是 `%USERPROFILE%`；在 PowerShell 中用 `$env:OPENVIKING_DEBUG = '1'` 设置环境变量。

## 参考

- 源码：[examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)（TRAE / TRAE CN）；TraeCode CLI 2.0 使用同一目录
- 完整文档：[TRAE](https://docs.openviking.net/zh/agents/trae)
