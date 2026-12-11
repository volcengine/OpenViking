---
description: 多租户账号、用户、用户组、冻结文件、运行时配置、记忆模板与指标清单的 HTTP API 参考。
---

# 管理 API

管理多租户账号、用户、用户组、冻结文件列表、运行时配置、账号记忆模板、服务端重启与离线指标清单。

- **认证**：同时适用于 `api_key` 与 `trusted` 模式。在 `api_key` 模式下，角色始终由 API Key 推导；在 `trusted` 模式下，向 `/api/v1/admin/*` 携带 `server.root_api_key` 即按 `ROOT` 授权，省略身份头或确保其与 URL 目标一致即可。
- **约定**：除特别注明外，所有接口均返回[HTTP API 与 SDK 约定](overview.md)定义的标准响应格式。CLI 用法（`ov --sudo admin ...`）见 [CLI 命令参考](../cli/ov.md)。

## 角色与权限

| 角色 | 范围 |
|------|------|
| `ROOT` | 系统管理员（`server.root_api_key`），拥有全部账号的完整权限 |
| `ADMIN` | 账号管理员，管理本账号的资源及非 `GLOBAL` 用户 |
| `USER` | 普通用户，可管理自身配置与自身个人 API Key |
| `GLOBAL` | 账号范围的数据面身份（通常供 Agent 使用）；仅支持创建期指定，仅 `ROOT` 可管理，其他角色仅可在列表中感知其存在 |

| 能力 | ROOT | ADMIN（本账号） | USER | GLOBAL |
|------|------|----------------|------|--------|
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

| 方法 | 路径 | 角色 | 说明 |
|------|------|------|------|
| `POST` | `/api/v1/admin/accounts` | `ROOT` | 创建账号及其首个管理员用户 |
| `GET` | `/api/v1/admin/accounts` | `ROOT` | 按创建顺序列出账号（支持 `name`、`query`、`limit`、`page`） |
| `GET` | `/api/v1/admin/accounts/{account_id}` | `ROOT` | O(1) 无凭据存在性与元数据查询（不存在返回 `404`） |
| `DELETE` | `/api/v1/admin/accounts/{account_id}` | `ROOT` | 立即撤销账号并提交持久化清理任务（`202 Accepted`） |

**创建请求体（`POST /api/v1/admin/accounts`）**：
- `account_id`（string，必填）：唯一账号 ID（文件存储后端最多 255 个 UTF-8 字节）。
- `admin_user_id`（string，必填）：首个 `admin` 用户 ID（最多 255 个字符）。
- `seed`（string，可选）：确定性 API Key 种子（密钥为 `sha256(user_id + "\0" + seed)`）。省略时随机生成；`trusted` 模式下不使用，且响应省略 `user_key`。
- `user_config`（object，可选）：首个管理员的初始配置（`add_targets`、`memory_policy`、`privacy`、`ttl`）。
- `settings`（object，可选）：账号初始运行时配置（仅 `ROOT`）。创建期 `vectordb` 与 `embedding` 模型身份字段只能在此提交；校验在建目录前完成，失败不残留半成品。

**列表查询参数（`GET /api/v1/admin/accounts`）**：`name`（`*`/`?` 通配符）、`query`（不区分大小写子串）、`limit`（`>= 1`）、`page`（`>= 1`，需配合 `limit`）。

**删除契约（`DELETE /api/v1/admin/accounts/{account_id}`）**：
- 不可逆。立即对账号写入删除屏障（拒绝其凭据与普通请求），并返回 `202` 与 `{"account_id", "status": "deleting", "task_id"}`。
- 以 `ROOT` 轮询 `GET /api/v1/tasks/{task_id}`（`pending` -> `running` -> `completed` | `failed`）。清理期间重复调用返回同一任务；失败后再次调用创建重试任务。未到 `completed` 前不可重建同名账号；远端向量索引在完成后可能仍有短暂同步延迟。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{"account_id": "acme", "admin_user_id": "alice"}'

curl -X GET "http://localhost:1933/api/v1/admin/accounts?name=*acme*&limit=50&page=1" \
  -H "X-API-Key: <root-key>"

curl -X GET http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"

curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"
```

创建响应（`trusted` 模式省略 `user_key`）：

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

单账号查询响应（仅 `status` 为 `"deleting"` 时附带 `task_id`；永不返回凭据）：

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

**SDK 方法**（创建期 `settings` 仅支持 HTTP）：
- Python：`admin_create_account`、`admin_list_accounts`、`admin_delete_account`
- TypeScript：`adminCreateAccount`、`adminListAccounts`、`adminGetAccount`、`adminDeleteAccount`
- Go：`AdminCreateAccount`、`AdminCreateAccountWithOptions`、`AdminListAccounts`、`AdminDeleteAccount`

## 用户与用户配置

| 方法 | 路径 | 角色 | 说明 |
|------|------|------|------|
| `POST` | `/api/v1/admin/accounts/{account_id}/users` | `ROOT`、`ADMIN` | 注册用户（`user_id`、`role`，可选 `seed`、`user_config`） |
| `GET` | `/api/v1/admin/accounts/{account_id}/users` | `ROOT`、`ADMIN`、`USER` | 列出活跃用户（`name`、`role`、`query`、`limit`、`page`、`include_credentials`、`include_summary`） |
| `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | `ROOT`、`ADMIN` | O(1) 无凭据成员查询，仅返回 `{"user_id", "role"}`（不存在返回 `404`） |
| `DELETE` | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | `ROOT`、`ADMIN` | 立即吊销 API Key 并异步清理用户数据（`202 Accepted`） |
| `PUT` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/role` | `ROOT`、`ADMIN` | 在 `"user"` 与 `"admin"` 间变更角色（`{"role": "..."}`） |
| `POST` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/key` | `ROOT`、`ADMIN`、`USER`（自身） | 重新生成 API Key（可选 `{"seed": "..."}`） |
| `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | `ROOT`、`ADMIN`、`USER`（自身） | 读取生效的 `add_targets`、`memory_policy`、`privacy` 及显式 `ttl` |
| `PATCH` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | `ROOT`、`ADMIN`、`USER`（自身） | 三态稀疏更新用户配置 |
| `GET` | `/api/v1/user-settings/add-locations` | 已认证用户 | **已弃用**：读取当前用户 `add_targets` |
| `PATCH` | `/api/v1/user-settings/add-locations` | 已认证用户 | **已弃用**：更新当前用户 `add_targets` |
| `DELETE` | `/api/v1/user-settings/add-locations` | 已认证用户 | **已弃用**：清除当前用户 `add_targets` 覆盖 |

**用户生命周期规则**：
- 注册时 `role` 默认 `"user"`；`ROOT`/`ADMIN` 可注册 `"admin"`；仅 `ROOT` 可注册 `"global"`；不能通过此接口创建 `"root"`。`GLOBAL` 不可参与角色升降级，须删除重建。
- `PUT .../role` 对 `"user"`/`"admin"` 不区分大小写，存储与返回统一小写。
- `DELETE .../users/{user_id}` 不可删除账号的最后一个 `admin`。进入删除流程的用户立即从 `GET .../users` 隐身。
- `POST .../key` 立即使旧密钥失效（复用同一 `seed` 除外）。`USER` 自助轮换必须通过个人 API Key 认证（不支持 OAuth/OIDC/LDAP/trusted）。`trusted` 模式下，`ROOT`/`ADMIN` 返回 `412 FAILED_PRECONDITION`，`USER` 返回 `403 PERMISSION_DENIED`。

**凭据可见性与统计（`GET .../users`）**：
- `include_credentials`（bool，默认 `true`）：`ROOT` 获取全部明文 `api_key`；`ADMIN` 获取自身明文 `api_key`、其他用户打码 `key_prefix`（保留 secret 末 4 位）及 `GLOBAL` 的 `api_key_available`；使用个人 API Key 认证的 `USER` 仅获取自身密钥。设为 `false` 时返回 `{user_id, role, api_key_available}`（不含密钥或前缀；`USER` 仅自身行含可用状态）。`trusted` 模式省略凭据字段。
- `include_summary=true` 返回对象 `{"users", "total", "account_total", "manager_count", "key_count"}`（`USER` 省略 `key_count`）。

**用户配置字段（`GET`/`PATCH .../users/{user_id}/settings`）**：
- `add_targets`：支持逐字段更新（`null` 恢复 `server.user_config_defaults.add_targets`，`add_targets: null` 清除全部覆盖）。`resource_uri` 须位于 `viking://resources`、`viking://~/resources` 或 `viking://~/peers/{peer_id}/resources`；`skill_uri` 须为 `viking://~/skills` 或 `viking://agent/skills`。
- `memory_policy`：通过 `memory_types` 控制可抽取类型（`experiences` 自动展开为 `cases`、`trajectories`、`experiences`）。`{"memory_policy": null}` 清除覆盖并恢复继承；`{}` 表示显式空策略。
- `ttl`：仅返回用户显式设置的值。
- `privacy`：`mode`（`off` | `registered` | `auto` | `auto_strict`，默认 `off`）、`restore`（bool，默认 `true`）、`custom_rules`（唯一 `id` + `prefix`/`min_length` 或 Rust `regex`，默认 `[]`）、`never_mask`（精确字符串列表，默认 `[]`）。数组整体替换，`{"privacy": null}` 清除覆盖。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_id": "bob", "role": "user"}'

curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/users/bob/settings \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"add_targets": {"resource_uri": "viking://~/resources/project-a"}, "privacy": {"mode": "auto"}}'
```

注册响应：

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

**SDK 方法**：
- Python：`admin_register_user`、`admin_list_users`、`admin_remove_user`、`admin_set_role`、`admin_regenerate_key`
- TypeScript：`adminRegisterUser`、`adminListUsers`、`adminGetUser`、`adminRemoveUser`、`adminSetRole`、`adminRegenerateKey`
- Go：`AdminRegisterUser`、`AdminRegisterUserWithOptions`、`AdminListUsers`、`AdminRemoveUser`、`AdminSetRole`、`AdminRegenerateKey`、`AdminRegenerateKeyWithOptions`

## 用户组

用户组归属于单个账号，不支持嵌套，用于通过单个 ACL principal（`group:{group_id}`）向多个同账号用户授权。`group_id` 遵循 `user_id` 标识符规则。

| 方法 | 路径 | 角色 | 说明 |
|------|------|------|------|
| `POST` | `/api/v1/admin/accounts/{account_id}/groups` | `ROOT`、`ADMIN` | 创建空组（`{"group_id": "..."}`） |
| `GET` | `/api/v1/admin/accounts/{account_id}/groups` | `ROOT`、`ADMIN` | 列出账号下的所有组 |
| `DELETE` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | `ROOT`、`ADMIN` | 删除组及其全部成员关系（无论是否为空，保留用户） |
| `GET` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT`、`ADMIN` | 列出组成员 ID（`{"group_id", "members"}`） |
| `PUT` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT`、`ADMIN` | 原子添加 `{"user_ids": [...]}`（1–1000 个已有用户；返回 `{"added": true}`） |
| `DELETE` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT`、`ADMIN` | 原子移除 `{"user_ids": [...]}`（1–1000 个 ID；返回 `{"removed": bool}`） |

- 成员关系变更从下一次请求生效，不重写资源 ACL。删除用户会自动清理其全部组成员关系。
- 仅 `ROOT` 可增删 `GLOBAL` 成员或删除包含 `GLOBAL` 成员的用户组。

**HTTP API**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids": ["alice", "bob"]}'
```

```json
{
  "status": "ok",
  "result": {
    "added": true
  }
}
```

**SDK 方法**：Python `admin_create_group`、`admin_list_groups`、`admin_list_group_members`、`admin_add_group_member`、`admin_remove_group_member`、`admin_delete_group`；Go 为对应 PascalCase 名称。

## 冻结文件

为普通 `USER` 身份（包括以 `USER` 运行的 Agent）维护持久化写保护路径。操作仅访问授权元数据，不读取也不暴露目标文件。

| 方法 | 路径 | 角色 | 说明 |
|------|------|------|------|
| `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file?path={path}` | `ROOT`、`ADMIN` | 查询 `path` 是否在目标用户的冻结列表中（`path` 必填） |
| `PUT` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | `ROOT`、`ADMIN` | 冻结或解冻 `{"path": "...", "frozen": true\|false}` |

- **限制与路径规则**：每个 `USER` 最多 **10** 条冻结路径。新增冻结仅允许 `USER` 目标（非 `ROOT` 不能操作 `GLOBAL`）；角色变更后仍可解冻，删除用户时一并清除。`path` 相对于用户根目录，区分大小写，采用严格字面路径语法（禁止通配符、URI、编码转义、`..` 及内部存储文件名，单段不超过 255 字节）。
- **行为与错误**：操作幂等，目标文件可尚不存在。阻止写入、追加、删除、移动、覆盖、删除/移动祖先目录、相交复制、后台写入及快照恢复（独立于 `stat.isLocked`，`bypass_acl` 与租约均不可绕过）。被拒绝的写操作返回 `403 PERMISSION_DENIED` 且 `details.reason = "admin_file_frozen"`。读取权限不受影响。

**HTTP API**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"path": "skills/example/SKILL.md", "frozen": true}'
```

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

## 运行时配置与服务端重启

| 方法 | 路径 | 角色 | 说明 |
|------|------|------|------|
| `GET` | `/api/v1/admin/configuration` | `ROOT` | 读取集群运行时 `settings`，或传入 `source=file` 读取启动配置 `ov.conf`（可选 `account_id`） |
| `PATCH` | `/api/v1/admin/configuration` | `ROOT` | 三态更新集群配置（`source=runtime`），或预览/保存 `ov.conf`（`source=file`，可选 `dry_run=true`） |
| `GET` | `/api/v1/admin/accounts/{account_id}/configuration` | `ROOT`、`ADMIN` | 读取账号显式 `settings` 与生效的 `agent_evolution.enabled`（可选 query `path` 查有效 TTL） |
| `PATCH` | `/api/v1/admin/accounts/{account_id}/configuration` | `ROOT`、`ADMIN` | 三态更新账号运行时 `settings` |
| `POST` | `/api/v1/admin/configuration/test-model` | `ROOT` | 测试草稿 `vlm` 或 `embedding` 连通性且不保存（`Cache-Control: no-store`） |
| `POST` | `/api/v1/admin/restart` | `ROOT` | 请求平滑重启单 worker `openviking-server`（`202 Accepted`） |
| `GET` | `/api/v1/admin/agent-evolution` | `ROOT`、`ADMIN` | **已弃用**：读取生效的 Agent Evolution 开关（`ROOT` 作用于默认账号） |
| `PUT` | `/api/v1/admin/agent-evolution` | `ROOT`、`ADMIN` | **已弃用**：设置 `{"enabled": bool}` |
| `GET` | `/api/v1/admin/accounts/{account_id}/settings` | `ROOT`、`ADMIN` | **已弃用**：读取旧版 `agent_evolution` 与 `acl` 开关 |
| `PATCH` | `/api/v1/admin/accounts/{account_id}/settings` | `ROOT`、`ADMIN` | **已弃用**：更新旧版 `agent_evolution`/`acl`（缺失或 `null` 不修改；空 `acl: {}` 表示禁用） |

**三态 PATCH 语义**：在 `{"settings": {...}}` 中，缺失键保持不变，`null` 移除该层覆盖，具体值执行更新；对象递归合并，数组整体替换，`{}` 保留为显式空对象。未知路径或非运行时字段返回 `400 INVALID_ARGUMENT`。集群运行时面当前仅开放 `agent_evolution`（及 `ttl`），其余段为启动期配置。

**账号 `settings` 配置面**：

| 配置段 | 权限 | 生命周期 | 字段与回退规则 |
|--------|------|----------|----------------|
| `acl` | `ROOT`、`ADMIN` | 动态 | `enabled`（bool，默认 `false`，不回退集群） |
| `output_language_override` | `ROOT`、`ADMIN` | 动态 | string（`null` 使用集群，`""` 自动检测） |
| `memory` | `ROOT`、`ADMIN` | 动态 | `extraction_enabled`（bool，段内默认 `true`；缺失/`null` 使用集群） |
| `agent_evolution` | `ROOT`、`ADMIN` | 动态 | `enabled`（bool，默认 `false`；整段缺失时兼容回退集群） |
| `github` | `ROOT`、`ADMIN` | 动态 | `token`（string，默认 `""`，不回退集群） |
| `feishu` | `ROOT`、`ADMIN` | 动态 | `app_id`、`app_secret`、`max_rows_per_sheet`、`max_records_per_table`、`download_images`、`request_timeout`（`domain` 始终由集群管理；整段缺失使用集群） |
| `parser_api` | 仅 `ROOT` | 动态 | 非空白 `api_key`（缺失时使用集群密钥） |
| `vlm`、`query_planner` | 仅 `ROOT` | 动态 | 必填 `model` 与非空 `credentials[]`（`provider`：`volcengine\|openai\|azure\|kimi\|glm\|litellm\|openai-codex`，可选 `id`、`model`、`api_key`、`api_base`、`api_version`、`forward_api_key`、`extra_headers`、不含 `stream` 的 `extra_request_body`、`reasoning_effort`、`keepalive_expiry`、`max_tokens`），可选 `timeout`。优先级：账号 `query_planner` -> 账号 `vlm` -> 集群 `query_planner` -> 集群 `vlm` |
| `embedding` | 仅 `ROOT` | 混合 | **创建期**（`POST /api/v1/admin/accounts`）：模式存在性（`dense`/`sparse`/`hybrid`，`hybrid` 互斥）、`text_source`（`content_only`/`summary_first`）、`max_input_tokens`（`>= 100`）、模式 `model`/`dimension`/`input`/`query_param`/`document_param`/`version`。**动态**：`max_concurrent`、`max_retries`、`circuit_breaker.*`、模式 `credentials[]`（按序容灾，每项独立满足 provider 鉴权）、`failback_timeout_seconds`、`failback_request_count` |
| `vectordb` | 仅 `ROOT` | **创建期** | 仅支持远端后端（`http`、`volcengine`、`vikingdb`）：`backend`、`name`、`url`（`http` 必填）、`project`（默认 `default`）、`index_name`、`distance_metric`（`cosine`/`l2`/`ip`）、`dimension`（须与有效 Embedding 一致）、`sparse_weight`，以及 `volcengine.*` 或 `vikingdb.*`（`host`、`headers`） |

- `ADMIN` 调用 `GET` 时自动过滤仅 `ROOT` 配置段；`ADMIN` 的 `PATCH` 触及这些段（含 `null`）返回 `403 PERMISSION_DENIED`。
- 每次写入 `embedding`/`vectordb` 前均联合校验有效组合；不自动迁移历史向量，运行期异常绝不回退至其他账号或集群 VectorDB。
- **文件模式（`source=file`）**：`GET /api/v1/admin/configuration?source=file` 返回 `content`、`revision`、`overrides`、`restart`（`supported`、`instance_id`、`restarting`、`rolled_back`），含环境变量（`$` 或 `%VAR%`）时返回 `form_readonly: true`。保存通过 `PATCH /api/v1/admin/configuration?source=file` 提交完整 `content` 与旧 `revision`（`dry_run=true` 可附带 `settings` 预览）。
- **模型探测（`POST /api/v1/admin/configuration/test-model`）**：请求体 `{kind: "vlm"|"embedding", config, fallback?, thinking?, mode?: "dense"|"sparse"|"hybrid"}`，返回 `{"ok": bool, "ms": int}`，provider 错误已脱敏。
- **服务端重启（`POST /api/v1/admin/restart`）**：请求体 `{"revision": "<已保存版本>"}`。仅支持单 worker `openviking-server` CLI（其他模式返回 `412 FAILED_PRECONDITION`；版本过期或配置非法返回 `400 INVALID_ARGUMENT`）。接受后返回 `202` 与 `restart` 状态，轮询 `GET /api/v1/admin/configuration?source=file` 直至 `instance_id` 变化且 `restarting` 为 `false`。新进程启动失败自动回滚一次（`rolled_back: true`）。详见[服务端配置](../config/server.md)。

**HTTP API**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/configuration \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"settings": {"acl": {"enabled": true}, "agent_evolution": {"enabled": true}}}'
```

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

## 账号记忆模板

按账号自定义记忆抽取说明与 `events` 正文渲染模板（`ROOT` 或本账号 `ADMIN`，仅 HTTP）。

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/v1/admin/accounts/{account_id}/memory-templates` | 列出 4 类开放模板的 `defaults` 与 `effective` |
| `GET` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | 读取单个模板（含 `status`: `system_default`/`custom`、`updated_at`、`defaults`、`effective`） |
| `PUT` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | 从部署默认值补齐省略项并发布覆盖 |
| `DELETE` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | 移除覆盖并恢复部署默认值（幂等） |

**可编辑白名单**（其余类型与字段均锁定）：

| `memory_type` | 可编辑路径 |
|---------------|------------|
| `profile` | `description`、`fields.content.description` |
| `events` | `description`、`fields.event_name.description`、`fields.summary.description`、`content_template` |
| `preferences` | `description`、`fields.topic.description`、`fields.content.description` |
| `entities` | `description`、`fields.category.description`、`fields.name.description`、`fields.content.description` |

- `PUT` 从**部署默认值**补齐未传项（不继承上次覆盖）。需保留已有修改时，先 `GET` 取出 `effective` 编辑后再整体 `PUT`。补齐后若与部署默认值完全一致则自动清除覆盖（`status: "system_default"`、`updated_at: null`）。修改锁定项、未知键或非法 Jinja 返回 `400 INVALID_ARGUMENT`（含 `error.details`：`field`、`reason`、`line`）。新模板仅影响后续开始的抽取，不重写历史记忆。
- **上限与 Jinja 沙箱**：序列化 YAML `<= 1 MiB`，每条 `description` `<= 50,000` 个 Unicode 码点，`content_template` `<= 64 KiB` UTF-8、`<= 2048` 个 AST 节点、渲染输出 `<= 1 MiB`。说明仅暴露 `language`；自定义 `events.content_template` 仅暴露 `event_name`、`goal`、`summary`、`ranges`、`no_conversation_source` 及只读 `extract_context` 辅助方法（`get_event_content`、`get_resource_event_content`、`get_first_message_time_from_ranges`、`get_first_message_time_with_weekday_from_ranges`、`get_year`、`get_month`、`get_day`），受限语法支持 `if/elif/else`、`set`、非嵌套 `for`（最多 32 项）、`.upper()/.lower()/.strip()`、`| upper/lower/trim/default` 及 `defined/undefined/none/string` 测试。与部署默认正文完全一致时沿用部署渲染器。

**HTTP API**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"description": "只记住业务相关事实，用简洁的中文描述。"}'
```

## 指标清单与预留端点

| 方法 | 路径 | 角色 | 说明 |
|------|------|------|------|
| `GET` | `/api/v1/admin/metric-inventory` | `ROOT` | 流式导出 `application/x-ndjson` 元数据清单（可选 `account_id`、`page_size` 1–1000，默认 `500`） |
| `POST` | `/api/v1/admin/migrate` | `ROOT` | 预留迁移端点；当前返回 `400 INVALID_ARGUMENT`（未认证 `401`，非 `ROOT` `403`） |

`GET /api/v1/admin/metric-inventory` 导出账号作用域、用户标识/角色及文件/技能/向量元数据，不含正文、向量值或凭据。该接口不使用标准响应格式，而是按行流式输出 NDJSON（`event_name` 为 `inventory_scope`、`inventory_user`、`inventory_file`、`inventory_skill`、`inventory_vector_record`），末尾为 `inventory_batch_end`。导出对应扫描时间窗口而非原子快照：消费方须确认末尾 `status: "complete"` 后再替换本地清单（`status: "failed"` 不含 `consistency`）。

**HTTP API**

```bash
curl --no-buffer "http://localhost:1933/api/v1/admin/metric-inventory?account_id=acme&page_size=500" \
  -H "X-API-Key: <root-key>"
```

末尾 NDJSON 标记：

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

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [ACL API](acl.md)
- [隐私配置 API](privacy.md)
- [服务端配置](../config/server.md)
- [CLI 命令参考](../cli/ov.md)
- [认证与多租户](../../operate/security/authentication.md)
