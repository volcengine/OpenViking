---
description: 版本化用户隐私配置、规范引用、字段解析、存量扫描与文本封存的 HTTP API 参考。
---

# 隐私配置 API

在当前用户空间内，按 `category + target_key` 管理带版本历史的敏感配置（如 API Key、凭据等）。

- **可用性**：不依赖[用户配置](admin.md)中的自动隐私开关（即使 `privacy.mode` 为 `off` 也可正常管理）。
- **值可见性**：读值端点返回实际明文；`/tree` 与 `/fields` 永不返回值。示例中的 `***` 仅为占位符，不代表接口自动脱敏。
- **版本与并发**：写入与当前版本相同的 `values` 会复用当前版本，不新建快照。激活版本仅修改 OpenViking 存储，不会替外部服务轮换凭据。对同一 `(user, category, target_key)` 的并发修改立即返回 `409 CONFLICT`，不等待锁释放也不自动重试。
- **约定**：所有接口均返回[HTTP API 与 SDK 约定](overview.md)定义的标准响应格式。CLI 命令（`ov privacy ...`、`ov privacy run ...`）见 [CLI 命令参考](../cli/ov.md)，概念说明见[安全与隐私](../../concepts/security-and-privacy.md)。

## 端点总览

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/v1/privacy-configs` | 列出已有配置的分类（自动登记后包含 `auto`） |
| `GET` | `/api/v1/privacy-configs/tree` | 树形列出当前生效目标与字段元数据，不返回值（可选 query `category`） |
| `GET` | `/api/v1/privacy-configs/{category}` | 列出分类下的 `target_key` |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}` | 获取当前生效配置（`meta` + 含明文值的 `current`） |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/fields` | 列出活跃字段名、`configured` 状态与规范引用（不返回值） |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | 获取单字段规范引用；传 `reveal=true` 显式返回 `value`（`field` 必填） |
| `POST` | `/api/v1/privacy-configs/resolve` | 按规范引用或字段 URI 显式读取单字段值（`{"selector": "..."}`） |
| `POST` | `/api/v1/privacy-configs/{category}/{target_key}` | 整包替换 `values` 并激活新版本（拒绝 `category=auto`） |
| `PATCH` | `/api/v1/privacy-configs/{category}/{target_key}` | 原子合并 `values` 至当前配置；目标不存在时创建版本 `1` |
| `DELETE` | `/api/v1/privacy-configs/{category}/{target_key}` | 删除目标、元数据与全部版本（幂等：不存在返回 `deleted: false`） |
| `DELETE` | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | 从当前配置删除单字段；删除末字段时一并删除目标（`field` 必填） |
| `DELETE` | `/api/v1/privacy-configs/selector` | 按 URI 或规范引用删除目标或字段（`{"selector": "..."}`） |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/versions` | 列出版本号（`[1, 2, ...]`） |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | 获取指定历史版本快照 |
| `POST` | `/api/v1/privacy-configs/{category}/{target_key}/activate` | 激活指定历史版本（`{"version": 2}`） |
| `POST` | `/api/v1/privacy-configs/scan` | 对单个持久化 URI 执行 dry-run 扫描或 `fix=true` 修复 |
| `POST` | `/api/v1/privacy-configs/seal` | 将调用方文本中已登记的值替换为规范引用，可选自动登记 |

## 读写、规范引用与版本管理

**写入请求体（`POST` 与 `PATCH /api/v1/privacy-configs/{category}/{target_key}`）**：

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `values` | object | 是 | - | 完整键值表（`POST`）或待原子合并的局部字段（`PATCH`） |
| `change_reason` | string | 否 | `""` | 变更说明（最多 1,024 个字符） |
| `labels` | object | 否 | `null` | 元数据标签；`labels.description` 会在 `/tree` 中展示 |

**规范引用与解析**：
- 规范引用格式（服务端输出始终无空格）：<code v-pre>{{ov_privacy:&lt;owner&gt;:viking://~/privacy/&lt;category&gt;/&lt;target_key&gt;#/values/&lt;field&gt;}}</code>。解析时允许外层双花括号内侧紧邻空格或 Tab，并自动规范化。
- `GET .../field?field={field}&reveal=false` 默认省略 `value`；`reveal=true` 仅返回该字段的 `value`，绝不返回同目标其他字段。`configured` 仅在值为 `null` 或 `""` 时为 `false`。
- `POST /api/v1/privacy-configs/resolve` 与 `DELETE /api/v1/privacy-configs/selector` 接受规范引用、`viking://~/privacy/...` 或显式 `viking://user/{user_id}/privacy/...`；显式 owner 与当前身份不一致时返回 `403 PERMISSION_DENIED`。

**引用复制写入与删除规则**：
- 在 `POST` 或 `PATCH` 中，若顶层字符串值整串恰好是调用者自己 `credential` 或 `auto` 分类中某字段的规范引用，服务端会复制该字段当前值而非写入引用文本（支持在不暴露明文的前提下改名或轮换）。来源在 `auto` 中时写入成功后自动删除；来源在 `credential` 中时保留。向 `category=auto` 写入返回 `400 INVALID_ARGUMENT`。
- 请求中只要包含至少一个此类引用，响应 `values` 中的每个字段均返回各自的新规范引用，避免回显明文。嵌在长字符串中的引用、跨用户/其他分类引用或指向不存在目标的引用返回 `400 INVALID_ARGUMENT`；嵌套在对象或数组中的引用不检查并原样保存。
- `DELETE .../field?field={field}` 在保留历史版本的前提下发布不含该字段的新活跃快照；删除最后一个字段时直接删除整个目标并返回 `target_deleted: true`。
- 查询、删除字段或 `activate` 遇到不存在的目标、字段或版本时返回 `404 NOT_FOUND`。

**HTTP API**

```bash
curl -X PATCH http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"values": {"api_key": "ghp_secret"}, "change_reason": "rotate key", "labels": {"env": "prod"}}'

curl -X POST http://localhost:1933/api/v1/privacy-configs/resolve \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"selector": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"}'

curl -X POST http://localhost:1933/api/v1/privacy-configs/credential/github-prod/activate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"version": 1}'
```

当前生效配置响应（`GET /api/v1/privacy-configs/{category}/{target_key}`）：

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

树形元数据响应（`GET /api/v1/privacy-configs/tree?category=credential`）：

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "categories": [{
      "category": "credential",
      "targets": [{
        "target_key": "github-prod",
        "version": 2,
        "fields": [{
          "field": "api_key",
          "configured": true,
          "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
        }]
      }]
    }]
  }
}
```

## 扫描与封存

### 扫描存量内容（`POST /api/v1/privacy-configs/scan`）

显式扫描单个已持久化的文件或目录（`{"uri": "viking://~/resources/project-a", "fix": false, "node_limit": 1000}`），不支持全域 scope 扫描。

- `fix=false`（默认）为 dry-run，不返回命中的原值；`fix=true` 替换命中值并异步刷新语义/向量索引，不等待刷新完成。
- **配额**：`node_limit` `1–1000`；每进程同时仅允许 1 个扫描（并发请求返回 `429 RESOURCE_EXHAUSTED`）；每秒最多读 20 个文件、单文件 `<= 1 MiB`、总输入 `<= 16 MiB`、单文件最多 1,000 次替换、每命中文件最多 32 条引用详情、单次最多修复 100 个文件、60 秒协作式预算。
- **歧义处理**：同值对应多个字段时报告 `ambiguous`（默认按固定顺序选取可还原引用；设置 `OPENVIKING_PRIVACY_AMBIGUOUS_STRICT=1` 拒绝此类匹配）。

### 封存文本（`POST /api/v1/privacy-configs/seal`）

将调用方提交文本中已登记的 `credential` 与 `auto` 值（包含各目标的历史版本；`credential` 优先于 `auto`，当前值优先于旧值）替换为规范引用，不受用户隐私 `mode` 影响。

- **请求**：`texts`（1–1,024 项，UTF-8 总量 `<= 16 MiB`），每项 `{"text": "...", "enroll": false}`。匹配长度 `>= 6` 字符的字符串，排除 `never_mask`，跳过已有 <code v-pre>{{ov_privacy:...}}</code> 片段。
- **自动登记（`enroll: true`）**：内置探测规则或用户 `custom_rules` 识别出的未登记 token 会幂等写入 `auto/<rule>-<suffix>`（字段 `token`，标签 `{"ov.rule": "<rule>"}`），单次最多登记 1,024 个新值。将其引用通过 `POST`/`PATCH` 写入正式目标即可改名并清理原 `auto` 条目。
- **响应**：`result.revision`（不透明缓存键，仅用于相等比较，随 `credential`/`auto`/`never_mask`/`custom_rules` 变更更新）与 `result.texts[i]`（未替换时为 `null`；否则含 `text` 与 `replaced`：`start`/`end` 为不含末端的 Unicode 码点偏移、`reference`、`temporary`（位于 `auto` 时为 `true`）、`created`（仅本次调用统计，不可缓存））。
- **错误**：项数不在 1–1,024 返回 `400 INVALID_ARGUMENT`；总量超过 16 MiB、需登记超过 1,024 个新值（一个都不登记）或总替换超过 10,000 次返回 `429 RESOURCE_EXHAUSTED`。出错绝不原样返回文本；任何非 `ok` 响应（含 `404`）均应按失败处理。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/seal \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"texts": [{"text": "Token: ghp_exampletoken123", "enroll": true}, {"text": "plain output"}]}'
```

```json
{
  "status": "ok",
  "result": {
    "revision": "4f0c...-9a1b...",
    "texts": [
      {
        "text": "Token: {{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}",
        "replaced": [
          {"start": 7, "end": 27, "reference": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}", "created": true, "temporary": true}
        ]
      },
      null
    ]
  }
}
```

## 校验与容量限制

违反限制时返回 `400 INVALID_ARGUMENT`，`details` 标明字段、原因、实际大小与上限，不回显敏感值正文。

| 项目 | 限制 |
|------|------|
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
