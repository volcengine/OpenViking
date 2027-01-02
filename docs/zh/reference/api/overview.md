---
description: OpenViking HTTP API 与 Python/TypeScript/Go SDK 的连接认证、标准响应格式、错误码、异步任务轮询及完整端点总览。
---

# HTTP API 与 SDK 约定

所有 OpenViking 客户端均通过 HTTP 连接 `openviking-server`（默认地址：`http://localhost:1933`）。

## 服务地址与认证

鉴权模式（`dev`、`api_key`、`trusted`、`oidc`、`ldap`）详见[身份认证](../../operate/security/authentication.md)。

| 请求头 | 说明 |
|---|---|
| `Authorization: Bearer <key>` | 推荐的 API Key 凭据头（备选：`X-API-Key: <key>`） |
| `X-OpenViking-Account` | 账号 ID；用于 `trusted`/`dev` 模式或透传身份的网关（`api_key` 模式忽略） |
| `X-OpenViking-User` | 用户 ID；用于 `trusted`/`dev` 模式或透传身份的网关（`api_key` 模式忽略） |
| `X-OpenViking-Actor-Peer` | 可选的委托调用方 Peer ID |
| `X-OpenViking-View` | 可选的视图名称，见[视图 API](views.md) |
| `X-Request-ID` | 客户端传入的请求关联 ID |

- 仅当 `auth_mode` 与 `server.root_api_key` 均未设置时自动进入 `dev` 模式并跳过认证；`/health` 和 `/ready` 始终无需认证。
- 裸 HTTP 导入本地文件时须先调用 `POST /api/v1/resources/temp_upload`（本地目录先打成 `.zip`；默认 `upload_mode=local`，仅在分布式共享上传时传 `shared`）再传 `temp_file_id`。`POST /api/v1/resources` 可直接接收远端 URL，不接受宿主机本地路径。Python SDK（`ovcli.conf` 中设置 `upload.mode = "shared"`）和 `ov` CLI（`OPENVIKING_UPLOAD_MODE=shared`）会自动上传本地文件。

## SDK 与 CLI

| SDK | 安装命令 | 完整示例 |
|---|---|---|
| Python | `pip install openviking-sdk` | [`sdk/python/README_CN.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/python/README_CN.md) |
| TypeScript（Node.js 18+） | `npm install @openviking/sdk` | [`sdk/typescript/README_CN.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/typescript/README_CN.md) |
| Go（不含旧 `agent_id`） | `go get github.com/volcengine/OpenViking/sdk/go` | [`sdk/go/README_CN.md`](https://github.com/volcengine/OpenViking/blob/main/sdk/go/README_CN.md) |

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient
client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key", timeout=120.0)
client.initialize()  # 用完调用 client.close()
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
if err != nil { return err }
defer client.CloseIdleConnections()
```

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/fs/ls?uri=viking://" -H "Authorization: Bearer your-key"
```

- **请求关联**：可从基础客户端派生共享连接池的轻量视图（不修改基础实例）：Python `client.with_options(request_id=id)`、TypeScript `client.withOptions({ requestId: id })`、Go `client.WithOptions(openviking.ClientOptions{RequestID: id})`；空串或纯空白 ID 保留基础请求头。
- **客户端配置与 CLI**：Python `SyncHTTPClient`/`AsyncHTTPClient`（显式参数覆盖文件配置，默认超时 `60s`）与 `ov` CLI 共用 `~/.openviking/ovcli.conf`（`OPENVIKING_CLI_CONFIG_FILE`）。详见[客户端配置](../config/client.md)、[CLI 参考](../cli/ov.md)和[CLI 配置](../cli/cli-config.md)。

## 标准响应格式与错误码

常规 JSON 接口统一返回以下标准响应格式（文件下载、SSE、Metrics 与 WebDAV 使用各接口专属格式）：

```json
{"status": "ok", "result": {"uri": "viking://resources/docs/"}}
```

```json
{"status": "error", "error": {"code": "NOT_FOUND", "message": "Resource not found: viking://resources/nonexistent/"}}
```

- 顶层 `status` 表示传输/API 请求是否成功（`result` 内的业务状态如 `"accepted"` 或任务状态不属于传输错误）。同步处理失败一律返回非 2xx 与 `status="error"`；Python HTTP SDK 会抛出对应的 `OpenVikingError` 子类（如 `ProcessingError`）。
- 请求校验失败（JSON 格式错、缺参或值非法）统一返回 HTTP `400`、`error.code="INVALID_ARGUMENT"` 及可选 `error.details.validation_errors`（不返回 FastAPI 原生 `{"detail": ...}`）。

| 错误码 | HTTP | 说明 | 错误码 | HTTP | 说明 |
|---|---|---|---|---|---|
| `OK` | 200 | 成功 | `DEADLINE_EXCEEDED` | 504 | 操作或远端抓取超时 |
| `INVALID_ARGUMENT` | 400 | 参数非法、缺 `recursive=true` 或域名不存在 | `UNAVAILABLE` | 503 | 服务或来源站不可用 |
| `INVALID_URI` | 400 | 无效 Viking URI 格式 | `PROCESSING_ERROR` | 500 | 资源或语义处理失败 |
| `UNAUTHENTICATED` | 401 | 缺少或无效的 API Key | `INTERNAL` | 500 | 服务端内部错误、锁损坏或解密失败 |
| `PERMISSION_DENIED` | 403 | 权限不足 | `UNIMPLEMENTED` | 501 | 功能未实现 |
| `NOT_FOUND` | 404 | 资源未找到 | `EMBEDDING_FAILED` | 500 | Embedding 生成失败 |
| `ALREADY_EXISTS` | 409 | 资源已存在 | `VLM_FAILED` | 500 | VLM 调用失败 |
| `CONFLICT` | 409 | 进行中任务或路径锁竞争冲突 | `SESSION_EXPIRED` | 410 | 会话已过期 |
| `FAILED_PRECONDITION` | 412 | 前置条件不满足 | `NOT_INITIALIZED` | — | 客户端/组件未初始化（须先 `initialize()`） |
| `RESOURCE_EXHAUSTED` | 429 | 超出速率限制 | | | |

## 异步任务轮询

资源导入、会话提交、规则编译、索引重建、异步导出/备份等后台操作会返回 `task_id`（通常为 HTTP `202`）。建议轮询 `GET /api/v1/tasks/{task_id}` 直至 `result.status` 变为 `"completed"`，并显式处理 `"failed"` 或 `"cancelled"`，而非依赖 `wait=true` 或全局 `POST /api/v1/system/wait`：

```json
{"status": "ok", "result": {"task_id": "tsk_01j9x", "status": "completed", "result": {}}}
```

## API 端点总览

以下目录以服务端实际挂载路由为准，每组标题跳转对应详细页（详细页仅展示真实支持的 SDK/CLI Tab）。

### [资源与 Watch](resources.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/resources/temp_upload` | 上传后续导入所需的临时文件 |
| POST / DELETE | `/api/v1/resources` | 从 URL/临时文件添加资源，或删除共享资源 |
| POST | `/api/v1/resources/cp` | 在共享资源子树内复制资源 |
| POST | `/api/v1/resources/mv` | 在共享资源子树内移动或重命名资源 |
| GET | `/api/v1/watches`, `/api/v1/watches/{task_id}` | 列出 watch、按 `to_uri` 或任务 ID 查询 |
| PATCH | `/api/v1/watches`, `/api/v1/watches/{task_id}` | 按 `to_uri` 或任务 ID 更新 watch |
| DELETE | `/api/v1/watches`, `/api/v1/watches/{task_id}` | 按 `to_uri` 或任务 ID 删除 watch |
| POST | `/api/v1/watches/trigger`, `/api/v1/watches/{task_id}/trigger` | 按 `to_uri` 或任务 ID 触发 watch |

### [内容](content.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/content/read` | 读取完整内容（L2） |
| GET | `/api/v1/content/abstract` | 读取摘要（L0） |
| GET | `/api/v1/content/overview` | 读取概览（L1） |
| GET | `/api/v1/content/download` | 下载原始文件字节 |
| POST | `/api/v1/content/write` | 写入内容并刷新语义索引 |
| POST | `/api/v1/content/batch-write` | 写入多个文件并刷新索引 |
| POST | `/api/v1/content/set_tags` | 设置检索标签 |
| POST | `/api/v1/content/batch_set_tags` | 批量设置 1～50 个 URI 的检索标签 |
| POST | `/api/v1/content/reindex` | 重建语义或向量索引 |

### [文件系统与 WebDAV](filesystem.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/fs/ls` | 列出目录 |
| GET | `/api/v1/fs/tree` | 获取目录树 |
| GET | `/api/v1/fs/stat` | 获取资源状态 |
| GET | `/api/v1/fs/attrs` | 获取逻辑扩展属性 |
| PATCH | `/api/v1/fs/attrs/metadata` | 更新非索引外部元数据（单条或批量） |
| POST | `/api/v1/fs/attrs/set_tags` | 设置检索标签（兼容别名） |
| POST | `/api/v1/fs/mkdir` | 创建目录 |
| DELETE | `/api/v1/fs` | 删除资源 |
| POST | `/api/v1/fs/cp` | 复制文件或目录及其向量记录 |
| POST | `/api/v1/fs/mv` | 移动或重命名资源 |
| OPTIONS | `/webdav/resources`, `/webdav/resources/{resource_path}` | 查询 WebDAV 能力 |
| PROPFIND | `/webdav/resources`, `/webdav/resources/{resource_path}` | 查询资源属性 |
| GET / HEAD | `/webdav/resources`, `/webdav/resources/{resource_path}` | 读取文件或目录 |
| PUT | `/webdav/resources`, `/webdav/resources/{resource_path}` | 写入 UTF-8 文本文件 |
| DELETE | `/webdav/resources`, `/webdav/resources/{resource_path}` | 删除文件或目录 |
| MKCOL | `/webdav/resources`, `/webdav/resources/{resource_path}` | 创建目录 |
| MOVE | `/webdav/resources`, `/webdav/resources/{resource_path}` | 移动或重命名资源 |

### [检索](retrieval.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/search/find` | 语义搜索 |
| POST | `/api/v1/search/search` | 上下文感知搜索（`mode="context"` 返回可注入的组装上下文） |
| POST | `/api/v1/search/grep` | 内容模式搜索 |
| POST | `/api/v1/search/glob` | 文件模式匹配 |

### [会话](sessions.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| POST / GET | `/api/v1/sessions` | 创建或列出会话 |
| GET / DELETE | `/api/v1/sessions/{session_id}` | 获取或删除会话 |
| PATCH | `/api/v1/sessions/{session_id}/config` | 更新可变会话配置 |
| GET | `/api/v1/sessions/{session_id}/tool-results` | 列出外置工具结果 |
| GET | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | 读取工具结果 |
| GET | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search` | 在工具结果内搜索 |
| GET | `/api/v1/sessions/{session_id}/context` | 获取组装后的上下文 |
| GET | `/api/v1/sessions/{session_id}/archives/{archive_id}` | 获取会话归档 |
| POST | `/api/v1/sessions/history` | 搜索、读取或概览已保存历史（面向模型的文本） |
| POST | `/api/v1/sessions/{session_id}/commit` | 归档会话并提取记忆 |
| POST | `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | 重试失败或无主的会话归档 |
| POST | `/api/v1/sessions/{session_id}/messages` | 添加单条消息 |
| POST | `/api/v1/sessions/{session_id}/messages/batch` | 批量添加消息 |

### [记忆与 Agent 进化](memory.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/agent-evolution/experiences/trajectories` | 分页查询消费过指定 Experience 的 Trajectory |
| GET | `/api/v1/agent-evolution/experiences/outcomes` | 聚合消费过指定 Experience 的 Trajectory 结果分布 |

### [技能](skills.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET / POST | `/api/v1/skills` | 列出或添加技能 |
| POST | `/api/v1/skills/find` | 搜索技能 |
| POST | `/api/v1/skills/validate` | 校验技能数据 |
| GET | `/api/v1/skills/{skill_name}` | 获取技能 |
| GET | `/api/v1/skills/{skill_name}/audit` | 查询技能归属与修改历史 |
| PUT / DELETE | `/api/v1/skills/{skill_name}` | 更新或删除技能 |

### [MCP 与实时上下文](live-context-and-mcp.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/mcps/validate` | 校验 MCP Server 连接并发现工具（不保存） |
| POST / GET | `/api/v1/mcps` | 注册 MCP Server 或列出已注册服务 |
| GET / DELETE | `/api/v1/mcps/{name}` | 查看或删除 MCP Server 及其工具目录 |
| GET | `/api/v1/mcps/status` | 检查 MCP Server 连通性 |
| POST | `/api/v1/mcps/{name}/sync` | 同步工具目录并报告受影响的实时上下文挂载 |
| POST | `/api/v1/mcps/find` | 语义检索 MCP 工具 |
| POST | `/api/v1/mcps/invoke` | 调用 MCP 工具 |
| POST / DELETE | `/api/v1/mcps/mount` | 创建/替换或删除单个 MCP 实时上下文节点 |
| POST | `/api/v1/mcps/batch-mount` | 批量创建或替换实时上下文节点 |
| POST | `/api/v1/mcps/batch-unmount` | 批量删除挂载及其节点 |
| GET | `/api/v1/mcps/mounts` | 查询 MCP Server 或工具的挂载 |

### [规则（Beta）](rules.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/rules/search` | 按任务上下文召回适用的 active 规则 |

### [快照](snapshots.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/snapshot/commit` | 创建快照 |
| GET | `/api/v1/snapshot/log` | 查看快照历史 |
| GET | `/api/v1/snapshot/versions` | 列出文件原生快照历史 |
| POST | `/api/v1/snapshot/restore` | 恢复历史快照 |
| GET | `/api/v1/snapshot/show` | 查看快照或其中的文件 |
| GET | `/api/v1/snapshot/diff` | 对比快照 |
| GET | `/api/v1/snapshot/diff-paths` | 分页列出变化的源文件 |
| GET | `/api/v1/snapshot/ignore` | 读取快照忽略规则 |
| PUT / DELETE | `/api/v1/snapshot/ignore` | 替换或清空快照忽略规则 |

### [OVPack 与资产](ovpack.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/pack/export` | 导出 `.ovpack` |
| POST | `/api/v1/pack/import` | 导入 `.ovpack` |
| POST | `/api/v1/pack/backup` | 备份公开作用域 |
| POST | `/api/v1/pack/restore` | 恢复账号备份包 |
| POST | `/api/v1/admin/full-backup` | 仅 ROOT：异步备份全部账号 |
| POST | `/api/v1/admin/full-restore` | 仅 ROOT：使用 shared 清单和分片上传 ID 异步恢复全部账号 |
| POST | `/api/v1/admin/full-restore/upload` | 仅 ROOT：将全量恢复输入上传至 `viking://upload` 管理暂存区 |
| GET | `/api/v1/pack/download/{task_id}` | 下载单文件 `.ovpack`，或列出分片/全量备份的文件清单 |
| GET | `/api/v1/pack/download/{task_id}/manifest` | 下载 `manifest.json` 或 `full-dump.json` |
| GET | `/api/v1/pack/download/{task_id}/parts/{part_index}` | 下载多文件分片导出/备份的单个分片 |
| POST | `/api/v1/openviking-assets/resolve` | 解析校验 Catalog 与 Manifest，返回标准化资产计划 |
| POST | `/api/v1/openviking-assets/preflight` | 只读校验 Git 仓库与 ref 访问权限 |

### [管理员](admin.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/admin/metric-inventory` | 流式导出离线报表元数据清单（仅 ROOT） |
| GET / PATCH | `/api/v1/admin/configuration` | 获取或更新集群层运行时配置 |
| POST | `/api/v1/admin/configuration/test-model` | 测试草稿模型或 Embedding 连接（不保存） |
| POST | `/api/v1/admin/restart` | 请求支持的服务端进程优雅重启（仅 ROOT） |
| GET / PATCH | `/api/v1/admin/accounts/{account_id}/configuration` | 获取或更新账号层运行时配置及 Agent 进化开关 |
| GET / PUT | `/api/v1/admin/agent-evolution` | 获取或更新 Agent 进化状态（deprecated） |
| GET / PATCH | `/api/v1/admin/accounts/{account_id}/settings` | 获取或更新存量账号配置（deprecated） |
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates` | 列出可编辑记忆模板、默认值及生效值 |
| GET | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | 查询单个记忆模板 |
| PUT / DELETE | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | 发布记忆模板覆盖，或删除覆盖恢复默认 |
| POST / GET | `/api/v1/admin/accounts` | 创建账号（及首个管理员）或列出账号 |
| POST | `/api/v1/admin/migrate` | 预留迁移入口（仅 ROOT；当前返回 400） |
| GET / DELETE | `/api/v1/admin/accounts/{account_id}` | 获取单个账号的无凭据元数据或删除账号 |
| POST / GET | `/api/v1/admin/accounts/{account_id}/users` | 注册用户或列出用户 |
| GET / DELETE | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | 获取用户成员信息或移除用户 |
| GET / PATCH | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | 获取或更新用户添加位置、记忆策略与隐私设置 |
| GET | `/api/v1/user-settings/add-locations` | 读取当前用户添加位置（deprecated） |
| PATCH / DELETE | `/api/v1/user-settings/add-locations` | 更新或清除当前用户添加位置（deprecated） |
| GET / PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | 查询（`path`）或冻结/解冻 USER 文件 |
| PUT | `/api/v1/admin/accounts/{account_id}/users/{user_id}/role` | 在 USER 与 ADMIN 间变更角色 |
| POST | `/api/v1/admin/accounts/{account_id}/users/{user_id}/key` | 重新生成用户 API Key |
| POST / GET | `/api/v1/admin/accounts/{account_id}/groups` | 创建或列出用户组 |
| DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | 删除用户组 |
| GET | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | 列出用户组成员 |
| PUT / DELETE | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | 批量添加或移除用户组成员 |

### [访问控制（ACL）](acl.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/acl` | 获取资源的直接、继承和有效 ACL |
| PUT / DELETE | `/api/v1/acl` | 替换或清空资源的直接 ACL |
| POST | `/api/v1/acl/grant` | 设置单个 principal 的直接权限级别 |
| POST | `/api/v1/acl/revoke` | 删除单个 principal 的直接授权 |

### [视图](views.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET / POST | `/api/v1/views` | 列出当前用户的视图，或创建、替换视图 |
| GET / DELETE | `/api/v1/views/{name}` | 查看或删除视图定义 |

### [隐私配置](privacy.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/privacy-configs` | 列出隐私配置分类 |
| GET | `/api/v1/privacy-configs/tree` | 树形列出目标和字段元数据（不返回值） |
| POST | `/api/v1/privacy-configs/scan` | 扫描或修复正文中的登记值 |
| POST | `/api/v1/privacy-configs/seal` | 把登记值替换为引用（可选登记新 token） |
| GET | `/api/v1/privacy-configs/{category}` | 列出分类目标 |
| GET / POST | `/api/v1/privacy-configs/{category}/{target_key}` | 获取生效配置，或写入并激活新版本 |
| PATCH / DELETE | `/api/v1/privacy-configs/{category}/{target_key}` | 原子合并字段（不存在则创建），或删除目标及全部版本 |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/fields` | 列出不含明文的安全字段元数据 |
| GET / DELETE | `/api/v1/privacy-configs/{category}/{target_key}/field` | 获取/显式读取字段，或删除当前字段 |
| POST | `/api/v1/privacy-configs/resolve` | 按 reference/URI 显式读取字段值 |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions` | 列出配置版本 |
| GET | `/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | 获取指定版本 |
| POST | `/api/v1/privacy-configs/{category}/{target_key}/activate` | 激活指定版本 |
| DELETE | `/api/v1/privacy-configs/selector` | 按 URI/reference 删除目标或字段 |

### [系统、任务、观测与指标](system-and-ops.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 基础健康检查（无需认证） |
| GET | `/ready` | AGFS、VectorDB、API Key 管理器与 Embedding 就绪检查（无需认证） |
| GET | `/api/v1/system/status` | 系统状态 |
| POST | `/api/v1/system/wait` | 等待后台处理完成 |
| POST | `/api/v1/system/consistency` | 文件系统与向量索引一致性检查 |
| POST | `/api/v1/tasks/emit` | 提交任务（当前支持 `directory_expire`） |
| GET | `/api/v1/tasks/{task_id}` | 获取后台任务 |
| POST | `/api/v1/tasks/{task_id}/cancel` | 取消后台任务 |
| GET | `/api/v1/tasks` | 列出后台任务 |
| GET | `/api/v1/tasks/summary` | 汇总近 24 小时任务结果 |
| GET | `/api/v1/observer/queue` | 队列状态 |
| GET | `/api/v1/observer/vikingdb` | VikingDB 状态 |
| GET | `/api/v1/observer/models` | 模型状态 |
| GET | `/api/v1/observer/lock` | 锁状态 |
| GET | `/api/v1/observer/retrieval` | 检索状态 |
| GET | `/api/v1/observer/filesystem` | 文件系统状态 |
| GET | `/api/v1/observer/system` | 聚合运行状态 |
| GET | `/metrics` | Prometheus 指标 |

### [网关管理](gateway.md)

内嵌网关复用服务端端口，独立网关使用自身端口。OpenViking API Key 决定账号作用域；修改上游与上下文配置须携带网关管理密钥，未设密钥的本地 dev 模式除外。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/context/admin/access` | 读取调用方权限与部署告警 |
| GET | `/context/admin/guides` | 读取客户端使用的网关地址 |
| GET | `/context/admin/tools` | 列出调用方可用的 OpenViking 工具 |
| GET | `/context/admin/upstreams/{identifier}` | 读取单个上游 |
| GET | `/context/admin/policies/{identifier}` | 读取单个上下文配置 |
| GET | `/context/admin/keys/{identifier}` | 读取单个网关密钥（不含密钥本身） |
| GET | `/context/admin/overview` | 读取调用方可见范围内的用量概览 |
| GET | `/context/admin/logs` | 读取调用方可见的请求日志 |
| GET | `/context/admin/upstreams` | 列出本账号的上游 |
| PUT / DELETE | `/context/admin/upstreams/{identifier}` | 创建/替换或删除上游 |
| POST | `/context/admin/upstreams/{identifier}/test` | 测试上游连接或模型 |
| POST | `/context/admin/upstreams/{identifier}/models` | 使用已保存的上游设置拉取模型 ID |
| POST | `/context/admin/upstreams/import-vlm` | 把服务端 VLM 配置导入为上游（仅内嵌部署） |
| GET | `/context/admin/policies` | 列出本账号的上下文配置 |
| PUT / DELETE | `/context/admin/policies/{identifier}` | 创建/替换或删除上下文配置 |
| GET / POST | `/context/admin/keys` | 列出可见网关密钥或签发新密钥 |
| DELETE | `/context/admin/keys/{identifier}` | 吊销网关密钥 |
| POST | `/context/admin/keys/{identifier}/capture/reset` | 将对话改存到新的 OpenViking 会话 |
| DELETE | `/context/admin/users/{user_id}/data` | admin/root：删除某个用户的网关数据 |
| DELETE | `/context/admin/account/data` | root：删除整个账号的网关数据 |
| POST | `/context/host/upstreams/test` | 供前置服务测试未保存的上游（仅 `host_routing`，无需凭证） |
| POST | `/context/host/upstreams/models` | 供前置服务拉取未保存上游的模型 ID（仅 `host_routing`，无需凭证） |

### [Agent Runtime、Compile 与 VikingBot](agents-and-bot.md)

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/compile/create` | 创建持久 Compile 配置并标记输出目录 |
| POST | `/api/v1/compile` | 创建异步 Compile 任务 |
| GET | `/api/v1/compile/config` | 按 `compile_name` 读取配置 |
| POST | `/api/v1/compile/config/update` | 按 `compile_name` 更新配置 |
| GET | `/api/v1/compile/configs` | 列出可见配置 |
| GET | `/api/v1/compile/runs` | 按 `compile_name` 列出运行记录 |
| GET | `/api/v1/compile/runs/{task_id}` | 按 `compile_name` 和 `task_id` 读取 run |
| GET | `/api/v1/compile/runs/{task_id}/outputs` | 由快照推导运行产出 |
| POST | `/api/v1/compile/embeddings` | 生成 Compile 临时路由文本的向量 |
| GET | `/api/v1/compile/capabilities` | 检查 Compile 可用性 |
| GET | `/api/v1/compile/submissions/{key}` | 按提交键查询任务 |
| GET | `/bot/v1/health` | VikingBot 健康检查 |
| POST | `/bot/v1/chat` | VikingBot 非流式对话 |
| POST | `/bot/v1/chat/stream` | VikingBot 流式对话 |
| POST | `/bot/v1/feedback` | 提交 VikingBot 回答反馈 |
| POST | `/bot/v1/sessions/{session_id}/interrupt` | 中断活跃或排队中的 VikingBot 会话 |
| POST | `/bot/v1/sessions/{session_id}/steer` | 向活跃流式会话发送追加输入 |
| POST | `/bot/v1/compile` | 已停用；返回新 Compile 接口迁移提示 |
| GET | `/bot/v1/compile/{task_id}` | 已停用；返回 Task 接口迁移提示 |
| POST | `/bot/v1/compile/{task_id}/cancel` | 已停用；返回 Task 取消接口迁移提示 |

调用 `POST /api/v1/compile` 时，未指定 `compile_name` 的请求由 `to` 和 `skill` 决定编译模式。

| 目标目录（`to`） | `skill` | 模式 |
|---|---|---|
| `viking://~/memories/rules` | 不传 | [规则编译](rules.md) |
| `viking://~/memories` 或其下的记忆类型目录 | `memory` | [记忆整理](../../features/memory-consolidation.md) |
| 支持的资源、记忆类型或技能目录 | Skill URI | [按指定 Skill 编译](agents-and-bot.md) |

规则编译的目标只能是当前用户的规则根目录。其他模式不能写入该目录或其子目录。

## 相关文档

- [客户端配置（ovcli.conf）](../config/client.md)
- [服务端配置（ov.conf）](../config/server.md)
- [CLI 参考（`ov`）](../cli/ov.md)
- [身份认证](../../operate/security/authentication.md)
