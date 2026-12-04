# Qwen Code

为 Qwen Code 添加跨项目、跨会话的持久上下文。安装完成后，OpenViking Hook 会在会话启动和用户提交问题时注入相关上下文（记忆、资源与技能），在回复结束后捕获新对话；MCP 用于主动搜索、读取和管理记忆。

本集成已在 Linux 上用 Qwen Code 0.28.7 实测。

## 安装

前置条件：macOS 或 Linux、Node.js 18+，以及 Qwen Code。安装过程中会引导配置 OpenViking 连接信息；询问要接入哪些 Agent 时选择 **Qwen Code**。`PATH` 中有 `qwen` 或 `~/.qwen`（或 `$QWEN_HOME`）存在时会默认选中它。

连接托管实例时，选择 **OpenViking 托管服务**，再选择服务商：

- **Volcengine**：输入服务 API Key，安装器会提供服务地址。
- **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](../guides/27-byteplus-setup.md)。

服务运行在本机时选择 **自建 / 本地**（`http://127.0.0.1:1933`）。远程自建服务选择**自定义 URL**并填写其地址；已有连接时，此选项显示为**自定义 URL / 保持当前**。

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

安装完成后，新开一个 `qwen` 会话，让它按 https://docs.openviking.net/agents/zh/onboarding.md 执行。它会检查连接，并带你完成首次使用，详见[一键接入](../getting-started/07-agent-onboarding.md)。

## 安装内容

安装器写入一个 Qwen Code 扩展：`$QWEN_HOME/extensions/openviking-memory/`（默认 `~/.qwen`）：

- `hooks/hooks.json`：生命周期 hook 与 URI 保护。
- `qwen-extension.json`：OpenViking MCP 服务 `openviking`，一个 stdio 代理（提供 `search`、`read`、`remember`、`add_skill` 等工具）。Qwen Code 向模型展示的工具名为 `mcp__openviking__<tool>`，例如 `mcp__openviking__search`。如果 `$QWEN_HOME/settings.json` 中已有 OpenViking MCP 服务，安装器保留它，不再添加。
- `skills/`：`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` 这几个 skill。

hook 与 MCP 代理从 `~/.openviking/agent-integrations/qwen/` 下的运行时启动。安装器不修改 `settings.json`，也不需要 `qwen` 可执行文件。`qwen extensions list` 会列出该扩展。

hook 与 MCP 从 `~/.openviking/ovcli.conf` 读取同一份凭据。`OPENVIKING_URL` 和 `OPENVIKING_API_KEY` 会覆盖该文件，插件级设置位于 `plugin.qwen` 下（见[插件配置](../configuration/02-client.md#插件配置)）。会话在 OpenViking 中保存为 `qw-<session id>`。

## 验证

1. 运行 `node ~/.openviking/agent-integrations/qwen/scripts/ov-memory-doctor.mjs`，确认报告中没有 ✗。
2. 新建 `qwen` 会话，确认 `mcp__openviking__*` 工具可用（`/mcp`）。
3. 告诉 Qwen Code 一条测试偏好，用 `/quit` 结束会话。记忆抽取完成后，在同一工作区新建会话询问它。

## 宿主特有的行为

Qwen Code 注册 `SessionStart`、`UserPromptSubmit`、`Stop`、`PreCompact`、`SessionEnd`，外加 `PreToolUse` URI 保护。捕获、提交、召回、离线队列等共享行为见[能力参考](./16-capability-reference.md)。

- 会话开场上下文成为系统指令的一部分。召回内容是提问消息中独立的一段。召回检索与捕获记录都使用用户原样输入的提问：召回的记忆不会被再次捕获，带 `@file` 的提问也不会把文件内容当作检索词发送。
- `Stop` 只捕获不提交。`PreCompact`（在 `/compress` 和自动压缩之前）在请求摘要之前捕获并提交。压缩后新的开场上下文包含 profile，以及一条提示，引导模型用 `session_history` 查找摘要替换掉的内容。`SessionEnd` 在 `/quit` 和 `/clear` 时捕获并提交。
- headless 运行（`qwen -p` 或直接带提问参数）不会触发 `SessionEnd`：它的轮次在 `Stop` 时捕获，由服务端的自动提交策略提交。
- 恢复会话（`qwen -c`、`--resume`）时会话 id 不变；由于恢复后的进程重新构建系统指令，插件会重新发送 profile 与会话历史提示。`/clear` 会开启新的会话 id。
- URI 保护拒绝对 `viking://` URI 调用 `read_file`、`write_file`、`edit`、`glob`、`list_directory`、`grep_search`，并给出调用对应 `mcp__openviking__<tool>` 的示例。带有 `viking://` URI 的 `run_shell_command` 照常运行，模型会收到一条提示。未指定会话的 `session_history` 调用会被填入当前会话。URI 保护的 hook 命令本身失败时，Qwen Code 放行该工具调用。
- 子代理不注入召回，也不被捕获；它的调用与结果属于父会话的那一轮。

经过实测的宿主契约与 transcript 格式记录在 [`hosts/qwen/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/qwen/DESIGN.md)。

## 升级与卸载

重新运行安装命令即可升级。卸载：

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness qwen
```

卸载会移除 `openviking-memory` 扩展目录与运行时文件。同名但并非安装器写入的扩展目录会被保留。

## 故障排查

| 现象 | 原因与处理 |
|------|------------|
| hook 没有运行 | 新建会话。如果设置了 `QWEN_HOME`，运行安装器时使用相同的值，扩展才会写到 Qwen Code 读取的位置。确认 `settings.json` 没有关闭 hook。 |
| 没有任何捕获 | Qwen Code 的对话记录被关闭，没有 transcript 可读。重新开启它。 |
| 安装器拒绝写入扩展 | `$QWEN_HOME/extensions/openviking-memory` 已存在且不是安装器写入的。先移走它再重新运行。 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL/API Key，然后新建会话。 |
| 需要详细诊断 | 以 `OPENVIKING_DEBUG=1` 启动 Qwen Code，查看 `~/.openviking/logs/qwen-hooks.log`。 |

不支持 Windows：安装器是 bash 脚本。

## 参见

- [能力参考](./16-capability-reference.md)
- [认证](../guides/04-authentication.md)
- [源码：examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- [Qwen Code hooks](https://qwenlm.github.io/qwen-code-docs/zh/users/features/hooks/)
