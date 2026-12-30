---
description: 注册、同步、挂载和调用 MCP 服务及实时上下文能力的接口参考。
---

# MCP 与实时上下文

本页提供在 OpenViking 中注册 Streamable HTTP MCP Server、语义检索工具目录、代理调用工具及挂载实时上下文节点的 HTTP 与 SDK 契约。所有路径以 `/api/v1/mcps` 开头，遵循[标准响应格式](overview.md)。本页不涉及 OpenViking 对外提供给外部 MCP 客户端的接口，也不涉及 VikingBot 的 `bot.tools.mcp_servers`。

## 端点总览

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/api/v1/mcps/validate` | 校验连接、协商协议并发现工具，不保存配置 |
| `POST` | `/api/v1/mcps` | 注册 Server、提取凭据并发布工具目录 |
| `GET` | `/api/v1/mcps` | 列出个人与/或共享空间的已注册 Server |
| `GET` | `/api/v1/mcps/{name}` | 查看 Server 元数据及当前工具定义 |
| `GET` | `/api/v1/mcps/status?name={name}` | 探测上游可达性与协商协议版本 |
| `POST` | `/api/v1/mcps/{name}/sync` | 同步上游工具目录并报告受影响挂载 |
| `DELETE` | `/api/v1/mcps/{name}` | 删除 Server 注册与工具目录 |
| `POST` | `/api/v1/mcps/find` | 语义检索已注册工具 |
| `POST` | `/api/v1/mcps/invoke` | 注入调用方凭据并代理调用工具 |
| `POST` | `/api/v1/mcps/mount` | 创建或替换单个 Markdown 实时上下文节点 |
| `POST` | `/api/v1/mcps/batch-mount` | 批量创建或替换实时上下文节点 |
| `GET` | `/api/v1/mcps/mounts` | 查询挂载列表及本地计算的兼容性状态 |
| `DELETE` | `/api/v1/mcps/mount?node_uri={node_uri}` | 卸载并删除单个实时上下文节点 |
| `POST` | `/api/v1/mcps/batch-unmount` | 批量卸载并删除实时上下文节点 |

**通用约束：**
- **管理权限**：普通用户可以注册共享 MCP；只有创建者或账号管理员（`ADMIN` / `ROOT`）可以同步、删除，其他用户可以发现和调用。无论是否开启资源 ACL，越权管理均返回 `PERMISSION_DENIED`。
- **网络访问**：服务端 `ov.conf` 的 `live_context.mcp_allow_private_networks` 默认 `true`，开源自部署可直接连接内网或回环 MCP，无需维护白名单。云上部署必须由管理员在租户不可修改的服务端配置中强制设置 `"live_context": {"mcp_allow_private_networks": false}`；面向不可信用户的自部署也应设为 `false`，此时所有 MCP 出站请求（包括已有注册）仅允许公网目标。两种模式均禁止链路本地、未指定、多播、保留（已允许的回环除外）及已知元数据地址。MCP 不继承 `allow_private_networks` 或代码托管白名单；禁用重定向及环境代理，请填写最终端点 URL。传输/协议错误仅返回服务或工具标识及异常类型，不回显上游响应正文和凭据值。禁止自定义控制路由或 HTTP 消息边界的 Header（如 `Host`、`Content-Length`、`Transfer-Encoding`）。
- **协议协商**：仅支持 Streamable HTTP（`http://` / `https://`）。自动发现 MCP `2026-07-28` 并在旧服务上回退至初始化握手；`protocol_version` 返回实际协商版本（校验时上游未上报身份则 `server_info: null`）。
- **空间与命名**：Server 名称仅允许 `[A-Za-z0-9_-]`（≤ 64 字符）；工具名须为合法文件名。工具操作的 `target_uri` 仅接受 `viking://~/tools`（个人目录别名，默认）或 `viking://agent/tools`（账号共享）。按名称操作（`GET /api/v1/mcps/{name}`、`GET /api/v1/mcps/status?name={name}`、`POST /api/v1/mcps/{name}/sync`、`DELETE /api/v1/mcps/{name}`）未指定时个人优先、缺失再回退共享（已命中个人后遇权限/凭据/连接错误不回退）；显式指定则不回退。`GET /api/v1/mcps/mounts` 始终查询两个空间，`target_uri` 用于过滤实时上下文节点路径。两处 tools 根目录为受管目录，不可用普通文件系统接口修改。
- **凭据隔离**：注册时自动将机密 Header（`Authorization`、`X-API-Key`、`Cookie` 及机密识别值）和机密 URL 查询参数（`key`、`*api_key*`、`*token*`、`*secret*`、`*password*` 及机密识别值）提取至当前用户的 Privacy（`credential/mcp.{user|agent}.<name>.<id>` 及 `.query`），注册表仅存相对引用，并将查询串从存储的 `url` 剥离至响应字段 `query_params`。公共 MCP 的各调用方须按 `show` 返回的引用配置自己的 Privacy（缺失报 `NOT_FOUND`，不共享），不要按名称猜测路径。Privacy 轮换下次连接即生效，无需 `sync`；删除 Server 同时清理当前调用方对应的 Privacy 及历史版本，不删除其他用户的数据。存在关联挂载时返回 `CONFLICT`，须指定 `unmount=true` 一并删除关联节点和挂载记录。
- **历史兼容与重新注册**：历史 MCP 缺少 `id` 时，继续读取原来的 `credential/mcp.{user|agent}.<name>` 及 `.query`，无需重新配置。新注册始终生成 `id`；同名、同地址重新注册也使用新的凭据路径，不回退读取历史路径。其他调用方须按新引用重新配置 Privacy；`sync` 和凭据轮换保持现有 `id`，历史 MCP 不会因此自动补 ID。格式错误的 `id` 返回 `PERMISSION_DENIED`，不会按历史记录处理。
- **凭据引用限制**：注册时 Header 和 URL 查询参数必须提供实际值，禁止传入 Privacy 引用（包括指向当前 MCP 的引用），否则返回 `INVALID_ARGUMENT`。连接时仅接受服务端为当前 MCP 空间、名称、注册 ID 及对应 Header/查询参数字段生成的引用；历史自定义引用不符合此规则时返回 `PERMISSION_DENIED`，须删除后使用实际凭据重新注册。多个 MCP 可以使用相同凭据值，但各自维护独立的 Privacy 配置。
- **实时读取与超时**：通过[内容 API](content.md)读取已挂载 `.md` 节点时，对只读工具（缺失 annotations 默认按只读处理）自动执行并追加 `## Live Result`。`read?raw=true` 与分页读取跳过执行；`annotations.readOnlyHint: false`、`destructiveHint: true`、上游 `isError: true` 或仅图片/音频输出返回 `PROCESSING_ERROR`（写工具请显式调用 `POST /api/v1/mcps/invoke`）。`wait` 控制后台索引等待，`timeout_seconds` 控制单次上游工具调用超时。

## MCP Server 生命周期

### 校验 MCP Server

`POST /api/v1/mcps/validate` · 权限：`USER / ADMIN`

直接探测原生连接信息、协商 MCP 协议版本并发现工具，不读写 Privacy、注册表或工具目录。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Body | `string` | 是 | — | Server 名称（`[A-Za-z0-9_-]`，≤ 64 字符） |
| `url` | Body | `string` | 是 | — | Streamable HTTP 地址（`http://` 或 `https://`） |
| `headers` | Body | `object` | 否 | `{}` | 探测时直发上游的原生 HTTP Header |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/validate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"}}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "valid": true,
    "protocol_version": "2026-07-28",
    "server_info": {"name": "weather-mcp", "version": "1.2.0"},
    "tool_count": 2
  }
}
```

**返回字段说明**：`name`、`valid`、`protocol_version`、`server_info`（上游未上报时为 `null`）、`tool_count`。常见错误：`400 INVALID_ARGUMENT`（名称/URL 非法或含未知字段）、`503 UNAVAILABLE`（连接或协议协商失败）。
**SDK**：Python `client.validate_mcp(name, url, headers=...)` · TypeScript `client.validateMCP(name, url, headers)` · Go `client.ValidateMCP(ctx, name, serverURL, headers)`

### 注册 MCP Server

`POST /api/v1/mcps` · 权限：`USER / ADMIN`

注册 MCP Server，提取机密 Header 与 URL 查询参数至调用方 Privacy，校验连通性并在 `<target_uri>/<name>/` 下发布工具目录。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Body | `string` | 是 | — | Server 名称（`[A-Za-z0-9_-]`，≤ 64 字符） |
| `url` | Body | `string` | 是 | — | Streamable HTTP 地址（注册时提取查询参数中的凭据） |
| `headers` | Body | `object` | 否 | `{}` | 原生 HTTP Header，须提供实际值，不接受 Privacy 引用 |
| `target_uri` | Body | `string` | 否 | `"viking://~/tools"` | `"viking://~/tools"`（个人）或 `"viking://agent/tools"`（账号共享） |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待工具目录后台索引完成 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/mcps \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"name":"weather","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer <token>"},"target_uri":"viking://agent/tools","wait":true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "url": "https://mcp.example.com/mcp",
    "id": "0123456789abcdef0123456789abcdef",
    "headers": {
      "Authorization": "{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather.0123456789abcdef0123456789abcdef#/values/Authorization}}"
    },
    "query_params": {},
    "created_by": "alice",
    "created_at": "2026-10-21T08:00:00+00:00",
    "updated_at": "2026-10-21T08:00:00+00:00",
    "header_names": ["Authorization"],
    "tool_count": 2,
    "protocol_version": "2026-07-28"
  }
}
```

**返回字段说明**：返回脱敏后的 Server 元数据（`id` 标识本次注册，`url` 已剥离查询串，`headers`/`query_params` 仅含普通值或相对 Privacy 引用，`header_names`、`root_uri`、`tool_count`、`protocol_version`，`wait=true` 时另含 `processing`）。常见错误：`409 ALREADY_EXISTS`（同空间重名）、`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`503 UNAVAILABLE`。
**SDK**：Python `client.add_mcp(name, url, headers=..., target_uri=..., wait=...)` · TypeScript `client.addMCP(name, url, headers, options)` · Go `client.AddMCP(ctx, name, serverURL, headers, opts...)`

### 列出 MCP Server

`GET /api/v1/mcps` · 权限：`USER / ADMIN`

列出已注册的 MCP Server。未传 `target_uri` 时合并个人与共享空间，并以 `root_uri` 区分同名 Server。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `target_uri` | Query | `string` | 否 | 双空间 | 限定为 `"viking://~/tools"` 或 `"viking://agent/tools"` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/mcps" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "servers": [
      {
        "name": "weather",
        "id": "0123456789abcdef0123456789abcdef",
        "root_uri": "viking://agent/tools",
        "url": "https://mcp.example.com/mcp",
        "headers": {
          "Authorization": "{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather.0123456789abcdef0123456789abcdef#/values/Authorization}}"
        },
        "query_params": {},
        "created_by": "alice",
        "created_at": "2026-10-21T08:00:00+00:00",
        "updated_at": "2026-10-21T08:00:00+00:00",
        "header_names": ["Authorization"],
        "tool_count": 2
      }
    ],
    "total": 1,
    "root_uris": ["viking://user/alice/tools", "viking://agent/tools"]
  }
}
```

**返回字段说明**：`servers[]`、`total`，指定 `target_uri` 时返回 `root_uri`，合并查询时返回 `root_uris`。常见错误：`400 INVALID_ARGUMENT`（不支持的 `target_uri`）。
**SDK**：Python `client.list_mcps(target_uri=...)` · TypeScript `client.listMCPs(targetUri)` · Go `client.ListMCPs(ctx, targetURI...)`

### 获取 MCP Server 详情

`GET /api/v1/mcps/{name}` · 权限：`USER / ADMIN`

查看已注册 Server 的元数据（脱敏后的 Header/查询参数引用）以及本地已发布的全部工具定义。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | `string` | 是 | — | 已注册 Server 名称 |
| `target_uri` | Query | `string` | 否 | 个人优先回退共享 | 显式限定 tools 根目录（不回退） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "url": "https://mcp.example.com/mcp",
    "id": "0123456789abcdef0123456789abcdef",
    "headers": {
      "Authorization": "{{ov_privacy:viking://~/privacy/credential/mcp.agent.weather.0123456789abcdef0123456789abcdef#/values/Authorization}}"
    },
    "query_params": {},
    "created_by": "alice",
    "created_at": "2026-10-21T08:00:00+00:00",
    "updated_at": "2026-10-21T08:00:00+00:00",
    "header_names": ["Authorization"],
    "tool_count": 1,
    "tools": [
      {
        "uri": "viking://agent/tools/weather/current.json",
        "server": "weather",
        "address": "https://mcp.example.com/mcp",
        "revision": "sha256-revision",
        "input_revision": "sha256-input-revision",
        "tool": {
          "name": "current",
          "description": "Get current weather",
          "inputSchema": {
            "type": "object",
            "properties": {"city": {"type": "string"}},
            "required": ["city"]
          }
        }
      }
    ]
  }
}
```

**返回字段说明**：包含 Server 字段与 `tools[]`（`uri`、`server`、`address`、`revision` 跟踪完整定义、`input_revision` 跟踪名称与 `inputSchema`，以及上游 MCP `tool`）。常见错误：`404 NOT_FOUND`、`403 PERMISSION_DENIED`。
**SDK**：Python `client.get_mcp(name, target_uri=...)` · TypeScript `client.getMCP(name, targetUri)` · Go `client.GetMCP(ctx, name, targetURI...)`

### 检查 MCP Server 状态

`GET /api/v1/mcps/status?name={name}` · 权限：`USER / ADMIN`

使用调用方解析后的凭据探测上游可达性与协商协议版本。连接失败时仍返回 HTTP `200`（须检查 `result.status`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Query | `string` | 是 | — | 已注册 Server 名称 |
| `target_uri` | Query | `string` | 否 | 个人优先回退共享 | 显式限定 tools 根目录（不回退） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/mcps/status?name=weather&target_uri=viking%3A%2F%2Fagent%2Ftools" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "status": "running",
    "protocol_version": "2026-07-28",
    "tool_count": 2
  }
}
```

**返回字段说明**：`name`、`root_uri`、`status`（`"running"` 或 `"error"`）、`protocol_version`（正常时返回）、`error`（异常时返回错误信息）、`tool_count`。常见错误：`404 NOT_FOUND`（Server 或调用方 Privacy 条目不存在）、`403 PERMISSION_DENIED`。
**SDK**：Python `client.get_mcp_status(name, target_uri=...)` · TypeScript `client.getMCPStatus(name, targetUri)` · Go `client.GetMCPStatus(ctx, name, targetURI...)`

### 同步 MCP 工具目录

`POST /api/v1/mcps/{name}/sync` · 权限：`USER / ADMIN`

重新发现上游工具，仅写入新增或变更的工具定义并移除已下线工具，不自动修改已挂载的实时上下文节点，而是通过 `affected_mounts` 报告受影响挂载。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | `string` | 是 | — | 已注册 Server 名称 |
| `target_uri` | Body | `string` | 否 | 个人优先回退共享 | 显式限定 tools 根目录（不回退） |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待工具目录索引完成（整个 JSON Body 可省略） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/weather/sync \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"target_uri":"viking://agent/tools","wait":true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "synced": true,
    "protocol_version": "2026-07-28",
    "tool_count": 1,
    "changes": {
      "added": [],
      "changed": ["current"],
      "unchanged": [],
      "removed": ["forecast"]
    },
    "affected_mounts": [
      {
        "node_uri": "viking://resources/live/weather-beijing.md",
        "tool_uri": "viking://agent/tools/weather/current.json",
        "tool": "current",
        "mounted_input_revision": "old-input-revision",
        "current_input_revision": "new-input-revision",
        "status": "REVIEW",
        "reason": "Tool input revision changed; mounted arguments remain valid under the current input schema"
      }
    ]
  }
}
```

**返回字段说明**：`changes`（`added`、`changed`、`unchanged`、`removed`；其中 `changed` 仅按 `input_revision` 判定）与 `affected_mounts[]`，状态包括 `REVIEW`（预设参数仍满足新 schema）、`INVALID`（参数不再满足新 schema）或 `REMOVED`（上游已删除该工具）。常见错误：`404 NOT_FOUND`、`403 PERMISSION_DENIED`、`503 UNAVAILABLE`。
**SDK**：Python `client.sync_mcp(name, target_uri=..., wait=...)` · TypeScript `client.syncMCP(name, options)` · Go `client.SyncMCP(ctx, name, opts...)`

### 删除 MCP Server

`DELETE /api/v1/mcps/{name}` · 权限：`USER / ADMIN`

从目标空间删除 Server 注册记录及工具目录，随后删除当前调用方的 `credential/mcp.{user|agent}.<name>` 和 `.query` Privacy 配置及历史版本。其他用户的 Privacy 和无关凭据均保留，管理员执行删除时也遵循此规则。未指定 `target_uri` 时个人优先，个人不存在才删除公共 MCP；指定后只操作目标空间。

`unmount` 默认为 `false`：存在关联挂载时返回 `CONFLICT`，拒绝删除。指定 `unmount=true`（CLI：`--unmount`）后，先删除全部关联实时上下文 Markdown 节点和挂载记录，再删除 MCP；其他空间的同名 MCP 不受影响。

删除前检查 MCP 和全部关联节点的删除权限；权限不足时不修改任何数据。单个节点卸载失败时继续处理其他节点，并保留 MCP。错误详情通过 `succeeded`、`failed` 和 `not_attempted` 返回成功节点、失败原因和未尝试节点；已成功卸载的节点不恢复，重试只处理剩余挂载。挂载记录恢复失败时立即停止，并返回 `reconciliation_required`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | `string` | 是 | — | 已注册 Server 名称 |
| `target_uri` | Query | `string` | 否 | 个人优先回退共享 | 显式限定删除空间（不回退） |
| `unmount` | Query | `boolean` | 否 | `false` | 先删除全部关联实时上下文节点和挂载记录，再删除 MCP |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/mcps/weather?target_uri=viking%3A%2F%2Fagent%2Ftools&unmount=true" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "weather",
    "root_uri": "viking://agent/tools",
    "removed": true,
    "unmounted": 2
  }
}
```

**返回字段说明**：`name`、`root_uri`、`removed`；启用 `unmount=true` 时包含已卸载节点数量 `unmounted`。常见错误：`404 NOT_FOUND`、`403 PERMISSION_DENIED`、`409 CONFLICT`。
**SDK**：Python `client.remove_mcp(name, target_uri=..., unmount=True)` · TypeScript `client.removeMCP(name, targetUri, { unmount: true })` · Go `client.RemoveMCP(ctx, name, &RemoveMCPOptions{TargetURI: targetURI, Unmount: true})`

## 工具发现与调用

### 语义检索 MCP 工具

`POST /api/v1/mcps/find` · 权限：`USER / ADMIN`

在个人与/或共享空间中语义检索已注册工具，返回包含完整 `inputSchema` 的上游 MCP 工具定义。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `query` | Body | `string` | 是 | — | 非空自然语言检索词 |
| `limit` | Body | `integer` | 否 | `10` | 最大返回工具数（`1`–`100`） |
| `target_uri` | Body | `string` | 否 | 双空间 | 限定为 `"viking://~/tools"` 或 `"viking://agent/tools"` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/find \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query":"查询城市实时天气","limit":5}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "tools": [
      {
        "uri": "viking://agent/tools/weather/current.json",
        "server": "weather",
        "name": "current",
        "description": "Get current weather",
        "revision": "sha256-revision",
        "input_revision": "sha256-input-revision",
        "score": 0.87,
        "tool": {
          "name": "current",
          "description": "Get current weather",
          "inputSchema": {
            "type": "object",
            "properties": {"city": {"type": "string"}},
            "required": ["city"]
          }
        }
      }
    ],
    "total": 1,
    "root_uris": ["viking://user/alice/tools", "viking://agent/tools"]
  }
}
```

**返回字段说明**：`tools[]`（含 `uri`、`server`、`name`、`description`、`revision`、`input_revision`、`score` 及带 `inputSchema` 的完整上游 `tool`）、`total`，以及 `root_uri` 或 `root_uris`。常见错误：`400 INVALID_ARGUMENT`（空查询或 `limit` 越界）。
**SDK**：Python `client.find_mcp_tools(query, limit=..., target_uri=...)` · TypeScript `client.findMCPTools(query, limit, targetUri)` · Go `client.FindMCPTools(ctx, query, limit, targetURI...)`

### 调用 MCP 工具

`POST /api/v1/mcps/invoke` · 权限：`USER / ADMIN`

按已注册工具的 `inputSchema` 校验参数、注入调用方凭据并直连上游执行（不自动重试）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | `string` | 是 | — | 已注册工具 URI（`viking://.../tools/<server>/<tool>.json`） |
| `arguments` | Body | `object` | 否 | `{}` | 符合工具 `inputSchema` 的调用参数 |
| `timeout_seconds` | Body | `number` | 否 | `60` | 单次上游工具调用超时（有限正数 `> 0`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/invoke \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://agent/tools/weather/current.json","arguments":{"city":"Beijing"},"timeout_seconds":120}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "content": [{"type": "text", "text": "Beijing: 18 C, clear"}],
    "isError": false
  }
}
```

**返回字段说明**：原样保留上游 MCP `CallToolResult`（`content`、可选 `structuredContent`、`isError`）。HTTP `200` 时仍须检查 `result.isError`。调用不自动重试；遇到 `503 UNAVAILABLE` 或超时，切勿假定有副作用的操作未执行。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`503 UNAVAILABLE`。
**SDK**：Python `client.invoke_mcp_tool(uri, arguments=..., timeout_seconds=...)` · TypeScript `client.invokeMCPTool(uri, arguments, timeoutSeconds)` · Go `client.InvokeMCPTool(ctx, toolURI, arguments, timeoutSeconds...)`

## 实时上下文挂载

### 挂载实时上下文节点

`POST /api/v1/mcps/mount` · 权限：`USER / ADMIN`

创建或替换一个绑定到已注册 MCP 工具的 `.md` 实时上下文节点，并自动写入检索标签 `node_type=live_context`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `tool_uri` | Body | `string` | 是 | — | 已注册工具 URI |
| `node_uri` | Body | `string` | 是 | — | 以 `.md` 结尾的目标规范 URI |
| `title` | Body | `string` | 是 | — | 非空节点标题 |
| `description` | Body | `string \| null` | 否 | `null` | 可选节点说明 |
| `timeout_seconds` | Body | `integer` | 否 | `60` | 实时读取单次调用超时（正整数 `> 0`） |
| `arguments` | Body | `object` | 否 | `{}` | 按 `inputSchema` 校验的预设参数 |
| `tags` | Body | `string[] \| null` | 否 | `null` | 检索标签（`k=v`）；省略或传 `[]` 保留原标签；始终写入 `node_type=live_context` |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待节点索引完成 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/mount \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"北京实时天气","description":"查询北京当前天气","arguments":{"city":"Beijing"},"tags":["source=mcp"],"wait":true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "node_uri": "viking://resources/live/weather-beijing.md",
    "mcp": "weather",
    "tool": "current",
    "tool_uri": "viking://agent/tools/weather/current.json",
    "input_revision": "sha256-input-revision",
    "title": "北京实时天气",
    "description": "查询北京当前天气",
    "timeout_seconds": 60,
    "arguments": {"city": "Beijing"},
    "created_at": "2026-10-21T08:30:00+00:00",
    "mounted": true
  }
}
```

**返回字段说明**：返回挂载记录字段及 `mounted: true`（因向量索引可能异步完成，本接口不返回 `tags`，请通过 `GET /api/v1/mcps/mounts` 查询当前索引标签）。常见错误：`400 INVALID_ARGUMENT`（非 `.md` URI、参数不符 schema）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.mount_mcp_tool(tool_uri, node_uri, title, ...)` · TypeScript `client.mountMCPTool(toolUri, nodeUri, title, options)` · Go `client.MountMCPTool(ctx, toolURI, nodeURI, title, opts)`

### 批量挂载实时上下文节点

`POST /api/v1/mcps/batch-mount` · 权限：`USER / ADMIN`

按请求顺序校验并创建/替换多个 `.md` 实时上下文节点；单项校验或权限失败时跳过该项并继续处理其余节点。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `mounts` | Body | `object[]` | 是 | — | 非空数组，每项须为不重复 `node_uri` 的挂载对象（字段同 `POST /api/v1/mcps/mount`，不含 `wait`） |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待挂载节点索引完成 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/batch-mount \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"mounts":[{"tool_uri":"viking://agent/tools/weather/current.json","node_uri":"viking://resources/live/weather-beijing.md","title":"北京实时天气","arguments":{"city":"Beijing"}}],"wait":true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "mounts": [
      {
        "node_uri": "viking://resources/live/weather-beijing.md",
        "mcp": "weather",
        "tool": "current",
        "tool_uri": "viking://agent/tools/weather/current.json",
        "input_revision": "sha256-input-revision",
        "title": "北京实时天气",
        "description": null,
        "timeout_seconds": 60,
        "arguments": {"city": "Beijing"},
        "created_at": "2026-10-21T08:30:00+00:00",
        "mounted": true
      }
    ],
    "total": 1,
    "succeeded": ["viking://resources/live/weather-beijing.md"],
    "failed": [],
    "not_attempted": []
  }
}
```

**返回字段说明**：`mounts[]`、`total`、`succeeded[]`、`failed[]`（含 `node_uri`、`code`、`message`、`applied`）、`not_attempted[]`。HTTP `200` 时须检查 `failed`。空批次或重复 `node_uri` 直接报 `400 INVALID_ARGUMENT`；挂载记录持久化不可恢复失败时中止整批并返回 `500 PROCESSING_ERROR`（`reconciliation_required: true`）。
**SDK**：Python `client.batch_mount_mcp_tools(mounts, wait=...)` · TypeScript `client.batchMountMCPTools(mounts, options)` · Go `client.BatchMountMCPTools(ctx, mounts, opts...)`

### 查询实时上下文挂载

`GET /api/v1/mcps/mounts` · 权限：`USER / ADMIN`

列出当前可读的实时上下文挂载，并基于本地已同步工具定义计算兼容性状态（不连接上游 MCP Server）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `mcp` | Query | `string` | 否 | 全部 Server | 按 Server 名称过滤，同时查询私有和共享空间 |
| `tool` | Query | `string` | 否 | 全部工具 | 按工具名过滤（可独立于 `mcp` 使用） |
| `target_uri` | Query | `string` | 否 | 全部节点 | 按实时上下文节点 URI 或目录过滤，匹配路径本身及其下级，目录末尾可带或不带 `/` |
| `status` | Query | `string` | 否 | 全部状态 | 逗号分隔状态值（不区分大小写）：`VALID`、`REVIEW`、`INVALID`、`REMOVED`、`UNKNOWN` |
| `offset` | Query | `integer` | 否 | 0 | 跳过前 N 条挂载记录，再检查可读权限和状态 |
| `limit` | Query | `integer` | 否 | 100 | 最多返回的挂载数（1–1000） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/mcps/mounts?mcp=weather&target_uri=viking://resources/live/&status=VALID,REVIEW" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "mounts": [
      {
        "node_uri": "viking://resources/live/weather-beijing.md",
        "mcp": "weather",
        "tool": "current",
        "tool_uri": "viking://agent/tools/weather/current.json",
        "input_revision": "sha256-input-revision",
        "arguments": {"city": "Beijing"},
        "title": "北京实时天气",
        "description": "查询北京当前天气",
        "timeout_seconds": 60,
        "tags": ["source=mcp", "node_type=live_context"],
        "created_at": "2026-10-21T08:30:00+00:00",
        "status": "VALID",
        "reason": "Tool input revision matches the mounted definition"
      }
    ],
    "total": 1,
    "matched_total": 1,
    "next_offset": null,
    "counts": {"VALID": 1, "REVIEW": 0, "INVALID": 0, "REMOVED": 0, "UNKNOWN": 0},
    "root_uris": ["viking://user/alice/tools", "viking://agent/tools"]
  }
}
```

**返回字段说明**：`mounts[]`（含本地计算的 `status`/`reason` 及向量索引中的 `tags`）、`total`（返回数）、`matched_total`（本页按 `status` 过滤前的可读数）、`counts`（本页各状态统计）、`next_offset`（下一页偏移量，结束时为 null；过滤后本页可能为空），以及 `root_uris`（查询的工具根目录）。过滤条件无匹配时返回空列表；指定 MCP 已注销时仍可查询其残留挂载。常见错误：`400 INVALID_ARGUMENT`（非法状态值、服务名、工具名或 URI）。
**SDK 分页**：Python `client.list_mcp_mounts(mcp, tool, target_uri, offset=offset, limit=limit)` · TypeScript `client.listMCPMounts(mcp, tool, targetUri, { offset, limit })` · Go `client.ListMCPMounts(ctx, mcp, tool, &openviking.ListMCPMountsOptions{TargetURI: targetURI, Offset: offset, Limit: limit})`。将返回的 `next_offset` 作为下一次请求的 offset，即使当前页没有挂载也继续翻页，直到 `next_offset` 为 null。

### 卸载实时上下文节点

`DELETE /api/v1/mcps/mount?node_uri={node_uri}` · 权限：`USER / ADMIN`

移除单条实时上下文挂载记录并删除对应的 Markdown 节点。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `node_uri` | Query | `string` | 是 | — | 已挂载 `.md` 节点的规范 URI（URL 编码） |
| `wait` | Query | `boolean` | 否 | `false` | 是否等待索引删除完成 |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/mcps/mount?node_uri=viking%3A%2F%2Fresources%2Flive%2Fweather-beijing.md&wait=true" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "node_uri": "viking://resources/live/weather-beijing.md",
    "mcp": "weather",
    "tool": "current",
    "tool_uri": "viking://agent/tools/weather/current.json",
    "unmounted": true
  }
}
```

**返回字段说明**：`node_uri`、`mcp`、`tool`、`tool_uri`、`unmounted: true`。常见错误：`404 NOT_FOUND`、`403 PERMISSION_DENIED`、`500 PROCESSING_ERROR`（回滚失败，含 `reconciliation_required: true`）。
**SDK**：Python `client.unmount_mcp_tool(node_uri, wait=...)` · TypeScript `client.unmountMCPTool(nodeUri, options)` · Go `client.UnmountMCPTool(ctx, nodeURI, opts...)`

### 批量卸载实时上下文节点

`POST /api/v1/mcps/batch-unmount` · 权限：`USER / ADMIN`

按请求顺序批量删除多个实时上下文挂载记录及其 Markdown 节点；缺失挂载或权限拒绝按项记录在 `failed` 中，其余节点继续执行。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `node_uris` | Body | `string[]` | 是 | — | 非空、不重复的已挂载 `.md` 节点 URI 列表 |
| `wait` | Body | `boolean` | 否 | `false` | 是否等待索引删除完成 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/mcps/batch-unmount \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"node_uris":["viking://resources/live/weather-beijing.md"],"wait":true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "unmounts": [
      {
        "node_uri": "viking://resources/live/weather-beijing.md",
        "mcp": "weather",
        "tool": "current",
        "tool_uri": "viking://agent/tools/weather/current.json",
        "unmounted": true
      }
    ],
    "total": 1,
    "succeeded": ["viking://resources/live/weather-beijing.md"],
    "failed": [],
    "not_attempted": []
  }
}
```

**返回字段说明**：`unmounts[]`、`total`、`succeeded[]`、`failed[]`（`node_uri`、`code`、`message`、`applied`）、`not_attempted[]`。空列表或重复 `node_uris` 直接返回 `400 INVALID_ARGUMENT`；持久化失败时中止整批并返回 `500 PROCESSING_ERROR`（`reconciliation_required: true`）。
**SDK**：Python `client.batch_unmount_mcp_tools(node_uris, wait=...)` · TypeScript `client.batchUnmountMCPTools(nodeUris, options)` · Go `client.BatchUnmountMCPTools(ctx, nodeURIs, opts...)`

## 常见错误

| 错误码 | 常见原因 |
|---|---|
| `INVALID_ARGUMENT` | 名称/URL/URI 非法、节点非 `.md`、参数不符合 schema、空批次或批量 URI 重复 |
| `ALREADY_EXISTS` / `CONFLICT` | 同空间重名 Server，或删除时仍有关联挂载 |
| `NOT_FOUND` | Server、工具、挂载或调用方 Privacy 凭据目标/字段不存在 |
| `PERMISSION_DENIED` | 目录/工具 ACL 拒绝，或凭据引用不符合当前 MCP 的空间、名称、注册 ID 及字段 |
| `UNAVAILABLE` | 上游连接、协议协商或工具调用失败/超时（不自动重试） |
| `PROCESSING_ERROR` | 实时读取命中非只读工具、上游返回 `isError=true` 或挂载记录持久化失败 |

## 相关文档

- [实时上下文接入与编排](../../features/live-context.md)
- [MCP 客户端集成](../../agents/mcp.md)
- [Privacy API](privacy.md)
- [资源与内容 API](content.md)
- [HTTP API 与 SDK 约定](overview.md)
