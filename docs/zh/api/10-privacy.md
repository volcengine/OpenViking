# 隐私配置

隐私配置在已认证用户的命名空间（`viking://~/privacy/{category}/{target_key}`）内按 `category + target_key` 管理带版本的敏感值（如 `api_key`、`token`）。提交与当前版本相同的值会复用现版本号；激活历史版本只修改 OpenViking 中保存的值，不会在外部提供方轮换、撤销或恢复凭据。即使在[用户 settings](08-admin.md#user-settings) 中关闭了自动处理开关，仍可正常管理配置值和版本。读取值的接口会返回明文（下文 `***` 仅为占位符）；树总览与字段元数据接口不返回明文。修改同一 `category + target_key` 需要目标写锁，冲突时立即返回 HTTP `409`（`CONFLICT`），不等待或重试。鉴权与错误结构见 [API 概览](01-overview.md)。

## 端点总览

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| `GET` | `/api/v1/privacy-configs` | `USER / ADMIN` | 列出已有隐私配置的分类 |
| `GET` | `/api/v1/privacy-configs/tree` | `USER / ADMIN` | 树形列出当前目标和字段元数据，不返回值 |
| `GET` | `/api/v1/privacy-configs/{category}` | `USER / ADMIN` | 列出分类下的 `target_key` |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}` | `USER / ADMIN` | 获取当前生效配置（`meta` + `current`） |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/fields` | `USER / ADMIN` | 列出不含明文的安全字段元数据 |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | `USER / ADMIN` | 获取单字段引用；显式指定时返回值 |
| `POST` | `/api/v1/privacy-configs/resolve` | `USER / ADMIN` | 按引用或字段 URI 显式读取值 |
| `POST` | `/api/v1/privacy-configs/{category}/{target_key}` | `USER / ADMIN` | 写入完整键值并激活新版本 |
| `PATCH` | `/api/v1/privacy-configs/{category}/{target_key}` | `USER / ADMIN` | 原子合并字段；目标不存在时创建 |
| `DELETE` | `/api/v1/privacy-configs/{category}/{target_key}` | `USER / ADMIN` | 删除目标及全部版本历史 |
| `DELETE` | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | `USER / ADMIN` | 删除当前生效配置中的单个字段 |
| `DELETE` | `/api/v1/privacy-configs/selector` | `USER / ADMIN` | 按目标 URI、字段 URI 或引用删除 |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/versions` | `USER / ADMIN` | 列出全部版本号 |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | `USER / ADMIN` | 获取指定历史版本快照 |
| `POST` | `/api/v1/privacy-configs/{category}/{target_key}/activate` | `USER / ADMIN` | 切换当前生效版本 |
| `POST` | `/api/v1/privacy-configs/scan` | `USER / ADMIN` | 扫描或修复已存储正文中的登记值 |
| `POST` | `/api/v1/privacy-configs/seal` | `USER / ADMIN` | 替换文本中已登记的密钥；可选登记新密钥 |

## 公共路径参数与容量限制

下文各接口共用的路径参数：`category`（Path，string，必填，如 `skill`、`session`、`credential`、`auto`）、`target_key`（Path，string，必填）、`version`（Path，int，必填）。当前生效配置返回 `meta`（`category`、`target_key`、`active_version`、`latest_version`、`created_at`、`updated_at`、`updated_by`、`last_accessed_at`、`labels`）与 `current`（`version`、`category`、`target_key`、`values`、`created_at`、`created_by`、`change_reason`）。违反以下限制返回 `400 INVALID_ARGUMENT`，`details` 含字段、原因、实际大小与上限，不回显明文：

| 项目 | 限制 |
|------|------|
| `category` / `target_key` | 1–255 ASCII 字符（`[A-Za-z0-9_.-@]`，禁止 `.`/`..`，`@` 最多一个）。Session 目标合规时沿用 Session ID，否则取 `_` + SHA-256 前 24 位十六进制（原始 ID 记入 `labels.session_id`） |
| `values` 字段 / 键名 / 字符串 | 顶层字段数：`session` 最多 `1024` 个、其他最多 `128` 个；字段名 1–255 UTF-8 字节无控制字符；单字符串最大 `64 KiB` UTF-8 |
| 序列化体积 / 嵌套 / 元数据 | `values` 序列化最大 `1 MiB`、嵌套最多 `16` 层、单对象/数组最多 `4096` 项；`labels` 最多 `64` 项 / `64 KiB`；`change_reason` 最多 `1024` 字符 |

## 查询与读取

### 列出隐私配置分类

`GET /api/v1/privacy-configs` · 权限：`USER / ADMIN`

列出当前用户下已有隐私配置的分类（有过自动登记后包含 `auto`；未提取到原值的 Session 不会创建配置）。

**请求示例**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": ["session", "skill"]}
```
**返回字段**：分类名称数组。**SDK**：HTTP / CLI（`ov privacy categories`；无 Python、TypeScript 或 Go 封装）

### 树形列出隐私配置

`GET /api/v1/privacy-configs/tree` · 权限：`USER / ADMIN`

单次请求列出当前用户的分类、目标（含已设置的 `labels.description`，省略其他标签）、生效版本号与字段元数据，不返回历史版本或明文；跳过无 current 快照的目标。HTTP 与 `ov privacy tree` 列出全部分类；MCP 工具 `privacy_tree` 仅在 `category="auto"` 时列出 `auto`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `category` | Query | string | 否 | `null` | 限制为单个分类（过滤分类不存在时返回 `targets: []`） |

**请求示例**
```bash
curl -X GET "http://localhost:1933/api/v1/privacy-configs/tree?category=credential" -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "categories": [{"category": "credential", "targets": [{"target_key": "github", "version": 3, "fields": [{"field": "pat", "configured": true, "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}"}]}]}]}}
```
**返回字段**：`owner_user_id`、`categories[].targets[]`（`target_key`、`version`、可选 `description`、`fields[]`）。仅值为 `null` 或 `""` 时 `configured` 为 `false`（`false` 和 `0` 均为 `true`）。常见错误：`400 INVALID_ARGUMENT`。**SDK**：HTTP / CLI（`ov privacy tree [--references]`） / MCP（`privacy_tree`）

### 列出分类下目标

`GET /api/v1/privacy-configs/{category}` · 权限：`USER / ADMIN`

列出指定 `category` 下的全部 `target_key`。

**请求示例**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/skill -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": ["byted-viking-search-knowledgebase"]}
```
**返回字段**：`target_key` 字符串数组。**SDK**：HTTP / CLI（`ov privacy list <category>`）

### 获取当前生效配置

`GET /api/v1/privacy-configs/{category}/{target_key}` · 权限：`USER / ADMIN`

获取目标的 `meta` 与当前生效快照 `current`（包含存储值）。

**请求示例**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": {"meta": {"category": "skill", "target_key": "byted-viking-search-knowledgebase", "active_version": 3, "latest_version": 5}, "current": {"version": 3, "category": "skill", "target_key": "byted-viking-search-knowledgebase", "values": {"api_key": "***", "base_url": "https://example.com"}}}}
```
**返回字段**：`meta` 与 `current`。常见错误：`404 NOT_FOUND`。**SDK**：HTTP / CLI（`ov privacy get <category> <target_key>`）

### 列出当前字段元数据

`GET /api/v1/privacy-configs/{category}/{target_key}/fields` · 权限：`USER / ADMIN`

列出当前生效字段名、配置状态与绑定所有者的引用，不返回明文（供 CLI 单字段自动推断使用）。

**请求示例**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod/fields -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "version": 1, "fields": [{"field": "pat", "configured": true, "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/pat}}"}]}}
```
**返回字段**：`owner_user_id`、`category`、`target_key`、`version`、`fields[]`。常见错误：`404 NOT_FOUND`。**SDK**：HTTP / CLI

### 获取或揭示单个字段

`GET /api/v1/privacy-configs/{category}/{target_key}/field?field={field}` · 权限：`USER / ADMIN`

返回当前生效版本中单个字段的元数据与引用；传入 `reveal=true` 时才附带该字段的明文 `value`（绝不返回同目标其他字段）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `field` | Query | string | 是 | — | 当前 `values` 中的字段名（`min_length=1`） |
| `reveal` | Query | bool | 否 | `false` | 设为 `true` 时在响应中返回明文 `value` |

**请求示例**
```bash
curl --get http://localhost:1933/api/v1/privacy-configs/credential/github-prod/field -H "X-API-Key: your-key" --data-urlencode "field=api_key" --data-urlencode "reveal=false"
```
**返回示例**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "field": "api_key", "version": 1, "configured": true, "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"}}
```
**返回字段**：字段元数据及 `reveal=true` 时的 `value`。常见错误：`404 NOT_FOUND`。**SDK**：HTTP / CLI（`ov privacy reference` / `ov privacy resolve`）

### 按引用或 URI 解析字段

`POST /api/v1/privacy-configs/resolve` · 权限：`USER / ADMIN`

通过绑定所有者的引用（<code v-pre>{{ov_privacy:alice:viking://~/privacy/...#/values/...}}</code>）或字段 URI（个人目录别名（~）`viking://~/privacy/...#/values/...` 或显式 `viking://user/{user_id}/privacy/...#/values/...`）显式读取单字段明文。生成的规范引用不含空格；解析器兼容外层双花括号内侧的空格或 Tab（如 <code v-pre>{{ ov_privacy:alice:... }}</code>）并规范化，但禁止 owner、URI 和路径内部出现空白。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `selector` | Body | string | 是 | — | 绑定所有者的引用或字段 URI（`1`–`2048` 字符） |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/resolve -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"selector": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"}'
```
**返回示例**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "field": "api_key", "version": 1, "configured": true, "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}", "value": "***"}}
```
**返回字段**：与揭示单字段响应一致。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`（显式 owner 与当前身份不一致）、`404 NOT_FOUND`。**SDK**：HTTP / CLI（`ov privacy resolve <selector>`）

## 写入与删除

<a id="upsert-privacy-config"></a>

### 写入或覆盖隐私配置

`POST /api/v1/privacy-configs/{category}/{target_key}` · 权限：`USER / ADMIN`

完整替换目标的 `values`（省略的 key 不会出现在新快照；值与当前版本一致时不新建版本）并激活；禁止写入 `category=auto`（`INVALID_ARGUMENT`）。顶层字符串值整串恰好是指向调用者自己 `credential` 或 `auto` 字段的引用时，服务端写入被引用字段的当前值（来源在 `auto` 中时成功后删除且删除失败不影响本次写入，来源在 `credential` 中时保留），并在响应中把所有 `values` 换回规范引用避免回显明文；其他包含引用的顶层字符串（跨分类/跨用户、目标不存在或嵌在更长字符串中）以 `INVALID_ARGUMENT` 拒绝，嵌套对象或数组中的引用不检查并原样保存。可在 `labels.description` 保存简短说明（由 `list_privacy_tree()` 返回；MCP `privacy_upsert` 支持最多 500 字符的 `description` 并保留其他标签）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `values` | Body | object | 是 | — | 新快照的完整键值对 |
| `change_reason` | Body | string | 否 | `""` | 变更审计原因（最多 `1024` 字符） |
| `labels` | Body | object | 否 | `null` | 元信息标签（如 `{"env": "prod", "description": "..."}`） |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"values": {"api_key": "secret-2", "base_url": "https://example.com"}, "change_reason": "rotate key", "labels": {"env": "prod"}}'
```
**返回示例**
```json
{"status": "ok", "result": {"version": 4, "category": "skill", "target_key": "byted-viking-search-knowledgebase", "values": {"api_key": "secret-2", "base_url": "https://example.com"}, "change_reason": "rotate key"}}
```
**返回字段**：已保存快照（`version`、`category`、`target_key`、`values`、`change_reason`、可选 `warnings`）。常见错误：`400 INVALID_ARGUMENT`、`409 CONFLICT`（目标写锁被占用）。**SDK**：HTTP / CLI（`ov privacy upsert --values-json|--values-file`） / MCP（`privacy_upsert`）

### 局部合并隐私配置

`PATCH /api/v1/privacy-configs/{category}/{target_key}` · 权限：`USER / ADMIN`

在服务端目标写锁内将 `values` 原子合并到当前配置（目标不存在时创建版本 `1`，存在时保留未涉及字段）。整串引用复制、不回显明文与禁止 `category=auto` 规则与[写入或覆盖隐私配置](#upsert-privacy-config)一致。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `values` | Body | object | 是 | — | 要合并进当前快照的字段 |
| `change_reason` | Body | string | 否 | `""` | 变更审计原因 |
| `labels` | Body | object | 否 | `null` | 可选元信息标签 |

**请求示例**
```bash
curl -X PATCH http://localhost:1933/api/v1/privacy-configs/credential/github -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"values": {"pat": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}"}, "change_reason": "name enrolled token"}'
```
**返回示例**
```json
{"status": "ok", "result": {"version": 1, "category": "credential", "target_key": "github", "values": {"pat": "{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}"}, "change_reason": "name enrolled token"}}
```
**返回字段**：已保存快照（请求含引用时 `values` 均显示为规范引用）。常见错误：`400 INVALID_ARGUMENT`、`409 CONFLICT`。**SDK**：HTTP / CLI（`ov privacy upsert ... --field-<name>`）

### 删除隐私配置目标

`DELETE /api/v1/privacy-configs/{category}/{target_key}` · 权限：`USER / ADMIN`

删除目标的当前值、元信息与完整版本历史；幂等（目标不存在时返回 `deleted: false`）。

**请求示例**
```bash
curl -X DELETE http://localhost:1933/api/v1/privacy-configs/credential/github-prod -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": {"category": "credential", "target_key": "github-prod", "deleted": true}}
```
**返回字段**：`category`、`target_key`、`deleted`。常见错误：`409 CONFLICT`。**SDK**：HTTP / CLI（`ov privacy delete <category> <target_key> --yes`）

### 删除当前字段

`DELETE /api/v1/privacy-configs/{category}/{target_key}/field?field={field}` · 权限：`USER / ADMIN`

从当前生效配置中移除单个字段（仍有剩余字段时发布新版本并保留历史快照；移除最后一个字段时直接删除整个目标及历史并返回 `target_deleted: true`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `field` | Query | string | 是 | — | 要移除的字段名（`min_length=1`） |

**请求示例**
```bash
curl -X DELETE "http://localhost:1933/api/v1/privacy-configs/credential/github-prod/field?field=api_key" -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "field": "api_key", "deleted": true, "scope": "field", "target_deleted": false, "active_version": 2}}
```
**返回字段**：`deleted`、`scope`（`"field"`）、`target_deleted`、`active_version`。常见错误：`400 INVALID_ARGUMENT`、`404 NOT_FOUND`、`409 CONFLICT`。**SDK**：HTTP / CLI（`ov privacy delete <category> <target_key> <field> --yes`）

### 按选择器删除

`DELETE /api/v1/privacy-configs/selector` · 权限：`USER / ADMIN`

按目标 URI、字段 URI 或绑定所有者的引用删除整个目标或单个字段。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `selector` | Body | string | 是 | — | 目标 URI、字段 URI 或绑定所有者的引用（`1`–`2048` 字符） |

**请求示例**
```bash
curl -X DELETE http://localhost:1933/api/v1/privacy-configs/selector -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"selector": "viking://~/privacy/credential/github-prod#/values/api_key"}'
```
**返回示例**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "field": "api_key", "deleted": true, "scope": "field", "target_deleted": false, "active_version": 2}}
```
**返回字段**：`scope`（`"field"` 或 `"target"`）、`deleted`；字段删除时附带 `target_deleted` 与 `active_version`。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。**SDK**：HTTP / CLI（`ov privacy delete <selector> --yes`）

## 版本管理

### 列出版本号

`GET /api/v1/privacy-configs/{category}/{target_key}/versions` · 权限：`USER / ADMIN`

列出目标的全部历史版本号。

**请求示例**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase/versions -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": [1, 2, 3, 4]}
```
**返回字段**：递增版本号数组。常见错误：`404 NOT_FOUND`。**SDK**：HTTP / CLI（`ov privacy versions`）

### 获取指定版本快照

`GET /api/v1/privacy-configs/{category}/{target_key}/versions/{version}` · 权限：`USER / ADMIN`

获取单个历史版本的完整快照（包含存储值）。

**请求示例**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase/versions/2 -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": {"version": 2, "category": "skill", "target_key": "byted-viking-search-knowledgebase", "values": {"api_key": "secret-1", "base_url": "https://example.com"}}}
```
**返回字段**：版本快照（`version`、`category`、`target_key`、`values`）。常见错误：`404 NOT_FOUND`。**SDK**：HTTP / CLI（`ov privacy version`）

### 激活指定版本

`POST /api/v1/privacy-configs/{category}/{target_key}/activate` · 权限：`USER / ADMIN`

切换目标的当前生效版本（不会替外部提供方轮换或撤销凭据）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `version` | Body | int | 是 | — | 要激活的版本号 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase/activate -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"version": 2}'
```
**返回示例**
```json
{"status": "ok", "result": {"version": 2, "category": "skill", "target_key": "byted-viking-search-knowledgebase", "values": {"api_key": "secret-1", "base_url": "https://example.com"}}}
```
**返回字段**：新激活的版本快照。常见错误：`404 NOT_FOUND`、`409 CONFLICT`。**SDK**：HTTP / CLI（`ov privacy activate`）

## 内容扫描与密钥封存

### 扫描已存储内容

`POST /api/v1/privacy-configs/scan` · 权限：`USER / ADMIN`

显式扫描一个已持久化的文件或目录 URI（不支持按 scope 全域扫描）。默认 dry-run 且不回显命中明文；`fix=true` 替换命中值并异步触发语义与向量刷新而不等待。服务端限制每进程同时 1 个扫描（并发返回 `RESOURCE_EXHAUSTED`）、20 文件/秒、单文件 1 MiB、总输入 16 MiB、单文件 1000 处替换、每命中文件 32 条引用详情、单次最多修复 100 文件及 60 秒协作预算。同一值对应多个字段时报告 `ambiguous`（默认按固定顺序选可还原引用；设置 `OPENVIKING_PRIVACY_AMBIGUOUS_STRICT=1` 拒绝）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `uri` | Body | string | 是 | — | 目标文件或目录 URI（`1`–`2048` 字符） |
| `fix` | Body | bool | 否 | `false` | 替换命中值并异步刷新 |
| `node_limit` | Body | int | 否 | `1000` | 最大扫描节点数（`1`–`1000`） |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/scan -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"uri": "viking://~/resources/project-a", "fix": false, "node_limit": 1000}'
```
**返回示例**
```json
{"status": "ok", "result": {"matches": [], "matched_files": 0, "skipped_files": 0, "truncated": false, "stop_reason": null}}
```
**返回字段**：`matches`、`matched_files`、跳过文件计数、截断状态、停止原因及实际生效限制。常见错误：`400 INVALID_ARGUMENT`、`429 RESOURCE_EXHAUSTED`。**SDK**：HTTP / CLI（`ov privacy scan --uri ... [--fix] [--node-limit N]`）

<a id="seal-privacy-texts"></a>

### 封存文本

`POST /api/v1/privacy-configs/seal` · 权限：`USER / ADMIN`

将提交文本中已登记的 `credential` 与 `auto` 值（含历史版本，确保轮换后的旧 token 仍被替换；优先级 `credential` > `auto`、当前值 > 历史值）替换为规范引用，不受用户隐私 `mode` 影响（`mode=off` 仍生效）；详见[封存密钥](../gateway/14-seal-secrets.md)。仅匹配 `>= 6` 字符的字符串、排除 `never_mask`、跳过已有 <code v-pre>{{ov_privacy:...}}</code> 片段并沿用落盘歧义规则（删除目标后其历史不再被封存）。`enroll: true` 时，内置规则与 `custom_rules` 识别的新 token 会幂等写入 `auto`（命名 `<rule>-<随机后缀>`，字段 `token`，label `{"ov.rule": "<rule>"}`，引用 <code v-pre>{{ov_privacy:&lt;owner&gt;:viking://~/privacy/auto/&lt;target&gt;#/values/token}}</code>），可通过[写入或覆盖隐私配置](#upsert-privacy-config)正式命名。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `texts` | Body | array | 是 | — | `1`–`1024` 项（`{text, enroll=false}`），UTF-8 总大小 `<= 16 MiB`；`enroll: true` 单次最多登记 `1024` 个新 token |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/seal -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"texts": [{"text": "这是新的 GitHub token ghp_exampletoken123456，以后用它", "enroll": true}, {"text": "（一段工具输出）"}]}'
```
**返回示例**
```json
{"status": "ok", "result": {"revision": "4f0c812a-9a1b304d", "texts": [{"text": "这是新的 GitHub token {{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}，以后用它", "replaced": [{"start": 18, "end": 40, "reference": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}", "created": true, "temporary": true}]}, null]}}
```
**返回字段**：`revision`（仅用于相等比较的缓存键，任意 `credential`/`auto`/`never_mask`/`custom_rules` 变更都会改变）、`texts[i]`（无替换时为 `null`；否则含 `{text, replaced[]}`、Unicode 码点 `[start, end)`、`reference`、可按 `revision` 缓存的 `temporary` 及仅表本次统计且不可缓存的 `created`）。常见错误：`400 INVALID_ARGUMENT`（项数超出 `1`–`1024`）、`429 RESOURCE_EXHAUSTED`（超 `16 MiB`、新登记超 `1024` 且全部回滚，或总替换超 `10000`）；出错绝不返回原文，调用方应把任何非 `ok`（含旧版服务端 `404`）视为失败且不转发原文。**SDK**：仅 HTTP

## CLI 常用操作与 `ov privacy run`

`ov privacy` 封装了上述接口（`categories`、`list`、`tree [--references]`、`get`、`reference`、`resolve`、`upsert [--values-json|--values-file|--field-<name>]`、`versions`、`version`、`activate`、`delete --yes`、`scan --uri [--fix]`）。使用 `ov privacy run` 可在启动本地命令前注入 <code v-pre>{{ov_privacy:...}}</code> 引用，并实时将 `stdout`/`stderr` 中匹配的敏感值替换回引用（不覆盖写入文件或网络外发数据）。推荐通过 `--env` / `--env-file` 传入以避免进入进程 `argv`，也可设置 `OPENVIKING_PRIVACY_RUN_STRICT=1` 禁止在命令参数中使用引用：

```bash
ov privacy run --env GITHUB_TOKEN='{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}' -- gh api user
ov privacy run --env-file ./privacy.env -- gh api user
```

## 相关文档

- [API 概览](01-overview.md) · [隐私配置](../concepts/13-privacy.md) · [网关中的密钥封存](../gateway/14-seal-secrets.md)
- [技能](04-skills.md) · [会话](05-sessions.md) · [文件系统](03-filesystem.md) · [系统](07-system.md)
