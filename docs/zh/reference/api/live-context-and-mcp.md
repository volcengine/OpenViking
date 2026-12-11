---
description: 注册、同步、挂载和调用 MCP 服务及实时上下文能力的接口参考。
---

# MCP 与实时上下文 API

本页提供在 OpenViking 中注册 Streamable HTTP MCP Server、语义检索工具目录、代理调用工具及挂载实时上下文节点的 HTTP 与 SDK 契约。所有路径以 `/api/v1/mcps` 开头，遵循[标准响应格式](overview.md)。本页不涉及 OpenViking 对外提供给外部 MCP 客户端的接口，也不涉及 VikingBot 的 `bot.tools.mcp_servers`。

## 核心约束

- **协议协商**：仅支持 Streamable HTTP（`http://` / `https://`）。自动发现 MCP `2026-07-28` 并在旧服务上回退至初始化握手；`protocol_version` 返回实际协商版本（未上报身份时 `server_info: null`）。
- **空间与命名**：Server 名称仅允许 `[A-Za-z0-9_-]`（≤ 64 字符）；工具名须为合法文件名。`target_uri` 仅接受 `viking://~/tools`（个人，默认）或 `viking://agent/tools`（账号共享）。按名称操作（`GET /{name}`、`GET /status`、`POST /{name}/sync`、`DELETE /{name}`、带 `mcp` 的 `GET /mounts`）未指定时个人优先、缺失再回退共享（已命中个人后遇权限/凭据/连接错误不回退）；显式指定则不回退。列表和检索合并双空间（返回 `root_uri` / `root_uris`）。两处 tools 根目录为受管目录，不可用普通文件系统操作修改。
- **凭据隔离**：注册时自动将机密 Header（`Authorization`、`X-API-Key`、`Cookie` 及机密识别值）和机密 URL 查询参数（`key`、`*api_key*`、`*token*`、`*secret*`、`*password*` 及机密识别值）提取至当前用户的 Privacy（`credential/mcp.{user|agent}.<name>` 及 `.query`），注册表仅存相对引用（如 <code v-pre>{{ov_privacy:viking://~/privacy/credential/mcp.agent.&lt;name&gt;#/values/Authorization}}</code>），并将查询串从存储的 `url` 剥离至响应字段 `query_params`。公共 MCP 的各调用方须自行配置对应 Privacy（缺失报 `NOT_FOUND`，不共享）。Privacy 轮换下次连接即生效，无需 `sync`；删除 MCP 保留 Privacy 与已挂载节点。
- **超时语义**：`wait` 控制后台索引等待；`timeout_seconds` 控制单次上游工具调用超时。

## 端点总览

| 方法 | 路径 | 用途 |
|------|------|------|
| POST | `/api/v1/mcps/validate` | 校验连接、协商协议并发现工具，不保存配置 |
| POST | `/api/v1/mcps` | 注册 Server、提取凭据并发布工具目录 |
| GET | `/api/v1/mcps` | 列出已注册 Server（`?target_uri=`） |
| GET | `/api/v1/mcps/{name}` | 查看 Server 元数据及当前工具定义（`?target_uri=`） |
| GET | `/api/v1/mcps/status?name={name}` | 探测上游可达性与协商协议版本（`&target_uri=`） |
| POST | `/api/v1/mcps/{name}/sync` | 同步上游工具目录并报告受影响挂载 |
| DELETE | `/api/v1/mcps/{name}` | 删除 Server 注册与工具目录（`?target_uri=`） |
| POST | `/api/v1/mcps/find` | 语义检索已注册工具 |
| POST | `/api/v1/mcps/invoke` | 通过 OpenViking 注入调用方凭据并调用工具 |
| POST | `/api/v1/mcps/mount` | 创建或替换单个 Markdown 实时上下文节点 |
| POST | `/api/v1/mcps/batch-mount` | 批量创建或替换实时上下文节点 |
| DELETE | `/api/v1/mcps/mount?node_uri={node_uri}` | 卸载并删除单个实时上下文节点（`&wait=`） |
| POST | `/api/v1/mcps/batch-unmount` | 批量卸载并删除实时上下文节点 |
| GET | `/api/v1/mcps/mounts` | 查询挂载列表及本地计算的兼容性状态 |

## MCP Server 生命周期

### 校验、注册、查看、同步与删除

- **`POST /api/v1/mcps/validate`** 直接探测原生 `name`、`url`、`headers`，不读写 Privacy 或存储。**`POST /api/v1/mcps`** 提取/解析 Privacy 凭据并发布工具（重名报 `ALREADY_EXISTS`，未知字段报 `INVALID_ARGUMENT`）。
- **`GET /api/v1/mcps`**、**`GET /api/v1/mcps/{name}`** 与 **`GET /api/v1/mcps/status?name={name}`** 均支持可选 `?target_uri=`。查看接口额外返回 `tools[]`（`uri`、`server`、`address`、`revision`、`input_revision`、`tool`）；状态接口连接失败时仍返回 HTTP `200`（检查 `result.status: "running" | "error"`）。
- **`POST /api/v1/mcps/{name}/sync`**（可选体 `{"target_uri"?: string, "wait"?: bool}`）刷新目录（`changes.changed` 按 `input_revision` 判定），不自动改写挂载，并在 `affected_mounts[]` 标记 `REVIEW`（参数仍合法）、`INVALID`（不再符合新 schema）或 `REMOVED`（工具已删除）。
- **`DELETE /api/v1/mcps/{name}`**（可选 `?target_uri=`）删除注册与工具目录，但保留已挂载节点（建议先卸载）。

**`POST /api/v1/mcps` 请求体**（`validate` 仅接受 `name`、`url`、`headers`）

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `name` | string | 是 | — | Server 名称（`[A-Za-z0-9_-]`，≤ 64 字符） |
| `url` | string | 是 | — | Streamable HTTP 地址（注册时提取查询参数中的凭据） |
| `headers` | object | 否 | `{}` | 原生 HTTP Header（或显式 Privacy 引用） |
| `target_uri` | string | 否 | `viking://~/tools` | `viking://~/tools` 或 `viking://agent/tools` |
| `wait` | boolean | 否 | `false` | 是否等待工具目录索引完成 |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/validate \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"}}'

curl -X POST http://localhost:1933/api/v1/mcps \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"},"target_uri":"viking://agent/tools","wait":true}'

curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/status?name=weather&target_uri=viking%3A%2F%2Fagent%2Ftools"
curl -X POST http://localhost:1933/api/v1/mcps/weather/sync \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" -d '{"target_uri":"viking://agent/tools","wait":true}'
curl -X DELETE -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools"
```

**Python SDK**

```python
client.validate_mcp("weather", "https://mcp.example.com/mcp", headers=headers)
client.add_mcp("weather", "https://mcp.example.com/mcp", headers=headers, target_uri="viking://agent/tools", wait=True)
status = client.get_mcp_status("weather", target_uri="viking://agent/tools")
synced = client.sync_mcp("weather", target_uri="viking://agent/tools", wait=True)
client.remove_mcp("weather", target_uri="viking://agent/tools")
```

**TypeScript SDK**

```typescript
await client.validateMCP("weather", "https://mcp.example.com/mcp", headers);
await client.addMCP("weather", "https://mcp.example.com/mcp", headers, { wait: true, targetUri: "viking://agent/tools" });
const status = await client.getMCPStatus("weather", "viking://agent/tools");
const synced = await client.syncMCP("weather", { targetUri: "viking://agent/tools", wait: true });
```

**Go SDK**

```go
_, err := client.ValidateMCP(ctx, "weather", "https://mcp.example.com/mcp", headers)
res, err := client.AddMCP(ctx, "weather", "https://mcp.example.com/mcp", headers, &openviking.WaitOptions{Wait: true, TargetURI: "viking://agent/tools"})
```

```json
{
  "status": "ok",
  "result": {
    "name": "weather", "synced": true, "protocol_version": "2026-07-28", "tool_count": 1,
    "changes": {"added": [], "changed": ["current"], "unchanged": [], "removed": ["forecast"]},
    "affected_mounts": [{"node_uri": "viking://resources/weather/current.md", "tool": "current", "status": "REVIEW"}]
  }
}
```

## 工具发现与调用（`POST /api/v1/mcps/find`、`POST /api/v1/mcps/invoke`）

| 端点 | 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `POST /api/v1/mcps/find` | `query` / `limit` / `target_uri` | string / int / string | 仅 `query` | `10` / 双空间 | 语义检索工具（`limit` 1–100）；返回含 `inputSchema` 的完整上游 `tool` 定义 |
| `POST /api/v1/mcps/invoke` | `uri` / `arguments` / `timeout_seconds` | string / object / number | 仅 `uri` | `{}` / `60` | 校验 `arguments`、注入调用方凭据并直连调用（不自动重试）；原样返回 MCP `CallToolResult`（HTTP `200` 仍须检查 `isError`） |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/find \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" -d '{"query":"查询城市天气","limit":5}'
curl -X POST http://localhost:1933/api/v1/mcps/invoke \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"uri":"viking://agent/tools/weather/current.json","arguments":{"city":"Beijing"},"timeout_seconds":120}'
```

**Python SDK**

```python
found = client.find_mcp_tools("查询城市天气", limit=5)
out = client.invoke_mcp_tool("viking://agent/tools/weather/current.json", {"city": "Beijing"}, timeout_seconds=120)
```

**TypeScript SDK**

```typescript
const found = await client.findMCPTools("current weather", 5);
const out = await client.invokeMCPTool("viking://agent/tools/weather/current.json", { city: "Beijing" }, 120);
```

```json
{"status": "ok", "result": {"content": [{"type": "text", "text": "Beijing: 18 C, clear"}], "isError": false}}
```

## 实时上下文挂载

### 挂载、查询与卸载

`POST /api/v1/mcps/mount` 创建/替换 `.md` 实时上下文节点并自动附加 `node_type=live_context`。`POST /api/v1/mcps/batch-mount` 请求体为 `{"mounts": [<不含 wait 的单项对象>], "wait": false}`（SDK：`batch_mount_mcp_tools` / `batchMountMCPTools` / `BatchMountMCPTools`）。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `tool_uri` | string | 是 | — | 已注册工具 URI |
| `node_uri` | string | 是 | — | 以 `.md` 结尾的目标 Viking URI |
| `title` | string | 是 | — | 非空节点标题 |
| `description` | string\|null | 否 | `null` | 节点说明 |
| `timeout_seconds` | integer | 否 | `60` | 正整数单次调用超时 |
| `arguments` | object | 否 | `{}` | 按 `inputSchema` 校验的预设参数 |
| `tags` | string[]\|null | 否 | `null` | 检索标签（省略/`[]` 保留原标签；始终写入 `node_type=live_context`） |
| `wait` | boolean | 否 | `false` | 是否等待节点索引（批量接口位于外层） |

- **`GET /api/v1/mcps/mounts`**：支持可选 `mcp`、`tool`、`target_uri` 及逗号分隔的 `status`（`VALID`、`REVIEW`、`INVALID`、`REMOVED`、`UNKNOWN`）。基于本地已同步定义计算，不连上游；`tags` 读取自向量索引。返回 `mounts[]`、`total`、`matched_total`、`counts`。
- **`DELETE /api/v1/mcps/mount?node_uri={node_uri}`**（`&wait=true`）与 **`POST /api/v1/mcps/batch-unmount`**（`{"node_uris": [...], "wait": false}`）：删除挂载记录与 `.md` 节点。
- **批量契约**：空批次或重复 URI 直接返回 `INVALID_ARGUMENT`；否则返回 HTTP `200`，含 `mounts`/`unmounts`、`total`、`succeeded`、`failed`（`node_uri`、`code`、`message`、`applied`）与 `not_attempted`。挂载记录保存连续失败两次时整批中止并返回 `PROCESSING_ERROR`（`reconciliation_required: true`）。
- **实时读取规则**：读取已挂载 `.md` 节点时，对只读工具（缺失 annotations 默认按只读处理）自动执行并追加 `## Live Result`。`read?raw=true` 与分页读取跳过执行。`annotations.readOnlyHint: false`、`destructiveHint: true`、上游 `isError: true` 或非文本/结构化输出返回 `PROCESSING_ERROR`（写工具请显式调用 `/invoke`）。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/mount \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"北京实时天气","arguments":{"city":"Beijing"},"wait":true}'

curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/mounts?mcp=weather&status=INVALID,REMOVED"
curl -X DELETE -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/mount?node_uri=viking%3A%2F%2Fresources%2Flive%2Fweather-beijing.md&wait=true"
```

**Python SDK**

```python
client.mount_mcp_tool("viking://agent/tools/weather/current.json", "viking://resources/live/weather-beijing.md", "北京实时天气", arguments={"city": "Beijing"}, wait=True)
mounts = client.list_mcp_mounts("weather", tool="current")
client.unmount_mcp_tool("viking://resources/live/weather-beijing.md", wait=True)
```

**TypeScript SDK**

```typescript
await client.mountMCPTool("viking://agent/tools/weather/current.json", "viking://resources/live/weather-beijing.md", "Beijing live weather", { arguments: { city: "Beijing" }, wait: true });
const mounts = await client.listMCPMounts();
```

```json
{
  "status": "ok",
  "result": {"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "input_revision": "sha256-input-revision", "mounted": true}
}
```

## 常见错误

| 错误码 | 常见原因 |
|--------|----------|
| `INVALID_ARGUMENT` | 名称/URL/URI 非法、节点非 `.md`、参数不符合 schema、空批次或批量 URI 重复 |
| `ALREADY_EXISTS` / `CONFLICT` | 同空间重名 Server，或重新注册提交了已轮换凭据字段的历史值 |
| `NOT_FOUND` | Server、工具、挂载或调用方 Privacy 凭据目标/字段不存在 |
| `PERMISSION_DENIED` | 目录/工具 ACL 拒绝，或引用了他人 Privacy |
| `UNAVAILABLE` | 上游连接、协议协商或工具调用失败/超时（不自动重试） |
| `PROCESSING_ERROR` | 实时读取命中非只读工具、上游返回 `isError=true` 或批量挂载记录持久化失败 |

## 相关文档

- [实时上下文接入与编排](../../guides/features/live-context.md)
- [MCP 客户端集成](../../guides/agents/mcp.md)
- [管理、Privacy 与 ACL API](privacy.md)
- [资源与内容 API](content.md)
- [HTTP API 与 SDK 约定](overview.md)
