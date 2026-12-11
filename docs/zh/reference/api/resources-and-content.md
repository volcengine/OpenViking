---
description: 导入与管理资源、读取 L0/L1/L2 内容，以及配置资源定时 Watch 同步的 HTTP API 参考。
---

# 资源、内容与 Watch API

导入与管理资源、读取 L0/L1/L2 内容，以及配置资源定时 Watch 同步的 HTTP API 参考。

---

## 资源管理

资源是 Agent 可以引用的外部知识。本页介绍资源导入、定时更新和临时文件上传。目录规划见[数据组织指引](../../guides/features/resources.md)，数据包导出与导入见 [OVPack](snapshots-and-ovpack.md)。

### 核心概念

#### 资源类型

OpenViking 支持多种资源类型，按照功能分类如下：

**文档类**

| 类型 | 扩展名 | 说明 |
|------|--------|------|
| PDF | `.pdf` | 支持本地解析和 MinerU API 转换 |
| Markdown | `.md`, `.markdown`, `.mdown`, `.mkd` | 原生支持，会提取结构并分段存储 |
| HTML | `.html`, `.htm` | 清理导航/广告后提取内容，转换为 Markdown |
| Word | `.doc`, `.docx`, `.docm`, `.odt`, `.rtf` | 基于 anydoc 提取文本、标题、表格和嵌入图片并转换为 Markdown |
| 纯文本 | `.txt`, `.text` | 直接导入处理 |
| EPUB | `.epub` | 基于 anydoc 将电子书内容和嵌入图片转换为 Markdown |

**表格类**

| 类型 | 扩展名 | 说明 |
|------|--------|------|
| Excel | `.xlsx`, `.xls`, `.xlsm`, `.xlsb`, `.ods`, `.csv` | 基于 anydoc 按工作表转换为 Markdown 表格 |
| PowerPoint | `.pptx`, `.ppt`, `.pptm`, `.pps`, `.ppsx`, `.ppsm`, `.pot`, `.odp` | 基于 anydoc 按幻灯片提取内容和嵌入图片并转换为 Markdown |

**代码类**

| 类型 | 资源名 | 说明 |
|------|--------|------|
| 代码文件 | `*.py`, `*.js`, ... | 支持常见编程语言（Python, JavaScript, Go, Rust, Java 等） |
| Git 协议代码仓库 | `git://...` | Git URL, 本地目录, `.zip` 包，遵循 `.gitignore` 并自动过滤 `.git`, `node_modules` 等目录 |
| Git 代码托管平台 | `https://github.com/{org}/{repo}` | GitHub, GitLab, Bitbucket 等代码托管平台的 URL |
| Git 代码托管平台上的 raw 文件 | `https://github.com/{org}/{repo}/raw/{branch}/{path}` | GitHub, GitLab, Bitbucket 等代码托管平台的 raw 文件下载 URL |

**媒体类**

| 类型 | 资源名 | 说明 |
|------|--------|------|
| 图片 | `*.jpg`, `*.jpeg`, `*.png`, `*.gif` ... | 多种图片格式，通过 VLM 生成描述（实验特性） |
| 视频 | `*.mp4`, `*.avi`, `*.mov` ... | 保存原文件；可选 VLM 内容理解需要兼容的媒体配置 |
| 音频 | `*.mp3`, `*.wav`, `*.m4a` ... | 保存原文件；可选 VLM 内容理解需要兼容的媒体配置 |

音视频解析器负责校验并保存原文件。内容理解在后续语义处理阶段执行，默认关闭（`vlm.media.enabled=false`），需启用兼容的供应商和模型；理解支持的格式与大小限制和导入格式不同。这不代表内置了 Whisper 转写或本地关键帧提取流程。详见[音视频配置](../config/server.md)。

**云文档类**

| 类型 | 说明 |
|------|------|
| 飞书/Lark | URL 方式，支持 doc/docx、wiki、sheets、bitable、mindnote/mindnotes、slides、Drive 文件和目录集。Wiki 默认仅导入入口文档，设置 `args.feishu_recursive=true` 可递归导入子节点。默认使用服务端 FEISHU_APP_ID 和 FEISHU_APP_SECRET 应用凭据；请求级应用身份导入只传 `args.feishu_app_id`，并要求宿主注入 Client Assertion Provider。用户 token 导入可传 `args.feishu_access_token`，用户 token watch 还需传 `args.feishu_refresh_token`。Mindnote 及 Wiki 中的 Mindnote 要求本次使用的 token 具备 `mindnote:node:read` |

**网页类（递归网页爬虫）**

| 类型 | 资源名 | 说明 |
|------|--------|------|
| 单页 / 递归抓取 | `https://host/path` | 默认仅抓入口页；设置 `args.depth > 0` 后，沿同域链接 BFS 递归展开，`args.max_pages` 只限制最多收集的页面数。每页用 trafilatura 抽成 Markdown。可选 `args`：`depth`、`max_pages`、`include_paths`、`exclude_paths`、`allow_external_links`、`skip_download_links`。页面中发现的下载链接默认跳过（`skip_download_links=true`），避免导入 `llms.txt` 等伴随文件造成重复；设为 `false` 时会下载同域文件链接，并计入 `max_pages`。`include_paths`/`exclude_paths` 按**路径前缀**匹配（例如 `/docs/` 仅匹配以 `/docs/` 开头的路径，不会误命中 `/blog/docs-tips`）。|

> 路由说明：`https://host/sitemap.xml`、`https://host/feed.xml`、`*.atom` 等站点索引 URL，以及显式 `args.site=true`，使用下表的站点导入流程；`https://github.com/{org}/{repo}` 等 Git 托管平台 URL 使用上文的代码导入流程。

**网站类（sitemap / RSS / Atom 整站导入）**

| 类型 | 资源名 | 说明 |
|------|--------|------|
| 站点地图 Sitemap | `https://host/sitemap.xml`、`https://host/sitemap-index.xml` | 解析 sitemap，在配置限制内将列出的页面抓取为一棵资源树（每页一个子节点），支持嵌套 `<sitemapindex>` 递归。整站只生成一个资源，落在 `viking://resources/<host>`。 |
| RSS / Atom 订阅源 | `https://host/rss.xml`、`https://host/atom.xml`、`https://host/feed` | 解析 RSS 2.0 / Atom，逐条把文章正文抓成树节点（feed 内含全文则直接使用，省一次抓取）。 |
| 整站自动发现 | `https://host` + `args.site=true` | 对裸域名/普通页面强制整站导入：自动通过 robots.txt、HTML `<link rel="alternate">` autodiscovery、常见路径发现 sitemap/RSS，再整站抓取。 |

抓取**有界、非递归**（不会超出所列页面继续爬），受 `parsers.webfeed` 配置约束（`max_pages`、`max_concurrency`、`politeness_delay`、`same_host_only`、`respect_robots`、`max_depth`），默认遵守 robots.txt（`respect_robots=true`）。对 sitemap/feed URL 设置 `watch_interval` 可定时刷新列表中的页面：每次运行自动纳入新增页面、移除已删除页面。添加单个首页（未带 `args.site`）时，响应可能提示可使用站点导入，但不会因此自动抓取全站。

#### 资源处理流程

资源添加经过以下处理阶段：

```
源输入 → 解析 → 资源树构建 → 持久化 → 语义处理
  ↓        ↓         ↓          ↓          ↓
URL/文件  Parser  TreeBuilder  AGFS    Summarizer/Vector
```

##### 路由与等待

OpenViking 先检查来源和请求参数是否满足 Connector 接入条件。Connector 在标准流水线之外完成导入。其余请求中，[`parser_api`](../config/server.md) 选中的格式交给外部 Understanding 解析，剩余格式使用内置 Parser。外部解析只替换 Parse 阶段，结果仍进入 TreeBuilder 和后续存储、语义处理。已经由 Accessor 归一化为 Markdown 的飞书文档跳过外部解析。

Connector 要求精确的 `to` 目标，不支持 `wait=true`。`tos://` 来源不能回退到内置 Accessor。Git 未命中 Connector 时可以回退，但携带 Connector 专用凭据时禁止回退。对于支持等待的标准流水线请求，`wait=true` 只等待本次导入的工作，不等待全局队列中的无关任务；HTTP 请求超时不代表导入已取消。

##### 阶段 1：源解析 (Parse)
- 使用 `UnifiedResourceProcessor` 根据资源类型解析内容
- 支持多种格式：文档（PDF/Markdown/Word）、表格（Excel/PPT）、代码、媒体文件等
- 解析结果写入临时 VikingFS 目录
- 媒体解析器校验并保存原文件；启用相应配置后，在语义处理阶段调用 VLM 生成描述

##### 阶段 2：资源树构建 (TreeBuilder)
- `TreeBuilder.finalize_from_temp()` 扫描临时目录结构
- 构建资源树节点，处理 URI 冲突（自动重命名）
- 建立目录与资源的关联关系

##### 阶段 3：持久化存储 (Persist)
- 检查目标 URI 是否已存在
- 新资源：移动临时文件到正式 AGFS 位置
- 已存在资源：保留临时树用于后续差异比较
- 获取生命周期锁防止并发修改
- 清理临时目录

##### 阶段 4：语义处理 (Semantic Processing)
- **摘要生成**：`Summarizer` 生成 L0（摘要）和 L1（概述）
- **向量索引**：将内容向量化用于语义搜索
- 通过 `SemanticQueue` 异步处理，使用返回的 `task_id` 查询完成状态

##### 非等待 Git 仓库导入
- 对 Git 仓库来源使用 `wait=false` 时，OpenViking 会先校验仓库、解析目标 URI、预占最终 `root_uri`，然后在 clone/parse/finalize 完成前返回。
- 立即响应包含 `status`、`root_uri` 和 `task_id`；抓取、解析、finalize 以及队列等待会在持久化后台任务中继续执行。
- 可通过 `GET /api/v1/tasks/{task_id}` 查询任务状态。Git 资源导入任务的阶段包括 `queued`、`fetching`、`parsing`、`finalizing`、`processing_queue`。
- 外部 Understanding 导入也可能在解析完成前返回：飞书直达路径提交 URL；HTTP 文件路径先识别类型并上传文件，再将外部响应交给后台处理。通过返回的 `task_id` 查询进度；飞书直达导入可能要等解析标题确定后才有 `root_uri`。
- 使用内置 Parser 的普通导入在 `wait=false` 时仍会先完成抓取、解析和 finalize，再返回响应；其 `task_id` 跟踪剩余的语义和 embedding 工作。

#### 资源的增量更新

资源增量更新通过**监控任务 (Watch Task)** 机制实现：

##### 监控任务创建
- 调用 `add_resource` 时，为 URL、sitemap、RSS 等可重新读取的来源设置 `watch_interval > 0`（单位：分钟），即可创建监控任务
- `temp_file_id` 引用的上传内容是一次性快照，不能创建监控任务。Python HTTP SDK 也会将本地文件/目录上传为快照，因此本地路径不能与 `watch_interval > 0` 组合使用；本地来源变化后请重新添加
- 可指定 `to` 参数确定目标 URI；未指定时，系统会使用本次导入返回的 `root_uri` 作为监控目标
- 把监控对象设为 sitemap/RSS/Atom URL，可定时同步列表中的页面：每次刷新重新读取 feed 并重建资源树，新发布的页面自动入库、已删除的页面自动移除
- `WatchManager` 负责任务持久化存储
- 支持多租户权限控制（ROOT/ADMIN/USER 权限分级）

##### 目标占用规则

- 同一账号内，同一个解析后的目标只允许一个原生 Watch，暂停后仍然占用。Connector Watch 不参与目标互斥。
- Connector Watch 可以与任意 Watch 共享目标。重复导入相同来源和目标会创建新的独立 Watch，不会更新或恢复已有任务；同一来源导入不同目标也会创建独立 Watch。
- Connector Watch 在首次导入前创建，调度器会等待首次导入记录结果后再执行定时任务。

##### 任务调度执行
- `WatchScheduler` 每 60 秒检查到期任务
- 默认并发控制，避免重复执行
- 到期任务自动重新调用 `add_resource` 处理
- 更新任务的最后执行时间和下次执行时间

##### 任务管理操作
- **创建**：`watch_interval > 0` 时按上述目标占用规则创建新任务；不兼容的占用返回 `409 Conflict`。
- **更新或恢复**：通过 `PATCH /api/v1/watches/{task_id}` 修改参数或设置 `is_active: true`；重新导入不会更新或恢复已有任务。
- **暂停或删除**：通过 `PATCH /api/v1/watches/{task_id}` 设置 `is_active: false` 暂停任务，或通过 `DELETE /api/v1/watches/{task_id}` 删除任务以释放目标。原生导入显式指定 `to` 且 `watch_interval <= 0` 时，会暂停该目标上唯一可访问的 Watch；存在多个可访问的 Watch 时返回 `409 Conflict`。一次性 Connector 导入不影响已有 Watch。
- **查询**：通过任务 ID 查询；目标 URI 仅在对应唯一可访问的 Watch 时可用于定位。存在多个可访问的 Watch 时，按 URI 查询返回 `409 Conflict`，需通过 `task_id` 查询、更新或删除指定任务。

#### add_resource

向知识库添加资源，支持本地文件/目录、URL 等多种来源。通过 `temp_file_id` 引用的上传内容是一次性快照，因此不能与 `watch_interval > 0` 组合使用。

##### 1. 用途与说明

此接口是资源管理的核心入口，支持多种来源的资源添加，默认返回 `task_id` 供调用方查询处理状态。SDK 可直接处理本地文件/目录、URL 等来源；直接 HTTP 调用只通过 `path` 接受远程 URL，或通过 `temp_file_id` 引用先上传的本地文件。

**处理流程**：
1. 识别并校验资源来源（URL 或上传的临时文件）
2. 解析目标 URI
3. 调用对应格式 Parser；`args.parse_mode` 控制转换后的 Markdown 正文是否允许拆分
4. 构建目录树并写入 AGFS
5. 按 `processing_mode` 执行入库后的处理：`semantic_and_vectors` 生成语义产物和向量；`vectors_only` 跳过语义理解，只提交文件向量化
6. 默认返回 `task_id`；调用方通过任务 API 确认处理完成
7. 如果 `reason` 非空，将其追加到固定的资源 reason session 并 commit，复用常规记忆抽取链路，让合适的用户记忆引用该资源 URI
8. 如指定 `--watch-interval`，设置定时更新任务

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| path | string | 否 | - | 远程资源 URL（HTTP/HTTPS/Git）。与 `temp_file_id` 二选一 |
| temp_file_id | string | 否 | - | 临时上传文件 ID。与 `path` 二选一 |
| to | string | 否 | - | 本次导入的最终保存位置。目标已存在时会覆盖该目标；与 `parent` 互斥 |
| parent | string | 否 | - | 父级 Viking URI（资源放入此目录下）。与 `to` 互斥 |
| as_item | bool | 否 | False | 将新导入目录声明为 [Item](retrieval.md)，或复用已有 Item 根。仅商业版 VikingDB 支持，目标须为目录 |
| item_attrs | object | 否 | 省略 | Item 根的字符串键值对。要求 `as_item=true` |
| create_parent | bool | 否 | False | 如果父目录不存在，自动创建父目录（服务端标志） |
| add_type | string | 否 | None | 显式指定 Connector 类型；要求同时传 `path` 和精确的 `to`，不能与 `parent` 或 `temp_file_id` 组合 |
| source_name | string | 否 | None | 来源显示名；上传文件省略时使用原始文件名 |
| reason | string | 否 | "" | 添加资源的原因；非空时会随资源 URI 进入常规 session 记忆抽取链路，并在生成的记忆中记录资源引用 |
| instruction | string | 否 | "" | 语义提取的处理指令（实验特性） |
| wait | bool | 否 | False | 是否等待语义处理和向量化完成才返回 |
| timeout | float | 否 | None | 已废弃：仅为兼容旧请求保留，传入值会被忽略；HTTP 超时使用客户端配置 |
| strict | bool | 否 | False | 严格扫描/解析；false 仅首次原生导入可部分成功，更新不完整始终失败 |
| ignore_dirs | string | 否 | None | 要忽略的目录名（逗号分隔） |
| include | string | 否 | None | 包含的文件模式（glob） |
| exclude | string | 否 | None | 排除的文件模式（glob） |
| directly_upload_media | bool | 否 | True | 是否直接上传媒体文件 |
| preserve_structure | bool | 否 | None | 是否保留目录结构 |
| args | object | 否 | `{}` | 传给 Parser/Accessor 的参数，详见下文。核心请求字段不能放入 `args`，下文列出的 Connector 专用选项除外。 |
| watch_interval | float | 否 | 0 | 定时更新间隔（分钟）。>0 按目标占用规则为可重新读取的来源创建新 Watch；通过 `temp_file_id` 上传的一次性快照不能创建 Watch。≤0 不创建 Watch：原生导入显式指定 `to` 时暂停唯一可访问的任务（存在歧义时返回 409），Connector 导入不影响已有 Watch。显式 `to` 优先，否则绑定本次导入的 `root_uri`。 |
| is_active | bool | 否 | True | Watch 初始调度状态。设为 `false` 时要求 `watch_interval > 0`，并在 `to`、`parent` 中二选一。`parent` 支持原生飞书 URL 和 Git 导入；Connector 仍要求精确的 `to`。首次导入仍执行一次，随后保持暂停 |
| processing_mode | string | 否 | `semantic_and_vectors` | 入库后的处理模式。`semantic_and_vectors` 是默认流程：生成语义产物（`.abstract.md`、`.overview.md`）并生成向量。`vectors_only` 跳过语义理解/VLM 总结，只对当前资源文件生成向量 |
| tags | string[] | 否 | None | 导入时写入向量检索记录的显式检索标签，格式必须是 `k=v`，例如 `["team=search", "env=test"]`。搜索接口可用同名 `tags` 参数过滤召回 |
| tag_mode | string | 否 | `"replace"` | 标签写入模式：`replace` 覆盖、`append` 按 key 合并、`clear` 清空。`clear` 不要求传 `tags`；`replace` 配合空数组不会修改已有标签。导入时标签会随本次生成的每条向量记录写入；不会在完成后额外调用 `set_tags`，响应也不返回 `tags_result` |
| acl | object | 否 | None | 设置最终导入根节点的直接 ACL，要求 manage；省略时保留已有权限。见 [ACL API](admin-and-acl.md)。 |
| telemetry | TelemetryRequest | 否 | False | 是否返回遥测数据 |

**来源专用参数 `args`**

- 原生 HTTPS Git 导入和 Watch 可通过 `args.auth_config={"username":"oauth2","token":"..."}` 在 TLS 上传递 HTTP Basic 凭据；`username` 默认为 `oauth2`。Git 的 `branch` 或 `commit` 仍放在 `args` 顶层。
- 通过 HTTP(S) URL 导入私有 TOS 对象时，二选一传入非空字符串：`args.tos_signature`（映射为 `X-Tos-Signature`）或 `args.tos_access`（映射为 `X-Tos-Access`）。TOS 凭据只用于当前 HEAD/GET 抓取；资源会先保存为快照，凭据不会写入资源元数据或队列任务。
- `args.parse_mode` 支持 `default`（保持现有拆分行为）和 `no_split`（正常解析并将每个源文档正文保存为一个 Markdown 文件）。
- `args.site=true/false` 强制/禁用整站（sitemap/RSS）导入，`args.max_pages` 等可覆盖 `webfeed` 配置；递归网页爬虫支持 `args.depth`、`args.max_pages`、`args.include_paths`、`args.exclude_paths`、`args.allow_external_links`、`args.skip_download_links`。
- 飞书用户 token 导入传 `args.feishu_access_token`。
- 应用身份导入只传 `args.feishu_app_id`，需要宿主通过 `set_feishu_client_assertion_provider_factory` 注入可用的 Client Assertion Provider。独立 Core 未注入 Provider 时会报缺少应用凭据。显式 App ID 不会与账号默认 Secret 拼接。
- 显式 tenant token 使用 `args.lark_file={"tenant_access_token":"..."}`，仅用于原生单文档抓取。用户 token 与 tenant token 不能同时提供；目录与自动刷新请使用应用凭据。
- `feishu.oauth_base_url` 控制 OAuth Token 接口，未指定时公网域名沿用 SDK 默认 OAuth 地址；私有域名需要显式设置。应用身份与认证来源随异步任务和 Watch 私有状态保存，恢复时重新获取 Token。
- `path`、`to`、`watch_interval`、`include` 等 `add_resource` 核心字段不能放入 `args`。原生导入也拒绝 `args.exclude`；TOS Connector 导入允许它与 `args.tos_prefix` 一起使用。

**补充说明**：
- `to` 和 `parent` 不能同时使用。`to` 是最终保存位置：目标不存在就创建，目标已存在就覆盖该目标；如果目标是目录，目录里本次导入没有生成的旧文件或子目录会被删除。`parent` 是保存目录，适合向已有目录追加新资源；父目录不存在时使用 `create_parent=true` 或 CLI 的 `--parent-auto-create`。当导入后的 `root_uri` 与 `to` 相同时，语义与向量处理会复用未变化内容，只处理变化部分。
- 创建新资源要求目标父目录可写；显式更新已有 `to` 要求该目标可写。权限校验在任务入队前完成。自动命名按实际 URI 占用判断，即使同名资源不可读也会选择 `_1`、`_2` 等后缀，而不会尝试覆盖。
- `wait=false` 时，原生导入入队后返回 `status=success`，Connector 导入返回 `status=accepted`。两者都不表示后台处理已经完成；最终状态以对应 `task_id` 为准。
- 如果同时省略 `to` 和 `parent`，服务端会先尝试使用当前用户的 `add_targets.resource_uri` 覆盖配置，再使用 `server.user_config_defaults.add_targets.resource_uri`。两者都没有配置时，保持旧的目标解析行为。
- 资源目标可以使用公共 `viking://resources/...`、个人目录别名 `viking://~/resources/...`、显式用户 `viking://user/{user_id}/resources/...`，或 peer 级 `viking://user/{user_id}/peers/{peer_id}/resources/...`。个人目录别名会按请求身份展开为规范路径；无 uid 的写法 `viking://user/resources/...` 会被拒绝，并提示改用 `viking://~/resources/...`。
- `user_id` 和 `peer_id` 路径片段必须是安全的单段标识，例如 `alice` 或 `web-visitor-alice`。包含路径分隔符、`.`、`..`、`:` 或 `+` 的值会被拒绝。
- `path` 和 `temp_file_id` 不能同时指定，上传本地文件需要先通过 [temp_upload](#temp-upload) 上传获取 `temp_file_id`，在 SDK 和 CLI 中已经封装好。
- `tags` 会在资源解析后、向量记录写入时同步写入底层向量库。`add_resource(tags=...)` 不返回 `tags_result`；需要验证时，可在 `/api/v1/search/find` 或 `/api/v1/search/search` 中传相同 `tags` 过滤召回。
- 只有 Git 仓库来源在 `wait=false` 时使用完整后台导入；OpenViking 会先完成仓库 preflight 和目标规划，再返回 `task_id`。
- 原生 HTTPS Git 的 `args.auth_config` 在 `watch_interval <= 0` 时只用于本次请求；当 `watch_interval > 0` 时，OpenViking 会把与仓库 URL 绑定的 username/token 保存到 Watch 私有鉴权状态，并只在后续 Git 拉取时恢复使用。凭据不会进入普通持久队列，也不会出现在 Watch API/MCP/CLI 返回中。Git PAT 没有通用刷新流程，过期或撤销后需要重建 Watch 来更换 token。为兼容已有用法，系统仍接受 `https://user:token@host/repo.git` 形式的 URL 内嵌凭据并原样传递；由于该 URL 同时也是资源来源标识，它可能被记录到进程参数、日志、队列、资源元数据和 Watch 状态中。新接入建议使用 `args.auth_config`。`args.auth_config` 的明文 HTTP 鉴权和带鉴权重定向仍会被拒绝。
- token 会放在 HTTPS 请求体中传输。生产环境应保持诊断请求体 dump 关闭；显式启用该功能可能泄露敏感凭据。
- `reason` 触发的记忆生成复用 `session.commit` 的抽取链路，只使用 `reason`、资源 URI、可用的资源名称和目录摘要，不会读取或展开完整资源正文；系统会写入 `entities`、`events`、`preferences` 等已有记忆类型，不创建独立的资源记忆目录。
- 删除资源后，已生成的记忆内容及其资源引用会保留。
- 其他来源在 `wait=false` 时会在响应前完成来源解析、目标解析和 AGFS 写入，仅 semantic 与 embedding 队列继续异步处理。
- `processing_mode=vectors_only` 不调用 VLM 语义理解阶段，也不会生成或刷新 `.abstract.md` / `.overview.md`。对已存在目标，它会保留旧的语义产物和旧的语义向量；仍会更新资源树，在 `build_index=true` 时向量化当前非隐藏文件，并清理由本次刷新删除的文件 detail 向量。
- `processing_mode` 只属于 `add_resource`。管理员维护已有数据时，`reindex` API/CLI 仍使用 `mode`（`vectors_only`、`semantic_and_vectors`）。
- `watch_interval > 0` 时，如果指定了 `to`，监控任务绑定该目标；如果未指定 `to`，监控任务绑定本次导入返回的 `root_uri`。如果无法得到稳定 `root_uri`，请求会报错并要求显式传 `to`。
- Connector 导入设置 `is_active=false` 时会在提交前创建暂停状态的 Watch；原生飞书和 Git 导入会通过资源队列透传 `is_active`，解析出最终资源 URI 后再创建 Watch。两种情况下首次导入均执行一次，周期调度保持关闭。
- 飞书/Lark 应用 token 导入不传 `args.feishu_access_token`。OpenViking 保持原有应用凭据流程，由 SDK 使用 `app_id` 和 `app_secret` 自动获取 app/tenant token。该模式支持一次性导入和 `watch_interval > 0`。
- Wiki 导入先解析底层对象类型，再决定处理方式。Wiki 指向的普通文件先下载，再按文件格式解析。原生 Slides（`/slides/{token}` 或指向 Slides 的 Wiki）先导出为 PPTX，再使用配置的原生或 Understanding 后端解析；递归 Wiki 和云盘目录中的 Slides 同样适用。调用身份需具备导出/下载权限，仅能读取 Wiki 元数据并不足够。Slides 导出超时为 120 秒。 普通文件和 Slides 导出文件均分块下载，超过 `args.feishu_max_download_bytes` 即停止（默认每次导入 1 GiB，目录导入由所有成员共享额度）。
- 飞书/Lark Mindnote URL 支持 `/mindnote/{token}` 和 `/mindnotes/{token}`；Wiki URL 若解析为 `obj_type=mindnote` 也走同一读取流程。Mindnote 使用与其他飞书导入一致的认证选择：传入 `args.feishu_access_token` 时使用用户 token，否则回退到配置的 app/tenant token。本次使用的 token 需具备 `mindnote:node:read`。
- Mindnote 节点图片通过飞书 Drive 素材接口下载，并沿用本次 Mindnote 导入的 token 类型。用户 token 导入会向媒体下载透传用户 token；app-token 导入使用配置的应用凭据。本次使用的 token 需具备 `docs:document.media:download`。媒体下载不可用时，正文仍会成功导入并保留原始图片引用。
- 飞书/Lark 一次性用户 token 导入通过 `args={"feishu_access_token": "u-..."}` 传入，且 `watch_interval <= 0`。OpenViking 只在本次导入使用该用户 token，不保存。
- 飞书/Lark 用户 token watch 通过 `args={"feishu_access_token": "u-...", "feishu_refresh_token": "r-..."}` 传入，且 `watch_interval > 0`；服务端应用凭据用于刷新该 watch 的用户 token。
- 用户 token watch 使用 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`，或 `ov.conf` 中的 `feishu.app_id` 和 `feishu.app_secret`。飞书 refresh token 绑定签发它的应用，因此服务端应用凭据必须与传入的用户 token 匹配。
- Watch task 的 token 状态和私有应用身份保存在内部控制文件 `viking://resources/.watch_tasks.json` 中，不会出现在 watch API/MCP/CLI 返回里。若启用了 VikingFS 文件加密，该控制文件会静态加密；否则服务端控制文件中会包含这些明文私有状态。
- 本地目录输入会遵循 `.gitignore`（根目录和子目录，标准 Git 语义）；`ignore_dirs`、`include`、`exclude` 会在此基础上进一步过滤。
- 首次非严格原生目录导入仅在至少一个入选文件成功时允许部分成功：失败文件写入 `meta.failed_files`，成功文件正常提交。嵌套 ZIP 的叶子失败使用 `bundle.zip/path/to/file` 形式的归档限定路径，并保留远端任务 ID。如果没有任何文件成功，或筛选后没有可处理文件，任务会失败且不会保留空资源目录。
- `args.parse_mode=no_split` 仍调用正常的格式 Parser。PDF、Word、PowerPoint、HTML 等受支持文档会转换为 Markdown，但跳过按标题、段落和长度拆分。目录导入会对每个受支持文档分别应用该规则，并继续遵循 `.gitignore`、筛选参数和 `preserve_structure`。该模式下，配置为走 Understanding 的目录文件会回退到对应的原生 Parser；没有原生解析能力的文件会写入 `meta.failed_files`，但不会阻止其他入选文件成功导入。
- 对单文件输入使用 `no_split` 时，如果解析结果恰好只有一个可见文件且未指定 `to`，该文件会直接放到解析出的父目录下（例如 `guide.md` 写入 `viking://resources/guide.md`），不会创建同名上层目录，也不会生成目录级 `.abstract.md` / `.overview.md`。如果解析结果还包含图片等其他可见文件，则保留上层目录。显式指定的 `to` 始终作为最终 URI 原样保留。
- `no_split` 只改变 Markdown 正文的存储布局，不改变语义处理、文件向量化和内部 embedding 分块。Markdown 相对链接会按同一个 no-split 输出布局解析，不会再指向仅拆分模式存在的路径。该模式下不会为目录文件调用 Understanding。
- 如果要直接创建或更新纯文本内容，请使用 [content/write](#write)，不要使用 `add_resource`。资源导入和内容写入后都会自动刷新语义与 embedding。

##### 3. 使用示例

###### 非严格首次导入

仅对新目标的首次原生导入，`strict=false`（默认）允许部分文档失败时提交成功部分，
返回 `status="partial"`、`import_complete=false`、`failed_files`。
`strict=true` 拒绝残缺首次导入；主动过滤和不支持格式沿用既有扫描语义，不新增策略参数。

**已有资源更新保持原规则：**存在实际读取/解析失败项时，即使 strict=false 也不提交
本轮成功部分，不删除、隔离或重建旧目录及索引；旧正文、标签、目标/子项 ACL 和祖先
摘要保持不变。完整更新走原流程。本次不提供源撤权后的自动旧数据清理。

首次判定针对最终目标 URI，在目标锁内核对：本次任务拥有预占、目标无业务/摘要内容、
当前账号目标范围无残留索引/ACL。不查询已完成 Task 或 Watch 既往执行记录；
旧正文、元数据及索引/ACL 全部删除后，同 URI 可重新预占并部分导入。
旧空目录、文件已删但索引还在、上次部分成功后的补齐都属于更新；索引查询失败不放行，
build_index=false 同样检查。

认证失败、根节点不可访问、零成功文档仍失败。异步受理不等于导入完成，需要读取 Task。
Watch 首次部分成功不推进源 checkpoint；后续刷新属于更新，不完整就失败。
不承诺跨存储原子事务或回滚；委托 Connector 继续沿用既有外部处理行为。

```python
await client.add_resource(
    "https://example.feishu.cn/wiki/your_node",
    to="viking://resources/new-docs",
    options={"strict": False, "args": {"feishu_recursive": True},
             "watch_interval": 60},
)
```

CLI 默认非严格首次导入，--strict 要求完整；REST 用既有 strict 字段，MCP 默认非严格。

以下示例使用默认异步模式，不设置等待参数。提交后保存 `task_id`，通过 [任务 API](system-and-ops.md) 查询状态；只有任务为 `completed` 时，才读取摘要或检索本次导入的内容。

**HTTP API**

```
POST /api/v1/resources
Content-Type: application/json
```

```bash
# 从 URL 添加资源
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.com/guide.md",
    "reason": "User guide documentation"
  }'

# 导入并定时同步 HTTPS 私有 Git 仓库
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://git.example.com/team/private-repo.git",
    "to": "viking://resources/private-repo",
    "watch_interval": 60,
    "args": {
      "branch": "main",
      "auth_config": {
        "username": "oauth2",
        "token": "replace-with-your-token"
      }
    }
  }'

# 添加资源但只生成向量，不走 VLM 语义理解
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.com/guide.md",
    "to": "viking://resources/guide",
    "processing_mode": "vectors_only"
  }'

# 递归抓取网页：从入口页沿同域链接展开，depth 控制层数，max_pages 限制页数
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://docs.openviking.ai/zh/getting-started/overview",
    "args": { "depth": 1, "max_pages": 10 }
  }'

# 从本地文件添加（需先使用 temp_upload 上传）
TEMP_FILE_ID=$(
  curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-key" \
    -F "file=@./documents/guide.md" \
  | jq -r '.result.temp_file_id'
)

curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"to\": \"viking://resources/guide.md\",
    \"reason\": \"User guide\"
  }"

# 添加到当前用户私有资源根
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"parent\": \"viking://~/resources/docs\",
    \"create_parent\": true
  }"

# 导入时设置检索标签；标签随本次生成的向量记录写入，可用于 search/find 过滤
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"to\": \"viking://resources/tagged-guide.md\",
    \"tags\": [\"team=search\", \"env=test\"],
    \"tag_mode\": \"replace\"
  }"

# 使用一次性用户 access token 添加飞书文档
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.feishu.cn/docx/doc_token",
    "args": {
      "feishu_access_token": "u-..."
    }
  }'

# 添加飞书 Mindnote（也可传底层类型为 Mindnote 的 Wiki URL）
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.feishu.cn/mindnote/mindnote_token",
    "args": {
      "feishu_access_token": "u-..."
    }
  }'

# 使用用户 token 自动刷新添加飞书文档
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.feishu.cn/docx/doc_token",
    "to": "viking://resources/feishu/doc",
    "watch_interval": 1440,
    "args": {
      "feishu_access_token": "u-...",
      "feishu_refresh_token": "r-...",
      "feishu_app_id": "cli_...",
      "feishu_app_secret": "..."
    }
  }'
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# 添加本地文件
result = client.add_resource(
    path="./documents/guide.md",
    options={"reason": "User guide documentation"},
)
print(f"Task ID: {result['task_id']}")

# 正常解析并转换为 Markdown，但每个文档正文不拆分
result = client.add_resource(
    path="./documents",
    options={"args": {"parse_mode": "no_split"}},
)

# 从 URL 添加到指定位置
result = client.add_resource(
    path="https://example.com/api-docs.md",
    to="viking://resources/external/api-docs.md",
    options={"reason": "External API docs"},
)

# 递归抓取网页（同域 BFS，depth 层数、max_pages 页数上限）
result = client.add_resource(
    path="https://docs.openviking.ai/zh/getting-started/overview",
    options={
        "args": {"depth": 1, "max_pages": 10},
    },
)

# 递归抓取并按路径前缀过滤，同时下载页面中的文件链接
result = client.add_resource(
    path="https://docs.openviking.ai/",
    options={
        "args": {
            "depth": 2,
            "max_pages": 50,
            "include_paths": ["/zh/"],
            "exclude_paths": ["/changelog"],
            "skip_download_links": False,
        },
    },
)

# 添加到当前用户私有资源根
result = client.add_resource(
    path="./documents/guide.md",
    parent="viking://~/resources/docs",
    options={
        "create_parent": True,
    },
)

# 查询最近一次导入任务；状态为 completed 后再使用处理结果
print(client.get_task(result["task_id"]))

# 为可重复读取的 URL 开启定时更新
client.add_resource(
    path="https://example.com/guide.md",
    to="viking://resources/guide.md",
    options={
        "watch_interval": 60,  # 每60分钟更新一次
    },
)

# 使用一次性用户 access token 添加飞书文档
client.add_resource(
    path="https://example.feishu.cn/docx/doc_token",
    options={"args": {"feishu_access_token": "u-..."}},
)

# 使用显式用户 token 添加飞书 Mindnote
client.add_resource(
    path="https://example.feishu.cn/mindnote/mindnote_token",
    options={"args": {"feishu_access_token": "u-..."}},
)

# 使用用户 token 自动刷新添加飞书文档
client.add_resource(
    path="https://example.feishu.cn/docx/doc_token",
    to="viking://resources/feishu/doc",
    options={
        "watch_interval": 1440,
        "args": {
            "feishu_access_token": "u-...",
            "feishu_refresh_token": "r-...",
            "feishu_app_id": "cli_...",
            "feishu_app_secret": "...",
        },
    },
)
```

**TypeScript SDK**

```typescript
const task = await client.addResource("https://example.com/docs", {
  to: "viking://resources/docs/",
  args: { parse_mode: "no_split" },
});
console.log(task.task_id);
```

**Go SDK**

```go
result, err := client.AddResource(ctx, "./documents/guide.md", &openviking.AddResourceOptions{
    Reason: "User guide documentation",
    Args:   map[string]any{"parse_mode": "no_split"},
})
if err != nil {
    return err
}
fmt.Println(result["task_id"])
```

##### 4. 响应示例

**HTTP API 响应（默认异步模式）**

```json
{
  "status": "ok",
  "result": {
    "status": "success",
    "root_uri": "viking://resources/guide",
    "task_id": "uuid-xxx"
  }
}
```

使用返回的 `task_id` 轮询 `/api/v1/tasks/{task_id}` 可查看队列完成情况。对于 `wait=false` 的 Git 仓库来源，同一个端点会跟踪完整后台导入，任务完成后的 `result` 会包含完整导入结果，包括 `queue_status`。

---

#### temp_upload

上传临时文件，用于后续通过 [add_resource](#add-resource) 或 [add_skill](skills.md) 导入本地文件。

##### 1. 用途与说明

此接口用于把本地文件上传到服务端托管的临时存储中，返回 `temp_file_id` 供后续 API 使用。这是一个辅助接口，通常不直接调用，而是通过 SDK 或 CLI 自动使用。

**处理流程**：
1. 接收上传的文件
2. 根据 `upload_mode` 选择临时上传后端
3. 保存文件并记录原始文件名
4. 返回临时文件 ID

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| file | UploadFile | 是 | - | 上传的文件（multipart/form-data） |
| telemetry | bool | 否 | False | 是否返回遥测数据 |
| upload_mode | string | 否 | `"local"` | 临时上传模式。`local` 保持现有单机行为；`shared` 将文件上传到共享临时存储，适用于分布式部署。 |

说明：

- 默认值是 `local`，所以现有客户端在不改动的情况下仍保持原有行为。
- 只有在你明确需要分布式共享临时上传时，才应显式使用 `upload_mode=shared`。
- `shared` 模式下返回的 `temp_file_id` 形如 `shared_<upload_id>`；同一账号在文件保留期间可以重复消费。
- 新的 shared 上传会创建内部目录 `viking://upload/<created_at_ms>-<uuid>/`，目录内包含 `content` 和 `meta`。目录名中的 13 位 Unix 毫秒时间戳即上传创建时间；`meta` 最后写入，代表上传已完整完成。这些对象不属于普通文件系统浏览空间。
- shared 上传会保留 `server.temp_upload.ttl_seconds` 指定的时长（默认 12 小时）。每次新的 shared 上传会对内部上传根目录执行一次列举，从每个一级上传目录名解析创建时间戳，并递归删除过期目录，不依赖文件系统修改时间。

##### 3. 使用示例

**HTTP API**

```
POST /api/v1/resources/temp_upload
Content-Type: multipart/form-data
```

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" \
  -F "file=@./documents/guide.md"
```

分布式 / shared 上传：

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" \
  -F "file=@./documents/guide.md" \
  -F "upload_mode=shared"
```

**Python SDK**

Python SDK 中的 `add_resource`、`add_skill` 等接口会自动处理本地文件上传，无需手动调用此接口。在 Python HTTP client 模式下，如果要启用分布式 shared 临时上传，可以在 `ovcli.conf` 中设置 `upload.mode = "shared"`。

**Go SDK**

`client.AddResource`、`client.AddSkill`、`client.ImportOVPack` 和
`client.RestoreOVPack` 会为本地文件自动调用 `temp_upload`。如需 shared 临时上传，设置
`openviking.Config{UploadMode: "shared"}`。

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "temp_file_id": "upload_abc123def456.md"
  },
  "telemetry": {
    "operation_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

shared 模式的响应示例：

```json
{
  "status": "ok",
  "result": {
    "temp_file_id": "shared_7f3c1b8d4f2e4b1bb0f6e8b2d9a4c123"
  }
}
```

---

#### 共享资源操作

这些 HTTP 接口将对应的[文件系统操作](filesystem.md)限制在 `viking://resources/` 的子路径中。共享根目录本身、其他命名空间以及包含 `.` 或 `..` 路径段的 URI 均被拒绝。复制和移动会同时校验源路径与目标路径，并执行身份认证和文件系统 ACL 检查。

#### 复制共享资源

复制文件或目录及其向量记录。覆盖、合并和回滚行为与文件系统的复制操作一致。

**HTTP**

```http
POST /api/v1/resources/cp
```

| 请求体参数 | 类型 | 必填 | 默认值 | 说明 |
|------------|------|------|--------|------|
| `from_uri` | string | 是 | - | 源共享资源 URI |
| `to_uri` | string | 是 | - | 目标共享资源 URI |
| `recursive` | boolean | 否 | `false` | 复制目录时必须为 true |

```bash
curl -X POST http://localhost:1933/api/v1/resources/cp \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  --data '{"from_uri":"viking://resources/guide.md","to_uri":"viking://resources/guide-copy.md","recursive":false}'
```

成功响应的 `status` 为 `"ok"`，`result` 包含 `from`、`to` 和
`recursive`。

#### 移动或重命名共享资源

在共享资源子树内移动资源。源 URI 和目标 URI 都必须位于
`viking://resources/` 子树下，命名空间限制与复制接口一致。

**HTTP**

```http
POST /api/v1/resources/mv
```

| 请求体参数 | 类型 | 必填 | 说明 |
|------------|------|------|------|
| `from_uri` | string | 是 | 源共享资源 URI |
| `to_uri` | string | 是 | 目标共享资源 URI |

```bash
curl -X POST http://localhost:1933/api/v1/resources/mv \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  --data '{"from_uri":"viking://resources/guide-copy.md","to_uri":"viking://resources/guide-renamed.md"}'
```

成功响应的 `status` 为 `"ok"`，`result` 包含 `from` 和 `to`。

#### 删除共享资源

删除 `viking://resources/` 下的资源。此操作要求 MANAGE 权限，
会删除关联向量记录、刷新父目录语义元数据，并同步受影响的 Watch。

已有记忆会保留原有内容和 `resource_refs`，包括导入时由 `reason` 生成的记忆。

**HTTP**

```http
DELETE /api/v1/resources?uri={uri}
```

| 查询参数 | 类型 | 必填 | 默认值 | 说明 |
|----------|------|------|--------|------|
| `uri` | string | 是 | - | 要删除的共享资源 URI；不允许删除共享资源根 |
| `recursive` | boolean | 否 | `false` | 递归删除目录 |
| `wait` | boolean | 否 | `true` | 确认本次删除任务完成 |

```bash
curl -X DELETE "http://localhost:1933/api/v1/resources" \
  -H "X-API-Key: your-key" \
  --get \
  --data-urlencode "uri=viking://resources/guide-renamed.md" \
  --data-urlencode "recursive=false" \
  --data-urlencode "wait=true"
```

成功响应的 `result` 包含被删除的 `uri`。设置 `wait=false` 时，响应中若包含 `task_id`，可通过
[Task API](system-and-ops.md) 跟踪完成状态。

---

## 内容

内容 API 负责读取 L0/L1/L2 内容、写入文本，以及维护内容对应的语义和向量索引。

### abstract()

读取目标对象的摘要：目录返回 `.abstract.md` 中的 L0 摘要，不包括 OKF 文件头；文件返回向量库 L2 记录中已存储的 `abstract`，不读取正文或现场生成摘要。目录摘要的默认字符上限为 256；字符数不等于 token 数。

文件 URI 返回文件自身的摘要，不再回退到父目录。已索引文件的摘要为空或未设置时返回空字符串；文件不存在或没有 L2 索引记录时返回 `NOT_FOUND`。文件摘要可能滞后于当前正文。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | 文件或目录的 Viking URI |

**Python SDK**

```python
abstract = client.abstract(uri="viking://resources/docs/")
print(f"Abstract: {abstract}")
# Output: "Documentation for the project API, covering authentication, endpoints..."
```

**TypeScript SDK**

```typescript
const abstract = await client.abstract("viking://resources/docs/");
console.log(abstract);
```

**Go SDK**

```go
abstract, err := client.Abstract(ctx, "viking://resources/docs/")
if err != nil {
    return err
}
fmt.Println(abstract)
```

**HTTP API**

```
GET /api/v1/content/abstract?uri={uri}
```

```bash
curl -X GET "http://localhost:1933/api/v1/content/abstract?uri=viking://resources/docs/" \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": "Documentation for the project API, covering authentication, endpoints..."
}
```

---

### overview()

读取 L1 概览，适用于目录，不包括 okf 文件头。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | Viking URI（必须是目录） |

**Python SDK**

```python
overview = client.overview(uri="viking://resources/docs/")
print(f"Overview:\n{overview}")
```

**TypeScript SDK**

```typescript
const overview = await client.overview("viking://resources/docs/");
console.log(overview);
```

**Go SDK**

```go
overview, err := client.Overview(ctx, "viking://resources/docs/")
if err != nil {
    return err
}
fmt.Println(overview)
```

**HTTP API**

```
GET /api/v1/content/overview?uri={uri}
```

```bash
curl -X GET "http://localhost:1933/api/v1/content/overview?uri=viking://resources/docs/" \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": "## docs/\n\nContains API documentation and guides..."
}
```

---

### read()

读取 L0/L1/L2 文件完整文本内容。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | Viking URI（如 `viking://resources/docs/api.md`）或 32 字符十六进制向量记录 `id`（由 `stat()` 返回） |
| offset | int | 否 | 0 | 起始行号（0 开始） |
| limit | int | 否 | -1 | 读取的行数，`-1` 表示读到结尾 |
| with_meta | bool | 否 | false | 读取包含 `timestamp_version` 的存储元信息；Python 用 `with_meta`，TypeScript 用 `withMeta`，Go 用 `ReadMeta()`，CLI 用 `--with-meta` |
| raw | bool | 否 | false | 跳过默认脱敏和 MEMORY_FIELDS 过滤，并按 Privacy 配置还原 Skill、Session 占位符；实时上下文节点只返回已存储的定义，不执行工具。Python 中使用 `client.read_raw(uri)`。 |

**说明**

- 完整读取实时上下文（`raw=false`、`offset=0`、`limit=-1`）时，返回节点定义和正文指引，并在 `## Live Result` 下追加工具执行结果；分页读取不执行工具。
- `read()` 只接受文件 URI。传入已存在的目录时返回 `INVALID_ARGUMENT`（HTTP `400`）。HTTP 响应的 `details` 包含 `expected: "file"`、`actual: "directory"` 和目标 `resource` URI，客户端可据此改用目录列表接口，无需解析错误消息。
- `read()`（含 `raw=true`）会按常见二进制扩展名拦截二进制文件（图片、音视频、PDF、Office 文档、压缩包、可执行文件等），返回 `INVALID_ARGUMENT`（HTTP `400`）与 `details: {"resource": "<uri>", "expected": "text", "actual": "binary"}`，并提示改用 `GET /api/v1/content/download` 或 `ov get` 下载原文件。文本格式（如 `.svg` 和 `.ts`）不受影响。
- 除 Viking URI 外，还可以传入 `stat()` 返回的 32 字符十六进制文件 `id`。服务端通过向量索引查找对应 URI 并执行相同的权限校验。由于索引是异步生成的，新返回的 ID 可能暂时无法解析；对应向量记录被删除后，按 ID 查询也会失败。这两种情况下，服务端都会返回 `NOT_FOUND`，并提示数据可能尚未索引或已经删除。
- 公开 URI 参数接受 `resources`、`user` 和 `agent` 作用域。访问 session 文件时，使用 `viking://user/{user_id}/sessions/{session_id}/messages.jsonl`，或表示当前用户的 `viking://~/sessions/{session_id}/messages.jsonl`。旧的 `viking://session/...` 以及 `temp`、`queue` 等内部作用域会返回 `INVALID_URI`。
- 敏感信息的处理：默认读取（`raw=false`）保留已有占位符，并按 `privacy.mode` 对残留的已登记明文脱敏；普通文件仅在 `auto_strict` 下自动脱敏。当 `raw=true` 时，跳过自动脱敏，并在 `privacy.restore=true` 时自动还原 Skill、Session 中的占位符（只影响返回内容，不修改存储文件），详见[隐私配置](../../concepts/security-and-privacy.md)。

**Python SDK**

```python
content = client.read(uri="viking://resources/docs/api.md")
print(f"Content:\n{content}")
```

**TypeScript SDK**

```typescript
const content = await client.read("viking://resources/docs/api.md", 0, -1);
console.log(content);
```

**Go SDK**

```go
content, err := client.Read(ctx, "viking://resources/docs/api.md", 0, -1)
if err != nil {
    return err
}
fmt.Println(content)
```

**HTTP API**

```
GET /api/v1/content/read?uri={uri}
```

```bash
curl -X GET "http://localhost:1933/api/v1/content/read?uri=viking://resources/docs/api.md" \
  -H "X-API-Key: your-key"
```

**响应**

```json
{
  "status": "ok",
  "result": "# API Documentation\n\nFull content of the file..."
}
```

HTTP 返回新增 `meta`（默认 `null`）；`with_meta=true` 时先绕过缓存 stat，再读取正文，返回 `{"timestamp_version":1796601600123}`。普通读取不增加版本 stat；按行截取和 Privacy 投影保留版本，实时 MCP 输出或版本不可用时为 `null`。
Python/TypeScript 的 `read()` 默认仍返回字符串；`with_meta=True` / `withMeta: true` 返回 `{content, meta}`，版本分别为 `meta["timestamp_version"]` / `meta.timestampVersion`。Go 使用 `ReadMeta()` 的 `Meta.TimestampVersion`。
版本由底层修改时间派生为 Unix 毫秒整数，`modTime` 不变。S3 保留秒级精度；读取不锁定写入，版本不是唯一修订号，元数据和正文也不是原子快照。需要字节一致性时可在批量写入中同时使用 `expected_sha256`。

---

### write()

写入文件，并自动刷新相关语义与向量。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | 要写入的文件 URI |
| content | str | 是 | - | 要写入的新内容 |
| mode | str | 否 | `replace` | `replace` 覆盖已有文件、缺失时创建；`append` 追加已有文件、缺失时创建；`create` 是 `replace` 的兼容别名 |
| wait | bool | 否 | `false` | 是否等待后台语义/向量刷新完成 |
| use_snapshot | bool | 否 | `false` | 在内容锁内为写入文件保存快照|
| defer_processing | bool | 否 | `false` | 对支持索引的命名空间，只保存正文，不派发语义或向量处理；FILE_ONLY 处理行为不变 |
| timeout | float | 否 | None | 已废弃：仅为兼容旧请求保留，传入值会被忽略；HTTP 超时使用客户端配置 |
| tags | string[] | 否 | 未设置 | 写入文件的显式检索标签，例如 `["team=search", "env=prod"]` |
| tag_mode | string | 否 | `replace` | 标签更新方式：`replace` 覆盖、`append` 按 key 合并、`clear` 清空已有标签且不要求传 `tags` |
| resolve_conflicts | bool | 否 | false | 解决冲突 |
| expected_timestamp_version | integer | 否 | None | 写入前要求版本匹配带版本读取返回的时间戳版本 |

**说明**

- `expected_timestamp_version` 在写锁内通过绕过缓存的后端 stat 校验。版本变化或文件目标缺失时返回 `CONFLICT`（HTTP 409），不会写正文、快照或索引任务。不传或 `null` 时保持原有逻辑；`0` 是有效版本。空字符串、数字字符串、布尔值、浮点数和负数均会被拒绝。
- 时间戳 CAS 失败的 `details` 包含 `conflict_type="timestamp_version_mismatch"`、`expected_timestamp_version` 和 `actual_timestamp_version`（目标缺失或版本不可用时为 null）。批量返回的 `conflicts` 也保留这些信息。
- CacheFS 查询元信息在 `v2` 缓存命名空间中保留毫秒精度。滚动升级期间，旧写入节点只会使 `v1` 缓存失效，因此应绕过查询缓存，直到所有写入节点均使用 `v2`。配置了 TTL 的旧缓存会过期；无过期时间的旧缓存及旧索引需要在升级完成后单独清理。
- 已安装 Skill 的文件通过 Skill 专用接口修改，包括包内 `resources/` 和 `memories/` 目录下的文件。此规则适用于 `wait` 和 `defer_processing` 的全部组合。
- `replace`、`append` 和作为兼容别名的 `create` 都会在目标缺失时创建文件；`append` 会以传入内容作为新文件的初始内容，其他情况下 `create` 与 `replace` 完全相同。目录目标在比较时间戳版本之前返回 `INVALID_ARGUMENT`（HTTP 400）。
- 使用任意模式创建缺失文件时，都只允许以下文本类扩展名：`.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.toml`、`.py`、`.js`、`.ts`。所有写入模式都会自动创建父目录。
- 已存在的 `.abstract.md` / `.overview.md` 可以修改正文，但不能通过公共 API 创建；只提交正文时会保留现有 OKF metadata，提交完整 OKF 时 metadata 必须与存量值一致。未知 metadata 字段会静默丢弃。伴随语义文件正文写入只重建该目录实际存在的 L0/L1 向量，不触发语义重新生成。
- 只有 `wait=false` 且 `defer_processing=false` 时，单文件写入才会登记文件写入任务。接口保存正文后返回任务编号 `task_id`。
- 设置 `wait=true` 后，接口在本次请求内保存文件、生成该文件的摘要并更新搜索索引，完成后返回。目录摘要沿用原有的累计变化阈值。达到阈值时，接口将父目录刷新作为独立任务提交到语义队列。入队后即可返回，由后台更新目录摘要。
- `defer_processing=true` 优先于 `wait`。接口只保存正文，并在指定 `use_snapshot=true` 时在同一写锁内保存快照。支持索引的目录会返回 `semantic_status=deferred` 和 `vector_status=deferred`。需要通过搜索找到新内容时，可执行 `reindex()`。推迟处理不能与实际生效的标签或访问权限更新、`resolve_conflicts=true` 合用。
- 两种直接写入方式都省略 `task_id`。`viking://system/` 等只保存文件的目录会将两项索引状态都标记为 `skipped`，此类目录不支持重建索引。
- 可通过 `processing_mode` 选择要执行的索引工作。接口会拒绝已经移除的 `regenerate_semantics` 和 `revectorize` 参数。
- 如果正文已保存，随后刷新文件自身的索引失败，接口会返回错误，已写入的正文仍可读取。
- 提供非空 `tags` 时，标签会在该文件首次向量 upsert 时写入，而非在处理完成后再单独更新。省略 `tags`，或显式传 `tags: []` 配合 `tag_mode: "replace"`，都不会修改已有标签。使用 `tag_mode: "clear"` 可清空全部已有标签，且 `clear` 会忽略同时传入的标签值。
- `resolve_conflicts=true` 表示编辑目的是进行冲突解决。

**Python SDK**

```python
result = client.write(
    uri="viking://resources/docs/api.md",
    content="# Updated API\n\nFresh content.",
    mode="replace",
    options={"tags": ["team=search", "env=prod"], "tag_mode": "replace"},
)
print(result["root_uri"])
```

**TypeScript SDK**

```typescript
await client.write("viking://resources/docs/new.md", "# New document\n", {
  tags: ["team=search", "env=prod"],
  tagMode: "replace",
});
```

**Go SDK**

```go
result, err := client.Write(
    ctx,
    "viking://resources/docs/api.md",
    "# Updated API\n\nFresh content.",
    &openviking.WriteOptions{
        Mode: "replace",
        Tags: []string{"team=search", "env=prod"},
        TagMode: "replace",
    },
)
if err != nil {
    return err
}
fmt.Println(result["root_uri"])
```

**HTTP API**

```
POST /api/v1/content/write
```

```bash
curl -X POST "http://localhost:1933/api/v1/content/write" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "uri": "viking://resources/docs/api.md",
    "content": "# Updated API\n\nFresh content.",
    "mode": "replace",
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

---

### batch_write()

在一个 Resource 或 Memory 目录下写入多个文件；全部写完后，再统一刷新一次受影响的语义与向量索引。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `root_uri` | string | 是 | - | 包含所有写入目标的已存在 Resource 或 Memory 目录 |
| `operations` | array | 是 | - | 要校验并执行的文件写入 |
| `wait` | boolean | 否 | `true` | 是否等待语义/向量刷新 |
| `use_snapshot` | boolean | 否 | `false` | 释放内容锁前，将成功写入的文件合并保存为一个快照 |
| timeout | float | 否 | None | 已废弃：仅为兼容旧请求保留，传入值会被忽略；HTTP 超时使用客户端配置 |
| `telemetry` | boolean/object | 否 | `false` | 是否返回操作遥测信息 |
| `processing_mode` | string | 否 | `semantic_and_vectors` | 整批统一的处理模式：`semantic_and_vectors` 或 `vectors_only` |
| `defer_processing` | boolean | 否 | `false` | 对支持索引的命名空间，只保存文件，不派发语义和向量处理；后处理由调用方安排。FILE_ONLY 处理行为不变 |
| `skip_conflicts` | boolean | 否 | `false` | 保留 revision 或存在性校验冲突的目标，返回冲突详情，同时继续执行兼容的 operation |

每个 operation 包含：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `uri` | string | 是 | 位于 `root_uri` 下的目标文件 URI |
| `content` | string | 条件必填 | UTF-8 文本；与 `content_base64` 必须且只能提供一个 |
| `content_base64` | string | 条件必填 | Base64 编码的字节；Memory 目标不支持 |
| `mode` | string | 否 | `replace`（默认）、`append`、`create` 或 `upsert` |
| `expected_sha256` | string | 否 | 要求已有文件字节匹配指定的小写 SHA-256 digest |
| `expected_timestamp_version` | integer | 否 | 在批量锁内、任何写入之前校验文件时间戳版本；不传或 `null` 时不校验，否则必须为非负整数 |
| `if_absent` | boolean | 否 | 仅在目标不存在时创建；不能与 `expected_sha256`、`expected_timestamp_version` 或 `append` 同时使用 |
| `resolve_conflicts` | boolean | 否 | 将这次替换标记为对已有 Resource Markdown 的人工冲突解决 |
| `tags` | string[] | 否 | - | 该文件的显式检索标签 |
| `tag_mode` | string | 否 | `replace` | 该文件标签写入方式：`replace`、`append` 或 `clear` |
| `acl` | object | 否 | - | 该文件的直接 ACL；需要该文件的 manage 权限 |

**说明**

- 不设置 operation 数量、单文件大小或总内容大小的应用层上限。
- 所有目标必须是 `root_uri` 下的文件、属于同一 context type，且规范 URI 不能重复。
- Resource 目标允许任意安全文件扩展名；Memory 目标仍使用文本扩展名白名单，且不接受二进制内容。
- `create`、`replace`、`upsert` 是“写成请求最终正文”的兼容写法：文件存在时覆盖，缺失时创建。`append` 在文件存在时追加，文件缺失时以请求正文创建文件。
- `processing_mode` 对整个 batch 生效，不能在不同 operation 中混用语义模式；`vectors_only` 不刷新父目录语义，只维护变化文件的向量。
- `tags`、`tag_mode` 与 `acl` 按 operation 生效；tags 会随该文件首次向量 upsert 写入，`clear` 不要求传 `tags` 并会忽略同时传入的标签值。
- `expected_sha256` 和 `if_absent` 会在整批目标锁持有期间校验。设置 `skip_conflicts=true` 后，校验失败的目标会进入 `conflicts` 且不会被覆盖；权限、传输和实际写入失败仍然报错。
- `expected_timestamp_version` 使用相同的冲突处理方式，整批校验完成后才开始写入；可与 `expected_sha256` 合用，要求两项校验都通过。
- 目录目标在比较时间戳版本之前识别：默认返回 `INVALID_ARGUMENT`；设置 `skip_conflicts=true` 后记录目录冲突并跳过该 operation。
- `resolve_conflicts=true` 会比较新旧 Markdown、保留冲突历史，并更新 `has_conflict` 与 `conflict_num` 标签。它对 `replace` 及其兼容别名 `create` 生效，只接受文本正文，且不能与 `defer_processing` 同时使用；目标不存在、不是 Resource Markdown，或 mode 为 `append` / `upsert` 时仍按普通写入处理。
- 整批先获取所有目标文件的精确锁，再校验并写入。同一目录下不同文件的写入可以并行，同一文件的写入以及父目录删除、移动仍会冲突。文件锁保护批量写入及其关联的处理，目录刷新另行执行。
- 批量写入按直接父目录安排独立刷新。同一批对同一父目录的变更合计一次提交。父目录刷新沿用 `write()` 的规则。
- 底层 I/O 中途失败时，本批次较早完成的写入仍可能已经可见。
- 已存在的 `.abstract.md` / `.overview.md` 可以 replace 或 append；系统会保留并校验受保护的 OKF metadata，并只重建对应目录实际存在的 L0/L1 向量。
- `semantic_status` 和 `vector_status` 表达此次批量写入所跟踪的语义和向量工作。父目录刷新在独立的后台任务中完成。
- 每个成功请求都会创建一个持久化 `content_batch_write` Task。未启用延迟处理时，会向 QueueFS 的 `ContentWrite` 队列写入一条根消息；默认 SQLite QueueFS 会持久化该消息，显式配置 `backend=memory` 时进程退出后不保留。`wait=false` 在入队后返回 `task_id`，`wait=true` 等待 Task 终态并移除 `task_id`。
- 对支持索引的命名空间，设置 `defer_processing=true` 后不会产生 `ContentWrite`、`Semantic` 或 `Embedding` QueueFS 消息；正文提交后 Task 会被直接完成。`wait=false` 返回已经处于终态的 `task_id`，`wait=true` 读取相同终态结果并移除 `task_id`。同时设置 `use_snapshot=true` 时，会在 Task 完成前为成功写入的文件生成一次快照。调用方需另行安排后处理，例如执行 `reindex()`；该模式拒绝实际的 tags/ACL 更新及 `resolve_conflicts=true`。
- FILE_ONLY 批写在 `defer_processing` 为 true 或 false 时都保持原有行为：语义/向量状态为 `skipped`，仍通过一条 `ContentWrite` 根消息完成 Task，不执行索引处理。`wait=false` 在入队后返回，`wait=true` 等待该 Task 完成。命名空间及参数校验仍然生效，FILE_ONLY 目标不支持 reindex。
- 若正文已提交但异步刷新入队失败，正文不会回滚。可使用相同最终正文通过 `replace`、`create` 或 `upsert` 重写；不要直接重放已经成功过的 `append`，否则会重复追加。

**Python SDK**

```python
result = client.batch_write(
    root_uri="viking://resources/wiki",
    operations=[
        {
            "uri": "viking://resources/wiki/new.md",
            "content": "# 新页面\n",
            "mode": "upsert",
        },
        {
            "uri": "viking://resources/wiki/existing.md",
            "content": "# 更新后的页面\n",
            "mode": "replace",
            "resolve_conflicts": True,
        },
    ],
    wait=True,
)
```

**TypeScript SDK**

```typescript
const result = await client.batchWrite("viking://resources/wiki", [
  {
    uri: "viking://resources/wiki/new.md",
    content: "# New page\n",
    mode: "upsert",
  },
]);
console.log(result);
```

**Go SDK**

```go
content := "# New page\n"
result, err := client.BatchWrite(ctx, "viking://resources/wiki", []openviking.BatchWriteOperation{
    {URI: "viking://resources/wiki/new.md", Content: &content, Mode: "upsert"},
}, nil)
if err != nil {
    return err
}
fmt.Println(result)
```

**HTTP API**

```
POST /api/v1/content/batch-write
```

```bash
curl -X POST http://localhost:1933/api/v1/content/batch-write \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "root_uri": "viking://resources/wiki",
    "operations": [
      {
        "uri": "viking://resources/wiki/new.md",
        "content": "# 新页面\n",
        "mode": "upsert"
      }
    ],
    "wait": true
  }'
```

**`wait=true` 且刷新完成时的响应**

```json
{
  "status": "ok",
  "result": {
    "root_uri": "viking://resources/wiki",
    "created": ["viking://resources/wiki/new.md"],
    "updated": [],
    "unchanged": [],
    "semantic_status": "complete",
    "vector_status": "complete",
    "queue_status": {
      "Semantic": {
        "processed": 1,
        "error_count": 0,
        "errors": []
      }
    }
  }
}
```

CLI 当前不直接提供批量写入命令。

---

### download()

以原始字节流下载文件，适用于图片、PDF 和其他非文本内容。响应使用 `application/octet-stream`，并通过 `Content-Disposition` 返回文件名。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `uri` | string | 是 | 要下载的文件 URI |

**Python SDK**

```python
from pathlib import Path

Path("logo.png").write_bytes(
    client.download_bytes("viking://resources/images/logo.png")
)
```

**TypeScript SDK**

```typescript
import { writeFile } from "node:fs/promises";

const bytes = await client.downloadBytes("viking://resources/images/logo.png");
await writeFile("logo.png", bytes);
```

**Go SDK**

```go
// Requires the os package.
data, err := client.DownloadBytes(ctx, "viking://resources/images/logo.png")
if err != nil {
    return err
}
if err := os.WriteFile("logo.png", data, 0600); err != nil {
    return err
}
```

**HTTP API**

```http
GET /api/v1/content/download?uri={uri}
```

```bash
curl --get http://localhost:1933/api/v1/content/download \
  -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/images/logo.png" \
  --output logo.png
```

**响应**

成功时返回 HTTP `200` 和文件原始字节，不使用标准响应格式：

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Disposition: attachment; filename*=UTF-8''logo.png

<binary body>
```

`ov get <uri> <local-path>` 通过上述 HTTP API 下载文件并写入本地路径。

---

### ensure_directory_index()

确保一个既有目录的语义索引就绪，保留已有 L0/L1 内容和标签。仅当 `.abstract.md` 和 `.overview.md` 都不存在时，使用 `fallback_abstract` 创建 L0。已有摘要保持不变，只补缺失索引，不调用 LLM。目标为文件、namespace 不支持语义索引、摘要为空或格式损坏、无权限时返回错误。

**Python SDK**

```python
result = client.ensure_directory_index(
    uri="viking://resources/project/",
    fallback_abstract="This is the compile generated folder",
    wait=True,
)
client.set_tags(
    uri="viking://resources/project/",
    tags=["compile_target=true"],
    mode="append",
    recursive=False,
)
```

TypeScript 对应 `client.ensureDirectoryIndex(uri, fallbackAbstract, { wait: true })`；Go 对应 `client.EnsureDirectoryIndex(ctx, uri, fallbackAbstract, nil)`，默认等待索引就绪。

**HTTP API**

```http
POST /api/v1/content/ensure_directory_index
Content-Type: application/json

{
  "uri": "viking://resources/project/",
  "fallback_abstract": "This is the compile generated folder",
  "wait": true
}
```

`uri` 和非空的 `fallback_abstract` 必填。`wait` 默认 `true`，返回时确认已有摘要对应的全部索引层可读取。`wait=false` 时缺失索引进入队列，结果包含 `task_id`；`indexed_levels` 只列出响应时已经可读取的层。接口检查目录写权限，不处理子目录。

**响应**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project",
    "created_abstract": true,
    "indexed_levels": [0],
    "vector_status": "complete"
  }
}
```

---

### set_tags()

设置用于检索过滤的显式标签。`replace` 替换已有标签，`append` 按输入顺序执行 `k=v`、`k+=number`、`k-=number`，`clear` 清空已有标签。算术操作使用有限十进制数，key 不存在时按 0 处理，结果允许为负数；该过程是读改写，不保证并发原子性。对目录设置 `recursive=true` 时会更新目录下的文件。

**Python SDK**

```python
result = client.set_tags(
    uri="viking://resources/project/",
    tags=["team=search", "env=prod"],
    mode="replace",
    recursive=True,
)

batch = client.batch_set_tags(
    ["viking://resources/project/a.md", "viking://resources/project/b.md"],
    ["used_count+=1"],
    mode="append",
)
```

**TypeScript SDK**

```typescript
const result = await client.setTags(
  "viking://resources/project/",
  ["team=search", "env=prod"],
  { mode: "replace", recursive: true },
);
const batch = await client.batchSetTags(
  ["viking://resources/project/a.md", "viking://resources/project/b.md"],
  ["used_count+=1"],
  { mode: "append" },
);
```

**Go SDK**

```go
result, err := client.SetTags(
    ctx,
    "viking://resources/project/",
    []string{"team=search", "env=prod"},
    &openviking.SetTagsOptions{Mode: "replace", Recursive: true},
)
batch, err := client.BatchSetTags(
    ctx,
    []string{"viking://resources/project/a.md", "viking://resources/project/b.md"},
    []string{"used_count+=1"},
    &openviking.SetTagsOptions{Mode: "append"},
)
```

**HTTP API**

```http
POST /api/v1/content/set_tags
POST /api/v1/content/batch_set_tags
Content-Type: application/json
```

```bash
curl -X POST http://localhost:1933/api/v1/content/set_tags \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "uri":"viking://resources/project/",
    "tags":["team=search","env=prod"],
    "mode":"replace",
    "recursive":true
  }'
```

`POST /api/v1/fs/attrs/set_tags` 是等价兼容路径，当前 Python、TypeScript、Go SDK 和 CLI 使用该路径。

批量接口接受 1～50 个 URI，返回 `items` 和 `failed`。目标没有语义记录时仍属于成功项，`tags_updated=false`；只有真实异常进入 `failed`。

**响应**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project/",
    "updated_uris": [
      "viking://resources/project/guide.md"
    ],
    "root_uri": "viking://resources/project/",
    "context_type": "resource",
    "tags": [
      "team=search",
      "env=prod"
    ],
    "mode": "replace",
    "success_count": 1,
    "skipped_count": 0,
    "failed_count": 0,
    "tags_updated": true
  }
}
```

`updated_uris` 是实际更新的语义记录 URI；目录递归更新时，`success_count`、`skipped_count` 和 `failed_count` 汇总各目标的处理结果。

---

### reindex()

对已经存储在 OpenViking 中的现有内容，校验并修复语义产物和/或向量索引。对于 resource 和 skill，reindex 会比较正式内容与已有向量记录：缺失或过期的记录会被重建，内容已不存在的孤儿向量会被删除，状态一致的记录会被跳过。只有完整读取两边状态后才允许删除；需要无条件重建现有内容时使用 `force=true`，但完整性检查仍会执行。

这个接口面向已有的 `viking://...` 内容，不负责导入新文件。常规导入请使用[资源管理](#资源管理)。

**认证**

- `api_key` 模式下，共享区 `viking://resources/...` 需要 admin key；普通 user key 只能重建自己的 `viking://user/<user_id>/...`，也可以使用等价的 `viking://~/...` 个人目录别名。root key 不能访问租户级数据 API。
- Python HTTP client / CLI：使用当前认证身份发起请求

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| uri | str | 是 | - | 要重新索引的 Viking URI |
| mode | str | 否 | `vectors_only` | 重建模式：`vectors_only` 或 `semantic_and_vectors` |
| wait | bool | 否 | `true` | 是否等待任务完成 |
| force | bool | 否 | `false` | 是否跳过内容指纹比较并强制重新处理范围内全部 resource/skill 文件和目录 level |
| recursive | bool | 否 | `true` | 是否递归处理下级内容；resource/skill 的两种重建模式都遵守该参数 |
| tags | list[str] | 否 | `null` | 写入本次成功重建的全部向量记录。省略或空数组配合 `replace` 时保留已有 tags |
| tag_mode | str | 否 | `replace` | 标签写入模式：`replace`、`append` 或 `clear`；`clear` 不要求传 `tags` 并清空已有标签 |

HTTP 请求体会忽略未知字段，便于客户端与服务端在字段演进期间兼容。`uri` 可以使用其他 content API 支持的 OpenViking 路径变量，服务端会先解析再校验。

**支持的 URI 范围**

- `viking://`
- `viking://user`
- `viking://user/<user_id>`
- `viking://resources`
- `viking://resources/...`
- `viking://user/<user_id>/memories/...`
- `viking://user/<user_id>/skills`
- `viking://user/<user_id>/skills/<skill_name>`

`reindex()` 不支持会话命名空间。请求 `viking://session/...` 或
`viking://user/<user_id>/sessions/...` 会被拒绝；重建更大的 user 命名空间时，
session 子树会被跳过。

具体 user 根的 namespace reindex 会处理 `resources`、skill package、memory shard、peer 的 resources/memories，以及其他已索引的直属文件和自定义一级目录。宽范围操作使用分页浅层发现，跳过 session、privacy、内部 settings 与存储控制子树。带 actor-peer 视图的请求应指定明确可见的内容目标，因为更大的 namespace 无法提供完整的正式内容视图。

namespace 会结合正式内容和已有向量记录发现目标，并按受支持的 URI 前缀一次读取、复用完整的轻量向量记录清单，因此可以清理已经缺失的内容根。可重试错误或记录数量变化最多触发三次整份重读；读取不完整时不执行删除。直接请求已经缺失的目标仍返回 `NOT_FOUND`，应从仍存在的父范围或 namespace 清理其残留向量；具体内容请求不会扩大到兄弟范围。

memory 使用原文件的 L2，不再生成虚拟 `#chunk_NNNN` 记录。reindex 会清理全部孤儿记录和历史 chunk；显式文件请求也会清理自身旧 chunk。原 memory 文件处理失败时保留其已有 L2，名称类似 chunk URI 的真实文件也不会被误删。

memory 目录 L0/L1 分别要求有效且非空的 `.abstract.md`/`.overview.md` 来源。确认来源缺失或为空时删除该 level 的旧记录；IO 或格式错误时保留旧记录，增加 `failed_records` 并报告 warning。另一 level 与健康文件继续处理。

`semantic_and_vectors` 模式中，memory 目录目标先清理孤儿记录，再复用与 `add_resource` 相同的处理流程，并等待相关语义和向量任务完成。精确 memory 文件目标只重建自身 L2 和清理历史 chunk，不重新生成目录语义。

**模式说明**

- `vectors_only`：比较当前内容指纹与向量记录指纹，只重建缺失或过期的 L0/L1/L2；不会重写 `.abstract.md` 和 `.overview.md`
- `semantic_and_vectors`：先修复语义产物，再更新对应的 L0/L1/L2 向量

对于 `resource` 和 `skill`，`semantic_and_vectors` 会刷新目录/文件语义产物，包括 `.abstract.md` 和 `.overview.md`。对于 `memory`，它会重建当前已持久化 memory 子树的语义和向量。

resource/skill 的两种模式共用一次正式内容扫描和一次轻量向量记录读取。每个来源只读取一次，并在后续处理中复用。`force=true` 会跳过指纹相等判断并重新处理范围内全部可用 level；完整性检查仍然执行。

对 resource/skill 目录设置 `recursive=false` 时，两种模式都只处理目标目录自身的 L0/L1。直接子项只用于聚合目标目录，不会被扫描或重建。namespace 重建按子树执行，使用目录中已有的摘要和概览补建命名空间根目录的 L0/L1，并要求 `recursive=true`。memory 仍使用原有 reindex 链路。

传入非空 `tags` 时，标签会随 reindex 生成的向量记录在同一次写入中保存，不会在完成后额外调用 `set_tags`。目录或 namespace reindex 会把标签应用到本次成功重建的目录 L0/L1 和叶子 L2 记录。`replace` 覆盖已有标签，`append` 按 key 合并；`replace` 配合空数组时不修改已有标签。`clear` 不要求传 `tags`，会清空已有标签；即使同时传入标签值也会忽略。

子树 reindex 不是事务性操作。如果部分记录因缺少语义来源或 embedding 失败而未重建，只有成功写入的记录会更新标签。

**Python SDK**

```python
result = client.reindex(
    uri="viking://resources",
    mode="vectors_only",
    wait=False,
    options={
        "tags": ["team=search", "env=prod"],
        "tag_mode": "replace",
    },
)
print(result)
```

```python
result = client.reindex(
    uri="viking://user/default/skills",
    mode="semantic_and_vectors",
    force=True,
    wait=False,
)
print(result["status"])
```

**TypeScript SDK**

```typescript
console.log(await client.reindex("viking://resources/docs/", {
  force: true,
  tags: ["team=search"],
  tagMode: "append",
}));
```

**Go SDK**

传入非 `nil` 的 `ReindexOptions` 时，省略 `Wait` 使用 Go 的布尔零值 `false`；
只有 `opts=nil` 时 SDK 才会应用 `wait=true` 的默认值。

```go
result, err := client.Reindex(ctx, "viking://resources", &openviking.ReindexOptions{
    Mode: "vectors_only",
    Force: true,
    Tags: []string{"team=search"},
    TagMode: "replace",
})
if err != nil {
    return err
}
fmt.Println(result["status"])
```

**HTTP API**

```
POST /api/v1/content/reindex
```

不存在 `/api/v1/maintenance/reindex` 端点。请使用 `/api/v1/content/reindex`。

```bash
curl -X POST http://localhost:1933/api/v1/content/reindex \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{
    "uri": "viking://resources",
    "mode": "vectors_only",
    "wait": false,
    "force": true,
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

**异步响应（`wait=false`）**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources",
    "mode": "vectors_only",
    "object_type": "resource",
    "status": "accepted",
    "task_id": "task_xxx"
  }
}
```

使用返回的 task 查询后台任务：

```bash
curl -X GET http://localhost:1933/api/v1/tasks/task_xxx \
  -H "X-API-Key: your-admin-key"
```

Reindex 后台任务的 `task_type` 为 `admin_reindex`，`resource_id` 等于请求中的 `uri`，也可以这样列出：

```text
GET /api/v1/tasks?task_type=admin_reindex&resource_id=viking://resources
```

任务记录持久化在 `/local/{account_id}/_system/tasks/{user_id}/{task_id}.json`，服务重启后仍可查询。

**结果字段**

| 字段 | 说明 |
|------|------|
| status | 同步完成时为 `completed`，后台执行时为 `accepted` |
| uri | 解析路径变量后的请求 URI |
| object_type | 推断出的目标类型，例如 `resource`、`skill`、`memory`、`user_namespace`、`skill_namespace` 或 `global_namespace` |
| mode | 实际执行的 reindex 模式 |
| scanned_records | 被检查的记录或语义源数量 |
| rebuilt_records | 成功重建的向量记录数量 |
| deleted_records | 已确认没有对应内容并删除的向量记录数量 |
| unsupported_records | 因没有可用向量来源而跳过的记录数量 |
| failed_records | 重建失败的记录数量 |
| duration_ms | 同步执行耗时，单位毫秒 |
| warnings | 可恢复的单条记录级 warning |
| task_id | 后台任务 ID，仅 `wait=false` 时返回 |

**行为说明**

- Reindex 不会删除整个向量集合；它覆盖有效内容的向量记录，并只删除已确认没有对应内容的记录。
- 同一个 URI 和 owner 同时只能运行一个 reindex 任务。对同一目标的并发请求会返回 conflict。
- 对 resource 文件，文本文件在没有 summary 时可以使用文件正文；非文本文件需要已生成的 summary 或已有向量记录 fallback，否则会计为 unsupported。

**当前限制**

- Reindex 会使用当前系统中“尽可能可恢复”的输入进行重建，不保证所有场景都能逐字节回放历史当时的 embedding 输入。
- Memory 的 semantic reindex 基于当前已持久化的 memory 树，不会重建最初按时间顺序执行的记忆抽取流水线。

---

## 资源 Watch

Watch API 管理资源的周期检查、暂停、恢复和手动触发。

### Watch 监控任务管理

列出、查看、更新和触发通过 [`add_resource`](#add-resource) 配合 `watch_interval > 0` 创建的监控任务。REST（`/api/v1/watches`）和 `ov task watch` 提供完整管理操作；MCP 提供 `list_watches` 和 `cancel_watch`，用于列出和删除 Watch。

#### 1. 用途与说明

通过 `task_id` 定位任务，或通过 `to_uri` 查找唯一可访问的任务。Connector Watch 可以与任意 Watch 共享目标；多个可访问的 Watch 匹配时，按 URI 操作会返回 `409 Conflict`，需要改用 `task_id`。同时提供两个参数时，它们必须指向同一任务，否则返回 `400`。

Connector Watch 的 `to` 是导入目的地，可以是多个导入共享的父目录。Connector Watch 不参与目标互斥；
同账号内只有两个原生 Watch 的目标相同时才冲突。登记、手动触发和周期运行
不对 `to` 加数据目录锁，运行中的 Connector Watch 也不阻塞 `mkdir`、`rm`、`mv` 或 `cp`。
同一个 Watch 仍只允许一轮运行。文件操作自身的 PathLock 继续生效；
公共 `mkdir` 仍检查原生 Watch 的运行占用，创建路径与其目标相同、包含其目标或位于其目标子树时会等待，超时报忙。
`rm`、`mv` 和 `cp` 的 Watch 协调路径也保留原生 Watch 的运行保护。
原生 Watch 即使暂停或删除，只要本轮尚未结算，运行占用保护仍然生效。
删除或移动导入目录不会取消正在运行的 Connector，它可能继续向本轮提交的目的地写入。

**操作**：
- **列出**（`GET /api/v1/watches`）— 返回 `{tasks, total}`；可传 `?active_only=true` 过滤、`?limit=100` 分页，或 `?to_uri=...` 查找单个任务
- **查看**（`GET /api/v1/watches/{task_id}`）— 查看单个任务；可选 `?to_uri=` 做跨键一致性校验
- **更新**（`PATCH /api/v1/watches/{task_id}` 或 `PATCH /api/v1/watches?to_uri=...`）— 部分更新 `watch_interval`、`is_active`、`reason`、`instruction`。`is_active` 与 `watch_interval` 独立：修改 `is_active` 可在不丢失配置周期的前提下暂停/恢复任务。
- **删除**（`DELETE /api/v1/watches/{task_id}` 或 `DELETE /api/v1/watches?to_uri=...`）
- **触发**（`POST /api/v1/watches/{task_id}/trigger` 或 `POST /api/v1/watches/trigger?to_uri=...`）— 触发即返回（fire-and-forget），重新导入在后台异步执行

#### 2. 接口和参数说明

对每个单任务端点，路径中的 `{task_id}` 都可用查询参数 `?to_uri=` 替代。CLI 的 `<key>` 参数会自动分类：任何以 `viking://` 开头的值走 by-URI 路径，其他值视为 task_id（其它 scheme 如 `http://` 会在本地直接报错，避免静默 404）。

**`GET /watches` 分页**

| 参数 | 类型 | 说明 |
|------|------|------|
| limit | integer | 每页 1–200 条；传入后启用分页。 |
| cursor | string | 使用上一页返回的 `next_cursor`；单独传 cursor 时每页默认 100 条。 |
| active_only | boolean | 默认 false；后续页需保持同一过滤条件。 |

分页返回 `{tasks, total, has_more, next_cursor}`。`total` 是当前可见且符合过滤条件
的 Watch 总数；末页 `next_cursor` 为 `null`。按 `created_at DESC, task_id DESC`
排序。使用相同服务和表的 MySQL 节点可共享游标；请求身份和过滤条件必须一致。
非法游标、分页与 `to_uri` 单任务查找混用返回 `400`。不传 `limit/cursor` 时
保留原来的不分页响应。

每页读取当前数据，不提供跨请求快照；首页之后新增且排在游标之前的 Watch 需从
首页重新查询，删除游标对应的 Watch 不影响继续翻页。MySQL 使用游标条件和
`LIMIT`，只把公开字段读入应用，不读取鉴权和 checkpoint。File 从已有内存缓存
扫描并选出一页，不重读磁盘快照，也不排序整个列表。精确总数仍需统计匹配记录。

**`PATCH /watches` 请求体**（字段均可选，至少需提供一个）

| 字段 | 类型 | 说明 |
|------|------|------|
| watch_interval | float | 新的检查周期（分钟），必须 `> 0`；如需暂停而保留周期请改用 `is_active=false`。 |
| is_active | bool | 切换激活状态而保留配置周期（暂停 / 恢复）。 |
| reason | string | 更新该监控任务的记录原因。 |
| instruction | string | 更新语义处理指令。 |

自动调度读取当前参数并占用 Watch，冻结本轮参数后才完成到期任务选取；原生 Watch 在占用时还持有目标锁。
占用后的参数修改从下一轮生效。暂停阻止后续自动选取，已选取或正在执行的任务继续运行；暂停期间
仍可手动触发。

托管 Connector 的控制面还可独立提交 `credential_state` 通知，不能与上述字段组合。该对象包含引用归属字段 `account_id`、`resource_id`、`user_id`、`ov_user_id`、`ov_account_id`、`type`、`platform`，以及正整数存储版本 `version` 和布尔值 `authorized`。内核核对 watch 私有引用并忽略过期或重复通知；撤销时记录自动暂停，重新授权时仅恢复自动暂停的任务。手动暂停/恢复清除自动暂停标记，执行历史保留。通知水位和暂停标记只存储在私有 watch 数据中，不出现在查询响应；历史无标记的暂停任务保留原状态。

未识别字段会被拒绝，并返回 HTTP `400` 和 `INVALID_ARGUMENT`（请求模型使用 `extra="forbid"`）。未传字段保留原值。

#### 3. 使用示例

**HTTP API**

```bash
# 列出活跃监控任务（去掉 ?active_only 可同时包含已暂停的任务）
curl -s "http://localhost:1933/api/v1/watches?active_only=true" \
  -H "X-API-Key: your-key"

# 首页；后续页携带返回的 next_cursor，并保持过滤条件
curl -s "http://localhost:1933/api/v1/watches?active_only=true&limit=100" \
  -H "X-API-Key: your-key"
curl -sG "http://localhost:1933/api/v1/watches" \
  -H "X-API-Key: your-key" \
  --data-urlencode "active_only=true" --data-urlencode "limit=100" \
  --data-urlencode "cursor=<next_cursor>"

# 暂停一个监控任务而保留其检查周期
curl -X PATCH "http://localhost:1933/api/v1/watches/<task_id>" \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"is_active": false}'

# 触发一次立即刷新（fire-and-forget，立即返回，重新导入在后台执行）
curl -X POST "http://localhost:1933/api/v1/watches/<task_id>/trigger" \
  -H "X-API-Key: your-key"

# 按 URI 而非 task_id 定位任务
curl -X DELETE "http://localhost:1933/api/v1/watches?to_uri=viking://resources/guide.md" \
  -H "X-API-Key: your-key"
```

**Python SDK**

以下使用 `SyncHTTPClient`；使用 `AsyncHTTPClient` 时，每次调用都需加 `await`。

```python
watches = client.list_watches(active_only=True)
client.update_watch(to_uri="viking://resources/guide.md", is_active=False)
client.trigger_watch(to_uri="viking://resources/guide.md")
client.delete_watch(to_uri="viking://resources/guide.md")
```

**TypeScript SDK**

```typescript
const watches = await client.listWatches({ activeOnly: true });
await client.updateWatch(
  { toUri: "viking://resources/guide.md" },
  { isActive: false },
);
await client.triggerWatch({ toUri: "viking://resources/guide.md" });
await client.deleteWatch({ toUri: "viking://resources/guide.md" });
```

**Go SDK**

```go
watches, err := client.ListWatches(ctx, &openviking.ListWatchesOptions{
    ActiveOnly: true,
})
updated, err := client.UpdateWatch(ctx, openviking.UpdateWatchOptions{
    ToURI:    "viking://resources/guide.md",
    IsActive: openviking.Bool(false),
})
triggered, err := client.TriggerWatch(ctx, openviking.WatchRef{
    ToURI: "viking://resources/guide.md",
})
deleted, err := client.DeleteWatch(ctx, openviking.WatchRef{
    ToURI: "viking://resources/guide.md",
})
_, _, _, _ = watches, updated, triggered, deleted
```

**响应**

列出任务时返回：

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
    "total": 1
  }
}
```

`source_type` 是可选的来源元数据。显式 Connector `add_type` 优先（例如 `tos` 或
`feishu_project`）；原生导入返回 `feishu`、`git`、`url` 或 `local`。历史任务或
无法分类的任务返回 `null`。

首次执行前，`last_task_id`、`last_status` 和 `last_error` 均为 `null`。执行后，
`last_task_id` 指向对应的普通导入任务（预检查失败时可能为 `null`），`last_status`
为 `completed`、`failed` 或 `cancelled`；失败时 `last_error` 返回经过凭据脱敏且最多
500 字符的错误信息。可用 `ov task status <last_task_id>` 查看对应导入任务详情。

查看单个任务以及成功更新时，`result` 直接是同一结构的任务对象。删除和触发分别返回：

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

`scheduled=true` 只表示后台执行已调度，不表示重新导入已经完成；应再次查看任务，直到
`last_execution_time` 更新，并检查 `last_status` 和 `last_error`。

**MCP**

```text
list_watches()                                            # 每个任务一行；只暴露 URI，不暴露 task_id
cancel_watch(to_uri="viking://resources/guide.md")        # 按 URI 幂等删除
```

删除 Watch 会移除定时任务，已导入的资源保留。MCP 只提供列出和删除 Watch。创建 Watch 时，使用 [`add_resource`](#add-resource) 并设置 `watch_interval`；暂停、恢复、触发和调整已有 Watch 的周期使用 CLI 或 REST。重复导入不会更新已有 Watch。

---

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [CLI 命令参考](../cli/ov.md)
