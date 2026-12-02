# GitHub Copilot

为 VS Code 里的 GitHub Copilot（以及共用同一 harness 的 Copilot app、Copilot CLI）加上跨会话的长期记忆。安装后，Copilot 会在会话开始时拿到用户画像，在每次提交问题前自动召回相关记忆，在每轮结束时把新对话写回 OpenViking，并在会话结束时提交。OpenViking 的 MCP 工具同时可用，供模型主动搜索和读取。

> VS Code 的 Copilot 有两套 hook：默认的 Copilot harness 使用本文的 camelCase 事件，已弃用的 Local harness 使用另一套 PascalCase 契约。本集成只面向 Copilot harness。两者不要同时安装。

## 安装

前置条件：Node.js 18+，以及满足下面任一条件的 Copilot：

- VS Code 中可以切换到 Copilot harness（会话的 Session Target 里能选 Copilot）。
- 安装了 Copilot CLI（`copilot` 在 `PATH` 中），或已有 `~/.copilot` 目录。

运行安装命令，询问 Agent 时选择 **GitHub Copilot**：

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

也可以直接指定：

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --harness copilot
```

连接托管实例时选择 **OpenViking 托管服务**，再选服务商；本机服务选择 **自建 / 本地**（`http://127.0.0.1:1933`）；远程自建服务选择**自定义 URL**。已有连接时该选项显示为**自定义 URL / 保持当前**。

安装后重启 Copilot 或新开一个 Agent 会话。安装器会检测 `copilot`、`~/.copilot` 或 VS Code 的 Copilot 扩展。

## 安装内容

安装器把运行时组装到 `~/.openviking/agent-integrations/copilot/`，并写入：

- `~/.copilot/hooks/openviking-copilot.json`：生命周期 hook。
- `~/.copilot/mcp-config.json`：名为 `openviking` 的 stdio MCP 服务。
- `~/.copilot/skills/`：`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` 五个 skill。

`COPILOT_HOME` 会同时改变这三处的位置。MCP 配置与 VS Code 的新 Copilot harness 使用同一个原生用户配置文件，所以 CLI、app 和 VS Code 共用一份。

## 验证

1. 在 VS Code 里新开一个 Copilot **Agent** 会话（Ask 模式不会主动调工具）。
2. 打开 Agent Customizations 的 MCP Servers，确认 `openviking` 已启动、工具可见。
3. 输入：`调用 openviking 的 health 工具，再 list viking://~/，把返回原样贴出来`。工具返回 `OpenViking is healthy` 和 `memories` / `resources` / `skills` 等目录即连通。
4. 让它记住一条测试偏好，正常结束会话；记忆抽取完成后，在同一工作区新开会话询问它。

诊断：

```bash
node ~/.openviking/agent-integrations/copilot/scripts/ov-memory-doctor.mjs copilot
```

## 工作原理

- **sessionStart** 注入用户画像、偏好目录和 skill 清单，并重放离线队列里的写入。
- **userPromptSubmitted** 召回相关记忆，作为 `<openviking-context>` 块放进 `additionalContext`，由宿主追加到本轮 prompt。
- **preToolUse** 拒绝把 `viking://` URI 当成本地路径的 `view` / `create` / `edit` 调用，并引导模型改用 OpenViking MCP 工具。`bash` / `powershell` 命令不拦，`ov` 命令和字面量 URI 照常可用。
- **agentStop** 从 `transcriptPath` 增量读取新轮次，写入 OpenViking 会话；每捕获 8 条带文本的消息（`commitTurnThreshold`）提交一次。
- **preCompact** 和 **sessionEnd** 补齐尾部并提交所有尚未提交的消息。
- 会话在 OpenViking 中记为 `cp-<session id>`；hook 与 MCP 使用同一份 `~/.openviking/ovcli.conf` 凭据，配置在 `plugin.copilot` 下。

## 宿主决定的行为

**最后一条回答的写入时机。** `agentStop` 触发时，本轮最后一条 `assistant.message` 有时还没落盘；`sessionEnd` 也可能早于宿主的最终 flush。集成在 `sessionEnd` 读取前会等待日志大小稳定（最多 600 ms），通常能拿到最后一条；如果宿主 flush 更慢，这一条会在下一条消息或下次恢复会话时补上。极端情况下，关闭会话前的最后一条助手文本可能丢失。

**逐轮召回只在 `userPromptSubmitted`。** Copilot 的 `sessionStart` 也能注入上下文，但只在会话开始；`userPromptSubmitted` 的 `additionalContext` 是每轮都生效的通道。`postToolUse` 的 `additionalContext` 只影响当前工具结果之后的内容，本集成不使用。

**没有子代理采集。** 宿主有 `subagentStart` / `subagentStop`，共享 dispatcher 没有子代理阶段；子代理的对话不会单独写入。

**和已弃用的 Local harness 冲突。** 如果 `~/.copilot/hooks/openviking.json` 已经存在（VS Code Local hooks 的安装位置），Copilot harness 也会读它并执行第二套 hook。安装器会提示；确认不需要后删除该文件。

## 升级与卸载

重新运行安装命令即可升级。卸载：

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness copilot
```

卸载会移除 hook 文件、`mcp-config.json` 中的 `openviking` 条目、安装的 skill 和运行时目录，保留其他 MCP 服务、hook 和用户配置。

## 故障排查

| 现象 | 原因与处理 |
|------|------------|
| 工具列表没有 `openviking` | 确认 `~/.copilot/mcp-config.json` 存在且 `openviking` 已启用；重启 Copilot 或新开会话。 |
| 每轮没有召回 | 确认 `~/.copilot/hooks/openviking-copilot.json` 被加载（Agent Customizations → Hooks），并检查 `OPENVIKING_AUTO_RECALL` 没有被设为 0。 |
| 召回报 401 | `~/.openviking/ovcli.conf` 中的 key 无效，或远程/容器里没有继承环境变量。 |
| `viking://` 仍被当文件读 | 该会话可能跑在已弃用的 Local harness 上；切回 Copilot harness，或安装对应的 `vscode` host。 |
| 需要详细日志 | 在 Copilot 的运行环境设置 `OPENVIKING_DEBUG=1`，查看 `~/.openviking/logs/copilot-hooks.log`。 |

## 参见

- [能力参考](./16-capability-reference.md)
- [认证](../guides/04-authentication.md)
- [源码：examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- [实测契约与 transcript 形状](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/copilot/DESIGN.md)
- [Copilot hooks 参考](https://docs.github.com/en/copilot/reference/hooks-reference)
