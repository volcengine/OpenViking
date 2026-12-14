# MiniMax Code

为 MiniMax Code（`mcode` / `@minimax-ai/code`）接入跨项目、跨会话的 OpenViking 上下文。安装后，OpenViking Hooks 会在会话开始和提交提示词时注入相关上下文（记忆、资源与技能），并在回复结束后捕获新的对话轮次。MCP 可用于显式的记忆搜索、读取与管理。

## 安装

前置条件：macOS 或 Linux、Node.js 18+，以及 MiniMax Code CLI（`mcode`）。安装脚本会引导你填写 OpenViking 连接信息；询问要设置哪些 Agent 时选择 **MiniMax Code**。当 `mcode` 在 `PATH` 上，或存在 `~/.minimax`（或 `$MINIMAX_DATA_DIR`）时，会预选该项。

托管连接请选择 **OpenViking Managed Service**，然后：

- **火山引擎：** 填入服务 API Key。安装脚本会提供 URL。
- **BytePlus：** 填入 API Key。参见 [BytePlus 设置](../guides/27-byteplus-setup.md)。

旧版安装器对 BytePlus 使用 **Custom URL**。

本机自建服务选择 **Self-hosted / local**（`http://127.0.0.1:1933`）。远程自建服务选择 **Custom URL** 并填入 URL。若已有保存的连接，该项名为 **Custom URL / keep current**。

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

安装后请开启新的 MiniMax Code 会话。

安装完成后，开启新的 MiniMax Code 会话并让它跟随 https://docs.openviking.ai/agents/zh/onboarding.md。它会检查连接并带你完成首次使用；参见 [一键接入](../getting-started/07-agent-onboarding.md)。

## 安装内容

MiniMax Code 从 `$MINIMAX_DATA_DIR/hooks.json`（默认 `~/.minimax/hooks.json`）读取用户 Hooks，从 `$MINIMAX_DATA_DIR/mcp.json` 读取 MCP。安装脚本会把 OpenViking 条目合并进这些文件，并在 hooks 文件上设置 `enabled: true`：

- 生命周期 Hooks 与 URI 守卫。
- `mcpServers.openviking`：作为 stdio 代理的 OpenViking MCP 服务（如 `search`、`read`、`remember`、`add_skill`）。
- `$MINIMAX_DATA_DIR/skills/`：`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` 等技能。你编辑过的技能，或同名的未托管目录，在升级与卸载时会保留。

Hooks 与 MCP 代理运行于 `~/.openviking/agent-integrations/mcode/` 下的运行时。

Hooks 与 MCP 从 `~/.openviking/ovcli.conf` 读取同一套凭证。`OPENVIKING_URL` 与 `OPENVIKING_API_KEY` 可覆盖该文件；按插件设置位于 `plugin.mcode`（参见 [插件设置](../configuration/02-client.md#plugin-settings)）。会话在 OpenViking 中存为 `mc-<session id>`。

## 验证

1. 运行 `node ~/.openviking/agent-integrations/mcode/scripts/ov-memory-doctor.mjs`，确认报告中没有 ✗。
2. 开启新的 MiniMax Code 会话，确认 `openviking` MCP 服务已连接。
3. 告诉 MiniMax Code 一条测试偏好。记忆抽取完成后，在同一工作区开启新会话并询问它。

## 宿主特有行为

MiniMax Code 注册 `SessionStart`、`UserPromptSubmit`、`Stop`、`PreCompact`、`SessionEnd`、`SubagentStop`，以及针对 `read|glob|grep` 的 `PreToolUse` URI 守卫。其余行为与所有共享流程宿主一致；参见 [能力参考](./16-capability-reference.md#shared-baseline)。

- **单个 Hook 处理程序最多运行 10 秒**，`SessionEnd` 处理程序共享 3 秒。适配器将每个请求预算控制在该限制内。
- **Hook 进程继承经过过滤的环境变量**，因此所有 `OPENVIKING_*` 设置通过文件传递，而不是进程环境。
- 捕获读取 `transcript_path` 指向的 Claude Code 兼容投影（`*.compatible.jsonl`）。文件尚不存在时，回退到 Hook 载荷中的提示词与回复。
- 会话开始最多回放 2 条离线队列条目，避免大队列耗尽整个 Hook 预算。
- Subagent 的 Stop 会写入各自的 OpenViking 会话。
- MiniMax Code 市场提交目前不接受 Hook 包，因此本集成通过上述本地 hooks 与 MCP 文件安装。

## 升级与卸载

重新运行安装命令即可升级。卸载请运行：

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness mcode
```

卸载只移除 OpenViking hooks、`openviking` MCP 服务、它安装的技能以及运行时文件，其它配置保留。

## 故障排查

| 现象 | 原因与处理 |
|------|------------|
| Hooks 不运行 | 用户 hooks 文件缺少 `enabled: true`，或条目过期。重新运行安装器并开启新会话。 |
| MCP 工具未出现 | 检查 `$MINIMAX_DATA_DIR/mcp.json` 中的 `openviking` 服务，然后开启新会话。 |
| 同一轮被捕获两次 | 旧安装留下了重复的 hook 条目。先卸载再安装。 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL/API Key，然后开启新会话。 |
| 需要详细诊断 | 以 `OPENVIKING_DEBUG=1` 启动 MiniMax Code，并查看 `~/.openviking/logs/mcode-hooks.log`。 |

## 参见

- [能力参考](./16-capability-reference.md)
- [鉴权](../guides/04-authentication.md)
- [源码：examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
