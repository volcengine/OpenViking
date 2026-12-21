---
description: 创建、列出、查看和删除个人视图的 HTTP API 参考，以及在业务请求中选择视图的请求头约定。
---

# 视图 API

管理当前用户的视图定义，并在业务请求中选择视图。视图概念、挂载规则和各类操作在视图下的可用范围见[视图](../../features/views.md)。

- **前置条件**：服务端账号存储须为 SQLite。其他后端调用本组接口或携带视图请求头时返回 `400 INVALID_ARGUMENT`。
- **权限与作用域**：任意已认证用户，只能管理自己的视图。管理接口无需携带 `X-OpenViking-View`。
- **约定**：所有接口返回[HTTP API 与 SDK 约定](overview.md)定义的标准响应格式。定义字段使用首字母大写的名称（`Name`、`Mounts`、`From` 等），与 YAML 定义文件一致。

## 选择视图

业务请求通过请求头选择视图：

| 请求头 | 说明 |
|---|---|
| `X-OpenViking-View` | 视图名称。每个请求最多一个；缺省时按原生规则执行 |

- 视图不存在或重复传入请求头时返回 `400 INVALID_ARGUMENT`。
- `/api/v1/admin`、整账号备份与恢复等接口在选中任何视图时返回 `403 PERMISSION_DENIED`；Compile、Watch、Snapshot 与 Skill 专用接口要求视图按原路径挂载本人四个根目录。完整规则见[视图 · 操作范围](../../features/views.md#操作范围)。

## 视图管理

### 创建视图

`POST /api/v1/views` · 权限：已认证用户

创建视图，或原子替换同名视图的整份定义。服务端在保存前核对来源目录、来源授权和写权限；订阅他人目录时，在 `source_keys` 中传入来源用户的 API Key。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `view` | Body | object | 是 | - | 视图定义 |
| `view.Name` | Body | string | 是 | - | 视图名称，匹配 `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$` |
| `view.Description` | Body | string | 否 | `null` | 说明文字 |
| `view.Mounts` | Body | array | 是 | - | 挂载列表；可为 `[]` |
| `view.Mounts[].From` | Body | string | 是 | - | 来源目录 URI |
| `view.Mounts[].To` | Body | string | 否 | 同 `From` | 视图中的路径 |
| `view.Mounts[].Account` | Body | string | 否 | 当前账号 | 来源账号；跨账号时来源须位于 `viking://resources` |
| `view.Mounts[].Access` | Body | string | 否 | `"inherit"` | `"inherit"`、`"ro"` 或 `"rw"`；`"rw"` 要求创建时具备写权限，外部来源不可用 |
| `source_keys` | Body | array | 否 | `[]` | 来源用户的 API Key，每个来源用户一个；不会出现在响应中 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/views \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <api-key>" \
  -d '{
    "view": {
      "Name": "desk",
      "Description": "研究资料",
      "Mounts": [
        {"From": "viking://user"},
        {"From": "viking://resources/research", "To": "viking://docs", "Access": "ro"}
      ]
    },
    "source_keys": []
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "Name": "desk",
    "Description": "研究资料",
    "Mounts": [
      {"From": "viking://user", "To": "viking://user", "Account": "acme", "Access": "inherit"},
      {"From": "viking://resources/research", "To": "viking://docs", "Account": "acme", "Access": "ro"}
    ]
  }
}
```

**返回字段**：补全默认值后的定义，未提供的 `Description` 为 `null`。常见错误：

| 错误码 | 原因 |
|---|---|
| `400 INVALID_ARGUMENT` | 名称非法、字段重复、挂载项字段为 `null`、挂载 `viking://`、`To` 重名或互相包含、来源不是目录、跨账号 Embedding 模型不兼容、账号存储不是 SQLite |
| `400 INVALID_URI` | `From` 或 `To` 不是合法的 Viking URI |
| `403 PERMISSION_DENIED` | 缺少或无效的来源授权、跨账号来源不在 `viking://resources`、外部来源使用 `"rw"`、对来源没有写权限 |

**SDK**：Python `create_view(view, source_keys=[...])`（TypeScript、Go SDK 暂未提供）

### 列出视图

`GET /api/v1/views` · 权限：已认证用户

按名称升序列出当前用户的视图名称。

**请求参数**：无。

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/views \
  -H "Authorization: Bearer <api-key>"
```

**返回示例**

```json
{"status": "ok", "result": ["desk", "project-a"]}
```

**返回字段**：视图名称数组；没有视图时为 `[]`。
**SDK**：Python `list_views()`

### 查看视图

`GET /api/v1/views/{name}` · 权限：已认证用户

读取当前用户一个视图的完整定义。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | string | 是 | - | 视图名称 |

**请求示例**

```bash
curl -X GET http://localhost:1933/api/v1/views/desk \
  -H "Authorization: Bearer <api-key>"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "Name": "desk",
    "Description": "研究资料",
    "Mounts": [
      {"From": "viking://user", "To": "viking://user", "Account": "acme", "Access": "inherit"}
    ]
  }
}
```

**返回字段**：与创建接口返回的定义相同。名称非法返回 `400 INVALID_ARGUMENT`，视图不存在返回 `404 NOT_FOUND`。
**SDK**：Python `get_view(name)`

### 删除视图

`DELETE /api/v1/views/{name}` · 权限：已认证用户

删除当前用户的一个视图定义，来源目录和数据保持不变。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `name` | Path | string | 是 | - | 视图名称 |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/views/desk \
  -H "Authorization: Bearer <api-key>"
```

**返回示例**

```json
{"status": "ok", "result": "desk"}
```

**返回字段**：已删除的视图名称。名称非法返回 `400 INVALID_ARGUMENT`，视图不存在返回 `404 NOT_FOUND`。
**SDK**：Python `delete_view(name)`

## 相关文档

- [视图](../../features/views.md)
- [HTTP API 与 SDK 约定](overview.md)
- [客户端配置](../config/client.md)
- [CLI 命令参考](../cli/ov.md)
