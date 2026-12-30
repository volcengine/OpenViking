---
description: "为 MiniMax Code（`mcode` / `@minimax-ai/code`）接入跨项目、跨会话的 OpenViking 上下文。安装后，OpenViking Hooks 会在会话开始和提交提示词时注入相关上下文（记忆、资源与技能），并在回复结束后捕获新的对话轮次。MCP 可用于显式的记忆搜索…"
---

# MiniMax Code

为 MiniMax Code（`mcode` / `@minimax-ai/code`）接入跨项目、跨会话的 OpenViking 上下文。安装后，OpenViking Hooks 会在会话开始和提交提示词时注入相关上下文（记忆、资源与技能），并在回复结束后捕获新的对话轮次。MCP 可用于显式的记忆搜索、读取与管理。

本集成已在 Linux 上用 MiniMax Code 0.8.9 实测。经验证的宿主契约与对话文件格式记录在 [`hosts/mcode/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/mcode/DESIGN.md)。

## 安装

前置条件：Node.js 18+（Windows 上为 22+），以及 MiniMax Code CLI（`mcode`）。安装脚本会引导你填写 OpenViking 连接信息；询问要设置哪些 Agent 时选择 **MiniMax Code**。当 `mcode` 在 `PATH` 上，或存在 `~/.minimax`（或 `$MINIMAX_DATA_DIR`）时，会预选该项。

托管连接请选择 **OpenViking Managed Service**，然后：

- **火山引擎：** 填入服务 API Key。安装脚本会提供 URL。
- **BytePlus：** 填入 API Key。参见 [BytePlus 设置](../operate/deployment/cloud-providers.md#byteplus)。

旧版安装器对 BytePlus 使用 **Custom URL**。

本机自建服务选择 **Self-hosted / local**（`http://127.0.0.1:1933`）。远程自建服务选择 **Custom URL** 并填入 URL。若已有保存的连接，该项名为 **Custom URL / keep current**。

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

Windows 上请在 PowerShell 中运行 `irm https://openviking.ai/install.ps1 | iex`（Beta）。

安装后请开启新的 MiniMax Code 会话。

安装完成后，开启新的 MiniMax Code 会话并让它跟随 https://docs.openviking.ai/agents/zh/onboarding.md。它会检查连接并带你完成首次使用；参见 [一键接入](onboarding.md)。

## 安装内容

MiniMax Code 从 `$MINIMAX_DATA_DIR/hooks.json`（默认 `~/.minimax/hooks.json`，Windows 上为 `%USERPROFILE%\.minimax\hooks.json`）读取用户 Hooks，从 `$MINIMAX_DATA_DIR/mcp.json` 读取 MCP。安装脚本会把 OpenViking 条目合并进这些文件，并在 hooks 文件上设置 `enabled: true`，因为 MiniMax Code 只在此时运行用户 hook。安装脚本会记录原来的值；如果原值为 `false` 且文件中还有其他 hook，安装脚本会提示这些 hook 将重新运行。写入的内容包括：

- 生命周期 Hooks 与 URI 守卫。
- `mcpServers.openviking`：作为 stdio 代理的 OpenViking MCP 服务（如 `search`、`read`、`remember`、`add_skill`）。
- `$MINIMAX_DATA_DIR/skills/`：`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` 等技能。你编辑过的技能，或同名的未托管目录，在升级与卸载时会保留。

Hooks 与 MCP 代理运行于 `~/.openviking/agent-integrations/mcode/` 下的运行时。Windows 上 MiniMax Code 通过 `cmd.exe` 运行每条 hook 命令。

Hooks 与 MCP 从 `~/.openviking/ovcli.conf` 读取同一套凭证；按插件设置位于 `plugin.mcode`（参见 [插件设置](../reference/config/client.md#插件配置)）。所有设置都请写在该文件中：MiniMax Code 启动 hook 进程时只传递固定白名单内的环境变量，启动它的 shell 中设置的 `OPENVIKING_URL`、`OPENVIKING_API_KEY` 及其他 `OPENVIKING_*` 变量不会传到 hook。会话在 OpenViking 中存为 `mc-<session id>`。

## 验证

1. 运行 `node ~/.openviking/agent-integrations/mcode/scripts/ov-memory-doctor.mjs`，确认报告中没有 ✗。
2. 开启新的 MiniMax Code 会话，确认 `openviking` MCP 服务已连接。
3. 告诉 MiniMax Code 一条测试偏好。记忆抽取完成后，在同一工作区开启新会话并询问它。

## 宿主特有行为

MiniMax Code 注册 `SessionStart`、`UserPromptSubmit`、`Stop`、`PreCompact`、`SessionEnd`，以及针对 `read|glob|grep|edit|write|bash` 的 `PreToolUse` URI 守卫。其余行为与所有共享流程宿主一致；参见 [能力参考](plugin-development.md#shared-baseline)。

- **捕获读取 MiniMax Code 交给 hook 的对话文件**（`transcript_path`，位于 `$TMPDIR/minimax-plugin-hooks/transcripts/` 的 Claude Code 兼容 `*.compatible.jsonl`）。`Stop` 触发时该文件已包含整轮对话（含最终回答），因此每轮在自己的 `Stop` 中捕获：你的提示词、助手文本、每次工具调用与每个工具结果。思考内容不会被捕获。插件注入的召回与画像会被 MiniMax Code 以 `<plugin-hook-context>` 块存进你的提示词，工具结果中也会留有 URI 守卫的提示，捕获前两者都会被移除；工具输出的其余内容原样保留。开启程序化工具调用时，MiniMax Code 会把针对 `bash` 命令的提示存进工具输出，这条提示会随输出一起被捕获。
- **捕获在 Hook 内同步完成，不转入后台。** MiniMax Code 在 `mcode exec` 结束时删除该文件，在 `/clear` 或 `/exit` 之后可能立即删除它（测试中有时删除、有时保留），并在压缩后立即重写它，先应答再捕获会读不到文件。Hook 处理程序超时（此处为 10 秒）即被终止，`SessionEnd` 处理程序为 3 秒，因此每个事件的 OpenViking 请求共享一个更短的预算：7 秒，`SessionEnd` 为 2 秒。
- **会话何时提交。** `/compact` 会提交已捕获的内容（`PreCompact`），`/clear` 会提交它结束的会话（`SessionEnd`）。MiniMax Code 在 `/exit`、Ctrl+C 以及 `mcode exec` 结束时不触发 `SessionEnd`；这些轮次已被捕获，会话由服务端的自动提交策略（token 阈值、空闲时长）提交。少数情况下 `/clear` 的 hook 在提交前被终止（只会发生在 MiniMax Code 曾在捕获中途终止过一个 hook 之后），也由该策略兜底。`/clear` 会开启新的会话 id，下一个提示词会开启新的 OpenViking 会话。服务端较慢时，hook 在预算内放弃的 `SessionEnd` 提交仍可能到达服务端，排队的重试会在下次会话开始时再提交一次。
- **压缩后该文件不保留之前的任何轮次**，因此 `/compact` 之前的内容会在压缩前发送。MiniMax Code 会在下一个提示词前再次触发 `SessionStart`，插件以画像和「完整会话保存在 OpenViking」的提示作答。自动压缩发生在一轮对话中途、提示词提交之后：文件里保留这条提示词，`SessionStart` 的上下文作为其后的一条单独消息交给模型，这条提示词在该轮的 `Stop` 中只捕获一次。`mcode --continue` 续用同一文件，已捕获的轮次不会重复发送。
- **不单独捕获 Subagent。** MiniMax Code 不为 subagent 的 hook 提供可读的对话文件；subagent 的结果作为其 `task` 调用的结果，随父会话的轮次一起捕获。
- **Hook 进程继承经过过滤的环境变量**，因此所有 `OPENVIKING_*` 设置通过文件传递，而不是进程环境。同样的原因，会话开始最多回放 2 条离线队列条目。
- 调用 `session_history` 时由模型自行传入会话：MiniMax Code 的 MCP 调用不携带来源会话。
- URI 守卫会拒绝对 `viking://` 路径的 `read`、`write`、`edit`、`grep`、`glob`，并按 MiniMax Code 展示给模型的名字（`mcp__openviking__read` 等）指向 OpenViking MCP 工具；携带 `viking://` URI 的 `bash` 命令照常运行，并向模型给出提示。开启（默认）或关闭（`--no-ptc`）程序化工具调用时守卫都生效；开启时这些工具在 `run_code` 内调用，被拒绝的调用在其中以 `PTC_TOOL_BLOCKED` 失败，拒绝原因会交给模型。
- MiniMax Code 市场提交目前不接受 Hook 包，因此本集成通过上述本地 hooks 与 MCP 文件安装。

## 升级与卸载

重新运行安装命令即可升级。升级若改变了 hook 命令，正在运行的 MiniMax Code 会话会在下一个提示词时再次触发 `SessionStart`，画像会因此再注入一次。卸载请运行：

```bash
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness mcode
```

Windows 上运行：`& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness mcode`。

卸载只移除 OpenViking 的 hook 条目、`openviking` MCP 服务、它安装的技能以及运行时文件。`hooks.json` 与 `mcp.json` 中的其他 hook、MCP 服务和字段都会保留。卸载会把 `hooks.json` 的 `enabled` 恢复为安装前的值（安装前没有该字段则删除）；若之后你已把它改为 `false`，则保持不变。`hooks.json` 本身不会被删除；在从未为 MiniMax Code 安装过 OpenViking 的机器上卸载，不会改动这两个文件。

## 故障排查

| 现象 | 原因与处理 |
|------|------------|
| Hooks 不运行 | 用户 hooks 文件缺少 `enabled: true`，或条目过期。重新运行安装器并开启新会话。 |
| MCP 工具未出现 | 检查 `$MINIMAX_DATA_DIR/mcp.json` 中的 `openviking` 服务，然后开启新会话。 |
| 同一轮被捕获两次 | 旧安装留下了重复的 hook 条目。先卸载再安装。 |
| MCP 连不上 | 检查 `~/.openviking/ovcli.conf` 中的 URL/API Key，然后开启新会话。 |
| 需要详细诊断 | 在 `~/.openviking/ovcli.conf` 的 `plugin.mcode` 下设置 `"debug": true`（环境变量 `OPENVIKING_DEBUG=1` 不会传到 hook），运行一轮对话后查看 `~/.openviking/logs/mcode-hooks.log`。 |

## 参见

- [能力参考](plugin-development.md)
- [鉴权](../operate/security/authentication.md)
- [源码：examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
