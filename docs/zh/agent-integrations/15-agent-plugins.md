# Agent Plugins 1.0 插件包

[Agent Plugins 1.0](https://agent-plugins.org/specification) 是一套与厂商无关的 AI 编码 Agent 插件打包规范。一个插件就是一个普通目录：`plugin.json` 清单、`skills/` 下自动发现的 Agent Skills，以及可选的 `mcp.json` MCP 服务声明。所有符合规范的客户端都以同样的方式加载它 —— 不再需要为每个客户端各写一套接入。

OpenViking 的这个插件包位于仓库的 [`agent-plugins/`](https://github.com/volcengine/OpenViking/tree/main/agent-plugins) 目录。

## 目录结构

```
agent-plugins/
├── plugin.json                          # Agent Plugins 1.0 清单（name: openviking）
├── mcp.json                             # 一个 stdio MCP server："openviking"
├── servers/
│   ├── mcp-proxy.mjs                    # stdio -> streamable-HTTP 代理，转发到服务端 /mcp
│   └── shared/                          # 由 examples/agent-hook-plugin/lib 生成
├── skills/openviking-memory/SKILL.md    # 教模型完成「召回 + 沉淀」闭环
├── skills/ov-experience-memory/SKILL.md # 检索并应用以往任务的 Experience
├── skills/ov-memory-troubleshoot/SKILL.md # 追溯记忆问题的会话依据
├── skills/openviking-skills/SKILL.md    # 查找、使用、创建和共享 OpenViking 中的 skill
└── plugin.test.mjs                      # node --test 规范一致性校验
```

零 npm 依赖 —— 代理和测试只用 Node.js 标准库（需要 Node 18+ 以获得全局 `fetch`）。

## 安装

1. 准备一个可访问的 OpenViking 服务。还没有的话，先按 [快速开始](../getting-started/02-quickstart.md) 部署；本地默认端点是 `http://127.0.0.1:1933`。
2. 让你的 Agent Plugins 客户端指向 `agent-plugins/` 目录。各客户端的安装命令或插件目录不同，请查阅其文档。加载时客户端会：
   - 按 `mcp.json` 注册名为 `openviking` 的 MCP server，以 stdio 方式运行 `node <plugin>/servers/mcp-proxy.mjs`；
   - 从 `skills/` 发现 `openviking-memory`、`ov-experience-memory`、`ov-memory-troubleshoot` 和 `openviking-skills` 技能。
3. 配置凭据（见下节）后开始会话。通过 `tools/list` 查看服务端提供的工具，例如 `find`、`search`、`read`、`list`、`remember` 和 `add_resource`。当前开源版用 `rm` 删除、用 `mv` 移动或重命名普通资源和记忆。部分旧版或商业版可能只提供 `forget` 用于删除。详见 [MCP 工具与协议](../guides/06-mcp-integration.md)。

## 为什么用 stdio 代理，而不是 `streamable-http`

OpenViking 服务端本身在 `/mcp` 上就是 streamable HTTP，但 `mcp.json` 里直接写 `streamable-http` 条目无法做到可移植：服务地址因部署而异（有人是 localhost，有人是远端），而规范禁止把凭据写进静态 `headers`。stdio 代理同时解决这两点 —— 它在运行时从与 `ov` CLI 相同的本地来源解析 URL 和 API Key，逐请求注入，再把 JSON-RPC 原样通过 streamable HTTP 转发。

## 凭据解析顺序

该包按以下来源解析凭据，优先级从高到低，与 CLI 共用凭据文件；插件专用的回退规则列在下面：

1. 环境变量：`OPENVIKING_URL`（或 `OPENVIKING_BASE_URL`）、`OPENVIKING_MCP_URL`、`OPENVIKING_API_KEY`（或 `OPENVIKING_BEARER_TOKEN`）、`OPENVIKING_ACCOUNT`、`OPENVIKING_USER`、`OPENVIKING_PEER_ID`、`OPENVIKING_AUTH_MODE`
2. `~/.openviking/ovcli.conf`（`url`、`api_key`、`account` / `account_id`、`user` / `user_id`、`actor_peer_id` / `peer_id`），其后是它的 `plugin.agent_plugins` 与共享 `plugin` 键（`apiKey`、`accountId`、`userId`、`authMode`）—— 可用 `OPENVIKING_CLI_CONFIG_FILE` 覆盖路径
3. `~/.openviking/ov.conf` 的 `agent_plugins` 段（`apiKey`、`accountId`、`userId`、`peerId`、`authMode`）—— 可用 `OPENVIKING_CONFIG_FILE` 覆盖路径
4. `~/.openviking/ov.conf` 的 `server` 段（`url`，或 `host` / `port`，以及 `root_api_key`）
5. 默认值：`http://127.0.0.1:1933`，不鉴权（本地模式）

`OPENVIKING_MCP_URL` 覆盖的是推导出的 `<url>/mcp` 端点，而不是 base URL。

`OPENVIKING_CREDENTIAL_SOURCE`（或 `OPENVIKING_CREDENTIALS_SOURCE`）把整条链钉在某一端：`env` 只认环境变量，`cli`（同义写法还有 `ovcli` / `file` / `config`）只认 ovcli.conf。默认的 `auto` 在 ovcli.conf 带凭据、且上面这些环境变量一个都没设时钉向 ovcli.conf，否则按整条链解析。钉在 ovcli.conf 时，环境变量里的凭据和 `OPENVIKING_MCP_URL` 会被跳过。key 仍依次回落到 `plugin` 键、`agent_plugins` 段，最后是 `server.root_api_key`，所以只写了 `url` 的旧安装仍能用原来的 key；account 和 user 只回落到 `plugin` 键。`env` 模式两个文件都不读。

`~/.openviking/ovcli.conf`:

```json
{
  "url": "https://openviking.example.com",
  "api_key": "your-api-key"
}
```

`/mcp` 应使用 User/Admin Key。保留 `server.root_api_key` 的兼容回退，不代表 root Key 可以访问 MCP。

配置文件的改动会被运行中的代理自动读取，无需重启。

调试：设置 `OPENVIKING_DEBUG=1`，日志以 JSON Lines 写入 `~/.openviking/logs/agent-plugins.log`（路径可用 `OPENVIKING_DEBUG_LOG` 覆盖）。`OPENVIKING_TIMEOUT_MS` 可调整默认 15s 的单请求超时。

## 能力边界：规范不含 hooks

Agent Plugins 1.0 只覆盖 skills 和 MCP servers；hooks、commands、agents 被有意排除在本版本之外，因为它们在各客户端之间语义差异太大。因此这个包提供的是**可移植的召回 + 写入能力面**，由模型驱动而非生命周期事件驱动：**自动会话捕获和 prompt 前自动召回不在此范围内**。

作为补偿，内置的 `openviking-memory` 技能直接把这套闭环教给模型 —— 动手前用 `search` 的 `mode="context"` 按用户原话召回，需要精确细节时再用 `read` / `grep`；回复前用 `remember` 沉淀长期有效的信息，也可以用 `write` / `edit`（`write` / `edit` 只用于模型自己撰写的文件，不能拿来存用户交来的文件、URL 或 skill），并给出使用召回内容时的优先级与安全规则。

内置的 `ov-experience-memory` 技能让模型在执行类任务前检索 `viking://~/memories/experiences`，并读取适用的 Experience 文件。在这个包里它只做检索：没有会话捕获，这些读取不会关联回所用的 Experience，也不会产生新的轨迹。它检索到的 Experience 来自会捕获会话的 harness。

内置的 `openviking-skills` 技能覆盖存放在 OpenViking 里的 skill 本身：用 `find(context_type="skill")` 查找、读取并按 `SKILL.md` 执行、用 `add_skill` 新建或替换、从 Git 或本地文件夹安装、共享给整个账号，以及把本地 skill 目录迁入 OpenViking。这里没有会话启动 hook，也就没有 `<available-skills>` 清单，所以该技能让模型自己检索 skill，而不是从清单里读。

**如果你的 harness 支持 hooks 机制，推荐使用专属插件。** hook 驱动的召回与捕获不需要模型调用工具，也不依赖模型「想起来要记」。本 Agent Plugins 包适用于没有 hooks 的 harness，或你希望用同一个包覆盖多个客户端的场景。

Claude Code、Codex、Cursor、TRAE / TRAE CN、ZCode、OpenCode、pi 共用同一个安装脚本。它会询问要安装的 harness 和 OpenViking 凭据，所有步骤幂等，重复运行安全：

连接托管实例时，选择 **OpenViking 托管服务**，再选择服务商：

- **Volcengine**：输入服务 API Key，安装器会提供服务地址。
- **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](../guides/27-byteplus-setup.md)。

旧版安装器连接 BytePlus 时使用**自定义 URL**。

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

:::

| Harness | 专属集成 |
|---------|----------|
| Claude Code | [Claude Code 插件](./02-claude-code.md) |
| Codex | [Codex 插件](./04-codex.md) |
| OpenCode | [OpenCode 插件](./10-opencode.md) |
| Cursor | [Cursor 集成](./12-cursor.md) |
| TRAE / TRAE CN | [TRAE 集成](./13-trae.md) |
| pi | [pi Coding Agent 扩展](./11-pi.md) — 使用官方 MCP 客户端，把服务端工具注册为原生工具 |
| OpenClaw | [OpenClaw 插件](./03-openclaw.md) — 独立安装流程 |
| ZCode | [ZCode 集成](./23-zcode.md) |

按规范，客户端专属的集成后续也可以放进同一个包里 —— 使用反向域名命名的目录（如 `com.example.client/`）或清单的 `extensions` 字段 —— 且不会影响其他客户端。

## 开发

```bash
node --test agent-plugins/plugin.test.mjs
```

`plugin.test.mjs` 会校验：清单的 schema URL 及两个清单的规范版本一致、插件 name 规则、清单根字段闭集、semver、每个 `skills/*` 子目录都有带 `name` + `description` frontmatter 且 `name` 与目录同名的 `SKILL.md`、`mcp.json` 引用的文件存在且不逃逸插件根目录，以及包内所有 `.mjs` 都能通过 `node --check`。

`servers/shared/*.mjs` 是 `examples/agent-hook-plugin/lib` 的生成副本 —— 请改共享库后重新执行 `node examples/memory-plugin-shared/sync.mjs`；一旦漂移，`examples/memory-plugin-shared/sync.test.mjs` 会失败。两个测试文件都已接入 CI。

## 参见

- [集成能力参考](./16-capability-reference.md)
