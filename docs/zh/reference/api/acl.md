---
description: 查询、授予、撤销与重置共享资源（viking://resources/）ACL 的 HTTP API 参考。
---

# ACL API

查询和管理 `viking://resources/...` 下共享资源的访问控制列表（ACL）。

- **前置条件**：账号级 `acl.enabled` 默认为 `false`。关闭时共享资源沿用命名空间规则且忽略 ACL；可通过[管理 API](admin.md)的 `PATCH /api/v1/admin/accounts/{account_id}/configuration` 开启。开启后，共享根目录 `viking://resources` 永久授予 `user:* = manage`。
- **权限要求**：所有 `/api/v1/acl` 操作均要求目标 URI 的 `manage` 权限（否则返回 `403 PERMISSION_DENIED`）。账号 `ADMIN` 隐式拥有 `manage`。
- **约定**：所有接口均返回[HTTP API 与 SDK 约定](overview.md)定义的标准响应格式。CLI 命令见 [CLI 命令参考](../cli/ov.md)，继承模型见[多租户与访问控制](../../concepts/multi-tenant-and-access.md)。

## 端点总览

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/v1/acl?uri={uri}` | 查询直接、继承与生效的 ACL 条目（`uri` 必填） |
| `PUT` | `/api/v1/acl` | 替换直接授权条目和/或设置 `acl_mode` |
| `POST` | `/api/v1/acl/grant` | 授予或更新单个 principal 的直接权限 |
| `POST` | `/api/v1/acl/revoke` | 移除单个 principal 的直接授权 |
| `DELETE` | `/api/v1/acl?uri={uri}` | 清空直接授权并恢复 `inherit` 模式（`uri` 必填） |

## 请求与权限模型

| 字段 | 适用端点 | 类型 | 规则 |
|------|----------|------|------|
| `uri` | 全部 | string（必填） | 共享资源 URI（`viking://resources/...`）；`GET`/`DELETE` 为查询参数，`PUT`/`POST` 为 JSON 字段 |
| `acl_mode` | `PUT /api/v1/acl` | `"inherit"` \| `"restricted"` | `inherit` 合并直接与继承权限；`restricted` 仅使用直接权限。省略保留当前模式 |
| `entries` | `PUT /api/v1/acl` | `{principal, level}` 数组 | 完整替换直接授权；省略保留现状；`[]` 清空。`acl_mode` 与 `entries` 至少提供一项 |
| `principal` | `POST /api/v1/acl/grant`、`POST /api/v1/acl/revoke` | string（必填） | `user:{id}`、`group:{id}` 或 `user:*`（限定于资源所属账号） |
| `level` | `POST /api/v1/acl/grant`、`entries[].level` | `"read"` \| `"write"` \| `"manage"` | 权限等级；同一 principal 重复时保留最高等级 |

- **Principal 作用域**：ACL 不跨账号共享资源。在 `api_key` 模式下，显式指定的 `user:{id}` 与 `group:{id}` 必须已在该账号注册，未知或跨账号 principal 返回 `400 INVALID_ARGUMENT`。已删除 principal 的旧授权可通过替换或清空直接条目移除。
- **只读字段与生效方式**：`inherited_entries` 与 `effective_entries` 由服务端计算且只读。独立 ACL 修改要求目标已存在 context 记录，并遵循异步索引生效语义。

## 调用示例

**HTTP API**

```bash
curl -X PUT http://localhost:1933/api/v1/acl \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"uri": "viking://resources/project-a", "acl_mode": "restricted", "entries": [{"principal": "user:bob", "level": "read"}]}'

curl -X POST http://localhost:1933/api/v1/acl/grant \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"uri": "viking://resources/project-a", "principal": "group:engineering", "level": "write"}'

curl -X POST http://localhost:1933/api/v1/acl/revoke \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"uri": "viking://resources/project-a", "principal": "user:bob"}'

curl -X GET "http://localhost:1933/api/v1/acl?uri=viking://resources/project-a" \
  -H "X-API-Key: <api-key>"

curl -X DELETE "http://localhost:1933/api/v1/acl?uri=viking://resources/project-a" \
  -H "X-API-Key: <api-key>"
```

**Python SDK**

```python
report = client.acl_get("viking://resources/project-a")
client.acl_set("viking://resources/project-a", [{"principal": "user:bob", "level": "read"}], acl_mode="restricted")
client.acl_grant("viking://resources/project-a", "group:engineering", "write")
client.acl_revoke("viking://resources/project-a", "user:bob")
client.acl_delete("viking://resources/project-a")
```

**TypeScript SDK**

```typescript
await client.aclGet("viking://resources/project-a");
await client.aclSet("viking://resources/project-a", { acl_mode: "restricted", entries: [{ principal: "user:bob", level: "read" }] });
await client.aclGrant("viking://resources/project-a", "group:engineering", "write");
await client.aclRevoke("viking://resources/project-a", "user:bob");
await client.aclDelete("viking://resources/project-a");
```

**Go SDK**

```go
report, err := client.ACL(ctx, "viking://resources/project-a")
_, err = client.SetACL(ctx, "viking://resources/project-a", entries)
_, err = client.SetACLMode(ctx, "viking://resources/project-a", "restricted")
_, err = client.GrantACL(ctx, "viking://resources/project-a", "group:engineering", "write")
_, err = client.RevokeACL(ctx, "viking://resources/project-a", "user:bob")
_, err = client.DeleteACL(ctx, "viking://resources/project-a")
```

**响应示例**（`GET` 及所有变更端点均在 `result` 中直接返回 ACL report）：

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [{"principal": "user:bob", "level": "read"}],
    "inherited_entries": [{"principal": "user:*", "level": "manage"}],
    "effective_entries": [{"principal": "user:bob", "level": "read"}]
  }
}
```

## 创建与写入时设置 ACL

`POST /api/v1/resources`、`POST /api/v1/fs/mkdir` 与 `POST /api/v1/content/write` 支持在顶层传入可选 `acl` 对象（与 `tags`、`tag_mode` 并列）：

```json
{
  "acl": {
    "acl_mode": "restricted",
    "entries": [{"principal": "user:bob", "level": "read"}]
  }
}
```

- **权限校验**：省略 `acl` 时，新节点直接授权为空并继承父目录，已有节点保留原权限。显式传入 `acl` 要求新节点从父目录继承 `manage` 或已有节点自身拥有 `manage`，并在内容修改前校验；仅有 `write` 不能改权，创建者无额外权限。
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
