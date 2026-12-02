# GitHub Copilot 的 Hook 契约（CLI 1.0.118 实测）

VS Code 的 Copilot harness、GitHub Copilot app 和 Copilot CLI 共用同一套 hook
运行时。本文记录的是 Copilot CLI 1.0.118（`@github/copilot`，2026-12-02）实测的
输入、输出与 transcript 形状；VS Code 端读取同一份用户 hook 目录和同一份 MCP
配置，但 VS Code 本身尚未在本仓库的 CI 里实测。

## 接入形态

- Hook 文件：`~/.copilot/hooks/<name>.json`（`COPILOT_HOME` 可覆盖根目录），
  仓库级为 `.github/hooks/*.json`。
- MCP：`~/.copilot/mcp-config.json`，顶层 `mcpServers`，stdio 条目。
- Skills：`~/.copilot/skills/<name>/SKILL.md`。
- 事件名用 camelCase（`sessionStart`、`userPromptSubmitted`、`preToolUse`、
  `agentStop`、`preCompact`、`sessionEnd`）。PascalCase 是 Claude 兼容别名，
  payload 会换成 snake_case，不能混用。

## 事件与输出

`sessionStart`

```json
{"sessionId":"<uuid>","timestamp":1796183413996,"cwd":"/tmp/project","source":"new","initialPrompt":"..."}
```

输出 `{"additionalContext":"..."}`，内容进入模型上下文（实测模型能复述标记文本）。
`source` 标明会话来源；恢复会话与新建会话都会触发。

`userPromptSubmitted`

```json
{"sessionId":"<uuid>","timestamp":1796183414359,"cwd":"/tmp/project","prompt":"..."}
```

输出 `{"additionalContext":"..."}`。实测该内容以
`<system_reminder>...</system_reminder>` 追加到模型看到的 prompt，模型能引用它。
这是本集成逐轮召回的唯一注入通道；`modifiedPrompt` 只对 SDK 编程式 hook 生效。

`agentStop`

```json
{"sessionId":"<uuid>","timestamp":1796183421008,"cwd":"/tmp/project",
 "transcriptPath":"/root/.copilot/session-state/<uuid>/events.jsonl",
 "stopReason":"end_turn","stop_hook_active":false}
```

没有 `lastAssistantMessage`。输出只接受 `decision: "block"`，本集成不阻断轮次，
返回 `{}`。

`preCompact`

与 `agentStop` 同形，`transcriptPath` 可用，另有 `trigger` 和
`customInstructions`。用于压缩前补齐并提交。

`sessionEnd`

```json
{"sessionId":"<uuid>","timestamp":1796183421038,"cwd":"/tmp/project","reason":"complete"}
```

没有 `transcriptPath`。本集成按 `<COPILOT_HOME>/session-state/<id>/events.jsonl`
推导；这是实测的宿主存储布局，不是公开 API。

`preToolUse`

```json
{"sessionId":"<uuid>","timestamp":1796183417822,"cwd":"/tmp/project",
 "toolCallId":"call_...","toolName":"view","toolArgs":{"path":"/tmp/a.txt"}}
```

输出 `{"permissionDecision":"deny","permissionDecisionReason":"..."}` 可拒绝，
返回 `{}` 走正常权限流程。文件工具名是 `view` / `create` / `edit`；
shell 是 `bash` / `powershell`。本集成只拒绝把 `viking://` 当本地路径的文件
工具，shell 命令不拦。

## Transcript

`events.jsonl` 是逐行 JSON，公共字段 `type`、`data`、`id`、`timestamp`、
`parentId`。对话相关类型：

| type | 关键字段 |
|---|---|
| `user.message` | `content`（用户原文）、`transformedContent`（注入召回和宿主提醒后的模型输入）、`messageId`、`turnId` |
| `assistant.message` | `content`、`toolRequests[]`（`toolCallId`、`name`、`arguments`）、`messageId`、`turnId` |
| `tool.execution_complete` | `toolCallId`、`success`、`result.content` |
| `assistant.turn_start` / `assistant.turn_end` | `turnId` |

其余类型（`session.*`、`instruction.update`、`system.message`、`hook.start`、
`hook.end`、usage 记录）不是对话，捕获时跳过。捕获使用 `content` 而不是
`transformedContent`，否则注入的召回块会被当成用户原话再写回去。

按事件 `id` 去重，按文件字节偏移增量读取；文件缩短时从 0 重读并用 id 去重。

## 写入时机

`agentStop` 触发时，本轮最后一条 `assistant.message` 可能还没有落盘，`sessionEnd`
也可能先于最终 flush。实测 `agentStop` 时的文件大小会小于进程结束后的最终大小。
因此：

- `agentStop` 不等待，捕获已经落盘的部分；下一轮 `agentStop` 会补上上一轮的最后一条。
- `sessionEnd` 在读取前等待文件大小稳定（最多 600 ms，连续两次相同即返回），
  以拿到最后一条回答；仍可能遇到宿主 flush 更慢的情况，此时该条留到下次恢复时补。
- `sessionEnd` 在 `agentStop` 之后约 30 ms 触发，常常要去抢 `agentStop` 还握着的
  会话锁。它是终态事件（`terminalCaptureEvents`），一次等锁失败后会继续重试，
  直到拿到锁或宿主按 `timeoutSec`（30 s）终止 hook；不会一次 `capture_lock_timeout`
  就丢掉尾轮和 `commit`。
- 读不到 `events.jsonl` 时，`sessionEnd` 只看之前事件已捕获但尚未提交的轮次：
  有就提交，没有就不发空的 `commit`。

## 未支持

- 子代理采集：宿主有 `subagentStart` / `subagentStop`，共享 dispatcher 没有子代理阶段。
- 宿主级自动压缩：`preCompact` 只做提交，不生成摘要。
- 已弃用的 VS Code Local harness：它用 PascalCase 事件和不同的 payload 形状，
  由 `agent-hook-plugin` 的独立 `vscode` host 处理；本 host 不兼容它。
