---
description: 将文档和代码仓库导入 OpenViking，规范 Resource 目录组织，配置 Watch 自动刷新，并用 OpenViking Assets 声明式同步多仓知识库。
---

# 资源导入与组织

OpenViking 将文档、网站、代码仓库、数据集和编译产出的知识库统一作为 **Resource** 管理在 `viking://` 空间下。本指南涵盖四项核心实践：

1. 导入资源并验证语义检索、原文读取与来源核对。
2. 按可见范围与分类约定组织 Resource 目录，避免多 Agent 重复建目录。
3. 使用 Watch 持续刷新会变化的远程来源。
4. 使用 OpenViking Assets 以声明式 YAML 复现和同步多仓知识库。

支持的文件格式、完整 HTTP/SDK 参数、Watch 接口与 Assets 解析协议见[资源与内容 API](../reference/api/resources.md) 和[快照、OVPack 与 Assets API](../reference/api/ovpack.md)。

## 前置条件

- **OpenViking 服务与 CLI**：按[快速开始](../getting-started/quickstart.md)完成连接配置，当前账号需具备目标目录的写入和读取权限。
- **模型配置**：资源处理、语义索引和回答生成会调用已配置的 Embedding 与 VLM 模型。
- **可选 Agent（`ov chat`）**：如需用 VikingBot 验证端到端回答，按 [VikingBot](../superagent/vikingbot.md) 启用并连接同一 OpenViking 服务。

## 导入并验证资源

建议先用四份虚构的“灯塔项目”样例走完 **导入 → 检索 → 读原文 → 回答 → 核对来源** 闭环，再换成业务资料。

### 1. 导入目录

下载并解压[灯塔项目资料包](/quickstart/lighthouse-zh-v1.zip)，导入独立演示路径。`--wait` 会等待解析与索引完成：

```bash
unzip lighthouse-zh-v1.zip
ov add-resource ./lighthouse-zh --to viking://resources/onboarding-zh-v1 --wait
ov tree viking://resources/onboarding-zh-v1
```

每份 Markdown 会处理为同名子目录：

```text
viking://resources/onboarding-zh-v1/
├── project/project.md
├── feedback/feedback.md
├── meeting/meeting.md
└── limits/limits.md
```

若 `--wait` 超时，用返回的 `task_id` 执行 `ov task status <task_id>` 查询进度（见[系统与运维 API](../reference/api/system-and-ops.md)）。任务达到 `completed` 前，不要把空检索结果误判为导入失败。

### 2. 检索、读原文并核对回答

将检索范围限定到刚导入的目录，再根据命中 URI 打开原文核对依据：

```bash
ov find "灯塔项目怎样收集反馈，开始试点前要准备什么？" \
  --uri viking://resources/onboarding-zh-v1

ov read viking://resources/onboarding-zh-v1/project/project.md
ov read viking://resources/onboarding-zh-v1/meeting/meeting.md
ov read viking://resources/onboarding-zh-v1/feedback/feedback.md
```

用 VikingBot 验证端到端有据回答：

```bash
ov chat --session lighthouse-resources-v1 -m "请只使用 viking://resources/onboarding-zh-v1 的资料，先进行语义检索，再读取相关原文，依次回答：反馈由谁在什么时候导出？试点开始前要准备什么？试点何时结束、预算多少？每项结论列出完整来源 URI，资料未说明的内容请标为尚未确定。"
```

对照原文核对回答事实与来源：

| 问题类型 | 问题 | 预期事实 | 来源 |
| --- | --- | --- | --- |
| 单份资料 | 谁在什么时候导出反馈？ | 试点管理员每周五导出，并交给项目负责人 | `feedback/feedback.md` |
| 多份资料 | 试点开始前要准备什么？ | 离线安装包、本地存储目录、反馈登记模板、一次离线导出演练 | `project/project.md`、`meeting/meeting.md` |
| 尚无答案 | 试点何时结束、预算多少？ | 两项均尚未确定 | `meeting/meeting.md` |

### 3. 添加与更新参数约定

- 一个逻辑来源只保留一个稳定根目录，写入前可用 `ov ls` 或 `ov stat` 检查目标是否已存在。
- 新增来源优先使用 `parent` 指定父目录；同步固定来源或需要直接指定目录名时再使用精确 `to`。
- 预期父目录尚不存在时，CLI 传 `--parent-auto-create`，SDK/API 传 `create_parent=true`（MCP 的 `parent` 会自动建目录）。
- `reason` 说明添加意图与用途；`tags` 仅在请求或策略明确要求时传入。
- 账号管理员可通过 `user_config_defaults.add_targets.resource_uri` 配置默认写入目录，身份级 `add_targets.resource_uri` 可覆盖默认值；显式传入的 `to` 或 `parent` 始终优先。
- **Subversion（SVN）：** 用 `ov add-resource ./project-docs --ignore-dirs .svn --to viking://resources/project-docs` 导入本地工作副本。该命令跳过 SVN 元数据，但会上传本地修改和未纳入版本控制的文件。Watch 无法通过上传的目录轮询 SVN 仓库。如需刷新，请更新工作副本后重新执行该命令。

## 组织 Resource 目录

目录结构决定可见范围、检索边界和协作方式。以下约定**仅适用于 Resource**，不要套用到 `memories/`（由记忆 Schema 组织）或 `skills/`（通过 `add_skill` / `ov add-skill` 安装）。

### 可见范围

| 位置 | 可见范围 | 用途 |
| --- | --- | --- |
| `viking://resources/` | 当前账号共享 | 多个身份共同使用的资料，细粒度权限由 ACL 控制 |
| `viking://~/resources/` | 当前认证身份私有 | 个人或单个 Agent 独立使用的资料 |
| `viking://~/peers/<peer>/resources/` | 当前身份下的指定 peer | 与稳定交互对象关联的资料 |

OpenViking 中的 `user` 是经过认证的上下文所有者（人、Agent、应用或服务），`viking://~` 始终指向当前请求身份自己的空间。`account_id` 本身就是团队边界，无需再套 `teams/<team>/`。切勿把密码、Token 或私钥作为普通 Resource 上传。

### 常用目录约定

按需创建以下分类目录即可，既可直接放在 Resource 根目录下，也可放在可选协作容器 `projects/<project>/` 下（仅在项目名稳定且多身份共享时使用，不替代账号或 ACL 权限控制）。统一命名可防止不同 Agent 建出 `doc`、`docs`、`documents`、`pdfs` 等同义目录：

| 目录 | 内容 | 边界 |
| --- | --- | --- |
| `repos/` | 完整代码仓库 | 保留仓库内部结构，不按编程语言拆分 |
| `docs/` | 手册、规范、Office 文档、论文、文档快照 | 复现代码放 `repos/`，数据集放 `datasets/` |
| `sites/` | 按 URL、域名或 Feed 导入/刷新的网页树 | 单个离线文档放 `docs/` |
| `wiki/` | 经归纳、去重、重组并建索引的知识库 | LLM Wiki 等 `ov compile` 稳定输出；原始来源保留在原目录 |
| `datasets/` | 表格、语料、评测集、结构化归档、点云/GIS 观测数据 | 批量结构化与分析数据 |
| `media/` | 供直接观看或收听的图片、音频、视频成品 | 可编辑源文件和工程产物放 `artifacts/` |
| `artifacts/` | 非文档工程产物（图纸、CAD、3D 模型、场景、模板、品牌素材） | 暂未支持的格式可通过对象存储 Connector 保存 |
| `items/` | 按商品、产品、SKU 等业务对象组织的实体集合 | 批量表格放 `datasets/` |
| `people/` | 按人物、客户、联系人组织的实体集合 | 可见性与敏感信息仍由 user 空间、账号和 ACL 控制 |
| `inbox/` | 当前身份尚未归类的 Resource | 仅建议放在 `viking://~/resources/` |
| `projects/<project>/` | 项目协作容器 | 可选，在其下继续复用上述分类目录 |

- **实体集合**：按领域命名（如 `items/`、`people/`、`companies/`）。使用商业版 VikingDB 时，可用 `as_item=true` 声明实体目录，通过[检索 API](../reference/api/retrieval.md) 按单个实体返回。
- **时间序列资料**：日报、邮件归档等在分类目录下按日期分层，不要按日期建分类。URI 支持服务端路径变量，如 `viking://resources/docs/{calendar:ym}/` 会解析为 `docs/2026/05/`（常用变量：`{calendar:today}`、`{calendar:ym}`、`{calendar:yq}`、`{calendar:yw}`），详见 [Viking URI](../concepts/viking-uri.md)。
- **格式支持**：目录名不代表解析支持；PDF、Office 之外，3D STEP/STP、CAD DWG、音视频等重型格式推荐接入 [Understanding API](understanding-api.md)，能解析 43 种多模态文件并保留结构化细节。纯文本、Markdown、代码等走内置 parser。完整格式列表见[资源与内容 API](../reference/api/resources.md)。

### Agent 归档规则

让 Agent 自动归档资源时，建议明确以下约束：

1. 先区分 Resource、Memory 和 Skill。
2. 沿用目标空间既有目录布局；存在 `RESOURCE_POLICY.md` 时优先遵循。
3. 有明确共享项目时放入 `projects/<project>/`，否则按来源或形态归档。
4. 可见范围不明确时，写入 `viking://~/resources/inbox/` 并回报最终 URI。
5. 目标已存在同一逻辑来源或共享范围存疑时，先确认再写入。

## 使用 Watch 持续刷新远程来源

对于会持续变化的远程来源（如 Git 仓库或网页），应使用 **Watch** 而非手动重复导入副本。传入 `--watch-interval <分钟>` 即可在服务端注册定时刷新任务（`0` 表示关闭自动刷新）：

```bash
ov add-resource https://github.com/volcengine/OpenViking \
  --to viking://resources/repos/openviking \
  --watch-interval 60
```

查看、暂停、恢复、手动触发或删除 Watch 任务见[资源与内容 API](../reference/api/resources.md)。

## 使用 OpenViking Assets 声明式同步多仓

> 实验性功能：`openviking-assets/1` 协议与命令行选项后续可能调整。

**OpenViking Assets** 用便于代码评审的 YAML 声明知识库的资源构成。它不替代 `add_resource` 和 Watch，而是在其上增加声明、校验和逐项编排层：

| 能力 | 适用场景 |
| --- | --- |
| `ov add-resource <source>` | 单次命令式添加或更新一个资源 |
| OpenViking Assets | 声明一组资源的预期构成，便于评审、共享和重复同步 |
| [OVPack](ovpack.md) | 导出/导入已生成的数据快照（内容与可选索引） |

核心包含三个对象：

- **Manifest**：实际执行的文件，可在 `catalog:` 中内联定义资产，或用 `assets:` 从共享 Catalog 按名挑选。
- **Catalog**（可选）：团队共享的资产全集（默认 `catalog.yaml`），供多个 Manifest 复用。
- **State**（`<manifest-file>.state.json`）：本地状态文件，记录每个 `asset_id` 对应的 `resource_uri`、`task_id` 和执行结果。建议将 `*.state.json` 加入 `.gitignore`，且不要并发执行同一 Manifest。

### 编写并校验 Manifest

单文件形态直接在 `catalog:` 下定义资产（v1 仅支持 `connector: git`）：

```yaml
protocol: openviking-assets/1

defaults:
  git:
    auth_ref: team-git
    watch_interval: 60

catalog:
  - name: openviking
    connector: git
    description: OpenViking 主仓库
    params:
      repo_url: https://github.com/volcengine/OpenViking
      branch: main

  - name: requests
    connector: git
    description: Requests HTTP 客户端源码
    watch_interval: 0
    params:
      repo_url: https://github.com/psf/requests
      branch: main

assets: [openviking] # 可选；省略时执行 catalog 中全部资产
```

多 Manifest 共享资产时，将 `protocol`、`defaults`、`catalog` 移入 `catalog.yaml`，各 Manifest 仅写 `assets: [openviking, requests]`（可通过 `--args catalog:<file>` 指定路径）。

关键协议规则：
- `params.branch` 与 `params.commit`（完整 40 位十六进制 SHA）互斥；固定版本时设 `params.commit` 并配 `watch_interval: 0`。
- `to` 指定精确目标 URI，若该资产已有 State 映射则必须一致；本次选中的多个资产不能共用同一目标。
- `asset_id` 由 `connector + 规范化仓库地址（locator） + ref` 计算，重命名 `name` 保持原映射，变更仓库/分支/commit 会生成新身份。
- 服务端严格校验：未知字段、重名、不支持的连接器、非空 `include` 或不安全的 clone URL（`-` 开头、含控制字符或 `ext::`/`fd::` remote-helper）都会令整次解析失败。

### 预检与应用

执行前先做 `dry_run` 预检，确认权限和计划后再正式应用：

```bash
ov add-resource --manifest manifest.yaml --args dry_run:true
ov add-resource --manifest manifest.yaml --wait
```

`dry_run:true` 会让服务端校验协议、在本地解析 `auth_ref`、由服务端执行只读 `git ls-remote` 权限预检并输出 create/sync 计划，不克隆仓库也不写 State。使用 `params.commit` 时，预检只校验 HEAD 访问权限，实际导入时才校验该 SHA。

配合 `-m, --manifest <file>` 的常用参数：
- `--args dry_run:true` / `--args skip_failed:true` / `--args catalog:<file>`（也接受完整 JSON，如 `--args '{"dry_run": true}'`）。
- `--watch-interval <分钟>` 统一覆盖更新周期（优先级：CLI `--watch-interval` > 单资产 `watch_interval` > `defaults.git.watch_interval` > `0`）。
- `--wait` 等待每个资产后台处理完成。

任一仓库权限预检失败都会立即以原始错误码（如 `PERMISSION_DENIED`）退出，不提交任何资产、不写 State（`skip_failed` 不跳过预检）。进入逐资产执行后默认遇错即停（fail-fast）；传入 `skip_failed:true` 会继续处理后续资产，但存在失败时仍以非零状态退出。

### 凭据与 State 规则

Manifest 只保存 `auth_ref` 别名，切勿写入明文 token。CLI 默认从 `~/.openviking/openviking_assets_credentials.yaml` 读取凭据（可用 `OPENVIKING_ASSETS_CREDENTIALS_FILE` 覆盖）：

```yaml
credentials:
  team-git:
    username: oauth2
    token: replace-with-your-token
```

- 原生 Git 凭据别名仅支持扁平的 `username` 与 `token`。若服务端已配置 SSH key 或其他访问权限，可省略 `auth_ref`。
- `watch_interval > 0` 时，服务端会将绑定仓库的 HTTPS token 写入私有 Watch 状态（`viking://resources/.watch_tasks.json`）。生产环境应启用 TLS 与 VikingFS 静态加密、关闭请求体诊断转储（dump），并在 PAT 过期后重建 Watch。
- 从 `assets:` 中移除的资产会被报告为 **孤立资产（orphan）**，不会自动删除对应资源或 State 条目；新身份声明的 `to` 若匹配唯一既有 State 条目，将接管该目标并按新身份同步。

完整共享 Catalog 示例见仓库 [`examples/openviking-assets`](https://github.com/volcengine/OpenViking/tree/main/examples/openviking-assets)。

## 常见问题

| 现象 | 排查方向 |
| --- | --- |
| 导入目录缺少文件 | 核对本地源目录内容，并用 `ov task status <task_id>` 检查解析或模型报错 |
| 检索无相关命中 | 确认后台任务已完成且 `--uri` 与导入目录一致 |
| CLI 可读取但 Agent 无权访问 | 检查两者连接的服务地址、账号与目录 ACL 权限 |
| 检索命中但回答遗漏信息 | 查看 Agent 实际读取了哪些 URI，要求补读遗漏来源 |
| Assets 预检报 `PERMISSION_DENIED` | 检查本地凭据文件中的 `auth_ref` 以及服务端能否对该仓库执行 `git ls-remote` |

## 相关文档

- [资源与内容 API](../reference/api/resources.md) — 支持格式、`add_resource` 与 Watch 接口
- [快照、OVPack 与 Assets API](../reference/api/ovpack.md) — `/api/v1/openviking-assets/resolve` 契约
- [检索](retrieval.md) — 路径前缀索引、Tag 过滤、BM25 关键词检索与上下文组装
- [上下文编译](context-compilation.md) — 将已导入资源编译为 Wiki、知识图谱或日报
- [OVPack 导入导出](ovpack.md) — 跨环境迁移现有上下文快照
