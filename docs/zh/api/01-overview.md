# SDK、HTTP 与 CLI 约定

所有 OpenViking 客户端都通过 HTTP 连接 `openviking-server`（默认基地址：`http://localhost:1933`）。本页说明认证、SDK/CLI 初始化、响应格式、错误码、异步任务轮询及完整路由目录。

## 基地址与认证

各认证模式（`dev`、`api_key`、`trusted`、`oidc`、`ldap`）详见[认证指南](../guides/04-authentication.md)。

| 请求头 | 说明 |
|---|---|
| `Authorization: Bearer <key>` | 推荐的 API Key 凭据 |
| `X-API-Key: <key>` | 备选 API Key 请求头 |
| `X-OpenViking-Account` | 账号 ID；用于 `trusted`/`dev` 模式或透传网关（`api_key` 模式忽略） |
| `X-OpenViking-User` | 用户 ID；用于 `trusted`/`dev` 模式或透传网关（`api_key` 模式忽略） |
| `X-OpenViking-Actor-Peer` | 可选的代理执行者 Peer ID（替代已停用的旧 `X-OpenViking-Agent` / `agent_id`） |
| `X-Request-ID` | 客户端传入的请求关联 ID |

- 仅在 `dev` 模式跳过认证（未设置 `auth_mode` 且未设置 `server.root_api_key` 时自动启用）。`/health` 和 `/ready` 始终无需认证。
- 裸 HTTP 导入本地文件时，必须先调用 `POST /api/v1/resources/temp_upload`（本地目录先打包为 `.zip`；默认 `upload_mode=local`，仅分布式共享上传时设为 `upload_mode=shared`），再传入 `temp_file_id`。`POST /api/v1/resources` 可直接接收远端 URL，不接受宿主机本地路径。Python SDK（`ovcli.conf` 中 `upload.mode = "shared"`）、Go SDK（`Config{UploadMode: "shared"}`）、TypeScript SDK 与 `ov` CLI（`OPENVIKING_UPLOAD_MODE=shared`）会自动上传本地文件。

## SDK 与 CLI

| 客户端 | 安装方式 | 参考文档 |
|---|---|---|
| Python SDK（`SyncHTTPClient` / `AsyncHTTPClient`） | `python -m pip install --upgrade openviking-sdk` | [`sdk/python/README.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/python/README.md) |
| TypeScript SDK（Node.js 18+，ESM/CJS/TS） | `npm install @openviking/sdk` | [`sdk/typescript/README_CN.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/typescript/README_CN.md) |
| Go SDK（`sdk/go`，无旧 `agent_id` 兼容） | `go get github.com/volcengine/OpenViking/sdk/go` | [`sdk/go/README_CN.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/go/README_CN.md) |
| CLI（`ov`） | `npm install -g @openviking/cli` | [客户端配置](../configuration/02-client.md) |

<a id="完全不依赖配置文件使用-python-sdk-客户端"></a>

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key", timeout=120.0)
client.initialize()  # 使用完毕后调用 client.close()
```

**TypeScript SDK**

```ts
import { OpenVikingClient } from "@openviking/sdk";

const client = new OpenVikingClient({ baseUrl: "http://localhost:1933", apiKey: "your-key" });
const results = await client.search("部署文档", { targetUri: "viking://resources" });
```

**Go SDK**

```go
client, err := openviking.NewClient(openviking.Config{BaseURL: "http://localhost:1933", APIKey: "your-key"})
if err != nil {
    return err
}
defer client.CloseIdleConnections()
```

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/fs/ls?uri=viking://" -H "Authorization: Bearer your-key"
```

- **请求关联**：三个 SDK 均可从基础客户端派生请求级视图，共享 transport 与连接池且不修改基础客户端：Python `client.with_options(request_id=id)`、TypeScript `client.withOptions({ requestId: id })`、Go `client.WithOptions(openviking.ClientOptions{RequestID: id})`。未传、空串或纯空白时保留基础请求头。
- **共享客户端配置（`ovcli.conf`）**：Python HTTP 客户端（不依赖 `ovcli.conf` 也可工作；显式构造参数覆盖文件与环境变量；默认超时 `60.0` 秒；已有文件无效仍会导致构造失败）和 `ov` CLI 共用 `~/.openviking/ovcli.conf`（可用 `OPENVIKING_CLI_CONFIG_FILE` 指定）。字段：`url`（必填）、`api_key`（`null`）、`account`（`null`，仅 `trusted`/`dev`）、`user`（`null`，仅 `trusted`/`dev`）、`timeout`（`60.0`）、`output`（`"table"` | `"json"`）。详见[服务端配置](../configuration/01-server.md)与[客户端配置](../configuration/02-client.md)。

```json
{
  "url": "http://localhost:1933",
  "api_key": "your-user-or-admin-key",
  "output": "table"
}
```

<a id="cli-输出格式"></a>

- **CLI 输出与退出码**：用法 `ov [全局选项] <command> [参数]`（全局选项须在 `<command>` 之前：`--output`/`-o` 默认 `table` 可选 `json`，`--compact`/`-c` 默认开启，`--compact=false` 返回解包后的格式化 JSON，`--version`）。Table 模式下 `read`/`abstract`/`overview` 直接输出正文，`mkdir`/`rm`/`mv` 输出确认信息。JSON 模式包装为 `{"ok": true, "result": {}}` 或 `{"ok": false, "error": {"code": "NOT_FOUND", "message": "Resource not found", "details": {}}}`。退出码：`0` 成功，`1` 运行/API/连接错误（无独立退出码 `3`），`2` 参数无效、配置或凭据错误、或对不支持的命令使用 `--sudo`。

## 响应格式

常规 JSON 端点统一使用以下信封（文件下载、SSE、Metrics 与 WebDAV 使用各自接口约定的格式）：

```json
{"status": "ok", "result": {"uri": "viking://resources/docs/"}}
```

```json
{"status": "error", "error": {"code": "NOT_FOUND", "message": "Resource not found: viking://resources/nonexistent/"}}
```

- 顶层 `status` 表示 HTTP API 传输成功；`result` 中的业务状态（如 `"success"`、`"accepted"` 或任务状态）不是传输错误。同步处理失败返回非 2xx 与顶层 `status="error"`，Python HTTP SDK 会映射为对应的 `OpenVikingError` 子类（如 `ProcessingError`）。
- 请求校验失败（JSON 语法错误、缺少必填字段或参数值非法）统一返回 HTTP `400`、`error.code="INVALID_ARGUMENT"` 及可选的 `error.details.validation_errors`（不返回 FastAPI 原生 `{"detail": ...}`）。

### 错误码

| 错误码 | HTTP | 说明 | 错误码 | HTTP | 说明 |
|---|---|---|---|---|---|
| `OK` | 200 | 成功 | `DEADLINE_EXCEEDED` | 504 | 操作或抓取超时 |
| `INVALID_ARGUMENT` | 400 | 参数无效、缺 `recursive=true` 或源域名不存在 | `UNAVAILABLE` | 503 | 服务或上游来源不可用 |
| `INVALID_URI` | 400 | 无效的 Viking URI 格式 | `PROCESSING_ERROR` | 500 | 资源或语义处理失败 |
| `UNAUTHENTICATED` | 401 | 缺少或无效的 API Key | `INTERNAL` | 500 | 服务端内部错误、锁损坏或解密失败 |
| `PERMISSION_DENIED` | 403 | 权限不足 | `UNIMPLEMENTED` | 501 | 功能未实现 |
| `NOT_FOUND` | 404 | 资源未找到 | `EMBEDDING_FAILED` | 500 | Embedding 生成失败 |
| `ALREADY_EXISTS` | 409 | 资源已存在 | `VLM_FAILED` | 500 | VLM 调用失败 |
| `CONFLICT` | 409 | 与进行中任务或路径锁竞争冲突 | `SESSION_EXPIRED` | 410 | 会话已过期 |
| `FAILED_PRECONDITION` | 412 | 前置条件不满足 | `NOT_INITIALIZED` | — | 组件或客户端未初始化（需调用 `initialize()`） |
| `RESOURCE_EXHAUSTED` | 429 | 超出速率限制 | | | |

## 异步任务轮询

后台操作（资源导入、会话提交、规则编译、索引重建、异步 OVPack 导出/备份）会返回 `task_id`。请轮询 `GET /api/v1/tasks/{task_id}`（见[后台任务](17-tasks.md)）直至 `result.status` 变为 `"completed"`，并显式处理 `"failed"` 或 `"cancelled"`：

```json
{"status": "ok", "result": {"task_id": "tsk_01j9x", "status": "completed", "result": {}}}
```

## API 端点总览

以下目录覆盖 `openviking-server` 实际挂载的全部路由，每行链接到对应详细参考页（详细页仅展示真实支持的 SDK/CLI 能力）。嵌入部署的网关共用服务端端口；独立部署的网关使用独立端口。

| 方法 | 路径 | 文档 | 说明 |
|---|---|---|---|
| GET | `/health`、`/ready`、`/api/v1/system/status` | [系统状态](07-system.md) | 健康/就绪检查（无需认证）与系统状态 |
| POST | `/api/v1/system/wait`、`/api/v1/system/consistency` | [系统状态](07-system.md) | 等待后台处理完成；检查文件系统与向量一致性 |
| POST / DELETE | `/api/v1/resources` | [资源管理](02-resources.md) | 从 URL/`temp_file_id` 导入资源，或删除共享资源 |
| POST | `/api/v1/resources/temp_upload`、`/api/v1/resources/cp`、`/api/v1/resources/mv` | [资源管理](02-resources.md) | 上传临时文件；在共享子树内复制或移动资源 |
| GET | `/api/v1/fs/ls`、`/api/v1/fs/tree`、`/api/v1/fs/stat`、`/api/v1/fs/attrs` | [文件系统](03-filesystem.md) | 目录列举、目录树、资源状态与逻辑扩展属性 |
| POST | `/api/v1/fs/mkdir`、`/api/v1/fs/cp`、`/api/v1/fs/mv`、`/api/v1/fs/attrs/set_tags` | [文件系统](03-filesystem.md) | 创建目录、复制/移动（含向量）、设置标签（兼容别名） |
| DELETE | `/api/v1/fs` | [文件系统](03-filesystem.md) | 删除文件或目录 |
| GET | `/api/v1/acl` | [ACL](12-acl.md) | 获取直接、继承与有效 ACL |
| PUT / DELETE | `/api/v1/acl` | [ACL](12-acl.md) | 替换或清空资源的直接 ACL |
| POST | `/api/v1/acl/grant`、`/api/v1/acl/revoke` | [ACL](12-acl.md) | 授予或撤销单个 principal 的直接权限 |
| GET | `/api/v1/content/read`、`/api/v1/content/abstract`、`/api/v1/content/overview`、`/api/v1/content/download` | [内容](12-content.md) | 读取 L2/L0/L1 内容或下载原始字节 |
| POST | `/api/v1/content/write`、`/api/v1/content/batch-write` | [内容](12-content.md) | 单文件或批量写入文本并刷新索引 |
| POST | `/api/v1/content/ensure_directory_index`、`/api/v1/content/reindex` | [内容](12-content.md) | 确保目录索引就绪；重建语义或向量索引 |
| POST | `/api/v1/content/set_tags`、`/api/v1/content/batch_set_tags` | [内容](12-content.md) | 为单个或 1～50 个 URI 设置检索标签 |
| GET / POST | `/api/v1/skills` | [技能](04-skills.md) | 列出或添加技能 |
| POST | `/api/v1/skills/find`、`/api/v1/skills/validate` | [技能](04-skills.md) | 搜索或校验技能 |
| GET | `/api/v1/skills/{skill_name}`、`/api/v1/skills/{skill_name}/audit` | [技能](04-skills.md) | 获取技能或查询归属与变更历史 |
| PUT / DELETE | `/api/v1/skills/{skill_name}` | [技能](04-skills.md) | 更新或删除技能 |
| GET / POST | `/api/v1/mcps` | [MCP 与实时上下文](26-mcp-live-context.md) | 列出或注册 MCP Server |
| GET / DELETE | `/api/v1/mcps/{name}` | [MCP 与实时上下文](26-mcp-live-context.md) | 查看或删除 MCP Server 及其工具目录 |
| GET | `/api/v1/mcps/status`、`/api/v1/mcps/mounts` | [MCP 与实时上下文](26-mcp-live-context.md) | 检查可达性；查询实时上下文挂载 |
| POST | `/api/v1/mcps/validate`、`/api/v1/mcps/{name}/sync`、`/api/v1/mcps/find`、`/api/v1/mcps/invoke` | [MCP 与实时上下文](26-mcp-live-context.md) | 校验连接、同步工具、语义检索工具、调用工具 |
| POST / DELETE | `/api/v1/mcps/mount` | [MCP 与实时上下文](26-mcp-live-context.md) | 创建/替换或删除单个实时上下文节点 |
| POST | `/api/v1/mcps/batch-mount`、`/api/v1/mcps/batch-unmount` | [MCP 与实时上下文](26-mcp-live-context.md) | 批量挂载或卸载实时上下文节点 |
| GET / POST | `/api/v1/sessions` | [会话](05-sessions.md) | 列出或创建会话 |
| GET / DELETE | `/api/v1/sessions/{session_id}` | [会话](05-sessions.md) | 获取或删除会话 |
| PATCH | `/api/v1/sessions/{session_id}/config` | [会话](05-sessions.md) | 更新可变会话配置 |
| GET | `/api/v1/sessions/{session_id}/context`、`/api/v1/sessions/{session_id}/archives/{archive_id}` | [会话](05-sessions.md) | 获取组装上下文或读取会话归档 |
| GET | `/api/v1/sessions/{session_id}/tool-results`、`/api/v1/sessions/{session_id}/tool-results/{tool_result_id}`、`/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search` | [会话](05-sessions.md) | 列出、读取或在工具结果内搜索 |
| POST | `/api/v1/sessions/{session_id}/messages`、`/api/v1/sessions/{session_id}/messages/batch`、`/api/v1/sessions/history` | [会话](05-sessions.md) | 单条/批量追加消息；检索或读取已保存历史 |
| POST | `/api/v1/sessions/{session_id}/commit`、`/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | [会话](05-sessions.md) | 归档会话并记忆提取；重试失败或无主归档 |
| POST | `/api/v1/search/recall` | [记忆](16-memory.md) | 已弃用：`/api/v1/search/search`（`mode="context"`）的轻量预设 |
| POST | `/api/v1/rules/compile`、`/api/v1/rules/search` | [规则（Beta）](26-rules.md) | 异步编译用户规则；召回适用的 active 规则 |
| GET | `/api/v1/agent-evolution/experiences/trajectories`、`/api/v1/agent-evolution/experiences/outcomes` | [Agent 进化](19-agent-evolution.md) | 查询应用 Experience 的 Trajectory 及结果聚合分布 |
| POST | `/api/v1/search/find`、`/api/v1/search/search`、`/api/v1/search/grep`、`/api/v1/search/glob` | [检索](06-retrieval.md) | 语义搜索、上下文感知搜索、内容模式搜索、文件匹配 |
| GET | `/api/v1/watches`、`/api/v1/watches/{task_id}` | [Watch](15-watches.md) | 列出、按 `to_uri` 查询或按任务 ID 获取 Watch |
| PATCH | `/api/v1/watches`、`/api/v1/watches/{task_id}` | [Watch](15-watches.md) | 按 `to_uri` 或任务 ID 更新、暂停或恢复 Watch |
| DELETE | `/api/v1/watches`、`/api/v1/watches/{task_id}` | [Watch](15-watches.md) | 按 `to_uri` 或任务 ID 删除 Watch |
| POST | `/api/v1/watches/trigger`、`/api/v1/watches/{task_id}/trigger` | [Watch](15-watches.md) | 按 `to_uri` 或任务 ID 立即触发 Watch |
| POST | `/api/v1/snapshot/commit`、`/api/v1/snapshot/restore` | [快照](11-snapshot.md) | 创建或恢复历史快照 |
| GET | `/api/v1/snapshot/log`、`/api/v1/snapshot/versions`、`/api/v1/snapshot/show` | [快照](11-snapshot.md) | 查看快照历史、文件原生版本或快照内容 |
| GET | `/api/v1/snapshot/diff`、`/api/v1/snapshot/diff-paths`、`/api/v1/snapshot/ignore` | [快照](11-snapshot.md) | 对比快照、分页列出变更路径、读取忽略规则 |
| PUT / DELETE | `/api/v1/snapshot/ignore` | [快照](11-snapshot.md) | 替换或清空快照忽略规则 |
| POST | `/api/v1/pack/export`、`/api/v1/pack/import`、`/api/v1/pack/backup`、`/api/v1/pack/restore` | [OVPack](14-ovpack.md) | 导出/导入 `.ovpack`；备份/恢复公开作用域 |
| GET | `/api/v1/pack/download/{task_id}`、`/api/v1/pack/download/{task_id}/manifest`、`/api/v1/pack/download/{task_id}/parts/{part_index}` | [OVPack](14-ovpack.md) | 下载单包或分片导出的 `.ovpack` 与 `manifest.json` |
| GET | `/api/v1/tasks`、`/api/v1/tasks/{task_id}` | [后台任务](17-tasks.md) | 列出或查询后台任务 |
| POST | `/api/v1/tasks/{task_id}/cancel` | [后台任务](17-tasks.md) | 取消后台任务 |
| GET | `/api/v1/observer/queue`、`/api/v1/observer/vikingdb`、`/api/v1/observer/models`、`/api/v1/observer/lock` | [运行观测](18-observer.md) | 队列、VikingDB、模型与锁运行状态 |
| GET | `/api/v1/observer/retrieval`、`/api/v1/observer/filesystem`、`/api/v1/observer/system` | [运行观测](18-observer.md) | 检索、文件系统与聚合运行状态 |
| GET | `/metrics` | [Metrics](09-metrics.md) | Prometheus 指标导出 |
| GET / PATCH | `/api/v1/admin/configuration`、`/api/v1/admin/accounts/{account_id}/configuration` | [管理员](08-admin.md) | 读写 Cluster 与 Account 层运行时配置 |
| GET / PATCH | `/api/v1/admin/accounts/{account_id}/settings`、`/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | [管理员](08-admin.md) | 读写存量账号配置（deprecated）或用户级配置 |
| POST | `/api/v1/admin/configuration/test-model`、`/api/v1/admin/restart`、`/api/v1/admin/migrate` | [管理员](08-admin.md) | 测试草稿模型/Embedding；优雅重启（ROOT）；预留迁移（ROOT） |
| GET | `/api/v1/admin/metric-inventory` | [管理员](08-admin.md) | 流式导出离线报表元数据清单（仅 ROOT） |
| GET / PUT | `/api/v1/admin/agent-evolution` | [管理员](08-admin.md) | 读写 Agent 进化开关（deprecated） |
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates`、`/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | [管理员](08-admin.md) | 列出或读取账号记忆模板 |
| PUT / DELETE | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | [管理员](08-admin.md) | 发布或清除单个记忆模板覆盖 |
| GET / POST | `/api/v1/admin/accounts`、`/api/v1/admin/accounts/{account_id}/users`、`/api/v1/admin/accounts/{account_id}/groups` | [管理员](08-admin.md) | 列出或创建账号、用户与用户组 |
| GET / DELETE | `/api/v1/admin/accounts/{account_id}`、`/api/v1/admin/accounts/{account_id}/users/{user_id}` | [管理员](08-admin.md) | 获取无凭据元数据或删除账号/用户 |
| DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | [管理员](08-admin.md) | 删除用户组 |
| GET | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | [管理员](08-admin.md) | 列出用户组成员 |
| PUT / DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | [管理员](08-admin.md) | 批量添加或移除用户组成员 |
| GET / PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | [管理员](08-admin.md) | 查询（必填 `path`）或冻结/解冻 USER 文件 |
| PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/role` | [管理员](08-admin.md) | 在 `USER` 与 `ADMIN` 之间变更角色 |
| POST | `/api/v1/admin/accounts/{account_id}/users/{user_id}/key` | [管理员](08-admin.md) | 重新生成用户 API Key |
| GET / PATCH | `/api/v1/user-settings/add-locations` | [管理员](08-admin.md) | 读写当前用户添加位置（deprecated） |
| DELETE | `/api/v1/user-settings/add-locations` | [管理员](08-admin.md) | 清除当前用户添加位置覆盖（deprecated） |
| GET | `/api/v1/privacy-configs`、`/api/v1/privacy-configs/tree`、`/api/v1/privacy-configs/{category}` | [隐私配置](10-privacy.md) | 列出隐私分类、元数据树或分类下的目标 |
| GET | `/api/v1/privacy-configs/{category}/{target_key}`、`/api/v1/privacy-configs/{category}/{target_key}/fields`、`/api/v1/privacy-configs/{category}/{target_key}/field` | [隐私配置](10-privacy.md) | 读取生效配置、安全字段元数据或单字段引用/值 |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions`、`/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | [隐私配置](10-privacy.md) | 列出或读取指定配置版本 |
| POST | `/api/v1/privacy-configs/scan`、`/api/v1/privacy-configs/seal`、`/api/v1/privacy-configs/resolve`、`/api/v1/privacy-configs/{category}/{target_key}/activate` | [隐私配置](10-privacy.md) | 扫描/修复、脱敏封装、显式读取字段值或激活版本 |
| POST / PATCH | `/api/v1/privacy-configs/{category}/{target_key}` | [隐私配置](10-privacy.md) | 写入并激活新版本，或原子合并字段 |
| DELETE | `/api/v1/privacy-configs/{category}/{target_key}`、`/api/v1/privacy-configs/{category}/{target_key}/field`、`/api/v1/privacy-configs/selector` | [隐私配置](10-privacy.md) | 删除目标、当前字段或按 URI/reference 删除 |
| GET | `/gateway/admin/access`、`/gateway/admin/guides`、`/gateway/admin/tools`、`/gateway/admin/overview`、`/gateway/admin/logs` | [网关管理](25-gateway.md) | 权限与告警、网关地址、可用工具、用量概览与请求日志 |
| GET | `/gateway/admin/upstreams`、`/gateway/admin/upstreams/{identifier}`、`/gateway/admin/policies`、`/gateway/admin/policies/{identifier}`、`/gateway/admin/keys/{identifier}` | [网关管理](25-gateway.md) | 列出或读取上游、上下文配置与网关密钥元数据 |
| PUT / DELETE | `/gateway/admin/upstreams/{identifier}`、`/gateway/admin/policies/{identifier}` | [网关管理](25-gateway.md) | 创建/替换或删除上游或上下文配置 |
| POST | `/gateway/admin/upstreams/{identifier}/test`、`/gateway/admin/upstreams/{identifier}/models`、`/gateway/admin/upstreams/import-vlm` | [网关管理](25-gateway.md) | 测试上游、拉取模型 ID 或导入服务端 VLM（仅嵌入） |
| GET / POST | `/gateway/admin/keys` | [网关管理](25-gateway.md) | 列出可见网关密钥或签发新密钥 |
| DELETE | `/gateway/admin/keys/{identifier}`、`/gateway/admin/users/{user_id}/data`、`/gateway/admin/account/data` | [网关管理](25-gateway.md) | 吊销网关密钥；删除用户（admin/root）或账号（root）数据 |
| POST | `/gateway/admin/keys/{identifier}/capture/reset` | [网关管理](25-gateway.md) | 将对话改存至新的 OpenViking 会话 |
| POST | `/api/v1/openviking-assets/resolve`、`/api/v1/openviking-assets/preflight` | [OpenViking Assets](22-openviking-assets.md) | 解析校验资产计划；只读 Git 预检 |
| OPTIONS | `/webdav/resources`、`/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | 查询 WebDAV 能力 |
| PROPFIND | `/webdav/resources`、`/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | 查询资源属性 |
| GET / HEAD | `/webdav/resources`、`/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | 读取文件或目录 |
| PUT | `/webdav/resources`、`/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | 写入 UTF-8 文本文件 |
| DELETE | `/webdav/resources`、`/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | 删除文件或目录 |
| MKCOL | `/webdav/resources`、`/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | 创建目录 |
| MOVE | `/webdav/resources`、`/webdav/resources/{resource_path}` | [WebDAV](20-webdav.md) | 移动或重命名资源 |
| POST | `/api/v1/compile/create`、`/api/v1/compile`、`/api/v1/compile/config/update`、`/api/v1/compile/embeddings` | [Agent Runtime](23-agent-runtime.md) | 创建/更新 Compile 配置、提交任务、生成临时路由向量 |
| GET | `/api/v1/compile/config`、`/api/v1/compile/configs`、`/api/v1/compile/capabilities`、`/api/v1/compile/submissions/{key}` | [Agent Runtime](23-agent-runtime.md) | 读取/列举 Compile 配置、可用性与提交键 |
| GET | `/api/v1/compile/runs`、`/api/v1/compile/runs/{task_id}`、`/api/v1/compile/runs/{task_id}/outputs` | [Agent Runtime](23-agent-runtime.md) | 列举运行记录、查询单次运行或由快照推导产出 |
| GET | `/bot/v1/health`、`/bot/v1/compile/{task_id}` | [VikingBot](24-vikingbot.md) | VikingBot 健康检查；已停用编译状态迁移提示 |
| POST | `/bot/v1/chat`、`/bot/v1/chat/stream`、`/bot/v1/feedback` | [VikingBot](24-vikingbot.md) | 非流式/流式对话与回答反馈 |
| POST | `/bot/v1/sessions/{session_id}/interrupt`、`/bot/v1/sessions/{session_id}/steer`、`/bot/v1/compile`、`/bot/v1/compile/{task_id}/cancel` | [VikingBot](24-vikingbot.md) | 中断/追加流式会话；已停用编译迁移提示 |

## 相关文档

- [服务端配置](../configuration/01-server.md) · [客户端配置](../configuration/02-client.md) · [认证指南](../guides/04-authentication.md)
