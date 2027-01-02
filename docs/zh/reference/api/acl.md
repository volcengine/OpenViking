---
description: 查询、替换、授予、撤销与重置共享资源（viking://resources/）ACL 的 HTTP API 参考。
---

# ACL API

查询和管理 `viking://resources/...` 下共享资源的访问控制列表（ACL）。

- **前置条件**：账号级 `acl.enabled` 默认为 `false`。关闭时共享资源沿用命名空间规则且忽略 ACL；可通过[管理 API](admin.md)的 `PATCH /api/v1/admin/accounts/{account_id}/configuration` 开启。开启后，共享根目录 `viking://resources` 永久授予 `user:* = manage`。
- **权限与作用域**：所有 `/api/v1/acl` 接口均要求目标 URI 的 `manage` 权限（否则返回 `403 PERMISSION_DENIED`）；账号 `ADMIN` 隐式拥有 `manage`。Principal（`user:{id}`、`group:{id}`、`user:*`）限定在资源所属账号内，ACL 不跨账号共享资源。在 `api_key` 模式下，显式指定的用户与用户组必须已在该账号注册（未知或跨账号 principal 返回 `400 INVALID_ARGUMENT`）。
- **约定**：所有接口返回[HTTP API 与 SDK 约定](overview.md)定义的标准响应格式。独立 ACL 修改要求目标已存在 context 记录，并异步同步至索引。继承模型见[多租户与访问控制](../../concepts/multi-tenant-and-access.md)，CLI 命令见 [CLI 命令参考](../cli/ov.md)。

## ACL 操作

### 查询 ACL

`GET /api/v1/acl?uri={uri}` · 权限：目标 URI 的 `manage`（`ADMIN` 隐式拥有）

读取共享资源 URI 的直接、继承及生效 ACL 条目。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | - | 共享资源 URI（`viking://resources/...`） |

**请求示例**

```bash
curl -X GET "http://localhost:1933/api/v1/acl?uri=viking://resources/project-a" \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [
      {"principal": "user:bob", "level": "read"}
    ],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "user:bob", "level": "read"}
    ]
  }
}
```

**返回字段**：`uri` 规范化后的资源 URI；`acl_mode`（`"inherit"` 合并直接与继承授权，`"restricted"` 仅应用直接授权）；`direct_entries` 直接设置在该 URI 上的授权列表；`inherited_entries` 与 `effective_entries` 由服务端计算且只读（每项为 `{principal, level}`，`level` 为 `"read"`、`"write"` 或 `"manage"`）。无 `manage` 权限返回 `403 PERMISSION_DENIED`，目标不存在返回 `404 NOT_FOUND`。
**SDK**：Python `acl_get(uri)` · TypeScript `aclGet(uri)` · Go `ACL(ctx, uri)`

### 设置 ACL

`PUT /api/v1/acl` · 权限：目标 URI 的 `manage`（`ADMIN` 隐式拥有）

整包替换共享资源的直接 ACL 条目和/或切换 `acl_mode`。`acl_mode` 与 `entries` 至少提供一项。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | - | 共享资源 URI（`viking://resources/...`） |
| `acl_mode` | Body | string | 否 | - | `"inherit"` 或 `"restricted"`；省略保留当前模式 |
| `entries` | Body | array | 否 | - | 替换用直接授权数组（`{principal, level}`）；传 `[]` 清空直接授权；省略保留当前条目 |

**请求示例**

```bash
curl -X PUT http://localhost:1933/api/v1/acl \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "entries": [{"principal": "user:bob", "level": "read"}]
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [
      {"principal": "user:bob", "level": "read"}
    ],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "user:bob", "level": "read"}
    ]
  }
}
```

**返回字段**：更新后的 ACL 报告（`uri`、`acl_mode`、`direct_entries`、`inherited_entries`、`effective_entries`）。同一 principal 重复时保留最高权限等级（`read` < `write` < `manage`）。已删除 principal 的遗留条目可通过此接口替换或清空移除。两项均未传或 principal 非法/未知时返回 `400 INVALID_ARGUMENT`。
**SDK**：Python `acl_set(uri, entries, acl_mode=...)` · TypeScript `aclSet(uri, acl)` · Go `SetACL(ctx, uri, entries, ...)` / `SetACLMode(ctx, uri, aclMode)`

### 授予权限

`POST /api/v1/acl/grant` · 权限：目标 URI 的 `manage`（`ADMIN` 隐式拥有）

授予或更新单个 principal 在共享资源上的直接权限等级，不影响其他直接条目和 `acl_mode`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | - | 共享资源 URI（`viking://resources/...`） |
| `principal` | Body | string | 是 | - | `user:{id}`、`group:{id}` 或 `user:*`（限定于资源所属账号） |
| `level` | Body | string | 是 | - | 权限等级：`"read"`、`"write"` 或 `"manage"` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/acl/grant \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "uri": "viking://resources/project-a",
    "principal": "group:engineering",
    "level": "write"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [
      {"principal": "user:bob", "level": "read"},
      {"principal": "group:engineering", "level": "write"}
    ],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "user:bob", "level": "read"},
      {"principal": "group:engineering", "level": "write"}
    ]
  }
}
```

**返回字段**：更新后的 ACL 报告。增量更新在服务端锁内执行。在 `api_key` 模式下，未知或跨账号 principal 返回 `400 INVALID_ARGUMENT`。
**SDK**：Python `acl_grant(uri, principal, level)` · TypeScript `aclGrant(uri, principal, level)` · Go `GrantACL(ctx, uri, principal, level)`

### 撤销权限

`POST /api/v1/acl/revoke` · 权限：目标 URI 的 `manage`（`ADMIN` 隐式拥有）

移除单个 principal 在共享资源上的直接授权。在 `inherit` 模式下，该 principal 仍可能从祖先目录继承权限。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | - | 共享资源 URI（`viking://resources/...`） |
| `principal` | Body | string | 是 | - | `user:{id}`、`group:{id}` 或 `user:*` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/acl/revoke \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "uri": "viking://resources/project-a",
    "principal": "user:bob"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [
      {"principal": "group:engineering", "level": "write"}
    ],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "group:engineering", "level": "write"}
    ]
  }
}
```

**返回字段**：更新后的 ACL 报告，`direct_entries` 中不再包含该 `principal`。在 `api_key` 模式下，未知或跨账号 principal 返回 `400 INVALID_ARGUMENT`。
**SDK**：Python `acl_revoke(uri, principal)` · TypeScript `aclRevoke(uri, principal)` · Go `RevokeACL(ctx, uri, principal)`

### 重置 ACL

`DELETE /api/v1/acl?uri={uri}` · 权限：目标 URI 的 `manage`（`ADMIN` 隐式拥有）

清空共享资源的所有直接 ACL 条目，并将 `acl_mode` 恢复为 `"inherit"`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | - | 共享资源 URI（`viking://resources/...`） |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/acl?uri=viking://resources/project-a" \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "inherit",
    "direct_entries": [],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "user:*", "level": "manage"}
    ]
  }
}
```

**返回字段**：重置后的 ACL 报告（`acl_mode: "inherit"`、`direct_entries` 为空、`effective_entries` 与 `inherited_entries` 一致）。同时可清理已删除 principal 遗留的旧授权。
**SDK**：Python `acl_delete(uri)` · TypeScript `aclDelete(uri)` · Go `DeleteACL(ctx, uri)`

## 创建与写入时设置 ACL

`POST /api/v1/resources`、`POST /api/v1/fs/mkdir` 与 `POST /api/v1/content/write` 支持在顶层传入可选 `acl` 对象（与 `tags`、`tag_mode` 并列）：

```json
{
  "acl": {
    "acl_mode": "restricted",
    "entries": [
      {"principal": "user:alice", "level": "manage"},
      {"principal": "user:bob", "level": "read"}
    ]
  }
}
```

- **权限校验**：省略 `acl` 时，新节点直接授权为空并继承父目录，已有节点保留原权限。显式传入 `acl` 要求新节点从父目录继承 `manage` 或已有节点自身拥有 `manage`，并在内容修改前校验；仅有 `write` 不能改权，创建者不获得额外授权。
- **导入范围**：资源导入仅将直接 ACL 写入最终导入根节点（子节点继承，自动创建的中间父目录不接收直接授权）。相同内容重新导入仍会应用显式 `acl` 更新。传入 `acl` 不会自动开启账号 `acl.enabled`，也不会隐式切换为 `restricted`。
- **SDK 参数**：Python 的 `mkdir` 接受 `acl`，`add_resource`/`write` 接受 `options={"acl": ...}`；TypeScript 的 `mkdir` 第 3 个参数及创建 options 接受 `acl`；Go 使用 `ACLSpec`。

## 大小写不敏感文件系统说明

在大小写不敏感的文件系统上运行 `localfs` 时，ACL 按请求 URI 校验权限，但底层文件系统可能将仅大小写不同的别名 URI（如 `viking://resources/BOB-PRIVATE/` 或 `.OVERVIEW.md`）解析到同一真实对象。启用 ACL 时，请将 `localfs` 部署在大小写敏感的文件系统上。

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [管理 API](admin.md)
- [资源与 Watch API](resources.md)
- [内容 API](content.md)
- [文件系统 API](filesystem.md)
- [CLI 命令参考](../cli/ov.md)
- [多租户与访问控制](../../concepts/multi-tenant-and-access.md)
