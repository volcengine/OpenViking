# 多租户

用于在多租户环境中管理账号（工作区）、用户、角色、API Key、冻结文件、用户组、运行时配置、记忆模板、用户设置及离线报表导出。除流式 `metric-inventory` 外，所有接口均使用[通用响应信封](01-overview.md#响应格式)。

**部署模式**：同时支持 `api_key` 与 `trusted` 模式。`api_key` 模式下角色始终从 API Key 推导；`trusted` 模式下普通数据请求仍由 `X-OpenViking-Account` + `X-OpenViking-User` 推导身份和角色，而携带已配置 `server.root_api_key` 的 `/api/v1/admin/*` 请求会按 `ROOT` 授权（可不带显式身份头，若携带则须与 URL 中的 account/user 匹配）。

## 角色、权限与 CLI `--sudo`

| 角色 | 范围 |
|------|------|
| `ROOT` | 系统管理员，拥有全部权限（仅来自 `server.root_api_key`） |
| `ADMIN` | 工作区管理员，管理本账号内非 GLOBAL 用户、用户组、设置与模板 |
| `USER` | 普通账号用户 |
| `GLOBAL` | 账号级专用数据面身份（通常供 agent 使用）；仅创建期指定、仅 `ROOT` 可管理，其他同账号角色仅可感知其存在 |

| 操作 | ROOT | ADMIN | USER | GLOBAL |
|------|------|-------|------|--------|
| 创建 / 列出 / 删除工作区 | Y | N | N | N |
| 列出用户 | Y | Y（本账号） | Y（本账号） | N |
| 注册 / 移除用户、变更角色（`USER` <-> `ADMIN`） | Y | Y（本账号，非 GLOBAL） | N | N |
| 创建 / 销毁 / 轮换 / 修改 `GLOBAL` 所属组 | Y | N | N | N |
| 感知 `GLOBAL` 身份存在 | Y | Y（本账号） | Y（本账号） | Y（自身） |
| 将现有角色与 `GLOBAL` 相互转换 | N | N | N | N |
| 管理用户组、成员、冻结文件、记忆模板 | Y | Y（本账号，非 GLOBAL） | N | N |
| 读取 / 修改用户设置 | Y | Y（本账号，非 GLOBAL） | Y（自身） | N |
| 重新生成用户密钥（仅 `api_key` 模式） | Y | Y（本账号，非 GLOBAL） | Y（自身个人密钥） | N |

**CLI `--sudo`**：在 `~/.openviking/ovcli.conf` 中配置 `root_api_key`（`{"url":"http://localhost:1933","api_key":"<user-key>","root_api_key":"<root-key>"}`），即可对 `ov --sudo admin`、`ov --sudo system`、`ov --sudo reindex` 及 `ov --sudo task status|list` 使用 `--sudo`。普通数据命令或未配置 `root_api_key` 时使用 `--sudo` 会报错。

## 端点总览

| 领域 | 方法 | 路径 | 权限 | 用途 |
|------|------|------|------|------|
| **账号管理** | `POST` | `/api/v1/admin/accounts` | `ROOT` | 创建工作区、首个管理员及可选初始配置 |
| | `GET` | `/api/v1/admin/accounts` | `ROOT` | 按通配符/子串过滤并分页列出工作区 |
| | `GET` | `/api/v1/admin/accounts/{account_id}` | `ROOT` | O(1) 无凭据账号判存与元数据点读 |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}` | `ROOT` | 异步删除工作区及全部数据（`202`） |
| **用户与密钥** | `POST` | `/api/v1/admin/accounts/{account_id}/users` | `ROOT / ADMIN` | 注册用户（`global` 仅 `ROOT`） |
| | `GET` | `/api/v1/admin/accounts/{account_id}/users` | `ROOT / ADMIN / USER` | 按角色凭据可见性列出活跃用户 |
| | `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | `ROOT / ADMIN` | O(1) 无凭据用户成员信息点读 |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | `ROOT / ADMIN` | 吊销密钥并异步清理用户数据（`202`） |
| | `PUT` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/role` | `ROOT / ADMIN` | 在 `user` 与 `admin` 之间变更角色 |
| | `POST` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/key` | `ROOT / ADMIN / USER` | 重新生成用户 API Key（仅 `api_key` 模式） |
| | `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file?path={path}` | `ROOT / ADMIN` | 查询用户路径冻结状态（仅元数据） |
| | `PUT` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | `ROOT / ADMIN` | 冻结或解冻 `USER` 文件路径 |
| **用户组** | `POST` | `/api/v1/admin/accounts/{account_id}/groups` | `ROOT / ADMIN` | 创建账号级空用户组 |
| | `GET` | `/api/v1/admin/accounts/{account_id}/groups` | `ROOT / ADMIN` | 列出账号内用户组 |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | `ROOT / ADMIN` | 删除用户组及其全部成员关系（允许非空） |
| | `GET` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT / ADMIN` | 列出用户组成员 ID |
| | `PUT` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT / ADMIN` | 原子批量添加 1–1000 个已有用户 |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT / ADMIN` | 原子批量移除 1–1000 个用户 |
| **运行时配置** | `GET` | `/api/v1/admin/configuration` | `ROOT` | 读取 Cluster 运行时覆盖或 `ov.conf` 文件 |
| | `PATCH` | `/api/v1/admin/configuration` | `ROOT` | 更新 Cluster 运行时覆盖、预览或保存 `ov.conf` |
| | `GET` | `/api/v1/admin/accounts/{account_id}/configuration` | `ROOT / ADMIN` | 读取账号显式配置（含生效 `agent_evolution`） |
| | `PATCH` | `/api/v1/admin/accounts/{account_id}/configuration` | `ROOT / ADMIN` | 三态 PATCH 修改动态账号配置 |
| | `POST` | `/api/v1/admin/configuration/test-model` | `ROOT` | 测试草稿 VLM/Embedding 连接（不保存） |
| | `POST` | `/api/v1/admin/restart` | `ROOT` | 优雅重启单 worker CLI 服务端（`202`） |
| **记忆模板** | `GET` | `/api/v1/admin/accounts/{account_id}/memory-templates` | `ROOT / ADMIN` | 列出四类可编辑记忆模板与默认值 |
| | `GET` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | `ROOT / ADMIN` | 读取单个记忆模板 |
| | `PUT` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | `ROOT / ADMIN` | 从默认值补齐并发布单个模板 |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | `ROOT / ADMIN` | 移除模板覆盖并恢复部署默认 |
| **用户设置** | `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | `ROOT / ADMIN / USER` | 读取生效的 `add_targets`/`memory_policy`/`privacy` 及显式 `ttl` |
| | `PATCH` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | `ROOT / ADMIN / USER` | 稀疏 PATCH 更新用户设置 |
| **报表与维护** | `GET` | `/api/v1/admin/metric-inventory` | `ROOT` | 流式导出 `application/x-ndjson` 元数据清单 |
| | `POST` | `/api/v1/admin/migrate` | `ROOT` | 预留迁移路由（当前返回 `400 INVALID_ARGUMENT`） |
| **已弃用接口** | `GET` / `PUT` | `/api/v1/admin/agent-evolution` | `ROOT / ADMIN` | 旧版 Agent 进化开关（请改用账号配置） |
| | `GET` / `PATCH` | `/api/v1/admin/accounts/{account_id}/settings` | `ROOT / ADMIN` | 旧版 ACL 与 Agent 进化设置（请改用账号配置） |
| | `GET` / `PATCH` / `DELETE` | `/api/v1/user-settings/add-locations` | `USER / ADMIN / ROOT` | 旧版当前用户添加位置（请改用用户设置） |

## 账号管理

### 创建账号
`POST /api/v1/admin/accounts` · 权限：`ROOT` — 创建工作区、注册首个管理员、初始化目录并写入可选初始 `user_config` 与 `settings`。创建存储前先校验有效 VLM/Embedding/VectorDB 配置（不发模型请求、不预置远端资源，失败不残留数据）。不再支持账号级 namespace 隔离配置（请使用 user-scoped namespace 与 `peer_id`）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Body | `string` | 是 | - | 工作区 ID（新建文件存储账号 `<= 255` UTF-8 字节；trusted 自动注册也会拒绝超长新 ID，已有超长记录仍可读） |
| `admin_user_id` | Body | `string` | 是 | - | 首个管理员用户 ID（各存储提供方新写入 `<= 255` 字符） |
| `seed` | Body | `string` | 否 | `null` | 确定性 API Key 种子（`sha256(user_id + "\0" + seed)`）；省略随机生成；`trusted` 模式不使用 |
| `user_config` | Body | `object` | 否 | `null` | 首个管理员初始配置：`add_targets.resource_uri`（`viking://resources[/...]`、`viking://~/resources[/...]`、`viking://~/peers/{peer_id}/resources[/...]`）、`add_targets.skill_uri`（`viking://~/skills` 或 `viking://agent/skills`）、`memory_policy`、`ttl`、`privacy` |
| `settings` | Body | `object` | 否 | `null` | 账号运行时初始配置（仅 `ROOT`、仅 HTTP）：`feishu`、`github`、`acl`、`agent_evolution`、`output_language_override`、`memory`、`parser_api`、`vlm`、`query_planner`、`embedding`、`vectordb`。创建期 `vectordb` 及 Embedding 字段只能在此设置（见[账号配置 Schema](#账号配置-schema)） |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts -H "Content-Type: application/json" -H "X-API-Key: <root-key>" \
  -d '{"account_id":"acme","admin_user_id":"alice","user_config":{"add_targets":{"resource_uri":"viking://~/resources","skill_uri":"viking://~/skills"}}}'
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "admin_user_id": "alice", "user_key": "7f3a9c1e..."}}
```
**返回字段**：`account_id`、`admin_user_id`、`user_key`（`trusted` 模式省略）。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`409 ALREADY_EXISTS`。
**SDK**：Python `client.admin_create_account(account_id, admin_user_id, user_config=None, seed=None)` · TypeScript `client.adminCreateAccount(accountId, adminUserId, { userConfig, seed })` · Go `client.AdminCreateAccount(ctx, accountID, adminUserID)` / `client.AdminCreateAccountWithOptions(ctx, accountID, adminUserID, &AdminCreateAccountOptions{UserConfig, Seed})`（`settings` 仅 HTTP 支持）

### 列出账号
`GET /api/v1/admin/accounts` · 权限：`ROOT` — 按创建顺序列出已注册工作区，支持通配符/子串过滤和分页。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `name` | Query | `string` | 否 | `null` | 按 `account_id` 通配符（`*`、`?`）过滤 |
| `query` | Query | `string` | 否 | `null` | 按 `account_id` 不区分大小写子串匹配 |
| `limit` | Query | `integer` | 否 | `null` | 每页数量（`>= 1`）；省略返回全部匹配项 |
| `page` | Query | `integer` | 否 | `1` | 从 1 开始的页码（仅设置 `limit` 时生效） |

**请求示例**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts?name=*acme*&limit=50&page=1"
```
**返回示例**
```json
{"status": "ok", "result": [{"account_id": "default", "created_at": "2026-02-12T10:00:00Z", "user_count": 1, "status": "active"}, {"account_id": "acme", "created_at": "2026-02-13T08:00:00Z", "user_count": 2, "status": "active"}]}
```
**返回字段**：`{account_id, created_at, user_count, status}` 数组（`status` 为 `"active"` 或 `"deleting"`，删除中附带 `task_id`）。
**SDK**：Python `client.admin_list_accounts(name=None, limit=None, page=1, query=None)` · TypeScript `client.adminListAccounts({ name, limit, page })` · Go `client.AdminListAccounts(ctx)` / `client.AdminListAccountsWithOptions(ctx, &AdminListAccountsOptions{Name, Limit, Page})`

### 查询账号
`GET /api/v1/admin/accounts/{account_id}` · 权限：`ROOT` — O(1) 无凭据判存点读：开启 `server.api_key_watch_enabled` 时直读内存注册表，否则回退读取持久化注册表。永不返回 `api_key`、`user_key`、`key_prefix` 或 `seed`。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |

**请求示例**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts/team-a"
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "team-a", "created_at": "2026-10-20T03:00:00Z", "user_count": 2, "status": "active"}}
```
**返回字段**：`account_id`、`created_at`、`user_count`、`status`（`"deleting"` 时含 `task_id`）。错误：`404 NOT_FOUND`。
**SDK**：Python `client.admin_get_account(account_id)` · TypeScript `client.adminGetAccount(accountId)` · Go `client.AdminGetAccount(ctx, accountID)`

### 删除账号
`DELETE /api/v1/admin/accounts/{account_id}` · 权限：`ROOT` — 不可逆写入删除围栏（立即拒绝该账号密钥及普通请求）并提交系统作用域 `account_delete` 持久化清理任务，返回 HTTP `202`。单消费者串行队列依次停止 Watch/业务任务、清理向量（按账号分页枚举后每批 `<= 100` 条删除，无原 10 万条上限；以删除接口成功为准，远程索引可能短暂滞后）、OAuth 授权、用量审计及账号 AGFS 目录（含账号内任务记录），完成后移除注册表记录。删除中重复调用返回同一任务；失败后重调创建重试任务；重启自动恢复；删除期不可重建同名账号；旧任务自动跳过重建的同名账号。使用 `ROOT` 轮询 `GET /api/v1/tasks/{task_id}`（`pending`/`running`/`completed`/`failed`）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 要删除的工作区 ID |

**请求示例**
```bash
curl -X DELETE -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts/acme"
```
**返回示例**（`202 Accepted`）
```json
{"status": "ok", "result": {"account_id": "acme", "status": "deleting", "task_id": "550e8400-e29b-41d4-a716-446655440000"}}
```
**返回字段**：`account_id`、`status`（`"deleting"`）、`task_id`。错误：`404 NOT_FOUND`、`412 FAILED_PRECONDITION`。
**SDK**：Python `client.admin_delete_account(account_id)` · TypeScript `client.adminDeleteAccount(accountId)` · Go `client.AdminDeleteAccount(ctx, accountID)`

## 用户、角色、密钥与冻结文件

### 注册用户
`POST /api/v1/admin/accounts/{account_id}/users` · 权限：`ROOT / 本账号 ADMIN` — 在工作区中注册新用户、初始化个人目录并写入可选 `user_config`。仅 `ROOT` 可注册 `"global"`（仅创建期指定，不能与已有角色互转）；不可注册 `"root"`。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `user_id` | Body | `string` | 是 | - | 用户 ID（各提供方 `<= 255` 字符） |
| `role` | Body | `string` | 否 | `"user"` | `"user"` 或 `"admin"`（`ROOT`/`ADMIN`），或 `"global"`（仅 `ROOT`） |
| `seed` | Body | `string` | 否 | `null` | 可选确定性种子（`sha256(user_id + "\0" + seed)`）；`trusted` 模式不使用 |
| `user_config` | Body | `object` | 否 | `null` | 初始用户配置（`add_targets`、`memory_policy`、`ttl`、`privacy`；URI 约束同创建账号） |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_id":"bob","role":"user"}'
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "bob", "user_key": "d91f5b2a..."}}
```
**返回字段**：`account_id`、`user_id`、`user_key`（`trusted` 模式省略）。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`409 ALREADY_EXISTS`。
**SDK**：Python `client.admin_register_user(account_id, user_id, role="user", user_config=None, seed=None)` · TypeScript `client.adminRegisterUser(accountId, userId, role, { userConfig, seed })` · Go `client.AdminRegisterUser(ctx, accountID, userID, role)` / `client.AdminRegisterUserWithOptions(ctx, accountID, userID, role, &AdminRegisterUserOptions{UserConfig, Seed})`

### 列出用户
`GET /api/v1/admin/accounts/{account_id}/users` · 权限：`ROOT / 本账号 ADMIN 或 USER` — 按创建顺序列出活跃用户（不含删除中的用户）。服务端凭据可见性（覆盖 HTTP 与 MCP）：`ROOT` 返回明文 `api_key`；`ADMIN` 返回自身明文 `api_key`、其他非 GLOBAL 用户的打码 `key_prefix`（保留前两段 + `*` + 末尾 4 位，secret `<= 4` 字符或畸形时全隐藏），对 `GLOBAL` 仅返回 `api_key_available`；使用个人 API Key 认证的 `USER`（不含 OAuth 等）仅返回自身密钥（严格比对账号、用户 ID 及三段式 key 内嵌段）。仅存哈希的凭据不可恢复明文；`trusted` 模式省略 `api_key`/`key_prefix`。CLI `ov admin list-users` 默认在客户端侧打码，传入 `--reveal-api-keys` 才显示明文。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `name` | Query | `string` | 否 | `null` | 按 `user_id` 通配符（`*`、`?`）过滤 |
| `role` | Query | `string` | 否 | `null` | 按角色过滤 |
| `query` | Query | `string` | 否 | `null` | 仅 HTTP，去首尾空格、不区分大小写字面子串匹配（可与 `name`/`role` 组合） |
| `include_summary` | Query | `boolean` | 否 | `false` | 仅 HTTP，返回 `{users, total, account_total, manager_count, key_count}`（`USER` 省略 `key_count`；账号统计不受过滤影响且排除删除中用户） |
| `include_credentials` | Query | `boolean` | 否 | `true` | 仅 HTTP；`false` 不返回密钥/前缀，仅返回 `api_key_available`（`USER` 仅自身行可见；仅存哈希返回 `false`） |
| `limit` | Query | `integer` | 否 | `null` | 每页数量（`>= 1`）；省略返回全部匹配项 |
| `page` | Query | `integer` | 否 | `1` | 从 1 开始的页码（仅设置 `limit` 时生效） |

**请求示例**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/users?query=ali&limit=20&page=1&include_summary=true"
```
**返回示例**（默认 `include_summary=false` 直接返回用户数组）
```json
{"status": "ok", "result": {"users": [{"user_id": "alice", "role": "admin"}], "total": 1, "account_total": 2, "manager_count": 1, "key_count": 2}}
```
**返回字段**：用户数组（默认）或带统计对象（`users`、`total`、`account_total`、`manager_count`、`key_count`），按角色返回 `api_key`/`key_prefix`/`api_key_available`。错误：`403 PERMISSION_DENIED`。
**SDK**：Python `client.admin_list_users(account_id, limit=None, name=None, role=None, page=1, query=None)` · TypeScript `client.adminListUsers(accountId, { limit, name, role, page })` · Go `client.AdminListUsers(ctx, accountID)` / `client.AdminListUsersWithOptions(ctx, accountID, &AdminListUsersOptions{Limit, Name, Role, Page})`

### 查询用户
`GET /api/v1/admin/accounts/{account_id}/users/{user_id}` · 权限：`ROOT / 本账号 ADMIN` — O(1) 无凭据点读单个用户，仅返回 `{user_id, role}`（永不返回 `api_key` 或 `key_prefix`）。可用于创建前判重；并发唯一性仍由 `ALREADY_EXISTS` 兜底。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `user_id` | Path | `string` | 是 | - | 用户 ID |

**请求示例**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts/team-a/users/alice"
```
**返回示例**
```json
{"status": "ok", "result": {"user_id": "alice", "role": "admin"}}
```
**返回字段**：`user_id`、`role`。错误：`403 PERMISSION_DENIED`（跨账号 ADMIN）、`404 NOT_FOUND`。
**SDK**：Python `client.admin_get_user(account_id, user_id)` · TypeScript `client.adminGetUser(accountId, userId)` · Go `client.AdminGetUser(ctx, accountID, userID)`

### 移除用户
`DELETE /api/v1/admin/accounts/{account_id}/users/{user_id}` · 权限：`ROOT / 本账号 ADMIN`（`GLOBAL` 仅 `ROOT`） — 立即写入围栏并吊销用户 API Key（`list_users` 不再返回），清除用户组成员与冻结配置，并异步清理其拥有的数据、向量（以删除接口成功为准，远程索引可能短暂滞后）及所有 `compile_store` 提供方中的 Compile 配置与运行历史。不能删除账号的最后一个管理员。返回 HTTP `202`。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `user_id` | Path | `string` | 是 | - | 要移除的用户 ID |

**请求示例**
```bash
curl -X DELETE -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/users/bob"
```
**返回示例**（`202 Accepted`）
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "bob", "status": "deleting", "task_id": "661f9511-f30c-52e5-b827-557766551111"}}
```
**返回字段**：`account_id`、`user_id`、`status`（`"deleting"`）、`task_id`。错误：`400 INVALID_ARGUMENT`（最后一名管理员）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.admin_remove_user(account_id, user_id)` · TypeScript `client.adminRemoveUser(accountId, userId)` · Go `client.AdminRemoveUser(ctx, accountID, userID)`

### 变更用户角色
`PUT /api/v1/admin/accounts/{account_id}/users/{user_id}/role` · 权限：`ROOT / 本账号 ADMIN` — 在 `"user"` 与 `"admin"` 之间提升或降级（输入不区分大小写，存储与返回统一小写）。不能授予 `"root"`，也不能与 `"global"` 互转（需删除重建）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `user_id` | Path | `string` | 是 | - | 目标用户 ID |
| `role` | Body | `string` | 是 | - | `"admin"` 或 `"user"`（不区分大小写） |

**请求示例**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/bob/role -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"role":"admin"}'
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "bob", "role": "admin"}}
```
**返回字段**：`account_id`、`user_id`、`role`。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.admin_set_role(account_id, user_id, role)` · TypeScript `client.adminSetRole(accountId, userId, role)` · Go `client.AdminSetRole(ctx, accountID, userID, role)`

### 重新生成用户密钥
`POST /api/v1/admin/accounts/{account_id}/users/{user_id}/key` · 权限：`ROOT / 本账号 ADMIN / 个人密钥认证的自身 USER`（`GLOBAL` 仅 `ROOT`） — 生成并保存用户 API Key；随机生成或更换 `seed` 后旧密钥立即失效（同一账号+用户+seed 会复现相同密钥）。`trusted` 模式下 `ROOT`/`ADMIN` 返回 `412 FAILED_PRECONDITION`，`USER` 返回 `403`。OAuth、trusted、OIDC、LDAP 身份不能执行 `USER` 自助轮换。CLI（`ov admin regenerate-key`）轮换当前配置中个人密钥时自动写回 `OPENVIKING_CLI_CONFIG_FILE`（或 `~/.openviking/ovcli.conf`），使用 `--sudo` 或轮换他人时不修改本地文件，写回失败时 stdout 仍保留新 `user_key`。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `user_id` | Path | `string` | 是 | - | 用户 ID |
| `seed` | Body | `string` | 否 | `null` | 可选确定性种子（`sha256(user_id + "\0" + seed)`）；省略随机生成 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users/bob/key -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" -d '{}'
```
**返回示例**
```json
{"status": "ok", "result": {"user_key": "e82d4e0f..."}}
```
**返回字段**：`user_key`。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`412 FAILED_PRECONDITION`（`trusted` 模式）。
**SDK**：Python `client.admin_regenerate_key(account_id, user_id, seed=None)` · TypeScript `client.adminRegenerateKey(accountId, userId, seed)` · Go `client.AdminRegenerateKey(ctx, accountID, userID)` / `client.AdminRegenerateKeyWithOptions(ctx, accountID, userID, &AdminRegenerateKeyOptions{Seed})`

### 查询冻结文件状态
`GET /api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file?path={path}` · 权限：`ROOT / 本账号 ADMIN` — 仅查询授权元数据以报告 `path` 是否位于目标用户的冻结列表，不读取文件、不暴露存在性/大小/摘要，也不授予数据访问权限。与短期并发租约 `stat.isLocked` 独立。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `user_id` | Path | `string` | 是 | - | 目标用户 ID |
| `path` | Query | `string` | 是 | - | 相对用户根目录的区分大小写严格字面路径（不支持通配符、URI、编码转义、`..` 或内部文件名，单段 `<= 255` 字节） |

**请求示例**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file?path=skills/example/SKILL.md"
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "agent-a", "path": "skills/example/SKILL.md", "frozen": true}}
```
**返回字段**：`account_id`、`user_id`、`path`、`frozen`。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP / CLI（`ov admin frozen-file-status <account> <user> <路径或匹配用户URI>`）

### 冻结或解冻文件
`PUT /api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` · 权限：`ROOT / 本账号 ADMIN` — 维护按用户持久保存的冻结文件列表（每用户最多 10 条；新增冻结仅允许 `USER` 目标；角色变更后仍可解冻；幂等；删除用户时清除）。阻止所有调用方对受保护路径的写入、追加、删除、移动、覆盖、后台写入、版本恢复、祖先目录删除/移动及相交子树复制（返回 `403 PERMISSION_DENIED`、`details.reason=admin_file_frozen`）。业务租约、`bypass_acl` 与关闭 PathLock 均不能绕过；经授权的用户注销仍会清理全部数据。读取权限不受影响。

**存储与缓存**：`UserDataPolicyService` 按 `(account_id, user_id)` 缓存冻结快照（含空列表），与 GLOBAL 策略共用 600s TTL 及 10,000 条 FIFO 容量；本实例冻结/解冻/删除本地失效，其他实例到期失效；后端读取或元数据异常时默认拒绝写入（fail-closed）。FileStore 存于 `users.json`；MySQL/PostgreSQL 部署启动前须执行一次 `openviking/server/account_stores/sql/changes/0002_user_frozen_files.sql`（新建 MySQL 先执行 `sql/init.sql` 再顺序执行 `sql/changes/`；新建 PostgreSQL 先执行 `sql/postgres/init.sql` 再执行 `0002_user_frozen_files.sql`）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `user_id` | Path | `string` | 是 | - | 目标用户 ID（`frozen=true` 时须为 `USER`） |
| `path` | Body | `string` | 是 | - | 相对用户根目录的区分大小写严格字面路径（文件可尚不存在） |
| `frozen` | Body | `boolean` | 是 | - | `true` 冻结，`false` 解冻 |

**请求示例**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"path":"skills/example/SKILL.md","frozen":true}'
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "agent-a", "path": "skills/example/SKILL.md", "frozen": true}}
```
**返回字段**：`account_id`、`user_id`、`path`、`frozen`。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP / CLI（`ov admin freeze-file` / `ov admin unfreeze-file`，支持相对路径或匹配 `viking://user/<user_id>/...` URI）

## 用户组

账号级用户组允许通过单个 ACL principal（`group:<group_id>`）向多个同账号已有用户授权。`group_id` 沿用 `user_id` 标识符规则（无独立组名，不支持嵌套组）。服务端在每次请求时填充 `RequestContext.group_ids`，成员变更自下一次请求生效，不重写资源 ACL 或 context 记录。删除用户时自动退组；无论空或非空均可直接删除组，且保留用户与凭据。涉及 `GLOBAL` 成员的组操作仅限 `ROOT`。

### 创建用户组
`POST /api/v1/admin/accounts/{account_id}/groups` · 权限：`ROOT / 本账号 ADMIN` — 在账号内创建空用户组。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `group_id` | Body | `string` | 是 | - | 账号内唯一稳定的组 ID（同 `user_id` 规则） |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/groups -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" -d '{"group_id":"engineering"}'
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "group_id": "engineering"}}
```
**返回字段**：组元数据（`account_id`、`group_id`）。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`409 ALREADY_EXISTS`。
**SDK**：Python `client.admin_create_group(account_id, group_id)` · Go `client.AdminCreateGroup(ctx, accountID, groupID)`（TypeScript 仅 HTTP）

### 列出用户组
`GET /api/v1/admin/accounts/{account_id}/groups` · 权限：`ROOT / 本账号 ADMIN` — 列出账号内所有用户组。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |

**请求示例**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/groups"
```
**返回示例**
```json
{"status": "ok", "result": [{"group_id": "engineering"}]}
```
**返回字段**：账号内用户组数组。
**SDK**：Python `client.admin_list_groups(account_id)` · Go `client.AdminListGroups(ctx, accountID)`（TypeScript 仅 HTTP）

### 删除用户组
`DELETE /api/v1/admin/accounts/{account_id}/groups/{group_id}` · 权限：`ROOT / 本账号 ADMIN`（含 `GLOBAL` 成员时仅 `ROOT`） — 删除用户组（允许非空）并移除全部成员关系，不影响用户、凭据或资源 ACL。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `group_id` | Path | `string` | 是 | - | 用户组 ID |

**请求示例**
```bash
curl -X DELETE -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering"
```
**返回示例**
```json
{"status": "ok", "result": {"deleted": true}}
```
**返回字段**：`deleted`。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.admin_delete_group(account_id, group_id)` · Go `client.AdminDeleteGroup(ctx, accountID, groupID)`（TypeScript 仅 HTTP）

### 列出用户组成员
`GET /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · 权限：`ROOT / 本账号 ADMIN` — 列出用户组成员的 `user_id` 列表。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `group_id` | Path | `string` | 是 | - | 用户组 ID |

**请求示例**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members"
```
**返回示例**
```json
{"status": "ok", "result": {"group_id": "engineering", "members": ["alice", "bob"]}}
```
**返回字段**：`group_id`、`members[]`。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.admin_list_group_members(account_id, group_id)` · Go `client.AdminListGroupMembers(ctx, accountID, groupID)`（TypeScript 仅 HTTP）

### 添加用户组成员
`PUT /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · 权限：`ROOT / 本账号 ADMIN`（`GLOBAL` 成员仅 `ROOT`） — 原子批量添加 1–1000 个同账号已有用户；已是成员的用户跳过并返回 `added: true`。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `group_id` | Path | `string` | 是 | - | 用户组 ID |
| `user_ids` | Body | `string[]` | 是 | - | 1–1000 个同账号已有用户 ID |

**请求示例**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids":["alice","bob"]}'
```
**返回示例**
```json
{"status": "ok", "result": {"added": true}}
```
**返回字段**：`added`（`true`）。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.admin_add_group_member(account_id, group_id, user_id)` · Go `client.AdminAddGroupMember(ctx, accountID, groupID, userID)`（TypeScript 仅 HTTP；单成员封装）

### 移除用户组成员
`DELETE /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · 权限：`ROOT / 本账号 ADMIN`（`GLOBAL` 成员仅 `ROOT`） — 原子批量移除 1–1000 个用户 ID；至少移除一个成员关系返回 `removed: true`，否则 `false`。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `group_id` | Path | `string` | 是 | - | 用户组 ID |
| `user_ids` | Body | `string[]` | 是 | - | 1–1000 个待移除用户 ID |

**请求示例**
```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids":["alice","bob"]}'
```
**返回示例**
```json
{"status": "ok", "result": {"removed": true}}
```
**返回字段**：`removed`（`boolean`）。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：Python `client.admin_remove_group_member(account_id, group_id, user_id)` · Go `client.AdminRemoveGroupMember(ctx, accountID, groupID, userID)`（TypeScript 仅 HTTP；单成员封装）

<a id="runtime-configuration"></a>

## 运行时配置

账号与 Cluster 运行时覆盖独立存储，PATCH 采用三态语义：省略表示不变，`null` 删除当前层覆盖，具体值执行写入。对象递归合并，数组整体替换，`{}` 保留为显式空对象且不清空已有值。GET 仅返回目标作用域持久化值（读取不写入默认值）。持久化后会等待匹配的进程内 Consumer（Consumer 异常仅记日志不回滚；详见[服务端配置](../configuration/01-server.md)）。

### 读取 Cluster 配置
`GET /api/v1/admin/configuration` · 权限：`ROOT` — 读取 Cluster 显式运行时覆盖（`source=runtime`），或读取 `ov.conf` 文件及 `revision`、`overrides`、`restart` 状态与 `form_readonly`（`source=file`，`Cache-Control: no-store`）。文件含 `$`、Windows `%VAR%` 或转义的 `$/%` 时返回 `form_readonly: true` 并省略模型表单数据。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `source` | Query | `string` | 否 | `"runtime"` | `"runtime"`（Cluster 运行时覆盖）或 `"file"`（`ov.conf` 原文与元数据） |
| `account_id` | Query | `string` | 否 | `null` | `source=file` 时可选，用于返回 `overrides.account` |

**请求示例**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/configuration?source=runtime"
```
**返回示例**
```json
{"status": "ok", "result": {"settings": {"agent_evolution": {"enabled": true}}}}
```
**返回字段**：`settings`（`source=runtime`）；或 `content`、`revision`、`form_readonly`、`overrides`（`cluster`/`account` 模型覆盖列表）及 `restart`（`supported`、`instance_id`、`restarting`、`rolled_back`）（`source=file`）。错误：`412 FAILED_PRECONDITION`（文件不可读）。
**SDK**：仅 HTTP

### 更新 Cluster 配置
`PATCH /api/v1/admin/configuration` · 权限：`ROOT` — 三态 PATCH 更新 Cluster 运行时字段（`agent_evolution`、`ttl`；Cluster `embedding`/`vlm`/`query_planner`/`memory`/`feishu`/存储/解析器/检索等启动期字段会被拒绝），或在 `source=file` 时预览/保存 `ov.conf`。文件保存需提交完整 `content`、旧 `revision` 且 `settings` 为空；`source=file&dry_run=true` 可附带 VLM/Embedding 表单 `settings` 预览（`form_readonly: true` 时拒绝表单修改）。校验沿用启动环境变量展开与 CLI 启动参数覆盖，保存不重新序列化文档。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `source` | Query | `string` | 否 | `"runtime"` | `"runtime"` 或 `"file"` |
| `dry_run` | Query | `boolean` | 否 | `false` | 仅预览；要求 `source=file` 且提交 `content` |
| `settings` | Body | `object` | 否 | `{}` | 运行时配置（`source=runtime`）或草稿 VLM/Embedding 表单（`source=file&dry_run=true`） |
| `content` | Body | `string` | 否 | `null` | 完整 `ov.conf` 文本（`source=file` 必填） |
| `revision` | Body | `string` | 否 | `null` | 旧文件版本（`source=file&dry_run=false` 保存必填） |

**请求示例**
```bash
curl -X PATCH http://localhost:1933/api/v1/admin/configuration -H "Content-Type: application/json" -H "X-API-Key: <root-key>" \
  -d '{"settings":{"agent_evolution":{"enabled":true}}}'
```
**返回示例**
```json
{"status": "ok", "result": {"settings": {"agent_evolution": {"enabled": true}}}}
```
**返回字段**：更新后的 `settings`（`source=runtime`）或含新 `revision` 的文件预览/保存元数据（`source=file`）。错误：`400 INVALID_ARGUMENT`、`412 FAILED_PRECONDITION`（重启进行中或文件不可写）。
**SDK**：仅 HTTP

### 读取账号配置
`GET /api/v1/admin/accounts/{account_id}/configuration` · 权限：`ROOT / 本账号 ADMIN` — 返回账号显式持久化的 `settings` 及解析后的 `settings.agent_evolution.enabled`（账号 -> Cluster -> 启动默认），不展开其他 Cluster 默认值。`ADMIN` 响应过滤 `ROOT` 专属段（`vlm`、`query_planner`、`embedding`、`vectordb`、`parser_api`）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `path` | Query | `string` | 否 | `null` | 可选 TTL 根路径 URI；传入后额外返回 `user_ttl`、`path` 与 `effective_policy` |

**请求示例**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts/acme/configuration"
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "settings": {"embedding": {"max_retries": 5}, "agent_evolution": {"enabled": false}}}}
```
**返回字段**：`account_id`、`settings`（传 `path` 时附带 `user_ttl`、`path`、`effective_policy`）。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP

### 更新账号配置
`PATCH /api/v1/admin/accounts/{account_id}/configuration` · 权限：`ROOT / 本账号 ADMIN` — 三态 PATCH 修改动态账号配置。`ADMIN` 触及任一 `ROOT` 专属段（`vlm`、`query_planner`、`embedding`、`vectordb`、`parser_api`，含设为 `null`）均返回 `403 PERMISSION_DENIED`。触及创建期 `vectordb` 或 Embedding 创建期字段返回 `400 INVALID_ARGUMENT` 且不做部分持久化。详见[账号配置 Schema](#账号配置-schema)。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `settings` | Body | `object` | 是 | - | 三态账号运行时补丁（`{}` 仅合并不清空） |

**请求示例**
```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/configuration -H "Content-Type: application/json" -H "X-API-Key: <root-key>" \
  -d '{"settings":{"embedding":{"max_retries":5,"dense":{"credentials":[{"id":"primary","provider":"openai","model":"embed-deployment-v2","api_key":"<new-api-key>","api_base":"https://embedding.example/v1"}]}}}}'
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "settings": {"embedding": {"max_retries": 5, "dense": {"model": "text-embedding-3-large", "dimension": 3072, "credentials": [{"id": "primary", "provider": "openai", "model": "embed-deployment-v2", "api_key": "<new-api-key>", "api_base": "https://embedding.example/v1"}]}}, "agent_evolution": {"enabled": false}}}}
```
**返回字段**：`account_id`、更新后的 `settings`（含解析后的 `agent_evolution.enabled`）。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP / CLI（`ov --sudo admin set-account-settings <account> --acl-enabled true`）

### 草稿模型连接测试
`POST /api/v1/admin/configuration/test-model` · 权限：`ROOT` — Studio 私有探测接口（不出现在 OpenAPI schema，`Cache-Control: no-store`），测试草稿 VLM 或 Embedding 连接而不保存或发布，并对提供方错误脱敏。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `kind` | Body | `string` | 是 | - | `"vlm"` 或 `"embedding"` |
| `config` | Body | `object` | 是 | - | 待测草稿提供方凭据或端点字段 |
| `fallback` | Body | `object` | 否 | `{}` | 现有生效配置，用于补齐未提交的非敏感字段 |
| `thinking` | Body | `boolean` | 否 | `null` | 本次 VLM 探测的 thinking 模式覆盖 |
| `mode` | Body | `string` | 否 | `"dense"` | Embedding 模式：`"dense"`、`"sparse"` 或 `"hybrid"` |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/admin/configuration/test-model -H "Content-Type: application/json" -H "X-API-Key: <root-key>" \
  -d '{"kind":"vlm","config":{"provider":"openai","api_key":"draft-key"},"fallback":{"model":"gpt-4.1"}}'
```
**返回示例**
```json
{"status": "ok", "result": {"ok": true, "ms": 120}}
```
**返回字段**：`ok`（`boolean`）、`ms`（探测耗时毫秒）。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`。
**SDK**：仅 HTTP

### 服务端重启
`POST /api/v1/admin/restart` · 权限：`ROOT` — 优雅重启单 worker `openviking-server` CLI 进程（`Cache-Control: no-store`，HTTP `202`）；多 worker 和嵌入式 ASGI 返回 `412 FAILED_PRECONDITION`（远程重启不能切换多 worker）。本接口不保存配置：需先通过 `PATCH /api/v1/admin/configuration?source=file` 保存再传入返回的新 `revision`。接受重启后拒绝文件保存；排空在途请求、停止托管 Bot 并以原解释器/参数/环境/工作目录替换进程。轮询 `GET /api/v1/admin/configuration?source=file` 直至 `instance_id` 变化且 `restarting` 为 `false`（地址/端口/Root Key 变更时先更新客户端连接）。

**启动失败自动回滚**：重启前 CLI 将当前运行进程实际加载的配置文件保存为独立私有恢复备份（`0600`，区别于 `.studio.bak`）。若新进程在配置加载、Bot 启动、应用初始化或端口绑定时失败，且文件未被外部修改，则原子恢复原配置并重试一次（恢复后 `result.restart.rolled_back: true`）；初始化和监听成功后删除恢复备份（不对后续运行期故障、卡死或强杀回滚）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `revision` | Body | `string` | 是 | - | 来自 `GET /api/v1/admin/configuration?source=file` 的当前非空文件版本 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/admin/restart -H "Content-Type: application/json" -H "X-API-Key: <root-key>" -d '{"revision":"<saved-file-revision>"}'
```
**返回示例**（`202 Accepted`）
```json
{"status": "ok", "result": {"supported": true, "instance_id": "current-instance-id", "restarting": true}}
```
**返回字段**：`supported`、`instance_id`、`restarting`。错误：`400 INVALID_ARGUMENT`（版本过期或文件无效）、`412 FAILED_PRECONDITION`（启动模式不支持或文件不可读）。
**SDK**：仅 HTTP

### 账号配置 Schema

**动态 `ADMIN` 与 `ROOT` 均可读写段**：

| 路径 | 类型与约束 | 行为 |
|------|------------|------|
| `acl.enabled` | `boolean`，默认 `false` | 控制共享资源 ACL 写入与鉴权（已有无 ACL 内容不迁移，关闭后不再校验）。不回退 Cluster |
| `output_language_override` | `string \| null` | 生成语言；缺省/`null` 用 Cluster，`""` 自动检测 |
| `memory.extraction_enabled` | `boolean`，段内默认 `true` | SessionCommit 长期记忆提取开关；`memory` 缺省/`null` 用 Cluster，`{}` 用 `true` |
| `agent_evolution.enabled` | `boolean`，默认 `false` | Agent 进化开关；缺省整段回退 Cluster `agent_evolution`（兼容旧行为） |
| `github.token` | `string`，默认 `""` | GitHub 访问 token（`""` 表示未提供）。不回退 Cluster |
| `feishu.app_id`、`app_secret`、`max_rows_per_sheet`（`int > 0`）、`max_records_per_table`（`int > 0`）、`download_images`（`bool`）、`request_timeout`（`num > 0`） | 可选字段 | 缺省 `feishu` 用完整 Cluster 配置；配置后以上字段取账号值或 Feishu 默认，仅 `feishu.domain` 始终由 Cluster 管理 |
| `ttl` | object | 账号级 TTL 策略 |

**仅 `ROOT` 的 `parser_api`**（动态）：仅含必填非空白 `api_key`（`{"settings":{"parser_api":{"api_key":"<key>"}}}`）。供归属账号的外部解析上传、提交、轮询与恢复使用（运行参数仍在 Cluster；缺省沿用旧 Cluster Key；在途调用保留已取 Key；远端失败不回退；开启 AGFS 加密时加密存储，不加密 `ov.conf`）。

**仅 `ROOT` 的 `vlm` 与 `query_planner`**（动态，共用 Schema）：账号未配 `vlm` 时用 Cluster VLM（清除账号 `vlm` 须保证 Cluster VLM 有效）；配置后模型身份/端点/凭据仅取账号值，通用运行行为与 Cluster 组合（`timeout` 设置后覆盖 Cluster）。Query Planner 优先级：账号 `query_planner` -> 账号 `vlm` -> Cluster `query_planner` -> Cluster `vlm`。

| 路径 | 类型与约束 | 含义 |
|------|------------|------|
| `*.model` | 非空 `string`，必填 | 默认模型名 |
| `*.credentials` | 非空数组，必填（整体替换） | 按调用顺序排列的提供方/容灾绑定 |
| `*.timeout` | `number > 0`，可选 | 账号请求超时秒数；重置后使用 Cluster 超时 |
| `*.credentials[].provider` | `string`，必填 | `volcengine`、`openai`、`azure`、`kimi`、`glm`、`litellm` 或 `openai-codex` |
| `*.credentials[].id`、`model`、`api_key`、`api_base`、`api_version`、`forward_api_key`、`reasoning_effort`、`keepalive_expiry`（`>= 0`）、`max_tokens`（`int > 0`） | 可选 | 凭据 ID、部署覆盖、鉴权（除 `litellm` 外通常必需，`openai-codex` 可用本机 Codex OAuth）、端点/版本、LiteLLM 透传、推理强度、空闲保活、输出上限 |
| `*.credentials[].extra_headers`、`extra_request_body` | `map<string, string>` / `map<string, any>`，可选 | 仅属于当前凭据的附加 Header / OpenAI 兼容请求扩展（不与 Cluster 或其他凭据合并；`extra_request_body` 禁止顶层 `stream`） |

**仅 `ROOT` 的 `embedding`**：未设字段按业务规则用 Cluster 默认值。`hybrid` 不能与 `dense`/`sparse` 同配。`embedding: {}` 声明无覆盖（PATCH 时合并不清空）。以下字段不在账号 API 范围：`batch_size`、`encoding_format`、`extra_body`、`model_path`、`cache_dir`、融合/视频参数、`allow_metadata_override`、`credentials` 外层提供方字段。每次创建/PATCH 均联合校验有效 Embedding/VectorDB，更新仅作用于后续调用且不迁移历史向量。

| 路径 | 生命周期 | 类型与约束 | 含义 |
|------|----------|------------|------|
| `embedding.dense` / `sparse` / `hybrid` | 创建期存在性 | object / `null` | 输出模式；创建后不可增删或切换 |
| `embedding.text_source`、`max_input_tokens`（`>= 100`） | 创建期 | `"content_only"` \| `"summary_first"`、`int` | 向量文本来源与单次 token 上限 |
| `embedding.*.model`、`dimension`（`> 0`）、`input`（`text`/`multimodal`）、`query_param`、`document_param`、`version` | 创建期 | 首次声明模式时 `model`/`dimension` 必填 | 模型身份、维度（须匹配有效 VectorDB）、输入模式、非对称检索参数、版本 |
| `embedding.max_concurrent`（`>= 1`）、`max_retries`（`>= 0`）、`circuit_breaker.{failure_threshold (>= 1), reset_timeout (> 0), max_reset_timeout (> 0)}` | 动态 | `int` / `number` | 入库文档 Embedding 并发（检索查询不受限）、瞬时重试、熔断器 |
| `embedding.*.credentials` | 动态 | 非空数组（整体替换） | 有序容灾绑定：`provider`（必填：`openai`、`azure`、`volcengine`、`vikingdb`、`jina`、`ollama`、`gemini`、`voyage`、`dashscope`、`minimax`、`cohere`、`litellm`、`local`），可选 `id`、`model`（默认外层）、`api_key`、`api_base`、`api_version`、`ak`、`sk`、`region`、`host`、`extra_headers` |
| `embedding.*.failback_timeout_seconds`（`> 0`）、`failback_request_count`（`>= 1`） | 动态 | `number` / `int` | 主凭据回切等待秒数与备用请求数阈值 |

*Embedding 凭据鉴权（每项独立完整，不借用 Cluster 或其他项）*：`openai` 需 `api_key` 或 `api_base`；`azure` 需 `api_key` + `api_base`（按需加 `api_version`）；`volcengine`/`jina`/`gemini`/`voyage`/`dashscope`/`minimax`/`cohere` 需 `api_key`；`vikingdb` 需 `ak` + `sk` + `region`；`ollama`/`litellm`/`local` 无强制鉴权字段（仍须提供外层或凭据 `model`）。

**仅 `ROOT` 的 `vectordb`**（全部创建期，仅随 `POST /api/v1/admin/accounts` 的 `settings.vectordb` 提交；整体替换 Cluster 连接与鉴权；仅支持远端后端，不支持 `local`/`cuvs`/`path`/cuVS 调优/`custom_params`；需外部预先建好集合/索引/授权；运行期错误永不回退 Cluster 或其他账号；查询/导入/队列/Reindex/OVPack 含 `ROOT` 均按目标账号路由）：

| 路径 | 类型与约束 | 含义 |
|------|------------|------|
| `vectordb.backend` | 必填：`"http"`、`"volcengine"`、`"vikingdb"` | 远端后端类型 |
| `vectordb.name`、`index_name`、`dimension`（`int > 0`） | 必填 | Collection 名、索引名、向量维度（须匹配有效 Embedding） |
| `vectordb.url`、`project`（默认 `"default"`）、`distance_metric`（`cosine`/`l2`/`ip`，默认 `"cosine"`）、`sparse_weight`（`>= 0`，默认 `0`） | `http` 时 `url` 必填 | HTTP 端点、项目名（内部 `project_name`）、距离度量、稀疏/混合权重 |
| `vectordb.volcengine.{ak, sk, api_key, session_token, region, host}` | 按鉴权模式必填 | AK/SK 模式需 `ak`+`sk`+`region`（可选 `session_token`）；API Key 模式需 `api_key` +（`region` 或 `host`） |
| `vectordb.vikingdb.{host, headers}` | `vikingdb` 时 `host` 必填 | 私有部署 VikingDB 端点及可选 `map<string, string>` 请求头 |

## 账号记忆模板

`ROOT`（任意账号）与本账号 `ADMIN`（按角色判断，不按用户名 `default`）可定制四类记忆模板；`experiences`、`cases`、`trajectories` 等不开放，且不支持新增、删除或重命名类型。其余字段（`memory_type`、`enabled`、`operation_mode`、`stage`、`peer_enabled`、`directory`、`filename_template`、字段名/类型/`merge_op`/`init_value`、`embedding_template`、`overview_template` 及未开放字段说明）均锁定为部署默认值。

| `memory_type` | 可编辑白名单（JSON 键区分大小写；`fields.<name>.description` 按 `name` 定位） |
|---------------|--------------------------------------------------------------------------------|
| `profile` | `description`；`fields.content.description` |
| `events` | `description`；`fields.event_name.description`、`fields.summary.description`；`content_template` |
| `preferences` | `description`；`fields.topic.description`、`fields.content.description` |
| `entities` | `description`；`fields.category.description`、`fields.name.description`、`fields.content.description` |

**受限 Jinja 契约**：
- **说明字段**（类型级与 `fields[].description`，默认与自定义统一适用）：非空字符串，单条 `<= 50,000` 个 Unicode 码点、`<= 2048` AST 节点、渲染结果 `<= 1 MiB`、完整 YAML `<= 1 MiB`。仅开放 `language`（如 <code v-pre>请使用 {{ language.upper() }}。</code>；缺失语言保持空/未定义，可用 `language or '中文'` 回退；不递归执行上下文中的 Jinja）。
- **自定义 Events `content_template`**：与当前部署默认正文精确相等（含空白）时沿用部署渲染器且不受受限上限约束（部署默认变更后在下次提取加载时重新比对）。任何修改后的正文须满足 `<= 64 KiB` UTF-8 源码、`<= 2048` AST 节点、`<= 1 MiB` 渲染正文，可用变量 `event_name`、`goal`、`summary`、`ranges`、`no_conversation_source`（自用户现有档案迁出且无当前对话证据时为 true、`ranges` 为空），以及只读 `extract_context` 位置参数方法：`get_resource_event_content(ranges, summary)`、`get_first_message_time_from_ranges(ranges)`、`get_first_message_time_with_weekday_from_ranges(ranges)`、`get_event_content(ranges, summary[, ratio_threshold])`（0～1 字面量，省略 0.2，内置 0）、`get_year(ranges)`、`get_month(ranges)`、`get_day(ranges)`。首参求值结果必须精确等于原始 `ranges` 或 `""`（否则渲染报 `content_template: invalid_ranges` 并停止写入）。
- **允许语法**（说明与受限 `content_template` 共用）：`if/elif/else`、比较/布尔条件、局部 `set`（不可覆盖内置名）、对显式字面列表/元组（`<= 32` 项）的非嵌套 `for`（支持 `loop.index/index0/first/last/length`）、普通字符串方法 `.upper()`/`.lower()`/`.strip()`（无参、检查接收者类型、禁止保存方法引用）、过滤器 `| upper`/`| lower`/`| trim`/`| default`（0 或 1 个字符串字面量，仅替换未定义值）、测试 `defined`/`undefined`/`none`/`string`。禁止导入、继承、宏、任意调用/属性、下标、算术/拼接、`| length`/`| d(...)`/`| attr(...)` 及系统保留 `MEMORY_FIELDS` 注释。

::: details 发布、存储与并发提取处理
自定义覆盖按账号/类型以完整 YAML（含 `_updated_at`，无 `memory_templates.json` 或可见 `.backup`）经 AGFS 存于 `viking://system/memory/memory_templates/custom/{type}.yaml`（遵循加密；仅新路径缺失时兼容读旧路径 `/local/{account_id}/_system/memory_templates/{type}.yaml`，高优先级文件损坏直接报错）。读不加锁；PUT/DELETE 持有跨进程写锁（零等待 + 最长 10s 协程退避），先写临时文件再原子切换（LocalFS 重命名 / S3 覆盖复制后删临时对象）并按安全顺序清理旧文件（切换报错无法确认时请 GET 核验；读者忽略 `.tmp`）。Session 记忆提取在**提取开始时**（非 Commit 受理时）拍取账号模板快照；流式更新按单类型 Schema 比对，不同 Schema 指向同一文件时提前抛冲突报错（需按当前模板重新提取，不重放旧 patch）。发布与重置不调用 LLM，不主动重写历史记忆。
:::

### 列出记忆模板
`GET /api/v1/admin/accounts/{account_id}/memory-templates` · 权限：`ROOT / 本账号 ADMIN` — 列出四类可编辑模板的 `status`（`system_default` | `custom`）、`updated_at`、`defaults` 与 `effective`。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |

**请求示例**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/memory-templates"
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "templates": [{"memory_type": "profile", "status": "system_default", "updated_at": null, "defaults": {}, "effective": {}}]}}
```
**返回字段**：`account_id`、`templates[]`（`memory_type`、`status`、`updated_at`、`defaults`、`effective`，使用 YAML 字段名如 `fields[].type`）。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP

### 读取记忆模板
`GET /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · 权限：`ROOT / 本账号 ADMIN` — 读取单个可编辑模板（`profile`、`events`、`preferences` 或 `entities`）。保留已有自定义时先 GET 取出 `effective`，修改白名单项后再整体 PUT。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `memory_type` | Path | `string` | 是 | - | `profile`、`events`、`preferences` 或 `entities` |

**请求示例**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile"
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "memory_type": "profile", "status": "system_default", "updated_at": null, "defaults": {}, "effective": {}}}
```
**返回字段**：`account_id`、`memory_type`、`status`、`updated_at`、`defaults`、`effective`。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP

### 发布记忆模板
`PUT /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · 权限：`ROOT / 本账号 ADMIN` — 从**部署默认模板**（而非上一次覆盖）补齐未传项，校验白名单与 Jinja 规则后发布完整 YAML。若补齐结果与部署默认完全一致，则幂等移除覆盖并返回 `status=system_default`、`updated_at=null`。校验失败不修改当前文件，返回 `400 INVALID_ARGUMENT` 及 `error.details.{field, reason, line}`。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `memory_type` | Path | `string` | 是 | - | `profile`、`events`、`preferences` 或 `entities` |
| *(body)* | Body | `object` | 是 | - | 局部或完整模板 JSON（`description`、`fields[]` 及 `events` 的 `content_template`） |

**请求示例**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/events -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"content_template":"# {{ event_name.strip() }}\n\n## 事件摘要\n{{ summary.strip() or '\''待补充'\'' }}"}'
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "memory_type": "events", "status": "custom", "updated_at": "2026-10-21T08:00:00Z", "defaults": {}, "effective": {}}}
```
**返回字段**：`account_id`、`memory_type`、`status`、`updated_at`、`defaults`、`effective`。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP

### 重置记忆模板
`DELETE /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · 权限：`ROOT / 本账号 ADMIN` — 幂等移除 `memory_type` 的账号自定义覆盖并恢复部署默认（不重写历史记忆）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `memory_type` | Path | `string` | 是 | - | `profile`、`events`、`preferences` 或 `entities` |

**请求示例**
```bash
curl -X DELETE -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/events"
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "memory_type": "events", "status": "system_default", "updated_at": null, "defaults": {}, "effective": {}}}
```
**返回字段**：`account_id`、`memory_type`、`status`（`"system_default"`）、`updated_at`（`null`）、`defaults`、`effective`。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP

<a id="user-settings"></a>

## 用户设置

管理用户级 `add_targets`、`memory_policy`、`ttl` 与 `privacy`。`ROOT` 可读写任意用户；`ADMIN` 可读写本账号内非 GLOBAL 用户；`USER` 仅可读写自身（`account_id` 与 `user_id` 均须匹配认证身份）。更新前先备份至 `settings/user_config.backup.json`。

**生效 `privacy` 字段**：

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `privacy.mode` | `"off"` | `"off"`、`"registered"`、`"auto"` 或 `"auto_strict"`（见[隐私配置](../concepts/13-privacy.md#使用方法)） |
| `privacy.restore` | `true` | `raw=true` 读取 Skill、Session 时是否还原占位符 |
| `privacy.custom_rules` | `[]` | 自定义规则数组：每项含唯一 `id` 及 `prefix` + `min_length`（前缀后最少字符数）或 Rust `regex` |
| `privacy.never_mask` | `[]` | 排除自动发现和按值匹配的精确字符串列表 |

### 读取用户设置
`GET /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` · 权限：`ROOT / 本账号 ADMIN（非 GLOBAL） / 自身 USER` — 返回生效 `add_targets`（继承 `server.user_config_defaults.add_targets` 并按目标用户展开个人目录别名（~），均未设时为 `null`）、展开后的 `memory_policy`（`experiences` 展开为 `cases`/`trajectories`/`experiences`；依次回退 `server.user_config_defaults.memory_policy` 与内核默认；不受账号 Agent 进化开关影响）、生效 `privacy`、`team_compile_status` 及显式 `ttl`（不补全其他层默认）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `user_id` | Path | `string` | 是 | - | 用户 ID |

**请求示例**
```bash
curl -H "X-API-Key: <root-or-admin-or-self-key>" "http://localhost:1933/api/v1/admin/accounts/acme/users/alice/settings"
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "alice", "add_targets": {"resource_uri": "viking://user/alice/resources/project-a", "skill_uri": "viking://user/alice/skills"}, "memory_policy": {"memory_types": ["profile", "preferences", "events", "entities"]}, "ttl": null, "privacy": {"mode": "off", "restore": true, "custom_rules": [], "never_mask": []}}}
```
**返回字段**：`account_id`、`user_id`、`team_compile_status`、`add_targets`、`memory_policy`、`ttl`、`privacy`。错误：`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP

### 更新用户设置
`PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` · 权限：`ROOT / 本账号 ADMIN（非 GLOBAL） / 自身 USER` — 稀疏更新：省略字段保留不变，字段置 `null` 恢复继承，顶层整段置 `null`（如 `{"memory_policy":null}`、`{"add_targets":null}`、`{"privacy":null}`）清除该段用户覆盖，`{}` 为显式覆盖（不清除），数组整体替换（`[]` 清空）。`add_resource.to`/`parent` 与 `add_skill.target_uri` 显式参数仍优先于 `add_targets`。用户记忆按消息 `peer_id` 路由到 Self 或 Peer，Agent 记忆仅写入 Self。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `user_id` | Path | `string` | 是 | - | 用户 ID |
| `add_targets` | Body | `object \| null` | 否 | 不变 | `resource_uri`、`skill_uri`（稀疏更新；`null` 清除覆盖） |
| `memory_policy` | Body | `object \| null` | 否 | 不变 | 含统一 `memory_types` 过滤（`null` 清除覆盖） |
| `ttl` | Body | `object \| null` | 否 | 不变 | 显式用户级 TTL 配置 |
| `privacy` | Body | `object \| null` | 否 | 不变 | `mode`、`restore`、`custom_rules`、`never_mask`（`null` 清除覆盖） |

**请求示例**
```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/users/alice/settings -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-or-self-key>" \
  -d '{"add_targets":{"resource_uri":"viking://~/resources/project-a","skill_uri":"viking://~/skills"},"memory_policy":{"memory_types":["profile","preferences","events","entities","experiences"]},"privacy":{"mode":"auto"}}'
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "alice", "add_targets": {"resource_uri": "viking://user/alice/resources/project-a", "skill_uri": "viking://user/alice/skills"}, "memory_policy": {"memory_types": ["profile", "preferences", "events", "entities", "cases", "trajectories", "experiences"]}, "ttl": null, "privacy": {"mode": "auto", "restore": true, "custom_rules": [], "never_mask": []}}}
```
**返回字段**：与读取用户设置相同的生效结构。错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。
**SDK**：仅 HTTP

## 离线报表与维护

### 流式导出元数据清单
`GET /api/v1/admin/metric-inventory` · 权限：`ROOT` — 以流式 `application/x-ndjson`（每行一个 JSON 对象，不使用常规 `status`/`result` 包装）导出离线报表元数据：账号作用域、用户/角色、文件、技能及向量记录元数据（不含文件正文、向量值与凭据）。每行带 `event_name`：`inventory_scope`、`inventory_user`、`inventory_file`、`inventory_skill`、`inventory_vector_record` 或最终 `inventory_batch_end`。扫描失败（含未知 `account_id`）时最终标记为 `status: "failed"` 且无 `consistency`。消费方必须收到 `status: "complete"` 标记才可替换现有清单（表示扫描窗口，非原子快照）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Query | `string` | 否 | 不传（全量账号） | 可选的完整账号 ID |
| `page_size` | Query | `integer` | 否 | `500` | 内部扫描批次大小（`1`–`1000`），不限制总导出行数 |

**请求示例**
```bash
curl --no-buffer -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/metric-inventory?account_id=acme&page_size=500"
```
**返回示例**（最终 NDJSON 标记行）
```json
{"event_name": "inventory_batch_end", "status": "complete", "row_count": 0, "scan_started_at": 1794268800000, "scan_finished_at": 1794268800010, "consistency": "scan_window"}
```
**返回字段**：`event_name`、`status`（`"complete"` | `"failed"`）、`row_count`（最终标记前已输出行数）、`scan_started_at`、`scan_finished_at`、`consistency`（仅成功时为 `"scan_window"`）。
**SDK**：仅 HTTP

### 预留迁移入口
`POST /api/v1/admin/migrate` · 权限：`ROOT` — 为后续迁移需求保留。即使传入旧版 `{"action":"migrate"}` 或 `{"action":"cleanup"}`，当前始终返回 `400 INVALID_ARGUMENT`（`Data migration is not currently supported.`），不创建任务或修改数据。未认证返回 `401`，`ADMIN`/`USER` 返回 `403`。旧 `ov admin migrate` CLI 与 SDK 方法已移除。

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/admin/migrate -H "X-API-Key: <root-key>"
```
**返回示例**（`400 Bad Request`）
```json
{"status": "error", "error": {"code": "INVALID_ARGUMENT", "message": "Data migration is not currently supported."}}
```
**返回字段**：标准错误信封。
**SDK**：已移除（仅 HTTP 预留）

## 已弃用兼容接口

计划于下个版本移除；新调用请改用[运行时配置](#runtime-configuration)与[用户设置](#user-settings)，SDK 不再封装。

### 旧版 Agent 进化开关
`GET /api/v1/admin/agent-evolution` · `PUT /api/v1/admin/agent-evolution` · 权限：`ROOT`（默认账号） / `ADMIN`（本账号） — 读取或更新（`{"enabled": true|false}`）生效的 Agent 进化开关（账号覆盖 -> Cluster 覆盖 -> `server.agent_evolution.enabled`）。

**请求参数**（`PUT`）
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `enabled` | Body | `boolean` | 是 | - | 开启或关闭 Agent 进化 |

**请求示例**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/agent-evolution -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" -d '{"enabled":true}'
```
**返回示例**
```json
{"status": "ok", "result": {"enabled": true, "account_id": "default"}}
```
**返回字段**：`enabled`、`account_id`。
**SDK**：已移除（请改用 `GET/PATCH /api/v1/admin/accounts/{account_id}/configuration`）

### 旧版账号设置
`GET /api/v1/admin/accounts/{account_id}/settings` · `PATCH /api/v1/admin/accounts/{account_id}/settings` · 权限：`ROOT / 本账号 ADMIN` — 兼容旧版 `agent_evolution` 与 `acl` 读写（`acl.enabled` 默认 `false`；空 `acl: {}` 表示 `false`；缺省或 `null` 不修改；覆盖前备份至 `/local/{account_id}/_system/setting.backup.json`）。

**请求参数**
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `account_id` | Path | `string` | 是 | - | 工作区 ID |
| `agent_evolution` | Body（`PATCH`） | `object \| null` | 否 | 不修改 | `{"enabled": boolean}` |
| `acl` | Body（`PATCH`） | `object \| null` | 否 | 不修改 | `{"enabled": boolean}`（`{}` = `false`） |

**请求示例**
```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/settings -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"agent_evolution":{"enabled":true},"acl":{"enabled":true}}'
```
**返回示例**
```json
{"status": "ok", "result": {"account_id": "acme", "settings": {"agent_evolution": {"enabled": true}, "acl": {"enabled": true}}, "overrides": {"agent_evolution": {"enabled": true}, "acl": {"enabled": true}}}}
```
**返回字段**：`account_id`、生效 `settings`、显式 `overrides`。
**SDK**：无（请改用 `GET/PATCH /api/v1/admin/accounts/{account_id}/configuration`）

<a id="用户添加位置设置"></a>

### 旧版用户添加位置
`GET /api/v1/user-settings/add-locations` · `PATCH /api/v1/user-settings/add-locations` · `DELETE /api/v1/user-settings/add-locations` · 权限：`USER / ADMIN / ROOT`（当前用户） — 读取、更新（`resource_uri`、`skill_uri`）或清除当前认证用户的 `add_targets` 覆盖。

**请求参数**（`PATCH`）
| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `resource_uri` | Body | `string \| null` | 否 | 不变 | `add_resource` 默认目标 URI |
| `skill_uri` | Body | `string \| null` | 否 | 不变 | `add_skill` 默认目标 URI |

**请求示例**
```bash
curl -X PATCH http://localhost:1933/api/v1/user-settings/add-locations -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"resource_uri":"viking://~/resources/project-a","skill_uri":"viking://~/skills"}'
```
**返回示例**
```json
{"status": "ok", "result": {"override": {"resource_uri": "viking://~/resources/project-a", "skill_uri": "viking://~/skills"}, "effective": {"resource_uri": "viking://user/alice/resources/project-a", "skill_uri": "viking://user/alice/skills"}}}
```
**返回字段**：`override`、`effective`。
**SDK**：无（请改用 `GET/PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings`）

## 相关文档

- [多租户](../concepts/11-multi-tenant.md) - 多租户模型、角色和共享边界
- [服务端配置](../configuration/01-server.md) - 运行时配置来源与重载行为
- [API 概览](01-overview.md) - 认证与响应格式
- [会话管理](05-sessions.md) - 会话管理
- [系统](07-system.md) - 系统和监控 API
