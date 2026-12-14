# MCP 与实时上下文 API

注册 Streamable HTTP MCP Server、同步并语义检索其工具目录、通过 OpenViking 代理调用工具，以及将工具挂载为实时上下文节点。只读挂载工具在 `read` 时透明执行；显式声明为非只读或破坏性的工具需显式调用。所有接口均使用[通用响应信封](01-overview.md#响应格式)。

> **适用范围**：仅涵盖 **OpenViking-registered MCP Servers**（工具发现、代理调用和实时上下文挂载），不涵盖对外提供给 MCP Client 的 **OpenViking MCP Interface**，也不涵盖 `bot.tools.mcp_servers` 下配置的 **VikingBot-connected MCP Servers**。

## 使用前提与空间规则

- **传输与协议**：仅支持 Streamable HTTP（`http://` / `https://`）。代理自动发现 MCP `2026-07-28` 并在连接旧服务时回退传统初始化握手；`protocol_version` 报告协商版本，上游未提供身份时 `server_info` 为 `null`。
- **命名与 URI**：Server 名称仅限 `[A-Za-z0-9_-]`（最长 64 字符）；工具名须为合法 OpenViking 文件名；实时上下文 `node_uri` 须为当前账号可访问且以 `.md` 结尾的 Viking URI。
- **受管 tools 目录（`target_uri`）**：仅接受 `viking://~/tools`（个人空间，注册默认）或 `viking://agent/tools`（账号共享空间）。切勿使用普通 `mkdir`/`rm`/`cp`/`mv` 修改 tools 目录。
  - 按名称操作（`GET /{name}`、`GET /status`、`POST /{name}/sync`、`DELETE /{name}` 及带 `mcp` 的 `GET /mounts`）默认个人优先、不存在时才回退共享空间（权限不足、凭据缺失或连接失败不回退）；显式指定 `target_uri` 禁用回退。
  - `GET /mcps`、`POST /mcps/find` 与不带 `mcp` 的 `GET /mounts` 默认合并双空间并保留同名 Server；响应通过 `root_uri`（单空间）或 `root_uris`（双空间）标识归属。
- **超时参数**：`wait` 控制目录或节点写入是否等待后台处理；`timeout_seconds` 控制单次上游工具调用超时。

## 端点总览

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/api/v1/mcps/validate` | 校验连接并发现工具，不保存配置 |
| `POST` | `/api/v1/mcps` | 注册 Server 并发布工具目录 |
| `GET` | `/api/v1/mcps` | 列出已注册 Server |
| `GET` | `/api/v1/mcps/{name}` | 查看 Server 及其当前工具定义 |
| `GET` | `/api/v1/mcps/status?name={name}` | 检查 Server 是否可访问 |
| `POST` | `/api/v1/mcps/{name}/sync` | 同步工具目录并报告受影响挂载 |
| `DELETE` | `/api/v1/mcps/{name}` | 删除 Server 及工具目录 |
| `POST` | `/api/v1/mcps/find` | 语义检索工具 |
| `POST` | `/api/v1/mcps/invoke` | 调用已注册工具 |
| `POST` | `/api/v1/mcps/mount` | 创建或替换单个实时上下文节点 |
| `POST` | `/api/v1/mcps/batch-mount` | 批量创建或替换实时上下文节点 |
| `GET` | `/api/v1/mcps/mounts` | 查询实时上下文挂载及计算状态 |
| `DELETE` | `/api/v1/mcps/mount?node_uri={node_uri}` | 删除单个挂载及其节点 |
| `POST` | `/api/v1/mcps/batch-unmount` | 批量删除挂载及其节点 |

<a id="自动提取凭证与公共-mcp"></a>

## 自动提取凭据与公共 MCP

调用 `POST /api/v1/mcps` 时，认证 HTTP Header（`Authorization`、`X-API-Key`、`Cookie` 及命中 Skills 机密规则的值）与机密 URL 查询参数（非空 `key`、名称含 `api_key`/`token`/`secret`/`password` 或命中机密规则的值）会自动提取到调用者的 [Privacy](10-privacy.md) 存储。普通 Header/参数保留在注册表；机密值仅以相对引用保存（例如 <code v-pre>{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather#/values/Authorization}}</code>），连接时按调用者解析。

- **Privacy 目标**：个人 MCP（`viking://~/tools`）写入 `credential/mcp.user.<name>`（Header）和 `credential/mcp.user.<name>.query`（查询参数）；公共 MCP（`viking://agent/tools`）写入 `credential/mcp.agent.<name>` 和 `credential/mcp.agent.<name>.query`，字段名对应 Header/参数名。持久化后的 `url` 不含查询串，`query_params` 仅在响应中返回并在连接时拼回 URL。
- **显式引用**：Header/查询参数可直接传 <code v-pre>{{ov_privacy:&lt;当前用户&gt;:viking://~/privacy/&lt;category&gt;/&lt;target&gt;#/values/&lt;field&gt;}}</code>（可带 `Bearer ` 前缀）；注册时校验所属权并转为相对引用。
- **公共 MCP 按调用者隔离**：其他用户无需重复注册，只需配置自己的 Privacy（如 `ov privacy upsert credential mcp.agent.weather --field "Authorization=Bearer $WEATHER_MCP_TOKEN"` 或 `mcp.agent.weather.query --field "key=$WEATHER_MCP_TOKEN"`）。缺失目标或字段返回 `NOT_FOUND`，不共享他人凭据。历史明文注册的公共 MCP 需移除后重新注册。
- **轮换与撤销**：沿用 Skills Privacy 规则（保留其他字段、相同值去重、提交已轮换旧值返回 `CONFLICT`）。更新或激活 Privacy 在下次连接生效，无需 `sync`；删除凭据后后续调用失败。删除 MCP 会保留 Privacy 与实时上下文节点。调用时在本地校验参数并直连上游工具，不额外做 `list_tools` 预检；目录/工具 ACL 及上游鉴权正常生效。

## MCP Server 生命周期

### 校验 MCP Server

`POST /api/v1/mcps/validate` · 权限：`USER / ADMIN / ROOT` — 使用原生连接信息测试连通性、协商协议版本并发现工具，不读写 Privacy、注册表或工具目录。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Body | `string` | 是 | - | Server 名称（`[A-Za-z0-9_-]`，`<= 64` 字符） |
| `url` | Body | `string` | 是 | - | Streamable HTTP 地址（`http://` 或 `https://`） |
| `headers` | Body | `object` | 否 | `{}` | 直接用于探测的原生 HTTP Header |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/validate -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"}}'
```
**返回示例**
```json
{"status": "ok", "result": {"name": "weather", "valid": true, "protocol_version": "2026-07-28", "server_info": {"name": "weather-server", "version": "1.0.0"}, "tool_count": 1}}
```
**返回字段**：`name`、`valid`、`protocol_version`、`server_info`（上游未提供时为 `null`）、`tool_count`。错误：`400 INVALID_ARGUMENT`（名称/URL 非法或未知字段）、`503 UNAVAILABLE`。
**SDK**：Python `client.validate_mcp(name, url, headers=...)` · TypeScript `client.validateMCP(name, url, headers)` · Go `client.ValidateMCP(ctx, name, serverURL, headers)`

### 注册 MCP Server

`POST /api/v1/mcps` · 权限：`USER / ADMIN / ROOT` — 提取或解析 Privacy 凭据、校验连通性、注册 Server 并在 `<target_uri>/<name>/` 发布工具目录；目标空间已存在同名 Server 时失败。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Body | `string` | 是 | - | Server 名称（`[A-Za-z0-9_-]`，`<= 64` 字符） |
| `url` | Body | `string` | 是 | - | Streamable HTTP 地址（机密查询参数自动提取到 Privacy） |
| `headers` | Body | `object` | 否 | `{}` | 原生 Header 或显式 Privacy 引用 |
| `target_uri` | Body | `string` | 否 | `"viking://~/tools"` | `"viking://~/tools"`（个人）或 `"viking://agent/tools"`（共享） |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待工具目录后台处理完成 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/mcps -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"},"target_uri":"viking://agent/tools","wait":true}'
```
**返回示例**
```json
{"status": "ok", "result": {"name": "weather", "root_uri": "viking://agent/tools", "url": "https://mcp.example.com/mcp", "created_at": "2026-10-21T08:00:00+00:00", "updated_at": "2026-10-21T08:00:00+00:00", "header_names": ["Authorization"], "tool_count": 1, "protocol_version": "2026-07-28"}}
```
**返回字段**：`name`、`root_uri`、`url`（不含查询串）、`query_params`、`headers`（安全值/引用）、`created_at`、`updated_at`、`header_names`、`tool_count`、`protocol_version`；`wait=false` 时可能含 `processing`。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`409 ALREADY_EXISTS`、`409 CONFLICT`、`503 UNAVAILABLE`。
**SDK**：Python `client.add_mcp(name, url, headers=..., target_uri=..., wait=...)` · TypeScript `client.addMCP(name, url, headers, { targetUri, wait })` · Go `client.AddMCP(ctx, name, serverURL, headers, &WaitOptions{TargetURI, Wait})`

### 列出 MCP Server

`GET /api/v1/mcps` · 权限：`USER / ADMIN / ROOT` — 列出已注册的 MCP Server。未传 `target_uri` 时合并个人与共享空间，每项用 `root_uri` 标识所属空间。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `target_uri` | Query | `string` | 否 | 合并两个空间 | 限定 `"viking://~/tools"` 或 `"viking://agent/tools"` |

**请求示例**
```bash
curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps"
```
**返回示例**
```json
{"status": "ok", "result": {"servers": [{"name": "weather", "root_uri": "viking://agent/tools", "url": "https://mcp.example.com/mcp", "created_at": "2026-10-21T08:00:00+00:00", "updated_at": "2026-10-21T08:00:00+00:00", "header_names": ["Authorization"], "tool_count": 1}], "total": 1}}
```
**返回字段**：`servers[]`（含 `root_uri`、`url`、`header_names`、`tool_count` 等元数据）、`total`。
**SDK**：Python `client.list_mcps(target_uri=...)` · TypeScript `client.listMCPs(targetUri)` · Go `client.ListMCPs(ctx, targetURI...)`

### 查看 MCP Server

`GET /api/v1/mcps/{name}` · 权限：`USER / ADMIN / ROOT` — 查看单个已注册 Server（含脱敏的 `headers`/`query_params` 引用）及其当前 `tools` 定义。未指定 `target_uri` 时个人优先、不存在才回退共享空间。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | `string` | 是 | - | 已注册的 Server 名称 |
| `target_uri` | Query | `string` | 否 | 个人优先，公共回退 | 限定查询单个 tools 根目录 |

**请求示例**
```bash
curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools"
```
**返回示例**
```json
{"status": "ok", "result": {"name": "weather", "root_uri": "viking://agent/tools", "url": "https://mcp.example.com/mcp", "headers": {"Authorization": "{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather#/values/Authorization}}"}, "query_params": {}, "header_names": ["Authorization"], "tool_count": 1, "tools": [{"uri": "viking://agent/tools/weather/current.json", "server": "weather", "address": "https://mcp.example.com/mcp", "revision": "sha256-rev", "input_revision": "sha256-input-rev", "tool": {"name": "current", "description": "Get current weather"}}]}}
```
**返回字段**：Server 元数据加 `tools[]`（`uri`、`server`、`address`、跟踪完整定义的 `revision`、跟踪名称与 `inputSchema` 的 `input_revision`、上游 `tool` 定义）。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.get_mcp(name, target_uri=...)` · TypeScript `client.getMCP(name, targetUri)` · Go `client.GetMCP(ctx, name, targetURI...)`

### 检查 MCP Server 状态

`GET /api/v1/mcps/status?name={name}` · 权限：`USER / ADMIN / ROOT` — 使用当前调用者的解析凭据探测 Server 可达性。连接失败仍返回 HTTP 200 且 `result.status="error"`，需同时检查信封和业务状态。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Query | `string` | 是 | - | 已注册的 Server 名称 |
| `target_uri` | Query | `string` | 否 | 个人优先，公共回退 | 限定查询单个 tools 根目录 |

**请求示例**
```bash
curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/status?name=weather&target_uri=viking%3A%2F%2Fagent%2Ftools"
```
**返回示例**
```json
{"status": "ok", "result": {"name": "weather", "root_uri": "viking://agent/tools", "status": "running", "protocol_version": "2026-07-28", "tool_count": 1}}
```
**返回字段**：`name`、`root_uri`、`status`（`"running"` 或 `"error"`）、`protocol_version`、`tool_count`；`status="error"` 时含 `error`。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`（Server 或调用者 Privacy 缺失）。
**SDK**：Python `client.get_mcp_status(name, target_uri=...)` · TypeScript `client.getMCPStatus(name, targetUri)` · Go `client.GetMCPStatus(ctx, name, targetURI...)`

### 同步 MCP 工具目录

`POST /api/v1/mcps/{name}/sync` · 权限：`USER / ADMIN / ROOT`（需目标目录写 ACL） — 重新发现上游工具，仅重写新增或 `revision` 变化的定义并删除上游已移除工具，不改写已有实时上下文节点。`changed`/`unchanged` 按 `input_revision` 分类（仅描述、annotations 或输出 schema 变动会刷新目录但仍归类为 `unchanged`）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | `string` | 是 | - | 已注册的 Server 名称 |
| `target_uri` | Body | `string` | 否 | 个人优先，公共回退 | 限定同步单个 tools 根目录（整段请求体可省略） |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待工具目录后台处理完成 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/weather/sync -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"target_uri":"viking://agent/tools","wait":true}'
```
**返回示例**
```json
{"status": "ok", "result": {"name": "weather", "synced": true, "protocol_version": "2026-07-28", "tool_count": 1, "changes": {"added": [], "changed": ["current"], "unchanged": [], "removed": ["forecast"]}, "affected_mounts": [{"node_uri": "viking://resources/weather/current.md", "tool_uri": "viking://agent/tools/weather/current.json", "tool": "current", "mounted_input_revision": "old-rev", "current_input_revision": "new-rev", "status": "REVIEW", "reason": "Tool input revision changed; mounted arguments remain valid under the current input schema"}]}}
```
**返回字段**：`name`、`synced`、`protocol_version`、`tool_count`、`changes`（`added`/`changed`/`unchanged`/`removed`）、`affected_mounts[]`（`status`：`REVIEW` 表示 `input_revision` 变化且预设参数仍合法；`INVALID` 表示预设参数不满足新 schema；`REMOVED` 表示上游已移除该工具）。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`503 UNAVAILABLE`。
**SDK**：Python `client.sync_mcp(name, target_uri=..., wait=...)` · TypeScript `client.syncMCP(name, { targetUri, wait })` · Go `client.SyncMCP(ctx, name, &WaitOptions{TargetURI, Wait})`

### 删除 MCP Server

`DELETE /api/v1/mcps/{name}` · 权限：`USER / ADMIN / ROOT`（需目标目录写 ACL） — 删除命中空间中的注册信息与工具目录，保留 Privacy 凭据和已挂载的实时上下文节点（建议先查询并卸载挂载）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | `string` | 是 | - | 已注册的 Server 名称 |
| `target_uri` | Query | `string` | 否 | 个人优先，公共回退 | 限定删除单个 tools 根目录 |

**请求示例**
```bash
curl -X DELETE -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools"
```
**返回示例**
```json
{"status": "ok", "result": {"name": "weather", "removed": true}}
```
**返回字段**：`name`、`removed`。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.remove_mcp(name, target_uri=...)` · TypeScript `client.removeMCP(name, targetUri)` · Go `client.RemoveMCP(ctx, name, targetURI...)`

## 工具发现与调用

### 语义检索工具

`POST /api/v1/mcps/find` · 权限：`USER / ADMIN / ROOT` — 在个人与共享工具目录中合并进行语义检索（传入 `target_uri` 时限定单空间），返回完整 `tool` 定义及 `inputSchema`。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `query` | Body | `string` | 是 | - | 非空自然语言查询 |
| `limit` | Body | `integer` | 否 | `10` | 返回数量上限（`1`–`100`） |
| `target_uri` | Body | `string` | 否 | 合并两个空间 | 限定 `"viking://~/tools"` 或 `"viking://agent/tools"` |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/find -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"query":"查询城市当前天气","limit":5}'
```
**返回示例**
```json
{"status": "ok", "result": {"tools": [{"uri": "viking://agent/tools/weather/current.json", "server": "weather", "name": "current", "description": "Get current weather", "revision": "sha256-rev", "input_revision": "sha256-input-rev", "score": 0.87, "tool": {"name": "current", "description": "Get current weather", "inputSchema": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}], "total": 1}}
```
**返回字段**：`tools[]`（`uri`、`server`、`name`、`description`、`revision`、`input_revision`、`score`、`tool`）、`total`。错误：`400 INVALID_ARGUMENT`。
**SDK**：Python `client.find_mcp_tools(query, limit=..., target_uri=...)` · TypeScript `client.findMCPTools(query, limit, targetUri)` · Go `client.FindMCPTools(ctx, queryText, limit, targetURI...)`

### 调用 MCP 工具

`POST /api/v1/mcps/invoke` · 权限：`USER / ADMIN / ROOT`（校验工具 ACL） — 按工具 `inputSchema` 校验 `arguments`，注入调用者解析后的凭据（不回传明文）并直连调用上游工具；不会自动重试，断连或超时后副作用结果未知。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | `string` | 是 | - | 工具 URI（`viking://~/tools/...` 或 `viking://agent/tools/<server>/<tool>.json`） |
| `arguments` | Body | `object` | 否 | `{}` | 符合工具 `inputSchema` 的调用参数 |
| `timeout_seconds` | Body | `number` | 否 | `60` | 有限正数单次调用超时，独立于客户端 HTTP 超时 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/invoke -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"uri":"viking://agent/tools/weather/current.json","arguments":{"city":"Beijing"},"timeout_seconds":120}'
```
**返回示例**
```json
{"status": "ok", "result": {"content": [{"type": "text", "text": "Beijing: 18 C, clear"}], "isError": false}}
```
**返回字段**：原样保留 MCP `CallToolResult`（`content`、可选 `structuredContent`、`isError`）。上游 `isError=true` 仍返回 HTTP 200，调用方须检查该字段。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`503 UNAVAILABLE`。
**SDK**：Python `client.invoke_mcp_tool(tool_uri, arguments=..., timeout_seconds=...)` · TypeScript `client.invokeMCPTool(toolUri, toolArguments, timeoutSeconds)` · Go `client.InvokeMCPTool(ctx, toolURI, arguments, timeoutSeconds...)`

## 实时上下文挂载

### 创建或替换挂载

`POST /api/v1/mcps/mount` · 权限：`USER / ADMIN / ROOT` — 创建或替换单个由已注册工具驱动的 Markdown 实时上下文节点。自动附加检索标签 `node_type=live_context`（覆盖同名传入值，检索可用 `--tags node_type=live_context`）。任意工具均可挂载；缺失 annotations 默认按只读处理。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `tool_uri` | Body | `string` | 是 | - | 已注册工具 URI |
| `node_uri` | Body | `string` | 是 | - | 以 `.md` 结尾的目标 Viking URI |
| `title` | Body | `string` | 是 | - | 非空节点标题 |
| `description` | Body | `string` | 否 | `null` | 节点说明 |
| `timeout_seconds` | Body | `integer` | 否 | `60` | 正整数单次工具调用超时 |
| `arguments` | Body | `object` | 否 | `{}` | 按 `inputSchema` 校验的预设参数 |
| `tags` | Body | `string[]` | 否 | `null` | 检索标签；省略或传 `[]` 保留原标签（清空需调用 `set_tags` clear 模式；CLI `mount` 无 `--tags`） |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待节点后台处理完成 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/mount -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"北京实时天气","description":"查询北京当前天气","arguments":{"city":"Beijing"},"tags":["source=mcp"],"wait":true}'
```
**返回示例**
```json
{"status": "ok", "result": {"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "tool_uri": "viking://agent/tools/weather/current.json", "input_revision": "sha256-input-rev", "title": "北京实时天气", "description": "查询北京当前天气", "timeout_seconds": 60, "arguments": {"city": "Beijing"}, "created_at": "2026-10-21T08:30:00+00:00", "mounted": true}}
```
**返回字段**：`node_uri`、`mcp`、`tool`、`tool_uri`、`input_revision`、`title`、`description`、`timeout_seconds`、`arguments`、`created_at`、`mounted`。因向量索引异步执行，响应不含 `tags`，请通过 `GET /api/v1/mcps/mounts` 读取。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.mount_mcp_tool(tool_uri, node_uri, title, description=..., timeout_seconds=..., arguments=..., tags=..., wait=...)` · TypeScript `client.mountMCPTool(toolUri, nodeUri, title, { description, timeoutSeconds, arguments, tags, wait })` · Go `client.MountMCPTool(ctx, toolURI, nodeURI, title, &MountMCPToolOptions{Description, TimeoutSeconds, Arguments, Tags, Wait})`

### 批量挂载

`POST /api/v1/mcps/batch-mount` · 权限：`USER / ADMIN / ROOT` — 按请求顺序批量创建或替换实时上下文节点，每项完成后立即持久化挂载记录。空批次或重复 `node_uri` 在任何修改前整批返回 `INVALID_ARGUMENT`；单项参数或权限错误会跳过并继续其余节点，整体返回 HTTP 200。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `mounts` | Body | `object[]` | 是 | - | 非空挂载项数组（不含 `wait` 的单项参数），`node_uri` 不可重复 |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待整批后台处理完成 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/batch-mount -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"mounts":[{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"北京实时天气","arguments":{"city":"Beijing"}}],"wait":false}'
```
**返回示例**
```json
{"status": "ok", "result": {"mounts": [{"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "mounted": true}], "total": 1, "succeeded": ["viking://resources/live/weather-beijing.md"], "failed": [], "not_attempted": []}}
```
**返回字段**：`mounts[]`（已生效节点的完整单项结果）、`total`、`succeeded[]`、`failed[]`（`node_uri`、`code`、`message`、`applied`——`true` 表示文件与记录已保存但后续处理失败）、`not_attempted[]`。若挂载记录保存重试一次仍失败，整批停止并返回 `PROCESSING_ERROR`（含 `node_uri`、`reconciliation_required=true`、`succeeded`、`failed`、`not_attempted`）。
**SDK**：Python `client.batch_mount_mcp_tools(mounts, wait=...)` · TypeScript `client.batchMountMCPTools(mounts, { wait })` · Go `client.BatchMountMCPTools(ctx, mounts, &WaitOptions{Wait})`

### 查询挂载

`GET /api/v1/mcps/mounts` · 权限：`USER / ADMIN / ROOT` — 列出可读挂载，从向量索引读取 `tags`，并按本地工具定义动态计算状态（不连上游 MCP）。不传 `mcp` 时合并双空间（含 Server 删除后保留的节点）；传 `mcp` 时默认个人优先，显式 `target_uri` 仅查目标空间且要求 Server 仍已注册。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `mcp` | Query | `string` | 否 | `null` | 按 Server 名称筛选 |
| `tool` | Query | `string` | 否 | `null` | 按工具名称筛选（可独立使用） |
| `target_uri` | Query | `string` | 否 | 双空间 / 个人优先 | 限定 `"viking://~/tools"` 或 `"viking://agent/tools"` |
| `status` | Query | `string` | 否 | 全部状态 | 逗号分隔、不区分大小写：`VALID`、`REVIEW`、`INVALID`、`REMOVED`、`UNKNOWN` |

**请求示例**
```bash
curl -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/mounts?mcp=weather&tool=current&status=VALID,REVIEW"
```
**返回示例**
```json
{"status": "ok", "result": {"mounts": [{"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "tool_uri": "viking://agent/tools/weather/current.json", "input_revision": "sha256-input-rev", "arguments": {"city": "Beijing"}, "title": "北京实时天气", "description": "查询北京当前天气", "timeout_seconds": 60, "status": "VALID", "reason": "Tool input revision matches the mounted definition", "tags": ["node_type=live_context", "source=mcp"], "created_at": "2026-10-21T08:30:00+00:00"}], "total": 1, "matched_total": 1, "counts": {"VALID": 1, "REVIEW": 0, "INVALID": 0, "REMOVED": 0, "UNKNOWN": 0}}}
```
**返回字段**：`mounts[]`（含计算 `status`：`VALID`/`REVIEW`/`INVALID`/`REMOVED`/`UNKNOWN` 及 `reason`、向量索引 `tags`）、`total`（返回数）、`matched_total`（状态筛选前总数）、`counts`（各状态统计，不受 `status` 筛选影响），以及 `root_uri`（单空间）或 `root_uris`（双空间）。
**SDK**：Python `client.list_mcp_mounts(mcp=..., tool=..., target_uri=...)` · TypeScript `client.listMCPMounts(mcp, tool, targetUri)` · Go `client.ListMCPMounts(ctx, mcp, tool, targetURI...)`（`status` 筛选仅 HTTP/CLI 支持）

### 删除挂载

`DELETE /api/v1/mcps/mount?node_uri={node_uri}` · 权限：`USER / ADMIN / ROOT` — 删除单个挂载记录及其对应的 Markdown 实时上下文节点。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `node_uri` | Query | `string` | 是 | - | 已挂载的实时上下文节点 URI |
| `wait` | Query | `boolean` | 否 | `false` | 是否等待后台清理完成 |

**请求示例**
```bash
curl -X DELETE -H "X-API-Key: your-key" "http://localhost:1933/api/v1/mcps/mount?node_uri=viking%3A%2F%2Fresources%2Flive%2Fweather-beijing.md&wait=true"
```
**返回示例**
```json
{"status": "ok", "result": {"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "tool_uri": "viking://agent/tools/weather/current.json", "unmounted": true}}
```
**返回字段**：`node_uri`、`mcp`、`tool`、`tool_uri`、`unmounted`。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.unmount_mcp_tool(node_uri, wait=...)` · TypeScript `client.unmountMCPTool(nodeUri, { wait })` · Go `client.UnmountMCPTool(ctx, nodeURI, &WaitOptions{Wait})`

### 批量删除挂载

`POST /api/v1/mcps/batch-unmount` · 权限：`USER / ADMIN / ROOT` — 按顺序批量删除挂载记录与 Markdown 节点，每项立即持久化且部分失败时不重建已删内容；部分失败与对账契约与 `batch-mount` 一致。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `node_uris` | Body | `string[]` | 是 | - | 非空且不重复的已挂载节点 URI 数组 |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待后台清理完成 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/mcps/batch-unmount -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"node_uris":["viking://resources/live/weather-beijing.md"],"wait":true}'
```
**返回示例**
```json
{"status": "ok", "result": {"unmounts": [{"node_uri": "viking://resources/live/weather-beijing.md", "mcp": "weather", "tool": "current", "tool_uri": "viking://agent/tools/weather/current.json", "unmounted": true}], "total": 1, "succeeded": ["viking://resources/live/weather-beijing.md"], "failed": [], "not_attempted": []}}
```
**返回字段**：`unmounts[]`（单项卸载结果）、`total`、`succeeded[]`、`failed[]`、`not_attempted[]`。错误：`400 INVALID_ARGUMENT`（空批次或重复 URI）、`500 PROCESSING_ERROR`（记录保存连续失败时 `reconciliation_required=true`）。
**SDK**：Python `client.batch_unmount_mcp_tools(node_uris, wait=...)` · TypeScript `client.batchUnmountMCPTools(nodeUris, { wait })` · Go `client.BatchUnmountMCPTools(ctx, nodeURIs, &WaitOptions{Wait})`

### 读取实时上下文节点

通过[内容 API](12-content.md)（`GET /api/v1/content/read?uri={node_uri}`）或 `ov read <node_uri>` 读取挂载节点。OpenViking 识别 `OpenViking Live Context` 元数据后，对只读工具按保存的 `tool_uri`/`arguments`/`timeout_seconds` 发起调用，保留节点定义（YAML frontmatter、预设参数与指引）并在 `## Live Result` 下追加结果（多文本块按换行连接，纯结构化结果格式化为 JSON）。`read?raw=true` 和分页读取不执行工具；上游 `isError=true`、仅图片/音频内容或声明为 `annotations.readOnlyHint: false` / `destructiveHint: true` 的工具返回 `PROCESSING_ERROR`（附 `tool_uri` 与预设参数供显式 `/invoke`）。

## 常见错误

| 错误码 | 常见原因 |
|---|---|
| `INVALID_ARGUMENT` | 名称/URL 非法、查询为空、URI 非法或非 `.md`、参数不符 schema、未知字段、空批次或重复 URI |
| `ALREADY_EXISTS` | 目标空间已存在同名 MCP Server |
| `CONFLICT` | 重新注册提交了已轮换 Privacy 凭据字段的历史旧值 |
| `NOT_FOUND` | Server、工具、挂载或调用者 Privacy 目标/字段不存在 |
| `PERMISSION_DENIED` | 目录/工具 ACL 拒绝、越权引用他人 Privacy 或凭据无权调用上游工具 |
| `PROCESSING_ERROR` | 实时读取非只读/破坏性工具、上游 `isError=true`、非文本输出或批量挂载记录连续保存失败 |
| `UNAVAILABLE` | 上游 MCP 连接、协议协商或工具调用失败/超时（不会自动重试，勿假设副作用未发生） |

## 相关文档

- [实时上下文接入和编排](../guides/24-live-context-arrangement.md)
- [MCP 集成](../guides/06-mcp-integration.md)
- [Privacy API](10-privacy.md)
- [内容 API](12-content.md)
- [API 概览](01-overview.md)
