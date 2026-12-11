---
description: 版本化用户隐私配置、规范引用、字段解析、存量扫描与文本封存的 HTTP API 参考。
---

# 隐私配置 API

在当前用户空间内，按 `category + target_key` 管理带版本历史的敏感配置（如 API Key、凭据等）。

- **可用性**：不依赖[用户配置](admin.md)中的自动隐私开关（即使 `privacy.mode` 为 `off` 也可正常管理）。
- **值可见性**：读值接口返回实际明文；`/tree` 与 `/fields` 永不返回值。示例中的 `***` 仅为占位符，不代表接口自动脱敏。
- **版本与并发**：写入与当前版本相同的 `values` 会复用当前版本，不新建快照。激活版本仅修改 OpenViking 存储，不会替外部服务轮换凭据。对同一 `(user, category, target_key)` 的并发修改立即返回 `409 CONFLICT`，不等待锁释放也不自动重试。
- **规范引用与约定**：服务端输出的规范引用始终不含空格：<code v-pre>{{ov_privacy:&lt;owner&gt;:viking://~/privacy/&lt;category&gt;/&lt;target_key&gt;#/values/&lt;field&gt;}}</code>（解析时接受外层双花括号内侧紧邻空格或 Tab 并自动规范化）。所有接口均返回[HTTP API 与 SDK 约定](overview.md)定义的标准响应格式。CLI 用法见 [CLI 命令参考](../cli/ov.md)，概念说明见[安全与隐私](../../concepts/security-and-privacy.md)。

## 目录与元数据查询

### 列出配置分类

`GET /api/v1/privacy-configs` · 权限：已认证用户

列出当前用户已有持久化配置的分类名称（自动登记后包含 `auto`）。

**请求参数**：无。

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": ["credential", "session", "skill"]
}
```

**返回字段**：包含至少一个已存目标的分类名称数组。
**SDK**：仅 HTTP API。

### 查询隐私配置树

`GET /api/v1/privacy-configs/tree` · 权限：已认证用户

树形列出当前用户的活跃目标、活跃版本号与字段元数据，不返回明文值或历史版本。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Query | string | 否 | `null` | 仅返回指定分类的树形元数据 |

**请求示例**

```bash
curl -X GET "http://localhost:1933/api/v1/privacy-configs/tree?category=credential" \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "categories": [
      {
        "category": "credential",
        "targets": [
          {
            "target_key": "github-prod",
            "version": 2,
            "description": "Production GitHub PAT",
            "fields": [
              {
                "field": "api_key",
                "configured": true,
                "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
              }
            ]
          }
        ]
      }
    ]
  }
}
```

**返回字段**：`owner_user_id` 当前用户 ID；`categories[].targets[]` 含 `target_key`、活跃 `version`、可选 `description`（仅提取自 `labels.description`）与 `fields[]`（`field`、`configured`——仅值为 `null` 或 `""` 时为 `false`——与规范引用 `reference`）。非法 `category` 返回 `400 INVALID_ARGUMENT`。
**SDK**：仅 HTTP API。

### 列出分类下目标

`GET /api/v1/privacy-configs/{category}` · 权限：已认证用户

列出指定分类下的所有 `target_key`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 隐私配置分类名 |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": ["github-prod"]
}
```

**返回字段**：`target_key` 字符串数组（分类下无目标时返回空数组）。
**SDK**：仅 HTTP API。

### 列出活跃字段元数据

`GET /api/v1/privacy-configs/{category}/{target_key}/fields` · 权限：已认证用户

按字段名排序列出目标当前生效版本的字段名、`configured` 状态与规范引用，不返回明文值。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 隐私配置分类 |
| `target_key` | Path | string | 是 | - | 隐私配置目标键 |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod/fields \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "version": 2,
    "fields": [
      {
        "field": "api_key",
        "configured": true,
        "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
      }
    ]
  }
}
```

**返回字段**：`owner_user_id`、`category`、`target_key`、当前 `version` 与 `fields[]`（`field`、`configured`、`reference`）。目标不存在返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP API。

## 读取与解析配置值

### 获取当前生效配置

`GET /api/v1/privacy-configs/{category}/{target_key}` · 权限：已认证用户

获取目标的元数据（`meta`）与当前生效版本快照（`current`，含存储的明文值）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 隐私配置分类 |
| `target_key` | Path | string | 是 | - | 隐私配置目标键 |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "meta": {
      "category": "credential",
      "target_key": "github-prod",
      "active_version": 2,
      "latest_version": 2,
      "created_at": "2026-04-21T10:00:00+08:00",
      "updated_at": "2026-04-27T10:00:00+08:00",
      "updated_by": "alice",
      "last_accessed_at": "2026-04-27T10:00:00+08:00",
      "labels": {"env": "prod"}
    },
    "current": {
      "version": 2,
      "category": "credential",
      "target_key": "github-prod",
      "values": {"api_key": "***"},
      "created_at": "2026-04-27T10:00:00+08:00",
      "created_by": "alice",
      "change_reason": "rotate key"
    }
  }
}
```

**返回字段**：`meta`（`active_version`、`latest_version`、时间戳、`updated_by`、`labels`）；`current`（`version`、明文键值表 `values`、`created_at`、`created_by`、`change_reason`）。目标不存在返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP API。

### 获取单字段引用或明文值

`GET /api/v1/privacy-configs/{category}/{target_key}/field?field={field}` · 权限：已认证用户

获取当前生效版本中单个字段的规范引用与配置状态；传入 `reveal=true` 时显式返回该单字段明文值。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 隐私配置分类 |
| `target_key` | Path | string | 是 | - | 隐私配置目标键 |
| `field` | Query | string | 是 | - | 当前 `values` 中的字段名（非空） |
| `reveal` | Query | boolean | 否 | `false` | 设为 `true` 时在响应中附带该字段的 `value` |

**请求示例**

```bash
curl -X GET "http://localhost:1933/api/v1/privacy-configs/credential/github-prod/field?field=api_key&reveal=false" \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "field": "api_key",
    "version": 2,
    "configured": true,
    "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
  }
}
```

**返回字段**：`owner_user_id`、`category`、`target_key`、`field`、`version`、`configured`、`reference`；仅 `reveal=true` 时附带 `value`（绝不返回同目标其他字段）。目标或字段不存在返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP API。

### 按选择器解析单字段值

`POST /api/v1/privacy-configs/resolve` · 权限：已认证用户

通过绑定属主的规范引用或字段级隐私 URI 显式读取单个活跃字段的明文值。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `selector` | Body | string | 是 | - | 规范引用、`viking://~/privacy/...#/values/...` 或 `viking://user/{user_id}/privacy/...#/values/...`（1–2,048 字符） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/resolve \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "selector": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "field": "api_key",
    "version": 2,
    "configured": true,
    "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}",
    "value": "***"
  }
}
```

**返回字段**：与“获取单字段引用或明文值”相同且包含 `value`。显式 owner 与当前身份不一致返回 `403 PERMISSION_DENIED`，格式非法返回 `400 INVALID_ARGUMENT`，目标或字段不存在返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP API。

## 写入与删除配置

### 整包写入配置

`POST /api/v1/privacy-configs/{category}/{target_key}` · 权限：已认证用户

整包替换目标的 `values` 映射并激活新版本。未传入的键在新快照中移除；与当前版本完全一致时复用当前版本。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 目标分类（`auto` 返回 `400 INVALID_ARGUMENT`） |
| `target_key` | Path | string | 是 | - | 目标标识 |
| `values` | Body | object | 是 | - | 新快照的完整键值表 |
| `change_reason` | Body | string | 否 | `""` | 变更说明（最多 1,024 个字符） |
| `labels` | Body | object | 否 | `null` | 元数据标签（`labels.description` 会在 `/tree` 中展示） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "values": {"api_key": "ghp_secret", "base_url": "https://api.github.com"},
    "change_reason": "rotate key",
    "labels": {"env": "prod"}
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "version": 2,
    "category": "credential",
    "target_key": "github-prod",
    "values": {"api_key": "***", "base_url": "https://api.github.com"},
    "created_at": "2026-04-27T10:00:00+08:00",
    "created_by": "alice",
    "change_reason": "rotate key"
  }
}
```

**返回字段**：新/当前版本快照（`version`、`category`、`target_key`、`values`、`created_at`、`created_by`、`change_reason`，`credential` 分类可能附带 `warnings`）。**引用复制写入**：若顶层字符串整串是调用者自己 `credential` 或 `auto` 分类中某字段的规范引用，服务端会复制该字段当前值（来源在 `auto` 时写入成功后删除原条目，来源在 `credential` 时保留），并将响应 `values` 中的每个字段替换为各自的新规范引用，避免回显明文；嵌在长字符串中的引用、跨用户/其他分类或不存在目标的引用返回 `400 INVALID_ARGUMENT`，嵌套在对象或数组中的引用原样保存。并发写入返回 `409 CONFLICT`。
**SDK**：仅 HTTP API。

### 局部合并更新配置

`PATCH /api/v1/privacy-configs/{category}/{target_key}` · 权限：已认证用户

在目标写锁保护下原子合并 `values` 至当前生效配置，保留未提及字段；目标不存在时自动创建版本 `1`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 目标分类（`auto` 返回 `400 INVALID_ARGUMENT`） |
| `target_key` | Path | string | 是 | - | 目标标识 |
| `values` | Body | object | 是 | - | 待合并进当前 `values` 的局部字段 |
| `change_reason` | Body | string | 否 | `""` | 变更说明（最多 1,024 个字符） |
| `labels` | Body | object | 否 | `null` | 元数据标签 |

**请求示例**

```bash
curl -X PATCH http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "values": {"api_key": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}"},
    "change_reason": "promote auto token"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "version": 3,
    "category": "credential",
    "target_key": "github-prod",
    "values": {
      "api_key": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}",
      "base_url": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/base_url}}"
    },
    "created_at": "2026-04-27T10:05:00+08:00",
    "created_by": "alice",
    "change_reason": "promote auto token"
  }
}
```

**返回字段**：新/当前版本快照。与“整包写入配置”遵循相同的引用复制与 `auto` 转正规则（请求含引用时响应 `values` 全部返回规范引用）。写锁冲突返回 `409 CONFLICT`。
**SDK**：仅 HTTP API。

### 删除配置目标

`DELETE /api/v1/privacy-configs/{category}/{target_key}` · 权限：已认证用户

删除目标的当前快照、元数据及全部历史版本。操作幂等：目标不存在时返回 `deleted: false`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 隐私配置分类 |
| `target_key` | Path | string | 是 | - | 隐私配置目标键 |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "category": "credential",
    "target_key": "github-prod",
    "deleted": true
  }
}
```

**返回字段**：`category`、`target_key` 与 `deleted`（已删除为 `true`，原不存在为 `false`）。并发写入冲突返回 `409 CONFLICT`。
**SDK**：仅 HTTP API。

### 删除单个配置字段

`DELETE /api/v1/privacy-configs/{category}/{target_key}/field?field={field}` · 权限：已认证用户

从当前生效配置中删除一个字段。若仍有剩余字段，则发布不含该字段的新活跃快照并保留历史版本；删除最后一个字段时一并删除整个目标及全部历史。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 隐私配置分类 |
| `target_key` | Path | string | 是 | - | 隐私配置目标键 |
| `field` | Query | string | 是 | - | 要从当前 `values` 中移除的字段名 |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/privacy-configs/credential/github-prod/field?field=base_url" \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "field": "base_url",
    "deleted": true,
    "scope": "field",
    "target_deleted": false,
    "active_version": 4
  }
}
```

**返回字段**：`scope`（`"field"`）、`deleted`（`true`）、`target_deleted`（删除末字段并清空整个目标时为 `true`）、`active_version`（新活跃版本号；整个目标被删除时为 `null`）。目标或字段不存在返回 `404 NOT_FOUND`，并发冲突返回 `409 CONFLICT`。
**SDK**：仅 HTTP API。

### 按选择器删除配置

`DELETE /api/v1/privacy-configs/selector` · 权限：已认证用户

通过目标 URI、字段 URI 或规范引用删除整个目标或单个活跃字段。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `selector` | Body | string | 是 | - | 目标 URI（`viking://~/privacy/...`）、字段 URI（`...#/values/{field}`）或规范引用（1–2,048 字符） |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/privacy-configs/selector \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "selector": "viking://~/privacy/credential/github-prod#/values/api_key"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "field": "api_key",
    "deleted": true,
    "scope": "field",
    "target_deleted": true,
    "active_version": null
  }
}
```

**返回字段**：字段选择器返回 `scope: "field"`、`field`、`deleted`、`target_deleted` 与 `active_version`（字段不存在返回 `404 NOT_FOUND`）；目标选择器返回 `owner_user_id`、`category`、`target_key`、`deleted`（不存在时 `false`）与 `scope: "target"`。属主不匹配返回 `403 PERMISSION_DENIED`，格式非法返回 `400 INVALID_ARGUMENT`。
**SDK**：仅 HTTP API。

## 版本管理

### 列出版本历史

`GET /api/v1/privacy-configs/{category}/{target_key}/versions` · 权限：已认证用户

列出目标已保存的全部版本号。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 隐私配置分类 |
| `target_key` | Path | string | 是 | - | 隐私配置目标键 |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod/versions \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": [1, 2, 3]
}
```

**返回字段**：升序排列的整数版本号数组。目标不存在返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP API。

### 获取指定版本快照

`GET /api/v1/privacy-configs/{category}/{target_key}/versions/{version}` · 权限：已认证用户

读取指定历史或当前版本的完整快照（含 `values` 明文值）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 隐私配置分类 |
| `target_key` | Path | string | 是 | - | 隐私配置目标键 |
| `version` | Path | integer | 是 | - | 要读取的版本号 |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod/versions/1 \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "version": 1,
    "category": "credential",
    "target_key": "github-prod",
    "values": {"api_key": "***"},
    "created_at": "2026-04-21T10:00:00+08:00",
    "created_by": "alice",
    "change_reason": "initial setup"
  }
}
```

**返回字段**：版本快照对象（`version`、`category`、`target_key`、`values`、`created_at`、`created_by`、`change_reason`）。目标或版本不存在返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP API。

### 激活指定版本

`POST /api/v1/privacy-configs/{category}/{target_key}/activate` · 权限：已认证用户

将目标的当前生效指针切换到已有历史版本（回滚或前滚），不创建新快照。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `category` | Path | string | 是 | - | 隐私配置分类 |
| `target_key` | Path | string | 是 | - | 隐私配置目标键 |
| `version` | Body | integer | 是 | - | 要激活的已有版本号 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/credential/github-prod/activate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"version": 1}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "version": 1,
    "category": "credential",
    "target_key": "github-prod",
    "values": {"api_key": "***"},
    "created_at": "2026-04-21T10:00:00+08:00",
    "created_by": "alice",
    "change_reason": "initial setup"
  }
}
```

**返回字段**：被激活的版本快照。仅更新 OpenViking 存储，不会轮换外部服务凭据。目标或版本不存在返回 `404 NOT_FOUND`，写锁冲突返回 `409 CONFLICT`。
**SDK**：仅 HTTP API。

## 扫描与封存

### 扫描存量内容

`POST /api/v1/privacy-configs/scan` · 权限：已认证用户

显式扫描单个已持久化文件或目录中是否包含当前用户已登记的敏感值。默认执行 dry-run 且不返回命中明文；传 `fix=true` 时替换命中值并异步刷新语义/向量索引。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | - | 单个已持久化文件或目录 URI（1–2,048 字符，拒绝全域 scope 扫描） |
| `fix` | Body | boolean | 否 | `false` | `false` 为 dry-run；`true` 执行替换并触发异步重建索引 |
| `node_limit` | Body | integer | 否 | `1000` | 最大遍历节点数（`1`–`1000`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/scan \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "uri": "viking://~/resources/project-a",
    "fix": false,
    "node_limit": 1000
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://user/alice/resources/project-a",
    "enumerated_files": 12,
    "scanned_files": 12,
    "scanned_bytes": 48200,
    "matched_files": 1,
    "repaired_files": 0,
    "dry_run": true,
    "truncated": false,
    "fix_truncated": false,
    "stop_reason": null,
    "skipped_files": {},
    "limits": {
      "max_nodes": 1000,
      "max_file_bytes": 1048576,
      "max_total_bytes": 16777216,
      "max_replacements_per_file": 1000,
      "max_reference_details_per_file": 32,
      "max_repaired_files": 100,
      "max_duration_seconds": 60.0,
      "files_per_second": 20.0,
      "max_concurrent_scans_per_process": 1
    },
    "matches": [
      {
        "uri": "viking://user/alice/resources/project-a/deploy.md",
        "occurrences": 1,
        "references": [
          "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
        ],
        "references_truncated": false,
        "ambiguous": [],
        "ambiguous_truncated": false,
        "fixable": true,
        "fixed": false
      }
    ],
    "reindex": []
  }
}
```

**返回字段**：扫描计数、`dry_run`、`truncated`/`fix_truncated`/`stop_reason`、`skipped_files`、生效配额 `limits`、按文件汇总的 `matches` 及异步 `reindex` 任务。**配额与歧义**：每进程同时仅允许 1 个扫描（并发请求返回 `429 RESOURCE_EXHAUSTED`）、20 文件/秒、单文件 `<= 1 MiB`、总输入 `<= 16 MiB`、单文件 1,000 次替换、每文件 32 条引用详情、单次最多修复 100 个文件、60 秒预算。同值映射多个字段时写入 `ambiguous`（默认按固定顺序选取可还原引用；设置 `OPENVIKING_PRIVACY_AMBIGUOUS_STRICT=1` 拒绝歧义匹配）。
**SDK**：仅 HTTP API。

### 封存文本

`POST /api/v1/privacy-configs/seal` · 权限：已认证用户

将调用方文本中已登记的 `credential` 与 `auto` 值（包含各目标的历史版本；`credential` 优先于 `auto`，当前值优先于旧值）替换为规范引用，不受用户 `privacy.mode` 影响。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `texts` | Body | array | 是 | - | 1–1,024 项文本数组，UTF-8 总量 `<= 16 MiB` |
| `texts[].text` | Body | string | 是 | - | 待封存文本 |
| `texts[].enroll` | Body | boolean | 否 | `false` | 为 `true` 时将内置规则或 `custom_rules` 识别出的未登记 token 幂等写入 `auto/<rule>-<suffix>`（字段 `token`，标签 `{"ov.rule": "<rule>"}`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/seal \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "texts": [
      {"text": "Token: ghp_exampletoken123", "enroll": true},
      {"text": "plain output"}
    ]
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "revision": "4f0c...-9a1b...",
    "texts": [
      {
        "text": "Token: {{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}",
        "replaced": [
          {
            "start": 7,
            "end": 27,
            "reference": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}",
            "created": true,
            "temporary": true
          }
        ]
      },
      null
    ]
  }
}
```

**返回字段**：`revision` 为不透明缓存键（仅做相等比较，随 `credential`/`auto`/`never_mask`/`custom_rules` 变更更新）；`texts[i]` 无替换时为 `null`，否则返回 `{text, replaced}`，其中 `start`/`end` 为原文本中不含末端的 Unicode 码点偏移，`temporary` 位于 `auto` 时为 `true`，`created` 为本次调用统计（不可缓存）。匹配长度 `>= 6` 字符的字符串，排除 `never_mask`，跳过已有 <code v-pre>{{ov_privacy:...}}</code> 片段。将 `auto` 条目规范引用通过“整包写入配置”或“局部合并更新配置”写入正式目标即可改名并清理原条目。**错误码**：项数不在 1–1,024 返回 `400 INVALID_ARGUMENT`；总量超 16 MiB、新登记超 1,024 项（一个都不登记）或总替换超 10,000 次返回 `429 RESOURCE_EXHAUSTED`。出错绝不原样返回文本，任何非 `ok` 响应（含 `404`）均应按失败处理。
**SDK**：仅 HTTP API。

## 校验与容量限制

违反限制时返回 `400 INVALID_ARGUMENT`，`details` 标明字段、原因、实际大小与上限，不回显敏感值正文。

| 项目 | 限制 |
|---|---|
| `category` / `target_key` | 非空、`<= 255` ASCII 字符（`[A-Za-z0-9_.-@]`，禁止 `.`/`..`，`@` 最多 1 个）。不合规的 Session ID 回退为 `_` + 24 位十六进制 SHA-256（原 ID 记入 `labels.session_id`） |
| 顶层 `values` 字段数 | `category=session` 最多 1,024 个；其他分类最多 128 个 |
| 字段名 / 单字符串值 | 字段名 `<= 255` UTF-8 字节（禁控制字符）；单字符串 `<= 64 KiB` UTF-8 |
| 序列化 `values` / 嵌套 | 序列化总量 `<= 1 MiB`；JSON 嵌套 `<= 16` 层；单对象或数组 `<= 4,096` 项 |
| `labels` / `change_reason` | `labels`：`<= 64` 项且序列化 `<= 64 KiB`；`change_reason`：`<= 1,024` 字符 |

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [管理 API](admin.md)
- [CLI 命令参考](../cli/ov.md)
- [安全与隐私](../../concepts/security-and-privacy.md)
- [Gateway 概览](../../guides/gateway/overview.md)
