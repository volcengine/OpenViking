---
description: 多租户账号、用户、用户组、冻结文件、运行时配置、记忆模板、服务端重启与指标清单的 HTTP API 参考。
---

# 管理 API

管理多租户账号、用户、用户组、冻结文件规则、运行时配置、账号记忆模板、服务端重启与离线指标清单。

- **认证**：同时适用于 `api_key` 与 `trusted` 模式。在 `api_key` 模式下，调用方角色始终由所携带的 API Key 推导；在 `trusted` 模式下，向 `/api/v1/admin/*` 携带 `server.root_api_key` 即按 `ROOT` 授权，省略身份头或确保其与 URL 目标一致即可。
- **约定**：除特别注明外，所有接口均返回[HTTP API 与 SDK 约定](overview.md)定义的标准响应格式。CLI 命令见 [CLI 命令参考](../cli/ov.md)。

## 端点总览

| 模块 | 路径前缀 | 端点 |
|---|---|---|
| [账号管理](#账号管理) | `/api/v1/admin/accounts` | [`POST` 创建](#创建账号) · [`GET` 列出](#列出账号) · [`GET` 查询](#查询账号) · [`DELETE` 删除](#删除账号) |
| [用户管理](#用户管理) | `/api/v1/admin/accounts/{account_id}/users`、`/api/v1/user-settings/add-locations` | [`POST` 注册](#注册用户) · [`GET` 列出](#列出用户) · [`GET` 查询](#查询用户) · [`DELETE` 移除](#移除用户) · [`PUT` 修改角色](#修改用户角色) · [`POST` 轮换密钥](#重新生成用户-api-key) · [`GET` 查询配置](#查询用户配置) · [`PATCH` 更新配置](#更新用户配置) · [`GET` 添加目标（已弃用）](#查询个人添加目标-已弃用) · [`PATCH` 更新添加目标（已弃用）](#更新个人添加目标-已弃用) · [`DELETE` 清除添加目标（已弃用）](#清除个人添加目标覆盖-已弃用) |
| [用户组](#用户组) | `/api/v1/admin/accounts/{account_id}/groups` | [`POST` 创建](#创建用户组) · [`GET` 列出](#列出用户组) · [`DELETE` 删除](#删除用户组) · [`GET` 列出成员](#列出用户组成员) · [`PUT` 添加成员](#添加用户组成员) · [`DELETE` 移除成员](#移除用户组成员) |
| [冻结文件](#冻结文件) | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | [`GET` 查询状态](#查询冻结文件状态) · [`PUT` 冻结/解冻](#冻结或解冻文件) |
| [运行时配置](#运行时配置) | `/api/v1/admin/configuration`、`/api/v1/admin/accounts/{account_id}/configuration` | [`GET` 集群配置](#查询集群配置) · [`PATCH` 更新集群配置](#更新集群配置) · [`GET` 账号配置](#查询账号配置) · [`PATCH` 更新账号配置](#更新账号配置) · [`POST` 测试模型](#测试草稿模型连通性) · [`GET` Agent Evolution（已弃用）](#查询-agent-evolution-开关-已弃用) · [`PUT` Agent Evolution（已弃用）](#设置-agent-evolution-开关-已弃用) · [`GET` 旧版账号配置（已弃用）](#查询旧版账号配置-已弃用) · [`PATCH` 旧版账号配置（已弃用）](#更新旧版账号配置-已弃用) |
| [记忆模板](#记忆模板) | `/api/v1/admin/accounts/{account_id}/memory-templates` | [`GET` 列出](#列出记忆模板) · [`GET` 查询](#查询单个记忆模板) · [`PUT` 更新](#更新记忆模板) · [`DELETE` 重置](#重置记忆模板) |
| [系统管理与指标清单](#系统管理与指标清单) | `/api/v1/admin/restart`、`/api/v1/admin/metric-inventory`、`/api/v1/admin/migrate` | [`POST` 重启服务端](#重启服务端) · [`GET` 导出指标清单](#导出指标清单) · [`POST` 预留迁移](#预留迁移端点) |

## 角色与权限

| 角色 | 范围 |
|---|---|
| `ROOT` | 系统管理员（`server.root_api_key`），拥有全部账号的完整权限 |
| `ADMIN` | 账号管理员，管理本账号的资源及非 `GLOBAL` 用户 |
| `USER` | 普通用户，可管理自身配置与自身个人 API Key |
| `GLOBAL` | 账号范围的数据面身份（通常供 Agent 使用）；仅支持创建期指定，仅 `ROOT` 可管理，其他角色仅可在列表中感知其存在 |

| 能力 | ROOT | ADMIN（本账号） | USER | GLOBAL |
|---|---|---|---|---|
| 创建、列出、查询、删除账号 | 是 | 否 | 否 | 否 |
| 注册/移除用户、管理用户组与冻结文件 | 是 | 是（非 GLOBAL） | 否 | 否 |
| 列出用户 / 感知 GLOBAL 存在 | 是 | 是 | 是（本账号） | 仅自身 |
| 变更角色（`user` <-> `admin`） | 是 | 是（非 GLOBAL） | 否 | 否 |
| 创建/删除/轮换/调整 GLOBAL 身份用户组 | 是 | 否 | 否 | 否 |
| 读写用户配置 | 是 | 是（非 GLOBAL） | 仅自身 | 否 |
| 重新生成用户 API Key（仅 `api_key` 模式） | 是 | 是（非 GLOBAL） | 仅自身（个人密钥） | 否 |
| 集群配置、模型连通测试、服务端重启、指标清单 | 是 | 否 | 否 | 否 |
| 账号配置与账号记忆模板 | 是 | 是（非基础设施段） | 否 | 否 |

## 账号管理

### 创建账号

`POST /api/v1/admin/accounts` · 权限：`ROOT`

创建新账号工作空间及其首个 `admin` 用户。初始 `settings` 在创建存储目录前完成校验，校验失败不残留半成品。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Body | string | 是 | - | 唯一账号 ID（文件存储后端 `<= 255` UTF-8 字节） |
| `admin_user_id` | Body | string | 是 | - | 首个 `admin` 用户 ID（`<= 255` 字符） |
| `seed` | Body | string | 否 | `null` | 确定性 API Key 种子（`sha256(user_id + "\0" + seed)`）；省略时随机生成；`trusted` 模式下不使用 |
| `user_config` | Body | object | 否 | `null` | 首个管理员初始配置（`description`、`add_targets`、`memory_policy`、`privacy`、`team_compile_status`） |
| `settings` | Body | object | 否 | `null` | 账号初始运行时配置（仅 `ROOT`）；创建期 `vectordb` 与 `embedding` 模型身份字段只能在此提交 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{
    "account_id": "acme",
    "admin_user_id": "alice"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "admin_user_id": "alice",
    "user_key": "7f3a9c1e..."
  }
}
```

**返回字段**：`account_id`、`admin_user_id` 与 `user_key`（`trusted` 模式省略 `user_key`）。`account_id` 已存在返回 `409 ALREADY_EXISTS`，ID 或配置非法返回 `400 INVALID_ARGUMENT`。
**SDK**：Python `admin_create_account` · TypeScript `adminCreateAccount` · Go `AdminCreateAccount`、`AdminCreateAccountWithOptions`（创建期 `settings` 仅支持 HTTP）

### 列出账号

`GET /api/v1/admin/accounts` · 权限：`ROOT`

按创建顺序列出已注册账号，支持通配符、子串筛选与分页。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Query | string | 否 | `null` | 按 `account_id` 通配符过滤（支持 `*` 和 `?`） |
| `query` | Query | string | 否 | `null` | 按 `account_id` 不区分大小写子串过滤 |
| `limit` | Query | integer | 否 | `null` | 每页条数（`>= 1`）；省略返回全部匹配项 |
| `page` | Query | integer | 否 | `1` | 从 1 开始的页码（需配合 `limit` 使用） |

**请求示例**

```bash
curl -X GET "http://localhost:1933/api/v1/admin/accounts?name=*acme*&limit=50&page=1" \
  -H "X-API-Key: <root-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": [
    {
      "account_id": "default",
      "created_at": "2026-02-12T10:00:00Z",
      "user_count": 1,
      "status": "active"
    },
    {
      "account_id": "acme",
      "created_at": "2026-02-13T08:00:00Z",
      "user_count": 2,
      "status": "active"
    }
  ]
}
```

**返回字段**：账号摘要数组（`account_id`、`created_at`、`user_count`、`status`：`"active"` 或 `"deleting"`；删除中附带 `task_id`）。永不返回凭据。
**SDK**：Python `admin_list_accounts` · TypeScript `adminListAccounts` · Go `AdminListAccounts`、`AdminListAccountsWithOptions`

### 查询账号

`GET /api/v1/admin/accounts/{account_id}` · 权限：`ROOT`

O(1) 无凭据单账号存在性与元数据查询。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 要查询的账号 ID |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "created_at": "2026-10-20T03:00:00Z",
    "user_count": 2,
    "status": "active"
  }
}
```

**返回字段**：`account_id`、`created_at`、`user_count`、`status`（`"active"` | `"deleting"`），仅 `status` 为 `"deleting"` 时附带 `task_id`。永不返回 `api_key`、`user_key`、`key_prefix` 或 `seed`。不存在返回 `404 NOT_FOUND`。
**SDK**：Python `admin_get_account` · TypeScript `adminGetAccount` · Go `AdminGetAccount`

### 删除账号

`DELETE /api/v1/admin/accounts/{account_id}` · 权限：`ROOT`

不可逆撤销账号（立即写入删除屏障并拒绝其所有凭据与普通请求），并提交持久化异步清理任务清除其用户、向量、授权与存储。返回 HTTP `202 Accepted`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 要删除的账号 ID |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"
```

**返回示例**（`202 Accepted`）

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "status": "deleting",
    "task_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

**返回字段**：`account_id`、`status`（`"deleting"`）与 `task_id`。以 `ROOT` 轮询 `GET /api/v1/tasks/{task_id}` 直至 `completed` 或 `failed`。清理期间重复调用返回同一任务；失败后再次调用创建重试任务。未达 `completed` 前不可重建同名账号；远端向量索引完成后可能仍有短暂同步延迟。
**SDK**：Python `admin_delete_account` · TypeScript `adminDeleteAccount` · Go `AdminDeleteAccount`

## 用户管理

### 注册用户

`POST /api/v1/admin/accounts/{account_id}/users` · 权限：`ROOT`、`ADMIN`

在指定账号下注册新用户，初始化个人目录，并可选写入初始用户配置。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 目标账号 ID（`ADMIN` 仅限本账号） |
| `user_id` | Body | string | 是 | - | 账号内唯一用户 ID（`<= 255` 字符） |
| `role` | Body | string | 否 | `"user"` | `"user"` 或 `"admin"`（`ROOT`/`ADMIN`）；`"global"` 仅限 `ROOT`；禁止 `"root"` |
| `seed` | Body | string | 否 | `null` | 确定性 API Key 种子（`sha256(user_id + "\0" + seed)`）；`trusted` 模式不使用 |
| `user_config` | Body | object | 否 | `null` | 初始配置（`description`、`add_targets`、`memory_policy`、`privacy`、`team_compile_status`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{
    "user_id": "bob",
    "role": "user"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "user_key": "d91f5b2a..."
  }
}
```

**返回字段**：`account_id`、`user_id` 与 `user_key`（`trusted` 模式省略 `user_key`）。非 `ROOT` 跨账号或创建 `"global"` 返回 `403 PERMISSION_DENIED`，重名返回 `409 ALREADY_EXISTS`。
**SDK**：Python `admin_register_user` · TypeScript `adminRegisterUser` · Go `AdminRegisterUser`、`AdminRegisterUserWithOptions`

### 列出用户

`GET /api/v1/admin/accounts/{account_id}/users` · 权限：`ROOT`、`ADMIN`、`USER`

按创建顺序列出账号下的活跃用户。已进入删除流程的用户立即隐身。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN`/`USER` 仅限本账号） |
| `name` | Query | string | 否 | `null` | 按 `user_id` 通配符过滤（`*` 和 `?`） |
| `role` | Query | string | 否 | `null` | 按角色精确过滤（`user`、`admin`、`global`） |
| `query` | Query | string | 否 | `null` | 去除首尾空白后的不区分大小写 `user_id` 子串匹配 |
| `limit` | Query | integer | 否 | `null` | 每页条数（`>= 1`）；省略返回全部匹配项 |
| `page` | Query | integer | 否 | `1` | 从 1 开始的页码（需配合 `limit`） |
| `include_credentials` | Query | boolean | 否 | `true` | `true` 按角色返回密钥/前缀；`false` 仅返回 `api_key_available` 不含密钥与前缀 |
| `include_summary` | Query | boolean | 否 | `false` | `true` 将响应包装为 `{users, total, account_total, manager_count, key_count}` |

**请求示例**

```bash
curl -X GET "http://localhost:1933/api/v1/admin/accounts/acme/users?role=admin&limit=50&page=1" \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": [
    {
      "user_id": "alice",
      "role": "admin",
      "api_key": "acme:alice:7f3a9c1e..."
    }
  ]
}
```

**返回字段**：默认返回用户数组（`user_id`、`role` 与按角色过滤后的凭据字段）。`include_credentials=true` 时，`ROOT` 获得明文 `api_key`；`ADMIN` 获得自身明文 `api_key`、其他用户的打码 `key_prefix`（保留 secret 末 4 位）及 `GLOBAL` 的 `api_key_available`；仅通过个人 API Key 认证的 `USER` 可见自身密钥；`trusted` 模式省略凭据。`include_credentials=false` 时返回 `{user_id, role, api_key_available}`（`USER` 仅自身行含可用状态）。`include_summary=true` 时返回 `{users, total, account_total, manager_count, key_count}`（`USER` 省略 `key_count`）。
**SDK**：Python `admin_list_users` · TypeScript `adminListUsers` · Go `AdminListUsers`、`AdminListUsersWithOptions`

### 查询用户

`GET /api/v1/admin/accounts/{account_id}/users/{user_id}` · 权限：`ROOT`、`ADMIN`

O(1) 无凭据单用户成员关系查询。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `user_id` | Path | string | 是 | - | 要查询的用户 ID |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/users/alice \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "user_id": "alice",
    "role": "admin"
  }
}
```

**返回字段**：仅包含 `user_id` 与 `role`（永不返回 `api_key` 或 `key_prefix`）。不存在返回 `404 NOT_FOUND`，`ADMIN` 跨账号查询返回 `403 PERMISSION_DENIED`。
**SDK**：Python `admin_get_user` · TypeScript `adminGetUser` · Go `AdminGetUser`

### 移除用户

`DELETE /api/v1/admin/accounts/{account_id}/users/{user_id}` · 权限：`ROOT`、`ADMIN`

立即吊销用户 API Key、从“列出用户”中隐藏该用户，并提交持久化异步清理任务清除其名下数据、冻结规则、用户组成员关系与编译记录。返回 HTTP `202 Accepted`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `user_id` | Path | string | 是 | - | 要移除的用户 ID（移除 `GLOBAL` 仅限 `ROOT`） |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/users/bob \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**（`202 Accepted`）

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "status": "deleting",
    "task_id": "660f9511-f3ac-52e5-b827-557766551111"
  }
}
```

**返回字段**：`account_id`、`user_id`、`status`（`"deleting"`）与 `task_id`。轮询 `GET /api/v1/tasks/{task_id}` 直至 `completed` 或 `failed`。不可删除账号的最后一个 `admin` 用户。
**SDK**：Python `admin_remove_user` · TypeScript `adminRemoveUser` · Go `AdminRemoveUser`

### 修改用户角色

`PUT /api/v1/admin/accounts/{account_id}/users/{user_id}/role` · 权限：`ROOT`、`ADMIN`

在 `"user"` 与 `"admin"` 之间升降级用户角色。`GLOBAL` 身份不可变更角色，须删除重建。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `user_id` | Path | string | 是 | - | 目标用户 ID |
| `role` | Body | string | 是 | - | `"user"` 或 `"admin"`（不区分大小写，存储与返回统一小写） |

**请求示例**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/bob/role \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"role": "admin"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "role": "admin"
  }
}
```

**返回字段**：`account_id`、`user_id` 与小写 `role`。角色非法或目标为 `GLOBAL` 返回 `400 INVALID_ARGUMENT`，非 `ROOT` 操作 `GLOBAL` 或跨账号返回 `403 PERMISSION_DENIED`。
**SDK**：Python `admin_set_role` · TypeScript `adminSetRole` · Go `AdminSetRole`

### 重新生成用户 API Key

`POST /api/v1/admin/accounts/{account_id}/users/{user_id}/key` · 权限：`ROOT`、`ADMIN`、`USER`（自身）

为用户生成并持久化新的 API Key，旧密钥立即失效（复用相同 `seed` 除外）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN`/`USER` 仅限本账号） |
| `user_id` | Path | string | 是 | - | 目标用户 ID（`USER` 仅限自身；`GLOBAL` 仅限 `ROOT`） |
| `seed` | Body | string | 否 | `null` | 可选确定性种子（`sha256(user_id + "\0" + seed)`）；省略时随机生成 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users/bob/key \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "user_key": "e82d4e0f..."
  }
}
```

**返回字段**：新签发的 `user_key`。`USER` 自助轮换必须通过个人 API Key 认证（OAuth/OIDC/LDAP/trusted 返回 `403 PERMISSION_DENIED`）。`trusted` 模式下，`ROOT`/`ADMIN` 返回 `412 FAILED_PRECONDITION`，`USER` 返回 `403 PERMISSION_DENIED`。
**SDK**：Python `admin_regenerate_key` · TypeScript `adminRegenerateKey` · Go `AdminRegenerateKey`、`AdminRegenerateKeyWithOptions`

### 批量读取成员描述

`POST /api/v1/admin/accounts/{account_id}/user-descriptions` · 仅限 `ROOT`

请求体 `{"user_ids":["alice","bob"]}` 接受 1 至 100 个用户 ID。响应中的 `result` 形如 `{"account_id":"team","descriptions":{"alice":"研发"}}`。仅返回该空间当前成员可读取的非空描述，跳过 GLOBAL 和已删除成员。不返回密钥或其他设置。

### 查询用户配置

`GET /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` · 权限：`ROOT`、`ADMIN`、`USER`（自身）

读取用户生效的 `add_targets`、展开后的 `memory_policy`、生效的 `privacy` 与 `team_compile_status`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN`/`USER` 仅限本账号） |
| `user_id` | Path | string | 是 | - | 目标用户 ID（`USER` 仅限自身；`GLOBAL` 仅限 `ROOT`） |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/users/bob/settings \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "team_compile_status": "closed",
    "add_targets": {
      "resource_uri": "viking://user/bob/resources/project-a",
      "skill_uri": "viking://user/bob/skills"
    },
    "memory_policy": {
      "self": {"enabled": true},
      "peer": {"enabled": true},
      "working_memory": {"enabled": false},
      "memory_types": ["cases", "entities", "events", "experiences", "preferences", "profile", "trajectories"]
    },
    "privacy": {
      "mode": "auto",
      "restore": true,
      "custom_rules": [],
      "never_mask": []
    }
  }
}
```

**返回字段**：解析 `viking://~` 后的生效 `add_targets`（用户与服务端默认均未设置时为 `null`）、展开后的 `memory_policy`、生效 `privacy` 及 `team_compile_status`。 已设置时还会返回当前成员的 `description`。
**SDK**：仅 HTTP API。

### 更新用户配置

`PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` · 权限：`ROOT`、`ADMIN`、`USER`（自身）

无需重启，对用户配置执行三态稀疏更新。省略的字段保持不变，传入 `null` 清除该层覆盖并恢复继承默认值。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID |
| `user_id` | Path | string | 是 | - | 目标用户 ID（`USER` 仅限自身；`GLOBAL` 仅限 `ROOT`） |
| `add_targets` | Body | object \| null | 否 | - | `resource_uri` 须位于 `viking://resources`、`viking://~/resources` 或 `viking://~/peers/{peer_id}/resources` 下；`skill_uri` 须为 `viking://~/skills` 或 `viking://agent/skills`；`null` 清除覆盖 |
| `memory_policy` | Body | object \| null | 否 | - | 控制 `memory_types`（`experiences` 自动展开为 `cases`、`trajectories`、`experiences`）；`null` 清除覆盖；`{}` 表示显式空策略 |
| `privacy` | Body | object \| null | 否 | - | `mode`（`off`\|`registered`\|`auto`\|`auto_strict`，默认 `off`）、`restore`（bool，默认 `true`）、`custom_rules`（唯一 `id` + `prefix`/`min_length` 或 Rust `regex`）、`never_mask`（精确字符串列表）；数组整体替换；`null` 清除覆盖 |
| `description` | Body | string 或 null | 否 | - | 仅 ROOT 和所属空间 ADMIN 可修改。最多 256 个字符，空字符串或 null 清空，省略则保留原值 |
| `team_compile_status` | Body | string | 否 | `"closed"` | `"open"`、`"closed"` 或 `"suspend"` |

**请求示例**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/users/bob/settings \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{
    "add_targets": {"resource_uri": "viking://~/resources/project-a"},
    "privacy": {"mode": "auto"}
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "team_compile_status": "closed",
    "add_targets": {
      "resource_uri": "viking://user/bob/resources/project-a",
      "skill_uri": null
    },
    "memory_policy": {
      "self": {"enabled": true},
      "peer": {"enabled": true},
      "working_memory": {"enabled": false},
      "memory_types": ["cases", "entities", "events", "experiences", "preferences", "profile", "trajectories"]
    },
    "ttl": null,
    "privacy": {
      "mode": "auto",
      "restore": true,
      "custom_rules": [],
      "never_mask": []
    }
  }
}
```

**返回字段**：更新后的生效用户配置（与“查询用户配置”一致）。传入未知字段返回 `400 INVALID_ARGUMENT`。
**SDK**：仅 HTTP API。

### 查询个人添加目标（已弃用）

`GET /api/v1/user-settings/add-locations` · 权限：已认证用户

已弃用兼容端点，返回当前用户的 `add_targets` 显式覆盖与生效 URI。请迁移至 `GET /api/v1/admin/accounts/{account_id}/users/{user_id}/settings`。

**请求参数**：无。

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/user-settings/add-locations \
  -H "X-API-Key: <user-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "override": {"resource_uri": "viking://~/resources/project-a", "skill_uri": null},
    "effective": {"resource_uri": "viking://user/bob/resources/project-a", "skill_uri": null}
  }
}
```

**返回字段**：`override` 用户显式设置；`effective` 解析后的生效 URI。
**SDK**：仅 HTTP API。

### 更新个人添加目标（已弃用）

`PATCH /api/v1/user-settings/add-locations` · 权限：已认证用户

已弃用兼容端点，更新当前用户的 `add_targets`。请迁移至 `PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `resource_uri` | Body | string \| null | 否 | - | 资源导入默认目标 URI |
| `skill_uri` | Body | string \| null | 否 | - | Skill 导入默认目标 URI |

**请求示例**

```bash
curl -X PATCH http://localhost:1933/api/v1/user-settings/add-locations \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <user-key>" \
  -d '{"resource_uri": "viking://~/resources/project-a"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "override": {"resource_uri": "viking://~/resources/project-a", "skill_uri": null},
    "effective": {"resource_uri": "viking://user/bob/resources/project-a", "skill_uri": null}
  }
}
```

**返回字段**：更新后的 `override` 与 `effective` 对象。
**SDK**：仅 HTTP API。

### 清除个人添加目标覆盖（已弃用）

`DELETE /api/v1/user-settings/add-locations` · 权限：已认证用户

已弃用兼容端点，清除当前用户的全部 `add_targets` 覆盖。请迁移至 `PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` 并传 `{"add_targets": null}`。

**请求参数**：无。

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/user-settings/add-locations \
  -H "X-API-Key: <user-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "override": {"resource_uri": null, "skill_uri": null},
    "effective": {"resource_uri": null, "skill_uri": null}
  }
}
```

**返回字段**：清空后的 `override` 与重新解析的 `effective` URI。
**SDK**：仅 HTTP API。

## 用户组

用户组归属于单个账号，不支持嵌套，用于通过单个 ACL principal（`group:{group_id}`）向多个同账号用户授权。`group_id` 遵循 `user_id` 标识符规则。成员变更从下一次请求生效且不重写 ACL；删除用户自动清理其全部组成员关系。仅 `ROOT` 可增删 `GLOBAL` 成员或删除包含 `GLOBAL` 成员的用户组。

### 创建用户组

`POST /api/v1/admin/accounts/{account_id}/groups` · 权限：`ROOT`、`ADMIN`

在账号下创建一个空用户组。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `group_id` | Body | string | 是 | - | 账号内唯一用户组 ID |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/groups \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"group_id": "engineering"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "group_id": "engineering",
    "member_count": 0
  }
}
```

**返回字段**：`group_id` 与 `member_count`（`0`）。组名已存在返回 `409 ALREADY_EXISTS`。
**SDK**：Python `admin_create_group` · Go `AdminCreateGroup`

### 列出用户组

`GET /api/v1/admin/accounts/{account_id}/groups` · 权限：`ROOT`、`ADMIN`

列出账号下的所有用户组及其成员数量。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/groups \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": [
    {
      "group_id": "engineering",
      "member_count": 2
    }
  ]
}
```

**返回字段**：`{group_id, member_count}` 对象数组。
**SDK**：Python `admin_list_groups` · Go `AdminListGroups`

### 删除用户组

`DELETE /api/v1/admin/accounts/{account_id}/groups/{group_id}` · 权限：`ROOT`、`ADMIN`

删除用户组（无论是否为空）及其全部成员关系，保留成员用户及其凭据。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `group_id` | Path | string | 是 | - | 要删除的用户组 ID（含 `GLOBAL` 成员的组仅 `ROOT` 可删除） |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "deleted": true
  }
}
```

**返回字段**：`deleted`（`true`）。不重写现有资源 ACL。用户组不存在返回 `404 NOT_FOUND`。
**SDK**：Python `admin_delete_group` · Go `AdminDeleteGroup`

### 列出用户组成员

`GET /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · 权限：`ROOT`、`ADMIN`

列出指定用户组内的所有用户 ID。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `group_id` | Path | string | 是 | - | 用户组 ID |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "group_id": "engineering",
    "members": ["alice", "bob"]
  }
}
```

**返回字段**：`group_id` 与 `members`（用户 ID 数组）。用户组不存在返回 `404 NOT_FOUND`。
**SDK**：Python `admin_list_group_members` · Go `AdminListGroupMembers`

### 添加用户组成员

`PUT /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · 权限：`ROOT`、`ADMIN`

原子添加 1–1,000 个已有同账号用户至用户组。已在组内的用户自动跳过。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `group_id` | Path | string | 是 | - | 用户组 ID |
| `user_ids` | Body | array | 是 | - | 1–1,000 个在 `account_id` 已注册的非空用户 ID（含 `GLOBAL` 需 `ROOT`） |

**请求示例**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids": ["alice", "bob"]}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "added": true
  }
}
```

**返回字段**：`added`（`true`）。组或任一用户不存在返回 `404 NOT_FOUND`。
**SDK**：Python `admin_add_group_member`（单用户） · Go `AdminAddGroupMember`（单用户）

### 移除用户组成员

`DELETE /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · 权限：`ROOT`、`ADMIN`

从用户组原子移除 1–1,000 个用户 ID。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `group_id` | Path | string | 是 | - | 用户组 ID |
| `user_ids` | Body | array | 是 | - | 1–1,000 个待移除的非空用户 ID（含 `GLOBAL` 需 `ROOT`） |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids": ["bob"]}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "removed": true
  }
}
```

**返回字段**：`removed`（实际移除了至少一条成员关系时为 `true`，否则为 `false`）。
**SDK**：Python `admin_remove_group_member`（单用户） · Go `AdminRemoveGroupMember`（单用户）

## 冻结文件

为每个普通 `USER` 身份（包括以 `USER` 运行的 Agent）维护最多 **10** 条持久化写保护路径。操作仅访问授权元数据，不读取也不暴露文件内容。冻结会阻止写入、追加、删除、移动、覆盖、删除/移动祖先目录、相交复制、后台写入与快照恢复（独立于 `stat.isLocked`，`bypass_acl` 与租约均不可绕过；被拒绝的写操作返回 `403 PERMISSION_DENIED` 且 `details.reason = "admin_file_frozen"`；读取不受影响）。`path` 相对于用户根目录，区分大小写，采用严格字面路径语法（禁止通配符、URI、编码转义、`..` 及内部存储文件名，单段 `<= 255` 字节）。

### 查询冻结文件状态

`GET /api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file?path={path}` · 权限：`ROOT`、`ADMIN`

检查 `path` 是否在目标用户的冻结文件列表中。目标文件可尚不存在。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `user_id` | Path | string | 是 | - | 目标用户 ID（非 `ROOT` 不可操作 `GLOBAL`） |
| `path` | Query | string | 是 | - | 相对于用户根目录的严格字面路径 |

**请求示例**

```bash
curl -X GET "http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file?path=skills/example/SKILL.md" \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "agent-a",
    "path": "skills/example/SKILL.md",
    "frozen": true
  }
}
```

**返回字段**：`account_id`、`user_id`、`path` 与 `frozen`（仅反映是否在冻结列表中，不暴露文件是否存在或内容）。
**SDK**：仅 HTTP API。

### 冻结或解冻文件

`PUT /api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` · 权限：`ROOT`、`ADMIN`

幂等地向用户冻结列表添加或移除一条路径。新增冻结仅允许 `USER` 目标（上限 10 条）；角色变更后仍可解冻，删除用户时一并清除所有冻结规则。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `user_id` | Path | string | 是 | - | 目标用户 ID（非 `ROOT` 不可操作 `GLOBAL`） |
| `path` | Body | string | 是 | - | 相对于用户根目录的严格字面路径 |
| `frozen` | Body | boolean | 是 | - | `true` 冻结，`false` 解冻（严格布尔值） |

**请求示例**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{
    "path": "skills/example/SKILL.md",
    "frozen": true
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "agent-a",
    "path": "skills/example/SKILL.md",
    "frozen": true
  }
}
```

**返回字段**：`account_id`、`user_id`、`path` 与更新后的 `frozen` 状态。路径非法或超出 10 条上限返回 `400 INVALID_ARGUMENT`。
**SDK**：仅 HTTP API。

## 运行时配置

运行时配置 PATCH 均在 `{"settings": {...}}` 上采用三态语义：缺失键保持不变，`null` 清除该层覆盖，具体值执行更新；对象递归合并，数组整体替换，`{}` 保留为显式空对象。未知路径或非运行时字段返回 `400 INVALID_ARGUMENT`。集群运行时面当前开放 `agent_evolution`（及 `ttl`），其余集群配置段均为启动期只读。

**账号 `settings` 配置面**：

| 配置段 | 权限 | 生命周期 | 字段与回退规则 |
|---|---|---|---|
| `acl` | `ROOT`、`ADMIN` | 动态 | `enabled`（bool，默认 `false`，不回退集群） |
| `output_language_override` | `ROOT`、`ADMIN` | 动态 | string（`null` 使用集群，`""` 自动检测） |
| `memory` | `ROOT`、`ADMIN` | 动态 | `extraction_enabled`（bool，段内默认 `true`；缺失/`null` 使用集群） |
| `agent_evolution` | `ROOT`、`ADMIN` | 动态 | `enabled`（bool，默认 `false`；整段缺失时兼容回退集群） |
| `github` | `ROOT`、`ADMIN` | 动态 | `token`（string，默认 `""`，不回退集群） |
| `feishu` | `ROOT`、`ADMIN` | 动态 | `app_id`、`app_secret`、`max_rows_per_sheet`、`max_records_per_table`、`download_images`、`request_timeout`（`domain` 始终由集群管理；整段缺失使用集群） |
| `parser_api` | 仅 `ROOT` | 动态 | 非空白 `api_key`（缺失时使用集群密钥） |
| `vlm`、`query_planner` | 仅 `ROOT` | 动态 | 必填 `model` 与非空 `credentials[]`（`provider`：`volcengine`\|`openai`\|`azure`\|`kimi`\|`glm`\|`litellm`\|`openai-codex`；可选 `id`、`model`、`api_key`、`api_base`、`api_version`、`forward_api_key`、`extra_headers`、不含 `stream` 的 `extra_request_body`、`reasoning_effort`、`keepalive_expiry`、`max_tokens`），可选 `timeout`。优先级：账号 `query_planner` -> 账号 `vlm` -> 集群 `query_planner` -> 集群 `vlm` |
| `embedding` | 仅 `ROOT` | 混合 | **创建期**（`POST /api/v1/admin/accounts`）：模式存在性（`dense`/`sparse`/`hybrid`，`hybrid` 互斥）、`text_source`（`content_only`/`summary_first`）、`max_input_tokens`（`>= 100`）、模式 `model`/`dimension`/`input`/`query_param`/`document_param`/`version`。**动态**：`max_concurrent`、`max_retries`、`circuit_breaker.*`、模式 `credentials[]`（按序容灾，每项独立满足 provider 鉴权）、`failback_timeout_seconds`、`failback_request_count` |
| `vectordb` | 仅 `ROOT` | **创建期** | 仅支持远端后端（`http`、`volcengine`、`vikingdb`）：`backend`、`name`、`url`（`http` 必填）、`project`（默认 `default`）、`index_name`、`distance_metric`（`cosine`/`l2`/`ip`）、`dimension`（须与有效 Embedding 一致）、`sparse_weight`，以及 `volcengine.*` 或 `vikingdb.*`（`host`、`headers`） |

### 查询集群配置

`GET /api/v1/admin/configuration` · 权限：`ROOT`

读取集群层显式运行时 `settings`，或传 `source=file` 读取启动配置文件 `ov.conf`、版本号、覆盖列表及重启状态（附 `Cache-Control: no-store`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `source` | Query | string | 否 | `"runtime"` | `"runtime"`（持久化集群运行时覆盖）或 `"file"`（启动 `ov.conf`） |
| `account_id` | Query | string | 否 | `null` | 可选账号 ID（仅 `source=file` 时用于填充 `overrides.account`） |

**请求示例**

```bash
curl -X GET "http://localhost:1933/api/v1/admin/configuration?source=runtime" \
  -H "X-API-Key: <root-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "settings": {
      "agent_evolution": {
        "enabled": true
      }
    }
  }
}
```

**返回字段**：`source=runtime` 返回显式集群覆盖 `settings`。`source=file` 返回 `content`、`models`、`form_readonly`（含 `$` 或 `%VAR%` 环境变量引用时为 `true`）、`revision`、`file_path`、`writable`、`restart_required`、`overrides`（`{cluster, account}`）及 `restart`（`{supported, instance_id, restarting, rolled_back}`）。读取 `ov.conf` 失败返回 `412 FAILED_PRECONDITION`。
**SDK**：仅 HTTP API。

### 更新集群配置

`PATCH /api/v1/admin/configuration` · 权限：`ROOT`

对集群运行时 `settings` 执行三态更新（`source=runtime`），或在文件模式（`source=file`）下预览（`dry_run=true`）或保存（`dry_run=false`）启动文件 `ov.conf`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `source` | Query | string | 否 | `"runtime"` | `"runtime"` 或 `"file"` |
| `dry_run` | Query | boolean | 否 | `false` | 校验并预览草稿而不落盘（需配合 `source=file` 与 `content`） |
| `settings` | Body | object | 否 | `{}` | 运行时更新内容（`source=runtime`），或 `source=file&dry_run=true` 时的模型表单修改 |
| `content` | Body | string | 否 | `null` | 完整 `ov.conf` 文本（`source=file` 必填；`source=runtime` 禁止） |
| `revision` | Body | string | 否 | `null` | 上次 `GET ...?source=file` 返回的 `revision`（文件保存必填） |

**请求示例**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/configuration \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{"settings": {"agent_evolution": {"enabled": true}}}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "settings": {
      "agent_evolution": {
        "enabled": true
      }
    }
  }
}
```

**返回字段**：`source=runtime` 返回更新后的 `settings`。`source=file` 保存返回 `{"revision": "...", "restart_required": true}`（`dry_run=true` 返回 `{"content", "models", "form_readonly"}`）并带 `Cache-Control: no-store`。版本过期或配置非法返回 `400 INVALID_ARGUMENT`，正在重启或文件不可写返回 `412 FAILED_PRECONDITION`。
**SDK**：仅 HTTP API。

### 查询账号配置

`GET /api/v1/admin/accounts/{account_id}/configuration` · 权限：`ROOT`、`ADMIN`

读取账号显式运行时 `settings` 与生效的 `agent_evolution.enabled` 开关；传入可选 `path` 时额外计算该用户路径的有效 TTL 策略。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `path` | Query | string | 否 | `null` | 可选 TTL 根路径 URI（`viking://user/{user_id}/...`）用于查询生效 TTL |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/configuration \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "acl": {"enabled": true},
      "agent_evolution": {"enabled": false}
    }
  }
}
```

**返回字段**：`account_id` 与 `settings`（`ADMIN` 响应自动过滤仅 `ROOT` 配置段：`vlm`、`query_planner`、`embedding`、`vectordb`、`parser_api`）。传入 `path` 时附带 `user_ttl`、`path` 与 `effective_policy`（天数或 `"disabled"`）。账号不存在返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP API。

### 更新账号配置

`PATCH /api/v1/admin/accounts/{account_id}/configuration` · 权限：`ROOT`、`ADMIN`

对账号动态运行时 `settings` 执行三态更新。写入前联合校验生效的 `embedding`/`vectordb` 组合；不自动迁移历史向量，运行期异常绝不回退至其他账号或集群 VectorDB。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `settings` | Body | object | 是 | - | 针对上述账号 `settings` 配置面的三态补丁 |

**请求示例**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/configuration \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{
    "settings": {
      "acl": {"enabled": true},
      "agent_evolution": {"enabled": true}
    }
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "acl": {"enabled": true},
      "agent_evolution": {"enabled": true}
    }
  }
}
```

**返回字段**：`account_id` 与更新后的 `settings`（`ADMIN` 过滤仅 `ROOT` 段）。`ADMIN` 触及仅 `ROOT` 段（含 `null`）返回 `403 PERMISSION_DENIED`，修改创建期 `vectordb` 或 `embedding` 模型身份字段返回 `400 INVALID_ARGUMENT`。
**SDK**：仅 HTTP API。

### 测试草稿模型连通性

`POST /api/v1/admin/configuration/test-model` · 权限：`ROOT`

探测草稿 `vlm` 或 `embedding` 凭据与端点连通性，不保存也不发布。始终返回 `Cache-Control: no-store`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `kind` | Body | string | 是 | - | `"vlm"` 或 `"embedding"` |
| `config` | Body | object | 是 | - | 待测草稿 provider 凭据/端点字段 |
| `fallback` | Body | object | 否 | `{}` | 为省略的非敏感字段提供默认值的现有生效配置 |
| `thinking` | Body | boolean | 否 | `null` | VLM 探测时的 thinking 模式覆盖 |
| `mode` | Body | string | 否 | `"dense"` | Embedding 模式：`"dense"`、`"sparse"` 或 `"hybrid"` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/admin/configuration/test-model \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{
    "kind": "vlm",
    "config": {"provider": "openai", "api_key": "draft-key"},
    "fallback": {"model": "gpt-4.1"}
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "ok": true,
    "ms": 120
  }
}
```

**返回字段**：`ok`（布尔）、成功时返回耗时 `ms`（毫秒），失败时返回已脱敏的错误 `code`。
**SDK**：仅 HTTP API。

### 查询 Agent Evolution 开关（已弃用）

`GET /api/v1/admin/agent-evolution` · 权限：`ROOT`、`ADMIN`

已弃用兼容端点，读取生效的 Agent Evolution 开关（`ROOT` 作用于默认账号，`ADMIN` 作用于本账号）。请迁移至 `GET /api/v1/admin/accounts/{account_id}/configuration`。

**请求参数**：无。

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/agent-evolution \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "enabled": false,
    "account_id": "default"
  }
}
```

**返回字段**：`enabled`（布尔）与实际目标 `account_id`。
**SDK**：仅 HTTP API。

### 设置 Agent Evolution 开关（已弃用）

`PUT /api/v1/admin/agent-evolution` · 权限：`ROOT`、`ADMIN`

已弃用兼容端点，更新 Agent Evolution 开关。请迁移至 `PATCH /api/v1/admin/accounts/{account_id}/configuration`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `enabled` | Body | boolean | 是 | - | 开启或关闭 Agent Evolution |

**请求示例**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/agent-evolution \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"enabled": true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "enabled": true,
    "account_id": "default"
  }
}
```

**返回字段**：更新后的 `enabled` 与 `account_id`。
**SDK**：仅 HTTP API。

### 查询旧版账号配置（已弃用）

`GET /api/v1/admin/accounts/{account_id}/settings` · 权限：`ROOT`、`ADMIN`

已弃用兼容端点，返回旧版 `agent_evolution` 与 `acl` 生效视图及显式覆盖。请迁移至 `GET /api/v1/admin/accounts/{account_id}/configuration`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/settings \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "agent_evolution": {"enabled": true},
      "acl": {"enabled": false}
    },
    "overrides": {
      "agent_evolution": {"enabled": true}
    }
  }
}
```

**返回字段**：`account_id`、生效 `settings`（`agent_evolution`、`acl`）及显式 `overrides`。
**SDK**：仅 HTTP API。

### 更新旧版账号配置（已弃用）

`PATCH /api/v1/admin/accounts/{account_id}/settings` · 权限：`ROOT`、`ADMIN`

已弃用兼容端点，更新旧版 `agent_evolution` 与 `acl` 开关（缺失或 `null` 不修改；空对象 `acl: {}` 表示 `enabled: false`）。请迁移至 `PATCH /api/v1/admin/accounts/{account_id}/configuration`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `agent_evolution` | Body | object | 否 | `null` | `{"enabled": bool}` |
| `acl` | Body | object | 否 | `null` | `{"enabled": bool}`（传 `{}` 时默认为 `false`） |

**请求示例**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/settings \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"acl": {"enabled": true}}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "agent_evolution": {"enabled": false},
      "acl": {"enabled": true}
    },
    "overrides": {
      "acl": {"enabled": true}
    }
  }
}
```

**返回字段**：更新后的 `account_id`、生效 `settings` 与显式 `overrides`。
**SDK**：仅 HTTP API。

## 记忆模板

按账号自定义记忆抽取说明与 `events` Markdown 正文渲染模板（`ROOT` 或本账号 `ADMIN`）。其余记忆类型与 schema 属性始终锁定为部署默认值。

| `memory_type` | 可编辑路径 |
|---|---|
| `profile` | `description`、`fields.content.description` |
| `events` | `description`、`fields.event_name.description`、`fields.summary.description`、`content_template` |
| `preferences` | `description`、`fields.topic.description`、`fields.content.description` |
| `entities` | `description`、`fields.category.description`、`fields.name.description`、`fields.content.description` |

**上限与 Jinja 沙箱**：序列化 YAML `<= 1 MiB`；每条 `description` `<= 50,000` 个 Unicode 码点；`content_template` `<= 64 KiB` UTF-8、`<= 2,048` 个 AST 节点、渲染输出 `<= 1 MiB`。说明仅暴露 `language`；自定义 `events.content_template` 仅暴露 `event_name`、`goal`、`summary`、`ranges`、`no_conversation_source` 及只读 `extract_context` 辅助方法（`get_event_content`、`get_resource_event_content`、`get_first_message_time_from_ranges`、`get_first_message_time_with_weekday_from_ranges`、`get_year`、`get_month`、`get_day`），受限 Jinja 支持 `if/elif/else`、`set`、非嵌套 `for`（`<= 32` 项）、`.upper()/.lower()/.strip()`、`| upper/lower/trim/default` 及 `defined/undefined/none/string` 测试。与部署默认 `content_template` 逐字节一致时沿用部署渲染器。

### 列出记忆模板

`GET /api/v1/admin/accounts/{account_id}/memory-templates` · 权限：`ROOT`、`ADMIN`

列出账号下 4 类可编辑记忆模板的部署 `defaults` 与当前生效 `effective` 配置。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/memory-templates \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "templates": [
      {
        "memory_type": "profile",
        "status": "system_default",
        "updated_at": null,
        "defaults": {
          "memory_type": "profile",
          "description": "User profile memory.",
          "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
        },
        "effective": {
          "memory_type": "profile",
          "description": "User profile memory.",
          "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
        }
      }
    ]
  }
}
```

**返回字段**：`account_id` 与 `templates[]`（每项含 `memory_type`、`status`：`"system_default"` | `"custom"`、UTC `updated_at` 或 `null`、`defaults`、`effective`）。
**SDK**：仅 HTTP API。

### 查询单个记忆模板

`GET /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · 权限：`ROOT`、`ADMIN`

读取单个可编辑记忆模板的部署 `defaults` 与生效 `effective` 配置。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `memory_type` | Path | string | 是 | - | `profile`、`events`、`preferences` 或 `entities` |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "memory_type": "profile",
    "status": "system_default",
    "updated_at": null,
    "defaults": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    },
    "effective": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    }
  }
}
```

**返回字段**：`account_id`、`memory_type`、`status`、`updated_at`、`defaults`、`effective`。不支持的 `memory_type` 返回 `400 INVALID_ARGUMENT`。
**SDK**：仅 HTTP API。

### 更新记忆模板

`PUT /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · 权限：`ROOT`、`ADMIN`

发布单个记忆模板的账号级覆盖。未传项从**部署默认值**补齐（不继承上次覆盖）；需保留既有修改时，先 `GET` 取出 `effective` 编辑后再整体 `PUT`。新模板仅作用于后续开始的抽取，不重写历史记忆。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `memory_type` | Path | string | 是 | - | `profile`、`events`、`preferences` 或 `entities` |
| `description` | Body | string | 否 | 默认值 | 非空类型说明（`<= 50,000` 个 Unicode 码点） |
| `fields` | Body | array | 否 | 默认值 | 按 `name` 匹配已有字段并更新允许的 `description` |
| `content_template` | Body | string | 否 | 默认值 | Markdown Jinja 正文（仅 `events` 允许，`<= 64 KiB` UTF-8） |

**请求示例**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"description": "只记住业务相关事实，用简洁的中文描述。"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "memory_type": "profile",
    "status": "custom",
    "updated_at": "2026-10-20T03:00:00+00:00",
    "defaults": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    },
    "effective": {
      "memory_type": "profile",
      "description": "只记住业务相关事实，用简洁的中文描述。",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    }
  }
}
```

**返回字段**：已发布模板状态（`status: "custom"` 与 UTC `updated_at`；补齐后若与部署默认值完全一致则自动移除覆盖并返回 `status: "system_default"`、`updated_at: null`）。修改锁定项、未知键或非法 Jinja 返回 `400 INVALID_ARGUMENT` 及 `error.details`（`field`、`reason`、`line`）。
**SDK**：仅 HTTP API。

### 重置记忆模板

`DELETE /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · 权限：`ROOT`、`ADMIN`

幂等移除账号对单个记忆模板的覆盖并恢复部署默认值，不重写历史记忆。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Path | string | 是 | - | 账号 ID（`ADMIN` 仅限本账号） |
| `memory_type` | Path | string | 是 | - | `profile`、`events`、`preferences` 或 `entities` |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile \
  -H "X-API-Key: <root-or-admin-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "memory_type": "profile",
    "status": "system_default",
    "updated_at": null,
    "defaults": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    },
    "effective": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    }
  }
}
```

**返回字段**：恢复后的模板状态（`status: "system_default"`、`updated_at: null`、`effective` 与 `defaults` 一致）。
**SDK**：仅 HTTP API。

## 系统管理与指标清单

### 重启服务端

`POST /api/v1/admin/restart` · 权限：`ROOT`

校验已保存的 `ov.conf` 版本后，请求平滑重启单 worker `openviking-server` CLI 进程。返回 HTTP `202 Accepted` 并带 `Cache-Control: no-store`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `revision` | Body | string | 是 | - | 由 `GET` 或 `PATCH /api/v1/admin/configuration?source=file` 返回的非空 `revision` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/admin/restart \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{"revision": "<saved-file-revision>"}'
```

**返回示例**（`202 Accepted`）

```json
{
  "status": "ok",
  "result": {
    "supported": true,
    "instance_id": "srv-01",
    "restarting": true,
    "rolled_back": false
  }
}
```

**返回字段**：`supported`、`instance_id`、`restarting` 与 `rolled_back`。轮询 `GET /api/v1/admin/configuration?source=file` 直至 `instance_id` 变化且 `restarting` 为 `false`。新进程启动失败自动回滚到上次可运行配置一次（`rolled_back: true`）。非单 worker CLI 启动模式或文件不可读返回 `412 FAILED_PRECONDITION`，版本过期或配置非法返回 `400 INVALID_ARGUMENT`。详见[服务端配置](../config/server.md)。
**SDK**：仅 HTTP API。

### 导出指标清单

`GET /api/v1/admin/metric-inventory` · 权限：`ROOT`

流式导出 `application/x-ndjson` 离线元数据清单，包含账号作用域、用户标识/角色及文件/技能/向量元数据，不含正文、向量值与凭据。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | `null` | 精确账号 ID；省略扫描全部已注册账号 |
| `page_size` | Query | integer | 否 | `500` | 内部扫描批大小（`1`–`1000`，不限制总导出行数） |

**请求示例**

```bash
curl --no-buffer "http://localhost:1933/api/v1/admin/metric-inventory?account_id=acme&page_size=500" \
  -H "X-API-Key: <root-key>"
```

**返回示例**（`application/x-ndjson` — 以下为末尾标记行）

```json
{
  "event_name": "inventory_batch_end",
  "status": "complete",
  "row_count": 42,
  "scan_started_at": 1794268800000,
  "scan_finished_at": 1794268800010,
  "consistency": "scan_window"
}
```

**返回字段**：每行输出一个 JSON 对象（不使用标准 `status`/`result` 包装），`event_name` 依次为 `inventory_scope`、`inventory_user`、`inventory_file`、`inventory_skill`、`inventory_vector_record`，末尾以 `inventory_batch_end` 结束（含 `status`：`"complete"` | `"failed"`、`row_count`、`scan_started_at`、`scan_finished_at` 与 `consistency: "scan_window"`，失败时省略 `consistency`）。导出反映扫描时间窗口而非原子快照，消费方须确认末尾 `status: "complete"` 后再替换本地清单。
**SDK**：仅 HTTP API。

### 预留迁移端点

`POST /api/v1/admin/migrate` · 权限：`ROOT`

为后续迁移功能预留的占位端点。当前始终拒绝请求，不创建任务也不修改数据。

**请求参数**：无。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/admin/migrate \
  -H "X-API-Key: <root-key>"
```

**返回示例**（`400 Bad Request`）

```json
{
  "status": "error",
  "error": {
    "code": "INVALID_ARGUMENT",
    "message": "Data migration is not currently supported."
  }
}
```

**返回字段**：标准错误响应（`ROOT` 返回 `400 INVALID_ARGUMENT`，未认证返回 `401`，非 `ROOT` 返回 `403`）。
**SDK**：仅 HTTP API。

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [ACL API](acl.md)
- [隐私配置 API](privacy.md)
- [服务端配置](../config/server.md)
- [CLI 命令参考](../cli/ov.md)
- [认证与多租户](../../operate/security/authentication.md)
