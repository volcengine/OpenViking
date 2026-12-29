---
description: 注册 Streamable HTTP MCP Server、将远程工具挂载为 viking:// 下的实时上下文节点，并通过 CLI、Context as Code 与 Studio 持续编排与同步。
---

# 实时上下文

**实时上下文（Live Context）** 将远程 MCP Tool 与固定参数绑定为 `viking://resources/...` 下可检索的 Markdown 节点。Agent 像查找普通资料一样检索并完整读取该节点时，OpenViking 会自动解析凭据、调用上游 MCP Tool，并返回节点定义及 `## Live Result` 下的实时结果。

- **高频、参数稳定的查询**（项目进度、待处理队列、服务指标）适合预先挂载为实时节点，Agent 无需关心上游地址、凭据和参数格式。
- **低频、参数随问题变化的查询**或写操作工具，适合通过 `find_mcp_tools` 和 `invoke_mcp_tool` 动态发现并调用。

完整 REST 接口、SDK 方法与公共 MCP 凭据提取机制见[实时上下文与 MCP API](../reference/api/live-context-and-mcp.md)；将外部 MCP 客户端接入 OpenViking 见 [MCP 客户端](../agents/mcp.md)。

## 核心模型与安全边界

```text
远程 Streamable HTTP MCP Server
        |  ov mcps validate / add / sync
        v
Tool Catalog：viking://~/tools/<server>/<tool>.json
          或  viking://agent/tools/<server>/<tool>.json
        |  ov mcps mount + 预设参数
        v
实时节点：viking://resources/<project>/<node>.md
        |  完整读取（offset=0, limit=-1）
        v
OpenViking 解析凭据 -> 调用上游 Tool -> 在 ## Live Result 下追加原生结果
```

前提与安全边界：
- **仅支持 Streamable HTTP**：仅接入 Streamable HTTP MCP Server；明文 HTTP 不加密传输，需自行评估凭据与工具数据暴露风险。
- **命名约束**：Server 名称仅允许字母、数字、`_`、`-`（最长 64 字符）；Tool 名称须为合法 OpenViking 文件名。
- **受管目录**：`viking://~/tools`（用户私有）与 `viking://agent/tools`（账号共享）为受管目录，禁止通过普通内容写入（含批量写入）及 `mkdir`、`rm`、`cp`、`mv` 修改，请使用 `ov mcps`。
- **共享 MCP 管理权限**：普通用户可以注册共享 MCP，但只有创建者或账号管理员可以同步、删除；其他用户可以发现和调用。该规则不受资源 ACL 开关影响。
- **凭据隔离**：Header 与 URL 查询参数中的凭据会自动提取至调用者 Privacy 空间；公共 MCP 的每位调用者需配置各自凭据。始终通过环境变量传入密钥，切勿提交到仓库。
- **不自动重试**：实时读取与 `invoke` 可能产生外部副作用，结果未知时不会自动重试（描述文件中的 `retry` 块为预留元数据）。
- **Schema 校验与受管状态**：挂载参数按 `inputSchema` 校验；挂载关系同时按账号记录在工作区 SQLite 数据库 `_system/live_context/live_context_nodes.db` 中，请勿手工编辑已挂载节点的 Markdown 文件。

## 本地样例快速上手

下面挂载一个本地 `project_status` 工具，把后端待处理反馈数从 `3` 改为 `1`，验证无需重新挂载即可读到最新数据。

### 前置条件

- 支持实时上下文的 OpenViking 服务与 CLI（运行 `ov mcps --help`、`ov health`、`ov mcps list` 确认）。`api_key` 模式下需使用具备 `viking://resources/` 写权限的 User 或 Admin Key（Root Key 不用于数据操作）。
- Python 3.10+ 与 [uv](https://docs.astral.sh/uv/getting-started/installation/)。若 OpenViking 运行在容器或远端，请使用服务端可达的 Streamable HTTP 地址替代 `127.0.0.1`。

### 1. 启动样例服务、验证并挂载

下载[实时上下文样例包](/quickstart/live-context-demo-v1.zip)并启动本地 MCP 服务（默认监听 `http://127.0.0.1:8765/mcp`，端口占用时可传 `--port 18765`）：

```bash
unzip live-context-demo-v1.zip
cd live-context-demo
uv run live-context-demo.py
```

在同目录另开终端，验证连通性、注册 Server 并挂载节点：

```bash
ov mcps validate '{"mcpServers":{"onboarding-live-v1":{"url":"http://127.0.0.1:8765/mcp"}}}'
ov mcps add '{"mcpServers":{"onboarding-live-v1":{"url":"http://127.0.0.1:8765/mcp"}}}' --wait
ov mcps show onboarding-live-v1

ov mcps mount \
  viking://~/tools/onboarding-live-v1/project_status.json \
  viking://resources/onboarding-live-context-v1/status.md \
  --title "Lighthouse 待处理反馈" \
  --description "查询灯塔（Lighthouse）演示项目当前的待处理反馈数量。" \
  --args '{"project":"Lighthouse"}' \
  --wait

ov mcps mounts --mcp onboarding-live-v1
```

### 2. 检索、读取、修改数据源并再次读取

```bash
# 按业务问题检索，无需知道上游工具名
ov find "Lighthouse 项目现在有多少条待处理反馈？" \
  --uri viking://resources/onboarding-live-context-v1

# 完整读取会调用上游工具 -> 返回 pending_feedback: 3
ov read viking://resources/onboarding-live-context-v1/status.md

# 修改本地数据源，再读同一 URI -> 返回 pending_feedback: 1
printf '%s\n' '{"pending_feedback":1}' > status.json
ov read viking://resources/onboarding-live-context-v1/status.md
```

“实时”意味着每次完整读取按需查询上游，上游不会主动推送变更，Agent 已生成的历史回答也不会自动刷新。

体验结束后，一次删除样例 MCP 和关联实时上下文节点：

```bash
ov mcps remove onboarding-live-v1 --unmount
```

## 管理 Server、同步与挂载（`ov mcps`）

### 个人空间与账号共享空间

`ov mcps add` 默认注册到个人 `viking://~/tools`，传 `-p viking://agent/tools` 可共享给账号内所有用户。推荐结合 `jq` 与环境变量构造 JSON，避免密钥落盘：

```bash
MCP_TOKEN='replace-me'
ov mcps add -p viking://agent/tools --wait "$(jq -cn \
  --arg token "$MCP_TOKEN" \
  '{mcpServers:{weather:{url:"https://mcp.example.com/mcp",headers:{Authorization:("Bearer " + $token)}}}}')"
```

空间解析规则：
- 未传 `-p` 时，`ov mcps list` 与 `ov mcps find` 合并个人与共享空间。
- 未传 `-p` 时，`show`、`status`、`sync`、`remove` 优先查找个人 Server，仅在个人空间不存在同名 Server 时回退到共享空间（个人 Server 权限或连接错误不会回退）。显式指定 `-p` 会禁用回退。
- `ov mcps mounts` 始终查询两个空间，指定 `--mcp <name>` 时也一样；`-p/--uri` 按实时上下文节点 URI 或目录过滤，不用于选择 tools 根目录。MCP 注销后仍可查询其残留挂载。

### 同步上游工具变更

上游 Tool 定义更新后执行同步（加 `--wait` 等待索引刷新）：

```bash
ov mcps sync -p viking://agent/tools weather --wait
ov mcps mounts --status REVIEW,INVALID,REMOVED,UNKNOWN
```

`revision` 覆盖完整工具定义，`input_revision` 根据工具名与 `inputSchema` 计算（仅改描述或输出 schema 不会触发挂载告警）。`sync` 不会自动删除受影响节点，需人工或 CaC 显式处理：

| 挂载状态 | 含义 | 处理建议 |
| --- | --- | --- |
| `VALID` | `input_revision` 与本地 Catalog 一致 | 无需处理 |
| `REVIEW` | `input_revision` 已变更，但预设参数仍满足新 schema | 复核语义变化后重新挂载确认 |
| `INVALID` | 预设参数不再满足新 schema | 修正参数并重新挂载 |
| `REMOVED` | 上游已删除该工具 | 改绑替代工具或 `ov mcps unmount` |
| `UNKNOWN` | 无法检查本地工具定义 | 检查 Server 注册并重新同步 |

### 删除 Server

`ov mcps remove <name> [-p <tools-root>]` 在存在关联挂载时返回 `CONFLICT`，拒绝删除。加 `--unmount` 后，先删除全部关联实时上下文节点和挂载记录，再删除 MCP；其他空间的同名 MCP 不受影响。

```bash
ov mcps remove -p viking://agent/tools weather --unmount
```

## 读取语义与 Agent 动态发现

实时调用**仅在完整读取时触发**（REST/CLI 的 `offset=0, limit=-1` 或 MCP 默认 `read`）：

- **无副作用浏览**：`find`、`search`、`list`、`tree`、分页读取以及原始读取（`read?raw=true` / `read(raw=true)`）只返回描述文件，**不会**调用上游工具。
- **只读保护**：未声明 `annotations` 的工具默认按只读处理；声明 `readOnlyHint: false` 或 `destructiveHint: true` 的工具不能通过 `read` 执行（错误中返回挂载 URI 和参数供显式调用）。
- **动态发现与调用**：CLI 提供 `ov mcps find "<查询>"` 与 `ov mcps invoke <tool-uri> --args '{...}'`；OpenViking MCP 端点向 Agent 暴露 `find_mcp_tools(query, limit=10)` 和 `invoke_mcp_tool(tool_uri, arguments={}, timeout_seconds=None)`（默认超时 60 秒），不暴露注册、同步或挂载等控制面操作。

## 声明式编排：Context as Code 与 Studio

### Python SDK 与 `ContextArranger`

Python、Go 与 TypeScript SDK 均支持注册、发现、调用、单条/批量挂载（`batch_mount_mcp_tools` / `batch_unmount_mcp_tools`）和同步。Python 额外提供 **Context as Code（CaC）** 编排器 `ContextArranger`：

```python
import os
from openviking_sdk import ContextArranger, SyncHTTPClient

client = SyncHTTPClient(
    url=os.environ.get("OPENVIKING_URL", "http://127.0.0.1:1933"),
    api_key=os.environ.get("OPENVIKING_API_KEY"),
)
client.initialize()

arranger = ContextArranger(
    client,
    name="weather-live-context",
    root_uri="viking://resources/arrange",
)
arranger.live_context(
    "beijing-weather.md",
    tool_uri="viking://agent/tools/weather/current.json",
    title="北京天气",
    arguments={"city": "Beijing"},
    tags=["domain=weather"],
)
arranger.file(
    "weather-guide.md",
    content="# 天气查询指南\n\n使用 beijing-weather.md 查询北京当前天气。\n",
    tags=["domain=weather"],
)
raise SystemExit(arranger.main())
```

执行自带 CLI 工作流：

```bash
python arrange.py plan --output json
python arrange.py apply --dry-run
python arrange.py apply --wait
python arrange.py apply --prune --wait
```

`ContextArranger` 规则：
- `file(path, content, tags=...)` 声明静态文本文件，支持 Markdown；`live_context(...)` 声明 MCP 实时节点，同一个 arrangement 可以混合管理两者。
- 静态文件按声明内容完整写入，内容或标签变化时更新；实际文件内容被手工修改时也会在 `plan` 中显示为 `UPDATE`。
- `plan` 计算 `CREATE`、`UPDATE`、`DELETE`、`UNCHANGED`（加 `--show-unchanged` 展示）和 `CONFLICT`（目标存在但不归当前编排实例（arrangement）管理）。
- `apply` 默认只创建与更新，将待删节点标为 `PENDING DELETE`；显式传 `--prune` 才会删除归属当前编排实例（由 `ov-cac-owner`、`ov-cac-kind` 与指纹标签标识）的多余节点。
- `root_uri` 支持账号共享的 `viking://resources` 或规范化的用户私有 `viking://user/<user_id>/resources`。请勿让两个声明不同的编排实例在重叠目录下使用相同名称。

一个 `ContextArranger` 只管理自己 `root_uri` 下、带有其 owner 标签的静态文件和实时节点。静态文件与实时节点不能在同一 URI 上直接互换类型，必须先删除原资源再重新声明。

### Studio Arranger

OpenViking Studio 的 **Arranger** 页面复用同一套 API 与挂载库：
- 浏览并语义检索已同步工具，按 `inputSchema` 填参数、维护节点，并在上下文图中查看 Tool 与节点映射。
- 变更前预检目标路径，按连接和身份缓存最近 20 个路径；重命名、移动或复制目录时自动同步其下实时节点挂载。
- 基于本地 Tool Catalog 按状态着色（绿色表示正常、黄色表示待复核、红色表示失效或已移除、灰色表示未知），每 15 秒自动刷新目录与挂载状态（实时工具结果需手动刷新）。

## 常见问题

| 现象 | 常见原因 | 处理方法 |
| --- | --- | --- |
| `validate` 或 `add` 失败 | 非 Streamable HTTP、服务端无法访问目标 URL（如容器内访问 `127.0.0.1`）或 Header 错误 | 从 OpenViking 服务端确认网络连通性后重试 `ov mcps validate` |
| `ov find` 查不到挂载节点 | 后台索引尚未完成或 `--uri` 范围不匹配 | 用 `ov mcps mounts` 核对挂载，等待索引（`--wait`）并核对查询范围 |
| `ov read` 只返回描述文件 | 使用了分页参数或 `raw=true` | 改用不带分页的完整 `ov read <uri>` |
| `ov read` 报工具非只读 | 工具声明了 `readOnlyHint: false` 或 `destructiveHint: true` | 改用 `ov mcps invoke` 或 MCP `invoke_mcp_tool` 显式调用 |
| CaC 报 `CONFLICT` 或未删除节点 | 目标非当前编排实例（arrangement）托管，或未传 `--prune` | 更换 URI / 显式迁移；核对 `PENDING DELETE` 后执行 `apply --prune` |

## 相关文档

- [实时上下文与 MCP API](../reference/api/live-context-and-mcp.md) — 完整 REST 接口、SDK 方法与凭据机制
- [MCP 客户端](../agents/mcp.md) — 将外部 Agent 连接到 OpenViking MCP 端点
- [Agent 接入](../agents/onboarding.md) — 让 Agent 自动检索并读取实时节点
- [CLI 入门](../getting-started/cli.md)与 [Web Studio](../getting-started/studio.md) — 安装 `ov` CLI 与使用 Studio
