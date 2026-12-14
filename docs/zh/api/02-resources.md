# 资源管理

向 OpenViking 导入外部知识、暂存本地上传文件，以及在 `viking://resources/` 下复制、移动或删除共享资源。认证请求头、通用响应信封、错误码和异步任务轮询见[SDK、HTTP 与 CLI 约定](01-overview.md)；目录规范见[数据组织指引](../guides/23-data-organize.md)；Watch 管理见 [Watch](15-watches.md)；数据包导入导出见 [OVPack](14-ovpack.md)。

## 端点一览

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/resources` | 从远程 URL 或 `temp_file_id` 导入资源 |
| POST | `/api/v1/resources/temp_upload` | 暂存本地上传文件并返回 `temp_file_id` |
| POST | `/api/v1/resources/cp` | 在 `viking://resources/` 下复制共享资源 |
| POST | `/api/v1/resources/mv` | 在 `viking://resources/` 下移动或重命名共享资源 |
| DELETE | `/api/v1/resources?uri={uri}` | 删除 `viking://resources/` 下的共享资源 |

## 资源类型

| 类别 | 来源 / 扩展名 | 说明 |
|---|---|---|
| 文档 | `.pdf`（本地 / MinerU）、`.md`/`.markdown`/`.mdown`/`.mkd`、`.html`/`.htm`、`.doc`/`.docx`/`.docm`/`.odt`/`.rtf`、`.txt`/`.text`、`.epub` | 将文档（Office/EPUB 由 `anydoc` 提取正文、标题、表格与嵌入图片）转为结构化 Markdown |
| 表格与演示 | `.xlsx`/`.xls`/`.xlsm`/`.xlsb`/`.ods`/`.csv`、`.pptx`/`.ppt`/`.pptm`/`.pps`/`.ppsx`/`.ppsm`/`.pot`/`.odp` | 基于 `anydoc` 将工作表转为 Markdown 表格，将幻灯片与图片提取为 Markdown |
| 代码与 Git | `*.py`/`*.js`/Go/Rust/Java/…、`git://…`、`https://github.com/{org}/{repo}`（含 GitLab/Bitbucket 及 `/raw/{branch}/{path}`）、本地目录 / `.zip` | 遵循根目录与子目录 `.gitignore`；自动过滤 `.git`、`node_modules` 等目录 |
| 媒体 | 图片（`.jpg`/`.png`/`.gif`…）、视频（`.mp4`/`.avi`/`.mov`…）、音频（`.mp3`/`.wav`/`.m4a`…） | 校验并保存原文件；可选 VLM 内容理解在语义处理阶段执行且默认关闭（`vlm.media.enabled=false`，非内置 Whisper 或本地关键帧提取；见[服务端配置](../configuration/01-server.md)） |
| 飞书 / Lark | `doc`/`docx`、`wiki`、`sheets`、`bitable`、`mindnote`/`mindnotes`、`slides`、云盘文件与目录 | Wiki 默认仅导入入口文档，`args.feishu_recursive=true` 可递归子节点；默认使用服务端 `FEISHU_APP_ID`/`FEISHU_APP_SECRET`；Mindnote 要求 `mindnote:node:read` |
| 网页（递归爬虫） | `https://host/path` | 默认仅抓入口页；`args.depth > 0` 沿同域链接 BFS 展开并受 `args.max_pages` 限制（`trafilatura` 抽取 Markdown）。默认跳过下载链接（`skip_download_links=true`）避免导入 `llms.txt` 等伴随文件；`include_paths`/`exclude_paths` 按**路径前缀**匹配 |
| 整站导入 | `sitemap.xml`、`sitemap-index.xml`、`rss.xml`、`atom.xml`、`/feed`，或裸域名 + `args.site=true` | 有界、非递归导入至 `viking://resources/<host>`，受 `parsers.webfeed` 约束（`max_pages`、`max_concurrency`、`politeness_delay`、`same_host_only`、`respect_robots=true`、`max_depth`）。支持 `watch_interval` 自动同步增删页面 |

站点索引 URL 与 `args.site=true` 走整站导入；Git 托管平台 URL 走代码导入。添加单个首页（未带 `args.site`）不会自动抓取全站，仅可能返回一行提示。

## 处理流程与定时更新规则

- **处理阶段**：`源输入 -> 解析（Parse） -> 资源树构建（TreeBuilder） -> 持久化（AGFS，生命周期锁） -> 语义处理（SemanticQueue 生成 L0/L1 与向量）`。
- **路由与等待**：满足条件的请求交由标准流水线外的 Connector 处理（要求精确 `to`，不支持 `wait=true`；`tos://` 不回退内置 Accessor；Git 携带 Connector 专用凭据时禁止回退）。其余请求中，[`parser_api`](../configuration/01-server.md) 选中的格式仅替换 Parse 阶段为外部 Understanding（已由 Accessor 归一化为 Markdown 的飞书文档跳过外部解析）。标准流水线中 `wait=true` 仅等待本次导入，HTTP 超时不代表导入取消；旧 `timeout` 参数已废弃并被忽略。
- **异步（`wait=false`）行为**：Git 仓库在 preflight 并预占 `root_uri` 后立即返回 `task_id`（阶段含 `queued`、`fetching`、`parsing`、`finalizing`、`processing_queue`）。外部 Understanding 导入也可在解析前返回（飞书直达导入可能待解析出标题后才有 `root_uri`）。其他内置解析导入会先完成解析与落盘，再用 `task_id` 跟踪语义与向量队列。
- **Watch 占用与调度**：为可重读来源（URL、Git、飞书、sitemap/feed；不含 `temp_file_id` 或本地 SDK 快照上传）设置 `watch_interval > 0` 即可创建定时任务，由 `WatchScheduler` 每 60 秒轮询。同一账号内同一解析目标至多允许一个原生 Watch（暂停后仍占用，冲突返回 `409`）。Connector Watch 不参与互斥，可共享目标，每次导入创建独立任务（待首次导入落盘后调度）。重新导入不会更新或恢复已有 Watch，请使用 [Watch API](15-watches.md)。原生导入显式传 `to` 且 `watch_interval <= 0` 会暂停该目标唯一可访问的 Watch（存在多个返回 `409`）；一次性 Connector 导入不影响已有 Watch。私有凭据与状态存于 `viking://resources/.watch_tasks.json`（对 API/CLI/MCP 隐藏；仅在开启 VikingFS 文件加密时静态加密）。

## 资源导入

<a id="add-resource"></a>

### 添加资源

`POST /api/v1/resources` · 权限：`USER / ADMIN`

从远程 URL（`path`）或已上传临时文件（`temp_file_id`）导入资源，构建 AGFS 目录树、执行入库后语义/向量处理，并可选创建定时 Watch。裸 HTTP 不接受宿主机本地路径，本地文件须先通过[上传临时文件](#temp-upload)暂存。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `path` | Body | string | 条件必填 | — | 远程 URL（`http`/`https`/`git`/`tos://`），与 `temp_file_id` 互斥 |
| `temp_file_id` | Body | string | 条件必填 | — | `temp_upload` 返回的 ID。一次性快照，不能与 `watch_interval > 0` 组合 |
| `to` | Body | string | 否 | — | 最终目标 URI（缺失则创建，存在则刷新并清理本次未生成的旧文件），与 `parent` 互斥 |
| `parent` | Body | string | 否 | — | 父级目录 URI，资源置于其下，与 `to` 互斥 |
| `as_item` | Body | boolean | 否 | `false` | 将新导入目录声明为 [Item](06-retrieval.md#item-search-preview) 或复用已有 Item 根（仅商业版 VikingDB，目标须为目录） |
| `item_attrs` | Body | object | 否 | 省略 | 附加在 Item 根上的字符串键值对，要求 `as_item=true` |
| `create_parent` | Body | boolean | 否 | `false` | 父目录不存在时自动创建 |
| `add_type` | Body | string | 否 | `null` | 显式指定 Connector 类型；要求同时传 `path` 和精确 `to`，禁止与 `parent` 或 `temp_file_id` 合用 |
| `source_name` | Body | string | 否 | `null` | 来源显示名；上传文件省略时使用原始文件名 |
| `reason` | Body | string | 否 | `""` | 非空时用原因、资源 URI、来源名和目录摘要（不读全文）走常规记忆提取，将资源引用写入现有记忆类型（`entities`/`events`/`preferences`）；删除资源后引用仍保留 |
| `instruction` | Body | string | 否 | `""` | 语义提取处理指令（实验特性） |
| `wait` | Body | boolean | 否 | `false` | 是否等待语义处理与向量化完成后返回 |
| `timeout` | Body | number | 否 | `null` | 已废弃：仅为兼容保留并忽略；请在客户端配置 HTTP 超时 |
| `strict` | Body | boolean | 否 | `false` | `false` 仅允许全新空原生目标部分成功；更新已有目标遇读取/解析失败始终失败 |
| `ignore_dirs` | Body | string | 否 | `null` | 逗号分隔的忽略目录名 |
| `include` | Body | string | 否 | `null` | 包含的文件 glob 模式 |
| `exclude` | Body | string | 否 | `null` | 排除的文件 glob 模式 |
| `directly_upload_media` | Body | boolean | 否 | `true` | 是否直接上传媒体文件 |
| `preserve_structure` | Body | boolean | 否 | `null` | 是否保留原始目录结构 |
| `args` | Body | object | 否 | `{}` | 来源/解析器专用参数（见下表）。核心字段（`path`、`to`、`watch_interval`、`include` 及原生导入的 `exclude`）禁止放入 `args` |
| `watch_interval` | Body | number | 否 | `0` | 定时更新间隔（分钟）；`> 0` 绑定显式 `to` 或返回的 `root_uri`（均不稳定则报错） |
| `is_active` | Body | boolean | 否 | `true` | Watch 初始状态；`false` 要求 `watch_interval > 0` 且指定 `to` 或 `parent`（`parent` 支持原生飞书/Git；Connector 仍须精确 `to`），首次导入仍执行一次 |
| `processing_mode` | Body | string | 否 | `"semantic_and_vectors"` | `"semantic_and_vectors"` 生成 `.abstract.md`/`.overview.md` 与向量；`"vectors_only"` 跳过 VLM 摘要，刷新时保留已有语义产物/向量，仅向量化当前非隐藏文件并清理已删文件 detail 向量 |
| `tags` | Body | string[] | 否 | `null` | 随生成向量记录写入的显式 `key=value` 检索标签（按首个 `=` 切分，允许值含 `=`，保留输入大小写，去空格并按大小写敏感 key 去重）。`replace` 配空数组不修改；响应不返回 `tags_result` |
| `tag_mode` | Body | string | 否 | `"replace"` | `"replace"` 覆盖、`"append"` 按 key 合并、`"clear"` 清空已有标签且无需传 `tags`（忽略传入值） |
| `acl` | Body | object | 否 | `null` | 最终导入根节点的直接 ACL（需 `MANAGE` 权限）；省略保留已有权限，见 [ACL API](12-acl.md) |
| `telemetry` | Body | boolean/object | 否 | `false` | 是否在响应中返回操作遥测信息 |

**来源专用参数 `args`**

| 来源 | 支持的 `args` 字段 |
|---|---|
| 解析控制 | `parse_mode`：`"default"` 或 `"no_split"`（正常转为 Markdown 但不拆分正文；单文件省略 `to` 且仅产出一个可见文件时直接写入父目录，不建同名目录；配置为 Understanding 的目录文件自动回退原生解析；相对链接按 no-split 布局解析） |
| HTTPS Git | `branch`、`commit`、`auth_config: {"username": "oauth2", "token": "..."}`（仅 TLS，拒绝明文 HTTP 与带鉴权重定向；`watch_interval <= 0` 仅本次使用，`> 0` 存入 Watch 私有状态；轮换 PAT 需重建 Watch；优先于 URL 内嵌凭据；生产环境须关闭诊断请求体 dump） |
| 私有 TOS | 二选一传入 `tos_signature`（`X-Tos-Signature`）或 `tos_access`（`X-Tos-Access`），仅用于本次 HEAD/GET 快照抓取且不持久化。TOS Connector 另支持 `args.exclude` 与 `args.tos_prefix` 组合 |
| 网页 / 整站 | `depth`、`max_pages`、`include_paths`、`exclude_paths`、`allow_external_links`、`skip_download_links`、`site`（`true`/`false`） |
| 飞书 / Lark | `feishu_access_token`（一次性用户 token）、`feishu_refresh_token`（配 `watch_interval > 0`，由匹配的服务端 `FEISHU_APP_ID`/`FEISHU_APP_SECRET` 或 `ov.conf` 刷新）、`feishu_app_id`（需宿主通过 `set_feishu_client_assertion_provider_factory` 注入 Client Assertion Provider，不借用 Account 默认 Secret）、`lark_file: {"tenant_access_token": "..."}`（一次性单文档，与用户 token 互斥）、`feishu_recursive`（Wiki 子节点）、`feishu_max_download_bytes`（默认 1 GiB/次）。Slides 导出为 PPTX（超时 120s）；Mindnote 图片需 `docs:document.media:download`（不可用时保留正文与原图链接）；私有域名须配置 `feishu.oauth_base_url` |

**约束说明**：
- **目标 URI 与权限**：支持 `viking://resources/...`、个人目录别名（~）`viking://~/resources/...`、`viking://user/{user_id}/resources/...` 与 `viking://user/{user_id}/peers/{peer_id}/resources/...`（`user_id`/`peer_id` 须为不含 `/`、`.`、`..`、`:`、`+` 的单段标识；拒绝无 uid 的 `viking://user/resources/...`）。省略 `to` 和 `parent` 时依次回退用户 `add_targets.resource_uri` 与 `server.user_config_defaults.add_targets.resource_uri`。入队前校验写权限；不可读冲突自动追加 `_1`、`_2`。直接编辑纯文本请用 [content/write](12-content.md#write)。
- **非严格首次原生导入（`strict=false`）**：仅在目标锁内确认新预约、无业务/摘要内容且账号级向量清单为空（即使 `build_index=false` 也按 fail-closed 校验）时，允许部分提交（`status="partial"`、`import_complete=false`、`meta.failed_files`；嵌套 ZIP 失败报 `bundle.zip/path/to/file`）。零成功、认证/根失败、部分成功后的重试或任何已有目标更新失败均拒绝本轮，不改动旧正文/标签/索引/ACL。Watch 首次部分成功不推进源 checkpoint，后续刷新均按更新处理。
- **CLI 轮询**：`ov add-resource --wait` 只提交一次并无总时限轮询（对超时/网络/429/502/503/504 最多连续重试 10 次；Ctrl+C 仅退出 `130`，不取消后台任务）。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "path": "https://example.com/guide.md",
    "to": "viking://resources/guide.md",
    "reason": "User guide documentation",
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace",
    "args": {"parse_mode": "no_split"}
  }'
```

**返回示例**

默认异步提交响应（`wait=false`）：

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

轮询 `GET /api/v1/tasks/{task_id}` 完成后的任务结果（`task_type="add_resource"`，`resource_id=root_uri`）：

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "task_type": "add_resource",
    "status": "completed",
    "resource_id": "viking://resources/guide",
    "result": {
      "status": "success",
      "root_uri": "viking://resources/guide",
      "queue_status": {
        "Embedding": {"processed": 11, "requeue_count": 0, "error_count": 0, "errors": []}
      },
      "context_count": 11
    }
  }
}
```

**返回字段**：`status`（原生 `"success"`、Connector `"accepted"`、不完整首次原生导入 `"partial"`——`wait=false` 时均不代表完成）、`root_uri`、`task_id`（`wait=false` 时返回，通过[后台任务](17-tasks.md)轮询）、`temp_uri`、`source_path`、`meta`、`errors`、`warnings`、`queue_status`（按队列返回 `processed`、`requeue_count`、`error_count`、`errors`）、`memory_linking`（`status="accepted"` 表示记忆提交已入队，轮询 `commit_task_id`）、`context_count`（本次任务写入嵌入成功的上下文数；服务端在持久化前重启时省略）。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`409 CONFLICT`、`503 UNAVAILABLE`、`504 DEADLINE_EXCEEDED`。

**SDK**：Python `client.add_resource(path, to=None, parent=None, wait=False, options={"reason": ..., "processing_mode": ..., "watch_interval": ..., "tags": ..., "tag_mode": ..., "args": ...})` · TypeScript `client.addResource(source, { to, parent, wait, reason, processingMode, watchInterval, tags, tagMode, args })` · Go `client.AddResource(ctx, path, &openviking.AddResourceOptions{To, Parent, Wait, Reason, ProcessingMode, WatchInterval, Tags, TagMode, Args})`（三个 SDK 均自动上传本地文件与目录）。

---

<a id="watch-management监控任务管理"></a><a id="add_skill"></a><a id="temp-upload"></a>

### 上传临时文件

`POST /api/v1/resources/temp_upload` · 权限：`USER / ADMIN`（或一次性签名 MCP 上传令牌）

通过 `multipart/form-data` 上传本地文件到服务端临时存储并返回 `temp_file_id`，供[添加资源](#add-resource)、[技能](04-skills.md)或 [OVPack](14-ovpack.md) 消费。使用签名 MCP 上传令牌时，服务端会在本次请求内直接完成绑定的资源或技能导入。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `file` | Body | UploadFile | 是 | — | 上传文件（`multipart/form-data`；裸 HTTP 导入本地目录需先打包 `.zip`） |
| `upload_mode` | Body | string | 否 | `"local"` | `"local"`（单节点）或 `"shared"`（分布式共享存储，返回 `shared_<upload_id>`，同账号在 `server.temp_upload.ttl_seconds` 默认 12 小时内可重复消费；内部落盘 `viking://upload/<created_at_ms>-<uuid>/` 含 `content` 与 `meta`，新上传时按创建时间戳懒清理过期目录） |
| `telemetry` | Body | boolean | 否 | `false` | 是否返回操作遥测信息 |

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
  },
  "telemetry": {
    "operation_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

**返回字段**：`temp_file_id`（`local` 模式为 `upload_<id>.<ext>`，`shared` 模式为 `shared_<upload_id>`）、可选 `telemetry`。常见错误：`400 INVALID_ARGUMENT`、`401 UNAUTHENTICATED`、`413`（签名上传超过体积上限）。

**SDK**：本地路径由 Python（`ovcli.conf` 设置 `upload.mode = "shared"`）、TypeScript（`client.addResource(source, ...)`）、Go（`openviking.Config{UploadMode: "shared"}`）与 `ov` CLI（`OPENVIKING_UPLOAD_MODE=shared`）自动调用。

## 共享资源操作

以下接口将对应的[文件系统](03-filesystem.md)操作限定在 `viking://resources/` 子路径内。共享根目录本身、其他命名空间及含 `.` / `..` 的路径段均被拒绝，并执行认证与文件系统 ACL 校验。

### 复制共享资源

`POST /api/v1/resources/cp` · 权限：`USER / ADMIN`

在 `viking://resources/` 子树内复制文件或目录及其向量记录；覆盖、合并与回滚行为与[文件系统复制](03-filesystem.md)一致。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `from_uri` | Body | string | 是 | — | `viking://resources/` 下的源 URI |
| `to_uri` | Body | string | 是 | — | `viking://resources/` 下的目标 URI |
| `recursive` | Body | boolean | 否 | `false` | 复制目录时必须为 `true` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/resources/cp \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{"from_uri": "viking://resources/guide.md", "to_uri": "viking://resources/guide-copy.md", "recursive": false}'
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

**返回字段**：`from`、`to`、`recursive`。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：仅支持 HTTP（通用文件系统复制见[文件系统](03-filesystem.md)）。

---

### 移动或重命名共享资源

`POST /api/v1/resources/mv` · 权限：`USER / ADMIN`

在 `viking://resources/` 子树内移动或重命名资源，命名空间与权限校验与复制一致。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `from_uri` | Body | string | 是 | — | `viking://resources/` 下的源 URI |
| `to_uri` | Body | string | 是 | — | `viking://resources/` 下的目标 URI |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/resources/mv \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{"from_uri": "viking://resources/guide-copy.md", "to_uri": "viking://resources/guide-renamed.md"}'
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

**返回字段**：`from`、`to`。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：仅支持 HTTP（通用文件系统移动见[文件系统](03-filesystem.md)）。

---

### 删除共享资源

`DELETE /api/v1/resources?uri={uri}` · 权限：`USER / ADMIN`（需 `MANAGE` 权限）

删除 `viking://resources/` 下的资源，同时清除关联向量记录、刷新父目录语义元数据并同步受影响的 Watch。已有记忆（包括导入时由 `reason` 生成的记忆）保留其内容和 `resource_refs`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Query | string | 是 | — | 要删除的 `viking://resources/` 子 URI（不允许删除共享根） |
| `recursive` | Query | boolean | 否 | `false` | 是否递归删除目录 |
| `wait` | Query | boolean | 否 | `true` | 是否等待删除任务完成 |

**请求示例**

```bash
curl -X DELETE "http://localhost:1933/api/v1/resources" \
  -H "Authorization: Bearer your-key" \
  --get \
  --data-urlencode "uri=viking://resources/guide-renamed.md" \
  --data-urlencode "recursive=false" \
  --data-urlencode "wait=true"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/guide-renamed.md"
  }
}
```

**返回字段**：`uri`、可选 `task_id`（`wait=false` 时返回，通过[后台任务](17-tasks.md)跟踪）。常见错误：`400 INVALID_ARGUMENT`/`INVALID_URI`、`403 PERMISSION_DENIED`、`404 NOT_FOUND`、`409 CONFLICT`。

**SDK**：仅支持 HTTP（通用文件系统删除见[文件系统](03-filesystem.md)）。

## 相关文档

- [文件系统](03-filesystem.md) · [内容](12-content.md) · [Watch](15-watches.md) · [技能](04-skills.md) · [检索](06-retrieval.md)
- [OVPack 指南](../guides/09-ovpack.md) · [OpenViking Assets](../guides/18-openviking-assets.md)
