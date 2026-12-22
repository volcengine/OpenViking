---
description: 创建、列出、获取和删除个人视图的 HTTP API 参考。
---

# 视图 API

管理当前用户的视图。每个视图由名称、可选的说明和挂载列表组成。

- **存储后端**：账号存储须使用 SQLite。使用其他后端时，管理或选择视图返回 `400 INVALID_ARGUMENT`。
- **可用性**：用户只能管理和使用自己创建的视图。
- **选择视图**：在读写、检索等请求中传入 `X-OpenViking-View: experiment`。名称非法、视图不存在或请求头重复时返回 `400 INVALID_ARGUMENT`。管理视图无需携带此请求头。
- **约定**：所有接口均返回[HTTP API 与 SDK 约定](overview.md)定义的标准响应格式。挂载规则、示例和操作范围见[视图](../../features/views.md)，命令行用法见 [CLI 命令参考](../cli/ov.md#ov-view)。

## 视图管理

### 创建视图

`POST /api/v1/views` · 权限：已认证用户

创建视图或覆盖同名视图。服务端先校验所有挂载，校验通过后一次性替换整份定义。创建失败时保留原有定义。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `view` | Body | object | 是 | - | 视图定义，字段名区分大小写 |
| `view.Name` | Body | string | 是 | - | 视图名称，匹配 `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$` |
| `view.Description` | Body | string | 否 | `null` | 视图说明，可以显式传入 `null` |
| `view.Mounts` | Body | array | 是 | - | 挂载列表，`[]` 表示空视图 |
| `view.Mounts[].From` | Body | string | 是 | - | 源目录 URI |
| `view.Mounts[].To` | Body | string | 否 | 同 `From` | 视图中的目录 URI |
| `view.Mounts[].Account` | Body | string | 否 | 当前账号 | 源目录所在的账号 |
| `view.Mounts[].Access` | Body | string | 否 | `"inherit"`，他人或其他账号的来源为 `"ro"` | 读写上限。`"inherit"` 沿用源目录权限，`"ro"` 只读，`"rw"` 要求创建时有写权限 |
| `source_keys` | Body | array | 否 | `[]` | API Key 列表，每个来源用户提供一个。响应中不返回密钥 |

下例假设 `effect_team` 中已有 `viking://resources/exp-docs` 目录。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/views \
  -H "X-API-Key: <api-key>" \
  -H "Content-Type: application/json" \
  -d '{
    "view": {
      "Name": "experiment",
      "Mounts": [{"From": "viking://resources/exp-docs"}]
    }
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "Name": "experiment",
    "Description": null,
    "Mounts": [
      {
        "From": "viking://resources/exp-docs",
        "To": "viking://resources/exp-docs",
        "Account": "effect_team",
        "Access": "inherit"
      }
    ]
  }
}
```

**返回字段**：`result` 为补全默认值后的视图定义。

| 错误码 | 说明 |
|---|---|
| `400 INVALID_ARGUMENT` | 名称、字段或挂载规则不合法，他人或其他账号的来源显式使用 `"inherit"`，或跨账号的 Embedding 模型不兼容 |
| `400 INVALID_URI` | `From` 或 `To` 的 URI 格式错误 |
| `403 PERMISSION_DENIED` | 来源用户的 API Key 缺失或无效、跨账号挂载范围不符，或请求的写权限不可用 |

**SDK**：Python `client.create_view(view, source_keys=[...])`。

### 列出视图

`GET /api/v1/views` · 权限：已认证用户

按名称排序，列出当前用户创建的全部视图。

**请求参数**：无。

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/views \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": ["experiment"]
}
```

**返回字段**：`result` 为视图名称数组。没有视图时返回 `[]`。
**SDK**：Python `client.list_views()`。

### 获取视图

`GET /api/v1/views/{name}` · 权限：已认证用户

按名称获取当前用户的视图定义。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | string | 是 | - | 视图名称 |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/views/experiment \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "Name": "experiment",
    "Description": null,
    "Mounts": [
      {
        "From": "viking://resources/exp-docs",
        "To": "viking://resources/exp-docs",
        "Account": "effect_team",
        "Access": "inherit"
      }
    ]
  }
}
```

**返回字段**：`result` 与创建视图时返回的定义相同。名称非法返回 `400 INVALID_ARGUMENT`，视图不存在返回 `404 NOT_FOUND`。
**SDK**：Python `client.get_view(name)`。

### 删除视图

`DELETE /api/v1/views/{name}` · 权限：已认证用户

删除当前用户的视图定义，保留源目录和文件。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | string | 是 | - | 视图名称 |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/views/experiment \
  -H "X-API-Key: <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": "experiment"
}
```

**返回字段**：`result` 为已删除的视图名称。名称非法返回 `400 INVALID_ARGUMENT`，视图不存在返回 `404 NOT_FOUND`。
**SDK**：Python `client.delete_view(name)`。

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [视图](../../features/views.md)
- [CLI 命令参考](../cli/ov.md#ov-view)
