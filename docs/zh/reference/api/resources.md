---
description: 导入资源、临时文件上传、共享资源操作、索引重建与定时 Watch 监控任务的 HTTP API 与 SDK 参考。
---

# 资源与 Watch API

本页提供外部资源导入、临时文件上传、共享资源复制/移动/删除、索引重建及定时 Watch 管理的接口契约。认证方式、客户端初始化、标准响应格式与错误码见 [HTTP API 与 SDK 约定](overview.md)。

## 端点总览

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/resources` | 从远程 URL 或 `temp_file_id` 导入资源 |
| POST | `/api/v1/resources/temp_upload` | 上传本地文件至临时存储并返回 `temp_file_id` |
| POST | `/api/v1/resources/cp` | 在 `viking://resources/` 下复制共享资源 |
| POST | `/api/v1/resources/mv` | 在 `viking://resources/` 下移动或重命名共享资源 |
| DELETE | `/api/v1/resources?uri={uri}` | 删除 `viking://resources/` 下的共享资源 |
| POST | `/api/v1/content/reindex` | 校验并重建已有内容的语义产物或向量索引 |
| GET | `/api/v1/watches` | 列出 Watch 任务（支持分页）或按 `to_uri` 查询单个任务 |
| GET | `/api/v1/watches/{task_id}` | 按任务 ID 查询单个 Watch |
| PATCH | `/api/v1/watches/{task_id}` | 按任务 ID 更新、暂停或恢复 Watch |
| PATCH | `/api/v1/watches?to_uri={to_uri}` | 按目标 URI 更新、暂停或恢复 Watch |
| DELETE | `/api/v1/watches/{task_id}` | 按任务 ID 删除 Watch |
| DELETE | `/api/v1/watches?to_uri={to_uri}` | 按目标 URI 删除 Watch |
| POST | `/api/v1/watches/{task_id}/trigger` | 按任务 ID 立即触发一次 Watch 同步 |
| POST | `/api/v1/watches/trigger?to_uri={to_uri}` | 按目标 URI 立即触发一次 Watch 同步 |

**异步任务约定**：`POST /api/v1/resources` 与异步 `POST /api/v1/content/reindex` 默认返回 `task_id`。请通过 `GET /api/v1/tasks/{task_id}`（见[系统与任务 API](system-and-ops.md)）轮询至 `completed`（并处理 `failed` / `cancelled`）后，再读取摘要或检索导入内容。

## 导入资源

`POST /api/v1/resources`

导入远程 URL 或已上传的临时文件，解析目标 URI，将内容写入 VikingFS、执行语义与向量索引，并按需注册定时 Watch。直接 HTTP 调用不接受宿主机本地路径，本地文件须先通过[临时上传](#临时上传)获取 `temp_file_id`（SDK 会自动上传本地文件与目录）。

### 支持的来源类型

| 类别 | 示例 | 说明 |
|---|---|---|
| 文档 | `.pdf`、`.md`、`.html`、`.doc`/`.docx`/`.odt`/`.rtf`、`.txt`、`.epub` | 转换为 Markdown（PDF 支持本地/MinerU 解析；Office/EPUB 由 anydoc 解析） |
| 表格与演示文稿 | `.xlsx`/`.xls`/`.csv`/`.ods`、`.pptx`/`.ppt`/`.odp` | 按工作表/幻灯片转换为 Markdown 表格与正文，提取嵌入图片 |
| 代码与 Git | `*.py`、`*.js`、`git://...`、`https://github.com/{org}/{repo}`（含 `/raw/...`）、`.zip` | 遵循嵌套 `.gitignore`，自动过滤 `.git`、`node_modules` |
| 媒体文件 | 图片（`*.jpg`、`*.png`）、视频（`*.mp4`、`*.mov`）、音频（`*.mp3`、`*.wav`） | 保存原文件；可选 VLM 内容理解默认关闭（`vlm.media.enabled=false`，见[服务端配置](../config/server.md)） |
| 飞书 / Lark | `doc`/`docx`、`wiki`、`sheets`、`bitable`、`mindnote`/`mindnotes`、`slides`、云盘文件与目录 | Wiki 默认仅导入口文档，设 `args.feishu_recursive=true` 递归子节点；Mindnote 需 `mindnote:node:read`；Slides 导出为 PPTX（超时 120 秒） |
| 网页抓取 | `https://host/path` | 默认仅抓入口页；设 `args.depth > 0` 沿同域链接 BFS 展开并用 trafilatura 提取 Markdown |
| 整站导入 | `sitemap.xml`、`rss.xml`、`atom.xml`、`/feed`，或 `https://host` + `args.site=true` | 有界非递归整站导入至 `viking://resources/<host>`，受 `parsers.webfeed` 配置约束 |

### 请求体参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `path` | string | 与 `temp_file_id` 二选一 | — | 远程 URL（`http`/`https`/`git`/`tos://`），与 `temp_file_id` 互斥 |
| `temp_file_id` | string | 与 `path` 二选一 | — | `temp_upload` 返回的上传 ID；属一次性快照，不可与 `watch_interval > 0` 组合 |
| `to` | string | 否 | — | 最终目标 URI。不存在则创建，已存在则覆盖刷新（目录内未再生成的旧文件会被清理）。与 `parent` 互斥 |
| `parent` | string | 否 | — | 父目录 URI，资源放入其下。与 `to` 互斥 |
| `create_parent` | boolean | 否 | `false` | 父目录不存在时自动创建 |
| `add_type` | string | 否 | `null` | 显式指定 Connector 类型；要求同时传 `path` 和精确的 `to`，禁止与 `parent` 或 `temp_file_id` 组合 |
| `source_name` | string | 否 | `null` | 来源显示名；上传文件省略时使用原始文件名 |
| `reason` | string | 否 | `""` | 添加原因；非空时走常规记忆抽取链路并记录资源 URI 引用（后续删除资源时保留记忆及引用） |
| `instruction` | string | 否 | `""` | 语义提取处理指令（实验特性） |
| `processing_mode` | string | 否 | `"semantic_and_vectors"` | `"semantic_and_vectors"` 生成 `.abstract.md`/`.overview.md` 与向量；`"vectors_only"` 跳过 VLM 摘要、保留已有摘要并仅更新文件向量 |
| `strict` | boolean | 否 | `false` | `false` 仅允许全新原生目标首次导入部分成功（`status="partial"`、`import_complete=false`、`failed_files`）；已有目标更新遇到失败始终拒绝 |
| `wait` | boolean | 否 | `false` | 是否等待本次导入的语义与向量处理完成；Connector 导入不支持 `wait=true` |
| `timeout` | float | 否 | `null` | 已废弃，兼容接受但忽略；请在 HTTP 客户端配置超时 |
| `ignore_dirs` | string | 否 | `null` | 要忽略的目录名（逗号分隔） |
| `include` / `exclude` | string | 否 | `null` | 包含或排除文件的 glob 模式 |
| `directly_upload_media` | boolean | 否 | `true` | 是否直接上传媒体文件 |
| `preserve_structure` | boolean | 否 | `null` | 是否保留源目录结构 |
| `as_item` | boolean | 否 | `false` | 将导入目录声明为 [Item](retrieval.md) 或复用已有 Item 根（仅商业版 VikingDB 支持） |
| `item_attrs` | object | 否 | 省略 | Item 根的字符串键值对；要求 `as_item=true` |
| `tags` | string[] | 否 | `null` | 随生成向量记录写入的显式 `k=v` 检索标签 |
| `tag_mode` | string | 否 | `"replace"` | `"replace"`、`"append"` 或 `"clear"`（`clear` 忽略传入的 `tags`；空数组配 `replace` 不修改已有标签） |
| `acl` | object | 否 | `null` | 最终导入根节点的直接 ACL，需 `manage` 权限，见 [管理与 ACL API](acl.md) |
| `watch_interval` | float | 否 | `0` | 定时更新间隔（分钟）。`> 0` 创建 Watch（绑定 `to` 或解析出的 `root_uri`）；`<= 0` 时原生导入若显式传 `to` 会暂停唯一可访问 Watch（多任务返回 `409`），Connector 导入不影响已有 Watch |
| `is_active` | boolean | 否 | `true` | Watch 初始激活状态。设为 `false` 要求 `watch_interval > 0` 且提供 `to` 或 `parent`（Connector 要求精确 `to`）；首次导入仍执行一次，随后保持暂停 |
| `args` | object | 否 | `{}` | 来源专用解析/访问参数（见下表）；核心请求字段不得放入 `args` |
| `telemetry` | bool / object | 否 | `false` | 是否返回操作遥测数据 |

### 来源专用 `args`

| 来源 | 支持的 `args` 字段 |
|---|---|
| 通用 | `parse_mode`：`"default"` 或 `"no_split"`（每个文档转为单个不拆分 Markdown；单文件且省略 `to` 时不建包裹目录；目录文件跳过外部 Understanding 改用原生解析器） |
| Git（HTTPS） | `branch`、`commit`、`auth_config`：`{"username": "oauth2", "token": "..."}`（仅 TLS；`watch_interval > 0` 时存于 Watch 私有状态，不暴露给查询接口；拒绝明文 HTTP 与带鉴权重定向） |
| 私有 TOS URL | `tos_signature`（`X-Tos-Signature`）与 `tos_access`（`X-Tos-Access`）二选一，仅用于本次快照抓取（不持久化）。TOS Connector 支持 `tos_prefix` 与 `exclude` |
| 网页爬虫 | `depth`、`max_pages`、`include_paths` / `exclude_paths`（按路径前缀匹配，如 `"/docs/"`）、`allow_external_links`、`skip_download_links`（默认 `true`） |
| 整站导入 | `site`（`true`/`false`），以及 `max_pages` 等 `webfeed` 覆盖参数 |
| 飞书 / Lark | `feishu_access_token`（用户 token）、`feishu_refresh_token`（用户 token Watch，由匹配的服务端 `FEISHU_APP_ID`/`FEISHU_APP_SECRET` 刷新）、`feishu_app_id`（需宿主注入 Client Assertion Provider）、`lark_file: {"tenant_access_token": "..."}`（一次性单文档，与用户 token 互斥）、`feishu_recursive`（递归 Wiki 子节点）、`feishu_max_download_bytes`（默认每次导入 1 GiB） |

**契约说明**：
- **目标作用域与权限**：支持 `viking://resources/...`、个人目录别名 `viking://~/resources/...`、`viking://user/{user_id}/resources/...` 与 `viking://user/{user_id}/peers/{peer_id}/resources/...`（`user_id`/`peer_id` 须为安全单段标识，禁止 `/`, `.`, `..`, `:`, `+`；拒绝无 uid 的 `viking://user/resources/...`）。省略 `to` 与 `parent` 时回退用户或服务端 `add_targets.resource_uri`。写权限在入队前校验；不可读同名冲突自动追加 `_1`、`_2`。
- **异步与路由**：`wait=false` 时原生导入返回 `result.status="success"`（Git 全链路异步阶段含 `queued`/`fetching`/`parsing`/`finalizing`/`processing_queue`；其他内置解析器先完成解析落盘再返回），Connector 返回 `result.status="accepted"`。两者均不代表完成，须轮询 `GET /api/v1/tasks/{task_id}`。外部 Understanding（如飞书直达）在解析出标题前可能尚无 `root_uri`。`tos://` 不可回退至内置访问器。
- **非严格首次导入**：仅全新预占且内容/索引/ACL 均为空的原生目标在 `strict=false` 下允许部分提交；零成功文件、鉴权/根节点失败或已有目标更新中的任意失败均拒绝整轮导入。嵌套 ZIP 失败以 `bundle.zip/path/to/file` 形式上报。
- **飞书与凭据存储**：Mindnote 图片下载需 `docs:document.media:download`（无权限时保留正文与原图引用）；私有域名须配置 `feishu.oauth_base_url`。Watch 私有凭据存于内部 `viking://resources/.watch_tasks.json`（仅在开启 VikingFS 文件加密时静态加密）。直接编辑纯文本请使用[内容 API](content.md)。

**HTTP API**

```bash
# 从 URL 导入并附带检索标签
curl -X POST http://localhost:1933/api/v1/resources -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"path":"https://example.com/guide.md","to":"viking://resources/guide.md","reason":"User guide","tags":["team=search","env=prod"]}'

# 导入并定时同步私有 HTTPS Git 仓库
curl -X POST http://localhost:1933/api/v1/resources -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"path":"https://git.example.com/team/repo.git","to":"viking://resources/repo","watch_interval":60,"args":{"branch":"main","auth_config":{"username":"oauth2","token":"pat-xxx"}}}'

# 使用一次性用户 token 导入飞书文档（开启 Watch 需补充 watch_interval 与 feishu_refresh_token）
curl -X POST http://localhost:1933/api/v1/resources -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"path":"https://example.feishu.cn/docx/doc_token","args":{"feishu_access_token":"u-..."}}'
```

**Python SDK**

```python
res = client.add_resource(
    path="https://docs.openviking.ai/",
    parent="viking://~/resources/docs",
    options={"create_parent": True, "args": {"depth": 1, "max_pages": 10}},
)
task = client.get_task(res["task_id"])
```

**TypeScript SDK**

```typescript
const res = await client.addResource("https://example.com/docs", {
  to: "viking://resources/docs/",
  args: { parse_mode: "no_split" },
});
```

**Go SDK**

```go
res, err := client.AddResource(ctx, "./documents/guide.md", &openviking.AddResourceOptions{
    Reason: "User guide",
    Args:   map[string]any{"parse_mode": "no_split"},
})
```

**响应**

```json
{"status": "ok", "result": {"status": "success", "root_uri": "viking://resources/guide.md", "task_id": "uuid-xxx"}}
```

## 临时上传

`POST /api/v1/resources/temp_upload`（`multipart/form-data`）

将本地文件上传至服务端临时存储，供后续 `POST /api/v1/resources`、[Skills](skills.md) 或 [OVPack](ovpack.md) 消费。Python 与 Go SDK 对本地路径自动调用本接口（分布式共享模式分别在 `ovcli.conf` 配置 `upload.mode = "shared"` 或 `Config{UploadMode: "shared"}`）。

| 表单字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `file` | UploadFile | 是 | — | 本地文件（直接 HTTP 导入本地目录需先打包为 `.zip`） |
| `upload_mode` | string | 否 | `"local"` | `"local"`（单节点）或 `"shared"`（分布式共享存储，返回 `shared_<upload_id>`，同账号在 `server.temp_upload.ttl_seconds` 默认 12 小时内可重复消费） |
| `telemetry` | boolean | 否 | `false` | 是否返回操作遥测数据 |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" \
  -F "file=@./documents/guide.md" \
  -F "upload_mode=shared"
```

**响应**

```json
{"status": "ok", "result": {"temp_file_id": "shared_7f3c1b8d4f2e4b1bb0f6e8b2d9a4c123"}}
```

## 共享资源操作

将[文件系统](filesystem.md)复制、移动和删除操作限定在 `viking://resources/` 子路径内。共享根目录本身、其他命名空间以及含 `.` / `..` 的路径均被拒绝。操作执行身份认证与 ACL 检查（`DELETE` 要求 `MANAGE` 权限，会删除向量、刷新父目录摘要、同步受影响的 Watch，并保留已有记忆及其 `resource_refs`）。

| 操作 | 参数 | 成功 `result` |
|---|---|---|
| `POST /api/v1/resources/cp` | JSON 请求体：`from_uri`（必填）、`to_uri`（必填）、`recursive`（bool，默认 `false`；复制目录须为 `true`） | `{"from", "to", "recursive"}` |
| `POST /api/v1/resources/mv` | JSON 请求体：`from_uri`（必填）、`to_uri`（必填） | `{"from", "to"}` |
| `DELETE /api/v1/resources?uri={uri}` | 查询参数：`uri`（必填）、`recursive`（bool，默认 `false`）、`wait`（bool，默认 `true`） | `{"uri"}`（`wait=false` 时附带 `task_id`） |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/resources/cp \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"from_uri":"viking://resources/guide.md","to_uri":"viking://resources/guide-copy.md","recursive":false}'

curl -X POST http://localhost:1933/api/v1/resources/mv \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"from_uri":"viking://resources/guide-copy.md","to_uri":"viking://resources/guide-renamed.md"}'

curl -X DELETE "http://localhost:1933/api/v1/resources" \
  -H "X-API-Key: your-key" --get \
  --data-urlencode "uri=viking://resources/guide-renamed.md" \
  --data-urlencode "recursive=false" --data-urlencode "wait=true"
```

## 索引重建

`POST /api/v1/content/reindex`

校验并修复已有 `viking://` 内容的语义产物和/或向量索引，不导入新文件。`api_key` 模式下，共享区 `viking://resources/...` 需要 admin API Key；普通用户 API Key 仅可重建自身 `viking://user/<user_id>/...`（或个人目录别名 `viking://~/...`）；root API Key 不可访问租户级数据接口。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `uri` | string | 是 | — | 目标 Viking URI（先解析路径变量）。支持 `viking://`、`viking://user`、`viking://user/<user_id>`、`viking://resources/...`、`viking://user/<user_id>/memories/...`、`viking://user/<user_id>/skills/...`（拒绝或跳过 session） |
| `mode` | string | 否 | `"vectors_only"` | `"vectors_only"` 按内容指纹修复缺失/过期的 L0/L1/L2 向量，不重写摘要；`"semantic_and_vectors"` 同步刷新 `.abstract.md`/`.overview.md` 与向量 |
| `wait` | boolean | 否 | `true` | 是否等待完成；设 `false` 返回异步任务（`task_type="admin_reindex"`） |
| `force` | boolean | 否 | `false` | 跳过指纹比对，强制重建范围内全部 resource/skill 文件与目录层级 |
| `recursive` | boolean | 否 | `true` | 是否递归处理下级（resource/skill 目录设 `false` 仅重建自身 L0/L1；命名空间重建须为 `true`） |
| `tags` | string[] | 否 | `null` | 写入本次成功重建记录的检索标签；省略或 `[]` 配 `replace` 保留已有标签 |
| `tag_mode` | string | 否 | `"replace"` | `"replace"`、`"append"` 或 `"clear"` |

**契约说明**：
- 请求体忽略未知字段。同一 URI 与归属者同时仅允许运行一个 reindex 任务（并发请求返回 `409 CONFLICT`）。
- 仅在存储与向量两端均完整读取（最多重试 3 次）后才删除孤儿向量；直接请求已缺失目标返回 `NOT_FOUND`（请对存在的父范围执行重建以清理残留）。Memory 重建使用原文件 L2 并清理历史 `#chunk_NNNN` 记录。
- 子树重建非事务性：因缺少语义源或向量化失败而跳过的记录不更新 `tags`。无摘要且无可用向量的非文本资源文件计入 `unsupported_records`。
- 异步任务可通过 `GET /api/v1/tasks/{task_id}` 轮询，或用 `GET /api/v1/tasks?task_type=admin_reindex&resource_id=viking://resources` 列出。同步完成返回 `status="completed"`、`scanned_records`、`rebuilt_records`、`deleted_records`、`unsupported_records`、`failed_records`、`duration_ms` 及 `warnings`。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/content/reindex \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"uri":"viking://resources","mode":"vectors_only","wait":false,"force":true,"tags":["team=search"]}'
```

**Python SDK**

```python
res = client.reindex(uri="viking://resources", mode="vectors_only", wait=False, force=True)
task = client.get_task(res["task_id"])
```

**TypeScript SDK**

```typescript
const res = await client.reindex("viking://resources/docs/", {
  force: true,
  tags: ["team=search"],
  tagMode: "append",
});
```

**Go SDK**

```go
// 传非 nil 的 ReindexOptions 时 Wait 默认为 Go 零值 false；传 nil 才采用 wait=true。
res, err := client.Reindex(ctx, "viking://resources", &openviking.ReindexOptions{
    Mode: "vectors_only", Force: true, Tags: []string{"team=search"}, TagMode: "replace",
})
```

**响应**

```json
{"status": "ok", "result": {"uri": "viking://resources", "mode": "vectors_only", "object_type": "resource", "status": "accepted", "task_id": "task_xxx"}}
```

## 资源 Watch 管理

管理通过 `POST /api/v1/resources`（`watch_interval > 0`）创建的定时同步任务。所有单任务端点均支持双键定位：路径 `{task_id}`（可选 `?to_uri=` 交叉校验，不一致返回 `400`）或查询参数 `?to_uri={to_uri}`（多个可访问 Watch 共享目标时返回 `409 Conflict`，须改用 `{task_id}`）。任务不存在或无权访问均返回 `404`。

**目标占用与调度规则**：
- 同账号内同一解析目标只允许一个原生 Watch（暂停后仍占用，冲突返回 `409 Conflict`）。Connector Watch 可与任意 Watch 共享目标且不阻塞 `mkdir`/`rm`/`mv`/`cp`；运行中的原生 Watch 保持占用保护直至本轮结束。
- 重新导入不会更新或恢复已有 Watch，请使用 `PATCH` 或 `DELETE`。暂停（`is_active: false`）保留原 `watch_interval` 且仍允许手动 `trigger`。删除 Watch 仅移除定时任务，保留已导入资源。

### 列表与分页（`GET /api/v1/watches`）

| 查询参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `active_only` | boolean | `false` | 仅返回 `is_active=true` 的任务（翻页时需保持一致） |
| `to_uri` | string | — | 按目标 URI 返回单个任务对象（不可与 `limit`/`cursor` 混用，否则返回 `400`） |
| `limit` | integer | — | 每页条数 `1–200`；启用游标分页（按 `created_at DESC, task_id DESC`），返回 `{tasks, total, has_more, next_cursor}` |
| `cursor` | string | — | 上一页返回的 `next_cursor`（省略 `limit` 时默认每页 100 条；非法游标返回 `400`） |

### 更新请求体（`PATCH /api/v1/watches/{task_id}`、`PATCH /api/v1/watches?to_uri={to_uri}`）

字段均可选（至少提供一个）；未识别字段返回 `400 INVALID_ARGUMENT`。

| 字段 | 类型 | 说明 |
|---|---|---|
| `watch_interval` | float | 新检查周期（分钟，须 `> 0`；暂停并保留周期请用 `is_active: false`） |
| `is_active` | boolean | 暂停（`false`）或恢复（`true`），不影响 `watch_interval` |
| `reason` / `instruction` | string | 更新记录原因或语义处理指令 |
| `credential_state` | object | 仅托管 Connector 控制面提交的凭据状态通知（含 `account_id`、`resource_id`、`user_id`、`ov_user_id`、`ov_account_id`、`type`、`platform`、正整数 `version` 及布尔 `authorized`），不可与上述字段组合 |

**HTTP API**

```bash
# 分页列出活跃 Watch
curl -s "http://localhost:1933/api/v1/watches?active_only=true&limit=100" -H "X-API-Key: your-key"

# 按 task_id 或 ?to_uri= 查询、暂停、触发、删除
curl -s "http://localhost:1933/api/v1/watches/{task_id}" -H "X-API-Key: your-key"
curl -X PATCH "http://localhost:1933/api/v1/watches/{task_id}" \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" -d '{"is_active": false}'
curl -X POST "http://localhost:1933/api/v1/watches/{task_id}/trigger" -H "X-API-Key: your-key"
curl -X DELETE "http://localhost:1933/api/v1/watches?to_uri=viking://resources/guide.md" -H "X-API-Key: your-key"
```

**Python SDK**

```python
watches = client.list_watches(active_only=True)
client.update_watch(to_uri="viking://resources/guide.md", is_active=False)
client.trigger_watch(to_uri="viking://resources/guide.md")
client.delete_watch(to_uri="viking://resources/guide.md")
```

**TypeScript SDK**

```typescript
const watches = await client.listWatches({ activeOnly: true });
await client.updateWatch({ toUri: "viking://resources/guide.md" }, { isActive: false });
await client.triggerWatch({ toUri: "viking://resources/guide.md" });
await client.deleteWatch({ toUri: "viking://resources/guide.md" });
```

**Go SDK**

```go
watches, _ := client.ListWatches(ctx, &openviking.ListWatchesOptions{ActiveOnly: true})
_, _ = client.UpdateWatch(ctx, openviking.UpdateWatchOptions{ToURI: "viking://resources/guide.md", IsActive: openviking.Bool(false)})
_, _ = client.TriggerWatch(ctx, openviking.WatchRef{ToURI: "viking://resources/guide.md"})
_, _ = client.DeleteWatch(ctx, openviking.WatchRef{ToURI: "viking://resources/guide.md"})
```

**响应**

`GET /api/v1/watches` 返回 `{tasks, total}`（分页时附带 `has_more` 与 `next_cursor`）；`GET /api/v1/watches/{task_id}` 与 `PATCH` 直接在 `result` 返回单个任务对象。`DELETE` 返回 `{"task_id", "to_uri", "deleted": true}`。`POST .../trigger` 返回 `{"task_id", "to_uri", "scheduled": true}`——请重新查询任务直至 `last_execution_time` 更新，再查看 `last_status`（`completed`/`failed`/`cancelled`）、`last_task_id` 与脱敏后的 `last_error`（≤ 500 字符）。`source_type` 优先返回显式 Connector `add_type`，否则为 `feishu`/`git`/`url`/`local`（历史或未分类任务为 `null`）。

```json
{
  "status": "ok",
  "result": {
    "tasks": [
      {
        "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
        "path": "https://example.com/guide.md",
        "source_type": "url",
        "to_uri": "viking://resources/guide.md",
        "watch_interval": 30,
        "is_active": true,
        "last_execution_time": null,
        "last_task_id": null,
        "last_status": null,
        "last_error": null,
        "next_execution_time": "2026-07-24T10:30:00"
      }
    ],
    "total": 1
  }
}
```

MCP 仅提供 `list_watches()` 与 `cancel_watch(to_uri=...)`；暂停、恢复、调整周期或手动触发请使用 HTTP API 或 SDK。

## 相关文档

- [内容 API](content.md) · [HTTP API 与 SDK 约定](overview.md) · [系统与任务 API](system-and-ops.md)
- [文件系统 API](filesystem.md) · [资源数据组织指南](../../guides/features/resources.md) · [CLI 命令参考](../cli/ov.md)
