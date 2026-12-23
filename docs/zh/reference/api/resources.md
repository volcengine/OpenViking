---
description: 导入资源、临时文件上传、共享资源操作、索引重建与定时 Watch 监控任务的 HTTP API 与 SDK 参考。
---

# 资源与 Watch API

本页提供外部资源导入、临时文件上传、共享资源复制/移动/删除、索引重建与定时 Watch 管理的接口契约。认证请求头、客户端初始化、标准响应格式、错误码与异步任务轮询（`GET /api/v1/tasks/{task_id}`）见[HTTP API 与 SDK 约定](overview.md)。

## 端点总览

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/resources` | 从远程 URL 或 `temp_file_id` 导入资源 |
| POST | `/api/v1/resources/temp_upload` | 上传本地文件至临时存储并返回 `temp_file_id` |
| POST | `/api/v1/resources/cp` | 在 `viking://resources/` 下复制共享资源 |
| POST | `/api/v1/resources/mv` | 在 `viking://resources/` 下移动或重命名共享资源 |
| DELETE | `/api/v1/resources?uri={uri}` | 删除 `viking://resources/` 下的共享资源 |
| POST | `/api/v1/content/reindex` | 校验并重建已有内容的语义产物或向量索引 |
| GET | `/api/v1/watches` | 列出 Watch（支持分页）或按 `to_uri` 查询单个任务 |
| GET | `/api/v1/watches/{task_id}` | 按任务 ID 查询单个 Watch |
| PATCH | `/api/v1/watches/{task_id}` | 按任务 ID 更新、暂停或恢复 Watch |
| PATCH | `/api/v1/watches?to_uri={to_uri}` | 按目标 URI 更新、暂停或恢复 Watch |
| DELETE | `/api/v1/watches/{task_id}` | 按任务 ID 删除 Watch 计划 |
| DELETE | `/api/v1/watches?to_uri={to_uri}` | 按目标 URI 删除 Watch 计划 |
| POST | `/api/v1/watches/{task_id}/trigger` | 按任务 ID 立即触发一次 Watch 同步 |
| POST | `/api/v1/watches/trigger?to_uri={to_uri}` | 按目标 URI 立即触发一次 Watch 同步 |

## 资源导入

### 导入资源

`POST /api/v1/resources` · 权限：`USER / ADMIN`

导入远程 URL 或已上传的临时文件（`temp_file_id`），解析规范 URI、写入解析结果、执行语义与向量索引，并按需创建定时 Watch。直接 HTTP 调用不接受宿主机本地路径，本地文件须先通过[上传临时文件](#上传临时文件)获取 `temp_file_id`。

支持的来源类型：文档（`.pdf`、`.md`、`.html`、`.doc`/`.docx`/`.odt`/`.rtf`、`.txt`、`.epub`）、表格与演示文稿（`.xlsx`/`.xls`/`.csv`/`.ods`、`.pptx`/`.ppt`/`.odp`）、代码与 Git（`*.py`、`git://...`、`https://github.com/{org}/{repo}` 含 `/raw/...`、`.zip`，遵循 `.gitignore`）、媒体文件（图片/视频/音频，可选 VLM 理解默认关闭 `vlm.media.enabled=false`，见[服务端配置](../config/server.md)）、飞书/Lark（`doc`/`docx`、`wiki`、`sheets`、`bitable`、`mindnote`/`mindnotes`、`slides`、云盘文件与目录）、网页抓取（`https://host/path`）及整站导入（`sitemap.xml`、`rss.xml`、`atom.xml`、`/feed` 或 `args.site=true`，受 `parsers.webfeed` 约束）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `path` | Body | string | 条件必填 | — | 远程 URL（`http`/`https`/`git`/`tos://`），与 `temp_file_id` 二选一 |
| `temp_file_id` | Body | string | 条件必填 | — | `temp_upload` 返回的上传 ID；一次性快照，不可与 `watch_interval > 0` 组合 |
| `to` | Body | string | 否 | — | 最终目标 URI。不存在则创建，已存在则覆盖刷新（清理目录内未再生成的旧文件）。与 `parent` 互斥 |
| `parent` | Body | string | 否 | — | 父目录 URI，资源放入其下。与 `to` 互斥 |
| `create_parent` | Body | boolean | 否 | `false` | 父目录不存在时自动创建 |
| `add_type` | Body | string | 否 | `null` | 显式指定 Connector 类型；要求同时传 `path` 和精确 `to`，禁止与 `parent` 或 `temp_file_id` 组合 |
| `source_name` | Body | string | 否 | `null` | 来源显示名；上传文件省略时使用原始文件名 |
| `reason` | Body | string | 否 | `""` | 导入原因。普通导入时，若 `instruction` 为空，解析器使用 `reason` 作为处理指令 |
| `instruction` | Body | string | 否 | `""` | 语义提取处理指令（实验特性） |
| `processing_mode` | Body | string | 否 | `"semantic_and_vectors"` | `"semantic_and_vectors"` 生成 `.abstract.md`/`.overview.md` 与向量；`"vectors_only"` 跳过 VLM 摘要、保留已有摘要并仅更新文件向量 |
| `strict` | Body | boolean | 否 | `false` | `false` 仅允许全新空原生目标首次导入部分提交（`status="partial"`、`import_complete=false`、`failed_files`）；已有目标更新遇到失败始终拒绝 |
| `wait` | Body | boolean | 否 | `false` | 是否等待本次导入的语义与向量处理完成；Connector 导入不支持 `wait=true` |
| `timeout` | Body | float | 否 | `null` | 已废弃，兼容接受但忽略；请在 HTTP 客户端配置超时 |
| `ignore_dirs` | Body | string | 否 | `null` | 要忽略的目录名（逗号分隔） |
| `include` | Body | string | 否 | `null` | 包含文件的 glob 模式 |
| `exclude` | Body | string | 否 | `null` | 排除文件的 glob 模式 |
| `directly_upload_media` | Body | boolean | 否 | `true` | 是否直接上传媒体文件 |
| `preserve_structure` | Body | boolean | 否 | `null` | 是否保留源目录结构 |
| `as_item` | Body | boolean | 否 | `false` | 将导入目录声明为 [Item](retrieval.md) 或复用已有 Item 根（仅商业版 VikingDB 支持） |
| `item_attrs` | Body | object | 否 | — | Item 根的字符串键值对；要求 `as_item=true` |
| `tags` | Body | string[] | 否 | `null` | 随生成向量记录写入的显式 `k=v` 检索标签 |
| `tag_mode` | Body | string | 否 | `"replace"` | `"replace"`、`"append"` 或 `"clear"`（`clear` 忽略 `tags`；空数组配 `replace` 不修改已有标签） |
| `acl` | Body | object | 否 | `null` | 最终导入根节点的直接 ACL，需 `manage` 权限，见[ACL API](acl.md) |
| `watch_interval` | Body | float | 否 | `0` | 定时更新间隔（分钟）。`> 0` 创建 Watch（绑定 `to` 或解析出的 `root_uri`）；`<= 0` 时原生导入若显式传 `to` 会暂停唯一可访问 Watch（多任务返回 `409`），Connector 导入不影响已有 Watch |
| `is_active` | Body | boolean | 否 | `true` | Watch 初始激活状态。设为 `false` 要求 `watch_interval > 0` 且提供 `to` 或 `parent`（Connector 要求精确 `to`）；首次导入仍执行一次，随后保持暂停 |
| `args` | Body | object | 否 | `{}` | 来源专用解析/访问参数（见下表）；核心请求字段不得放入 `args` |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否返回操作遥测数据 |

**来源专用 `args`**

| 来源 | 支持的字段 |
|---|---|
| 通用 | `parse_mode`：`"default"`、`"no_split"`（每个文档转为单个不拆分 Markdown；单文件且省略 `to` 时不建包裹目录；目录文件改用原生解析器）或 `"none"`（字符串值，非 `null`——直接导入已完成的 Understanding 结果 ZIP URL 或 `temp_file_id`，跳过格式解析并继续走标准语义/向量/ACL/标签流程；不可与 `site=true`、爬虫参数、`parser_backend` 或 Connector 混用；解压上限 1 GiB 且 ≤ 1,024 条目；禁止含 `.abstract.md`/`.overview.md`/`.relations.json`/`.artifact_manifest.json`/`.source.json`/控制文件，忽略并重建 `.image_mappings.json`，拒绝 `..zip` 等无效名称，按文件名或 `args.resource_name` 推断原格式，默认 PDF） |
| Git（HTTPS） | `branch`、`commit`、`auth_config`：`{"username": "oauth2", "token": "..."}`（仅 TLS；`watch_interval > 0` 时存于 Watch 私有状态且不暴露给查询接口；拒绝明文 HTTP 与带鉴权重定向） |
| 私有 TOS / Connector | 快照 URL：`tos_signature`（`X-Tos-Signature`）与 `tos_access`（`X-Tos-Access`）二选一（不持久化）。TOS Connector（`tos://` 不回退内置访问器）：`tos_prefix` 与 `exclude` |
| 网页爬虫 | `depth`（`> 0` 启用同域 BFS + trafilatura 提取）、`max_pages`、`include_paths` / `exclude_paths`（路径前缀匹配，如 `"/docs/"`）、`allow_external_links`、`skip_download_links`（默认 `true`） |
| 整站导入 | `site`（`true`/`false`）以及 `max_pages` 等 `webfeed` 覆盖参数 |
| 飞书 / Lark | `feishu_access_token`（用户 token）、`feishu_refresh_token`（用户 token Watch，可同时传入 `feishu_app_id` + `feishu_app_secret`，否则由匹配的服务端 `FEISHU_APP_ID`/`FEISHU_APP_SECRET` 或 `ov.conf` `feishu.*` 刷新）、`feishu_app_id`（请求级应用导入，需宿主提供 Client Assertion）、`lark_file: {"tenant_access_token": "..."}`（一次性单文档，与用户 token 互斥）、`feishu_preflight`（布尔值，默认 `false`；开启入队前远端预检，预检不自动重试）、`feishu_recursive`（递归 Wiki 子节点）、`feishu_max_download_bytes`（默认每次导入 1 GiB） |

**契约规则**：
- **目标作用域**：支持 `viking://resources/...`、个人目录别名 `viking://~/resources/...`、`viking://user/{user_id}/resources/...` 与 `viking://user/{user_id}/peers/{peer_id}/resources/...`（`user_id`/`peer_id` 须为安全单段标识，禁止 `/`, `.`, `..`, `:`, `+`；拒绝无 uid 的 `viking://user/resources/...`）。省略 `to` 与 `parent` 时回退用户或服务端 `add_targets.resource_uri`。写权限在入队前校验；不可读同名冲突自动追加 `_1`、`_2`。
- **飞书与凭据**：Mindnote 需 `mindnote:node:read`（图片下载需 `docs:document.media:download`，无权限时保留正文与原图链接）；Slides 导出为 PPTX（超时 120 秒）；私有域名须配置 `feishu.oauth_base_url`。Watch 私有凭据保存在服务端私有 Watch 状态中（仅在开启 VikingFS 文件加密时静态加密）。直接编辑纯文本请使用[内容 API](content.md)。
- **非严格首次导入**：`strict=false` 下仅全新空预占的原生目标允许部分提交；零成功文件、根节点/鉴权失败或已有目标更新的任意失败均拒绝整轮导入。嵌套 ZIP 失败以 `bundle.zip/path/to/file` 形式上报。
- **飞书流控与重试**：入队前预检默认关闭，远端权限与内容错误由后台任务返回。后台使用服务端配置（`ov.conf`、账户/集群配置或环境变量）的应用身份，或请求指定服务端应用名单内的 App ID 时，有配置或内置配额的接口共享 AIMD 令牌桶。没有配额的接口、名单外的 App ID、显式 token 和 OAuth 身份只使用有限指数退避，不创建桶。仅自动重试 GET 的限流和瞬态错误，退避最多额外 3 次；单次 API 的准入/重试预算为 60 秒，并遵守服务端恢复时间。`wait=true` 会等待这些后台重试。普通单文档仍可能在提交阶段创建 Understanding 任务；其内部飞书调用不受本机令牌桶控制。

**飞书 QPS 配置**：在启动配置 `ov.conf` 的 `feishu.max_qps` 中，使用官方 SDK 的 `业务域.版本号.资源.方法` 标识覆盖发送上限；所有数值单位均为次/秒，必须是有限正数。配置值优先于内置值，不支持 `default`、自定义别名或 URL 作为键。省略配置时使用内置值；接口没有配置和内置值时走退避。修改后重启服务生效，账户配置和请求 `args` 不能覆盖该集群上限；每个受控应用独立建桶，同一进程内共享。

```json
{
  "feishu": {
    "max_qps": {
      "docx.v1.document_block.list": 4.0,
      "wiki.v2.space_node.list": 1.0,
      "drive.v1.media.download": 2.0
    }
  }
}
```

| 官方标识前缀 | 支持的方法（拼接为 `前缀.方法`） | 内置发送上限 |
|---|---|---|
| `docx.v1.document_block` | `list`、`get` | `list`：4 QPS；`get`：无 |
| `wiki.v2.space_node` | `list` | 80 次/分钟（约 1.333 QPS） |
| `wiki.v2.space` | `get_node` | 无 |
| `drive.v1.file` | `list`、`download` | `download`：4 QPS；`list`：无 |
| `drive.v1.media` | `download` | 无 |
| `drive.v1.export_task` | `create`、`get`、`download` | 无；`create` 不自动重放 |
| `bitable.v1.app_table` | `list` | 无 |
| `bitable.v1.app_table_field` | `list` | 无 |
| `bitable.v1.app_table_record` | `list` | 无 |
| `board.v1.whiteboard_node` | `list` | 无 |
| `board.v1.whiteboard` | `download_as_image` | 无 |

三个内置发送上限比官方配额保留 20% 余量：[文档所有块](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/list) 5 QPS、[Wiki 子节点](https://open.feishu.cn/document/server-docs/docs/wiki-v2/space-node/list) 100 次/分钟、[文件下载](https://open.feishu.cn/document/server-docs/docs/drive-v1/download/download) 5 QPS。表外接口暂不接受 QPS 覆盖；接入时需先登记官方标识和请求路径。旧版 Doc、Sheets v2、Mindnote 等未登记接口使用退避。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "path": "https://example.com/guide.md",
    "to": "viking://resources/guide.md",
    "reason": "User guide",
    "tags": ["team=search", "env=prod"],
    "args": {"parse_mode": "no_split"}
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "status": "success",
    "root_uri": "viking://resources/guide.md",
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a"
  }
}
```

**返回字段**：`status`（原生导入为 `"success"`，Connector 导入为 `"accepted"`，非严格首次导入部分成功为 `"partial"` 并附带 `import_complete: false` 与 `failed_files`）、`root_uri`（目标需在后台确定时，提交响应省略该字段）、`task_id`。不创建 Watch 的飞书导入关闭预检、未传 `to` 且来源名称尚未知时，会在后台读取来源后确定目标；不使用 Understanding 的导入也适用。最终 `root_uri` 从已完成任务的结果中获取。`wait=false` 时 `"success"` 或 `"accepted"` 均不代表处理完成，须轮询 `GET /api/v1/tasks/{task_id}`（见[系统与任务 API](system-and-ops.md)）至 `completed` 并处理 `failed`/`cancelled`（Git 导入阶段含 `queued`、`fetching`、`parsing`、`finalizing`、`processing_queue`）。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`409 CONFLICT`。

**SDK**：Python `client.add_resource(path, to=..., parent=..., wait=..., options=...)` · TypeScript `client.addResource(source, options)` · Go `client.AddResource(ctx, path, opts)`（SDK 自动上传本地文件与目录）。

---

### 上传临时文件

`POST /api/v1/resources/temp_upload` · 权限：`USER / ADMIN`（或一次性签名 MCP 上传令牌）

以 `multipart/form-data` 上传本地文件至服务端临时存储，返回 `temp_file_id` 供 `POST /api/v1/resources`、[Skills API](skills.md) 或 [OVPack API](ovpack.md) 消费。未携带 API Key 而携带签名 MCP 上传令牌时，服务端会在同次请求内完成绑定的资源或 Skill 导入。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `file` | Body | UploadFile | 是 | — | 本地文件（`multipart/form-data`；直接 HTTP 导入本地目录需先打包为 `.zip`） |
| `upload_mode` | Body | string | 否 | `"local"` | `"local"`（单节点）或 `"shared"`（分布式共享存储，返回 `shared_<upload_id>`，上传者本人在 `server.temp_upload.ttl_seconds` 默认 2d 内可重复消费；内容位于用户 temp 桶并按日桶清理） |
| `telemetry` | Body | boolean | 否 | `false` | 是否返回操作遥测数据 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "Authorization: Bearer your-key" \
  -F "file=@./documents/guide.md" \
  -F "upload_mode=shared"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "temp_file_id": "shared_7f3c1b8d4f2e4b1bb0f6e8b2d9a4c123"
  }
}
```

**返回字段**：`temp_file_id`（`local` 模式返回 `upload_<id>.<ext>`，`shared` 模式返回 `shared_<YYYYMMDD>-<uuid>`，传入 `POST /api/v1/resources`）。shared 上传位于 `viking://buckets/temp/{user_id}/{YYYY}/{MM}/{DD}/up-{uuid}/`。`api_key` 模式下该接口仅接受 user/admin API Key，ROOT Key 在解析上传正文前即返回 `403`（`dev` 模式默认 ROOT 仍支持普通上传；ROOT 全量恢复须改用 `POST /api/v1/admin/full-restore/upload`，见 [OVPack API](ovpack.md)）。常见错误：`400 INVALID_ARGUMENT`、`401 UNAUTHENTICATED`、`403 PERMISSION_DENIED`、`413`（超过体积上限）。

**SDK**：本地路径由 Python（`ovcli.conf` 中设置 `upload.mode = "shared"`）、TypeScript 与 Go（`Config{UploadMode: "shared"}`）SDK 自动调用。

## 共享资源操作

以下端点将[文件系统 API](filesystem.md) 的复制、移动与删除严格限定在 `viking://resources/` 子路径内。共享根目录本身、其他命名空间以及含 `.` / `..` 的路径均被拒绝；操作执行身份认证与文件系统 ACL 检查。

### 复制共享资源

`POST /api/v1/resources/cp` · 权限：`USER / ADMIN`

在 `viking://resources/` 下复制共享文件或目录及其关联向量记录。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `from_uri` | Body | string | 是 | — | `viking://resources/` 下的源共享资源 URI |
| `to_uri` | Body | string | 是 | — | `viking://resources/` 下的目标共享资源 URI |
| `recursive` | Body | boolean | 否 | `false` | 复制目录时须设为 `true` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/resources/cp \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "from_uri": "viking://resources/guide.md",
    "to_uri": "viking://resources/guide-copy.md",
    "recursive": false
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "from": "viking://resources/guide.md",
    "to": "viking://resources/guide-copy.md",
    "recursive": false
  }
}
```

**返回字段**：`from`、`to`（规范 URI）、`recursive`。常见错误：`400 INVALID_ARGUMENT`（超出 `viking://resources/` 或复制目录未传 `recursive=true`）、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：仅提供 HTTP 端点（通用文件系统复制见[文件系统 API](filesystem.md)）。

---

### 移动共享资源

`POST /api/v1/resources/mv` · 权限：`USER / ADMIN`

在 `viking://resources/` 内移动或重命名共享文件或目录。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `from_uri` | Body | string | 是 | — | `viking://resources/` 下的源共享资源 URI |
| `to_uri` | Body | string | 是 | — | `viking://resources/` 下的目标共享资源 URI |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/resources/mv \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "from_uri": "viking://resources/guide-copy.md",
    "to_uri": "viking://resources/guide-renamed.md"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "from": "viking://resources/guide-copy.md",
    "to": "viking://resources/guide-renamed.md"
  }
}
```

**返回字段**：`from`、`to`（规范 URI）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：仅提供 HTTP 端点（通用文件系统移动见[文件系统 API](filesystem.md)）。

---

### 删除共享资源

`DELETE /api/v1/resources?uri={uri}` · 权限：`USER / ADMIN`（需 `MANAGE` ACL）

删除 `viking://resources/` 下的子资源，移除关联向量、刷新父目录摘要并同步受影响的 Watch；已有记忆及其 `resource_refs` 会保留。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | — | `viking://resources/` 下的共享资源 URI（禁止删除共享根目录本身） |
| `recursive` | Query | boolean | 否 | `false` | 是否递归删除目录 |
| `wait` | Query | boolean | 否 | `true` | 是否等待删除任务完成；设 `false` 返回异步 `task_id` |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/resources?uri=viking://resources/guide-renamed.md&recursive=false&wait=true" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/guide-renamed.md",
    "estimated_deleted_count": 1,
    "semantic_status": "complete"
  }
}
```

**返回字段**：`uri`（已删除的规范 URI），以及可选的 `estimated_deleted_count`、`semantic_root_uri`、`semantic_status`、`queue_status`，`wait=false` 时附带 `task_id`（通过 `GET /api/v1/tasks/{task_id}` 轮询）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：仅提供 HTTP 端点（通用文件系统删除见[文件系统 API](filesystem.md)）。

## 索引维护

### 重建内容索引

`POST /api/v1/content/reindex` · 权限：`USER / ADMIN`（`api_key` 模式下 `viking://resources/...` 需 `ADMIN`；`USER` 仅可重建自身 `viking://user/<user_id>/...` 或个人目录别名 `viking://~/...`；`ROOT` 不可访问租户级数据接口）

校验并修复已有 `viking://` 内容的语义产物和/或向量索引，不导入新文件。请求体忽略未知字段。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | — | 目标 Viking URI（先解析路径变量）。支持 `viking://`、`viking://user`、`viking://user/<user_id>`、`viking://resources/...`、`viking://user/<user_id>/memories/...`、`viking://user/<user_id>/skills/...`（拒绝或跳过 session） |
| `mode` | Body | string | 否 | `"vectors_only"` | `"vectors_only"` 按内容指纹修复缺失/过期的 L0/L1/L2 向量，不重写摘要；`"semantic_and_vectors"` 刷新 `.abstract.md`/`.overview.md` 与向量 |
| `wait` | Body | boolean | 否 | `true` | 是否等待完成；设 `false` 返回异步任务（`task_type="admin_reindex"`） |
| `force` | Body | boolean | 否 | `false` | 跳过指纹比对，强制重建范围内全部 resource/skill 文件与目录层级 |
| `recursive` | Body | boolean | 否 | `true` | 是否递归处理下级（resource/skill 目录设 `false` 仅重建自身 L0/L1；命名空间重建须为 `true`） |
| `tags` | Body | string[] | 否 | `null` | 写入成功重建记录的检索标签；省略或 `[]` 配 `replace` 保留已有标签 |
| `tag_mode` | Body | string | 否 | `"replace"` | `"replace"`、`"append"` 或 `"clear"`（`clear` 清除已有标签并忽略 `tags`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/content/reindex \
  -H "Authorization: Bearer your-admin-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uri": "viking://resources",
    "mode": "vectors_only",
    "wait": false,
    "force": true,
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources",
    "mode": "vectors_only",
    "object_type": "resource",
    "status": "accepted",
    "task_id": "tsk_01j9x"
  }
}
```

**返回字段**：`wait=false` 返回 `status: "accepted"` 与 `task_id`（`task_type="admin_reindex"`；轮询 `GET /api/v1/tasks/{task_id}` 或用 `GET /api/v1/tasks?task_type=admin_reindex&resource_id=viking://resources` 列出）。`wait=true` 返回 `status: "completed"`、`uri`、`object_type`、`mode`、`scanned_records`、`rebuilt_records`、`deleted_records`、`unsupported_records`（无摘要且无可用兜底向量的非文本文件）、`failed_records`、`duration_ms` 及 `warnings`。仅在存储与向量两端均完整读取（最多重试 3 次）后才清理孤儿向量；Memory 重建使用原文件 L2 并清理历史 `#chunk_NNNN` 记录；子树标签更新非事务性。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`（直接目标缺失时请对存在的父范围重建以清理残留）、`409 CONFLICT`（同一 URI 与归属者存在并发重建）。

**SDK**：Python `client.reindex(uri, mode=..., wait=..., recursive=..., force=..., options=...)` · TypeScript `client.reindex(uri, options)` · Go `client.Reindex(ctx, uri, opts)`（传非 `nil` 的 `ReindexOptions` 时 `Wait` 采用 Go 零值 `false`；传 `nil` 才采用 `wait=true`）。

## 资源 Watch

管理通过 `POST /api/v1/resources`（`watch_interval > 0`）创建的定时同步任务：
- **目标占用**：同账号内同一解析目标只允许一个原生 Watch，即使已暂停也占用（冲突返回 `409 CONFLICT`）。Connector Watch 可与任意 Watch 共享目标且不阻塞 `mkdir`/`rm`/`mv`/`cp`；运行中的原生 Watch 保持占用保护直至当前轮次结束。
- **双键定位**：所有单任务端点支持路径 `{task_id}`（可选 `?to_uri=` 交叉校验，不一致返回 `400`）或 `?to_uri={to_uri}`（多个可访问 Watch 共享目标时返回 `409 CONFLICT`）。任务不存在或无权访问均返回 `404`。
- **生命周期**：重新导入不会更新或恢复已有 Watch；暂停（`is_active: false`）保留 `watch_interval` 且仍允许手动 `trigger`；删除 Watch 仅移除定时计划，保留已导入资源。请通过 REST `/api/v1/watches` 或 `ov task watch` 管理 Watch（MCP 的 `add_resource` 传 `watch_interval > 0` 仍可创建 Watch）。

### 列出或按 URI 查询 Watch

`GET /api/v1/watches` · 权限：`USER / ADMIN`

列出可见的 Watch 任务（支持按时间倒序游标分页），或按 `to_uri` 查询单个 Watch 任务。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `active_only` | Query | boolean | 否 | `false` | 仅返回 `is_active=true` 的任务（翻页时须保持一致；`to_uri` 查询同样生效） |
| `to_uri` | Query | string | 否 | — | 按目标 URI 直接在 `result` 返回单个任务对象（与 `limit`/`cursor` 混用返回 `400`；多匹配返回 `409`） |
| `limit` | Query | integer | 否 | — | 每页条数 `1–200`，启用游标分页（按 `created_at DESC, task_id DESC`） |
| `cursor` | Query | string | 否 | — | 上一页返回的 `next_cursor`（省略 `limit` 时默认每页 100 条；非法游标返回 `400`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/watches?active_only=true&limit=100" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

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
        "parent_uri": "viking://resources",
        "reason": "keep documentation current",
        "instruction": "",
        "watch_interval": 30,
        "build_index": true,
        "summarize": false,
        "processing_mode": "semantic_and_vectors",
        "processor_kwargs": {},
        "created_at": "2026-07-24T10:00:00",
        "last_execution_time": null,
        "last_task_id": null,
        "last_status": null,
        "last_error": null,
        "next_execution_time": "2026-07-24T10:30:00",
        "is_active": true,
        "account_id": "default",
        "user_id": "default",
        "original_role": "user"
      }
    ],
    "total": 1,
    "has_more": false,
    "next_cursor": null
  }
}
```

**返回字段**：未分页返回 `{tasks, total}`；分页附带 `has_more` 与 `next_cursor`；传 `to_uri` 直接返回单个任务对象。`source_type` 优先返回显式 Connector `add_type`，否则为 `feishu`/`git`/`url`/`local`（历史任务为 `null`）。`last_status` 取 `completed`/`failed`/`cancelled`；`last_error` 为脱敏错误信息（≤ 500 字符）。常见错误：`400 INVALID_ARGUMENT`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：Python `client.list_watches(active_only=..., to_uri=...)` · TypeScript `client.listWatches(options)` · Go `client.ListWatches(ctx, opts)`

---

### 按 ID 查询 Watch

`GET /api/v1/watches/{task_id}` · 权限：`USER / ADMIN`

按任务 ID 获取单个 Watch 任务详情，可选用 `to_uri` 交叉校验。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | — | Watch 任务 ID |
| `to_uri` | Query | string | 否 | — | 可选交叉校验；须与该任务的 `to_uri` 一致，否则返回 `400 INVALID_ARGUMENT` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/watches/7f02e980-8df9-4f27-a570-4d8428cbed8a" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "path": "https://example.com/guide.md",
    "source_type": "url",
    "to_uri": "viking://resources/guide.md",
    "watch_interval": 30,
    "is_active": true,
    "last_execution_time": "2026-07-24T10:30:05",
    "last_task_id": "tsk_01j9y",
    "last_status": "completed",
    "last_error": null,
    "next_execution_time": "2026-07-24T11:00:05"
  }
}
```

**返回字段**：直接在 `result` 返回单个 Watch 任务对象（字段同[列出或按 URI 查询 Watch](#列出或按-uri-查询-watch)）。常见错误：`400 INVALID_ARGUMENT`（`to_uri` 不匹配）、`404 NOT_FOUND`。

**SDK**：Python `client.get_watch(task_id, to_uri=...)` · TypeScript `client.getWatch(taskId, toUri)` · Go `client.GetWatch(ctx, taskID, toURI)`

---

### 按 ID 更新 Watch

`PATCH /api/v1/watches/{task_id}` · 权限：`USER / ADMIN`

按 `task_id` 部分更新 Watch 配置。未传字段保留原值；未知字段返回 `400 INVALID_ARGUMENT`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | — | Watch 任务 ID |
| `to_uri` | Query | string | 否 | — | 可选交叉校验；须与该任务的 `to_uri` 一致 |
| `watch_interval` | Body | float | 否 | — | 新周期（分钟，须 `> 0`；暂停并保留周期请用 `is_active: false`） |
| `is_active` | Body | boolean | 否 | — | 暂停（`false`）或恢复（`true`），不影响 `watch_interval` |
| `reason` | Body | string | 否 | — | 更新记录原因 |
| `instruction` | Body | string | 否 | — | 更新语义处理指令 |
| `credential_state` | Body | object | 否 | — | 仅托管 Connector 控制面提交的凭据状态通知（含 `account_id`、`resource_id`、`user_id`、`ov_user_id`、`ov_account_id`、`type`、`platform`、正整数 `version` 及布尔 `authorized`），不可与上述字段组合 |

**请求示例**

```bash
curl -X PATCH "http://localhost:1933/api/v1/watches/7f02e980-8df9-4f27-a570-4d8428cbed8a" \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{"is_active": false}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "watch_interval": 30,
    "is_active": false,
    "next_execution_time": "2026-07-24T11:00:05"
  }
}
```

**返回字段**：直接在 `result` 返回更新后的 Watch 任务对象。本轮已预占执行期间提交的修改将在下一轮生效。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.update_watch(task_id=..., watch_interval=..., is_active=..., reason=..., instruction=...)` · TypeScript `client.updateWatch({ taskId }, changes)` · Go `client.UpdateWatch(ctx, UpdateWatchOptions{TaskID: ..., ...})`

---

### 按 URI 更新 Watch

`PATCH /api/v1/watches?to_uri={to_uri}` · 权限：`USER / ADMIN`

按 `to_uri` 部分更新绑定的唯一可访问 Watch。若多个可访问 Watch 共享同一目标，返回 `409 CONFLICT`（改用[按 ID 更新 Watch](#按-id-更新-watch)）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `to_uri` | Query | string | 是 | — | Watch 目标 Viking URI |
| `watch_interval` | Body | float | 否 | — | 新周期（分钟，须 `> 0`） |
| `is_active` | Body | boolean | 否 | — | 暂停（`false`）或恢复（`true`），不影响 `watch_interval` |
| `reason` | Body | string | 否 | — | 更新记录原因 |
| `instruction` | Body | string | 否 | — | 更新语义处理指令 |
| `credential_state` | Body | object | 否 | — | 仅托管 Connector 控制面提交的凭据状态通知，不可与上述字段组合 |

**请求示例**

```bash
curl -X PATCH "http://localhost:1933/api/v1/watches?to_uri=viking://resources/guide.md" \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{"watch_interval": 60, "is_active": true}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "watch_interval": 60,
    "is_active": true,
    "next_execution_time": "2026-07-24T11:30:05"
  }
}
```

**返回字段**：直接在 `result` 返回更新后的 Watch 任务对象。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：Python `client.update_watch(to_uri=..., watch_interval=..., is_active=..., reason=..., instruction=...)` · TypeScript `client.updateWatch({ toUri }, changes)` · Go `client.UpdateWatch(ctx, UpdateWatchOptions{ToURI: ..., ...})`

---

### 按 ID 删除 Watch

`DELETE /api/v1/watches/{task_id}` · 权限：`USER / ADMIN`

按任务 ID 删除 Watch 定时计划，不删除已导入的资源内容。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | — | Watch 任务 ID |
| `to_uri` | Query | string | 否 | — | 可选交叉校验；须与该任务的 `to_uri` 一致 |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/watches/7f02e980-8df9-4f27-a570-4d8428cbed8a" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "deleted": true
  }
}
```

**返回字段**：`task_id`、`to_uri`、`deleted`（`true`）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`。

**SDK**：Python `client.delete_watch(task_id=...)` · TypeScript `client.deleteWatch({ taskId })` · Go `client.DeleteWatch(ctx, WatchRef{TaskID: ...})`

---

### 按 URI 删除 Watch

`DELETE /api/v1/watches?to_uri={to_uri}` · 权限：`USER / ADMIN`

按 `to_uri` 删除绑定的唯一可访问 Watch 定时计划，不删除已导入内容。多个可访问 Watch 共享目标时返回 `409 CONFLICT`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `to_uri` | Query | string | 是 | — | Watch 目标 Viking URI |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/watches?to_uri=viking://resources/guide.md" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "deleted": true
  }
}
```

**返回字段**：`task_id`、`to_uri`、`deleted`（`true`）。常见错误：`400 INVALID_ARGUMENT`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：Python `client.delete_watch(to_uri=...)` · TypeScript `client.deleteWatch({ toUri })` · Go `client.DeleteWatch(ctx, WatchRef{ToURI: ...})`

---

### 按 ID 触发 Watch

`POST /api/v1/watches/{task_id}/trigger` · 权限：`USER / ADMIN`

按 `task_id` 立即提交或复用一次后台刷新任务；Watch 处于暂停状态时也可手动触发。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | — | Watch 任务 ID |
| `to_uri` | Query | string | 否 | — | 可选交叉校验；须与该任务的 `to_uri` 一致 |

**请求示例**

```bash
curl -X POST "http://localhost:1933/api/v1/watches/7f02e980-8df9-4f27-a570-4d8428cbed8a/trigger" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "scheduled": true
  }
}
```

**返回字段**：`task_id`、`to_uri`、`scheduled`（`true` 仅表示已提交或复用后台执行，不代表导入完成）。请重新查询 `GET /api/v1/watches/{task_id}` 直至 `last_execution_time` 更新，再查看 `last_status`、`last_task_id` 与 `last_error`。常见错误：`400 INVALID_ARGUMENT`、`404 NOT_FOUND`。

**SDK**：Python `client.trigger_watch(task_id=...)` · TypeScript `client.triggerWatch({ taskId })` · Go `client.TriggerWatch(ctx, WatchRef{TaskID: ...})`

---

### 按 URI 触发 Watch

`POST /api/v1/watches/trigger?to_uri={to_uri}` · 权限：`USER / ADMIN`

按 `to_uri` 为绑定的唯一可访问 Watch 立即提交或复用一次后台刷新。多个可访问 Watch 共享目标时返回 `409 CONFLICT`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `to_uri` | Query | string | 是 | — | Watch 目标 Viking URI |

**请求示例**

```bash
curl -X POST "http://localhost:1933/api/v1/watches/trigger?to_uri=viking://resources/guide.md" \
  -H "Authorization: Bearer your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "scheduled": true
  }
}
```

**返回字段**：`task_id`、`to_uri`、`scheduled`（`true` 仅表示已提交或复用后台执行，不代表导入完成）。请重新查询 `GET /api/v1/watches/{task_id}` 直至 `last_execution_time` 更新，再查看 `last_status`、`last_task_id` 与 `last_error`。常见错误：`400 INVALID_ARGUMENT`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：Python `client.trigger_watch(to_uri=...)` · TypeScript `client.triggerWatch({ toUri })` · Go `client.TriggerWatch(ctx, WatchRef{ToURI: ...})`

## 相关文档

- [内容 API](content.md) · [HTTP API 与 SDK 约定](overview.md) · [系统与任务 API](system-and-ops.md)
- [文件系统 API](filesystem.md) · [ACL API](acl.md) · [资源数据组织指南](../../features/resources.md)
