# OpenViking 文档编写与维护规范

本文档定义 `docs/` 目录结构、文件命名、页面模板、内容准入原则和本地校验命令，供维护者、社区贡献者和 AI Agent 在新增或修改文档时对照执行。

---

## 目录分工

`docs/<en|zh>/` 下的物理目录与文档站导航一一对应，固定为 **7 个一级目录 + 1 个关于页**（`about-us.md`）。

| 目录 | 放什么 | 不放什么 |
|---|---|---|
| `getting-started/` | 从 0 跑通第一个结果的最小路径（严格 ≤ 5 篇） | 单功能完整手册、团队权限管理、生产部署细节 |
| `concepts/` | 架构、上下文模型、提取与检索机制、租户与安全（严格 ≤ 8 篇） | 命令行操作步骤、完整字段表、Beta/外围组件说明书 |
| `features/` | 核心功能详介与实操（五类上下文、文件系统、快照、OVPack、检索、编译、多租户与 Peer、ACL、隐私脱敏、Prompt） | Agent 宿主接入、全量配置字段枚举、全量 API 参数表 |
| `agents/` | Agent 生态：各编程工具与框架独立接入页、MCP 接入、插件开发与 `gateway/` 网关 | 核心服务端通用能力教程、全量 API 参数表、SuperAgent |
| `superagent/` | SuperAgent 使用指南与架构设计实现，以及 `vikingbot.md` | 普通编程 Agent 插件接入 |
| `operate/` | 生产部署、安全权限、存储后端、可观测性、版本升级迁移 | 云厂商控制台购买充值教程、一次性压测或验证记录 |
| `reference/` | 查表手册：`api/`（HTTP 与 SDK 入口）、`cli/`（命令速查）、`config/`（配置字段） | 长篇背景介绍、跨语言完整初始化样板代码（归各自 `sdk/*/README`） |

> `docs/images/agents/` 是借 VitePress `publicDir` 给前端 `AgentConnect` 组件与 `onboarding.md` 引导流托管 CDN 静态资源的目录，不属于文档站正文；面向人类阅读的接入文档统一放在 `docs/<en|zh>/agents/`。

---

## 命名、层级与 Frontmatter

- **文件名**：全部使用 `kebab-case`（如 `viking-uri.md`），**禁止使用 `01-` 数字前缀**；展示顺序在 `docs/.vitepress/theme/docs-sections.ts` 中统一维护。
- **标题长度**：H1 会直接显示在侧边栏，中文约 14 个字、英文约 27 个字符以内，保证单行。
- **目录深度**：最多 2 级（`<section>/<topic>/<page>.md`），禁止更深嵌套。
- **Frontmatter**：所有非 `index.md` 页面必须包含 `description`：
  ```yaml
  ---
  description: 一句话说明本页解决什么问题（用于 SEO、目录摘要和 llms.txt）
  status: beta   # 仅 beta / deprecated 页面填写，稳定功能省略
  ---
  ```

---

## 页面结构规范

### Quickstart
目标与前提 → 最小可跑步骤 → 预期结果验证 → 下一步（不超过 3 个链接）。

### Concept
解决什么问题 → 核心模型或机制（可配图）→ 边界与限制。不写操作步骤和参数全表。

### Guide
适用场景 → 前置条件 → 操作步骤 → 验证与常见问题。配置字段与接口参数直接链向 `reference/`，不重复抄表。

`agents/` 下的 Agent 接入页例外：安装命令放最前，紧跟安装标题，前置条件和连接方式选择放在命令之后。

### Reference

1. **API 参考（`reference/api/`）**
   - 与 `reference/cli/` 彻底分离，**不在 API 页面里夹带 CLI 示例**。
   - 不写源码文件路径/函数名入口、内部缓存实现或 DBA 迁移 SQL，只写调用方可见的接口契约。
   - 坚持 **一接口一小节**（`### <接口名称>`，挂在 `## <子资源分组>` 下，保证右侧目录可直接跳转到每个接口），每个接口按固定 4 块编写：
     1. **方法、路径、权限与一句话用途**（如 `` `POST /api/v1/admin/accounts` · 权限：`ROOT` `` + 一句话说明用途与关键前提/影响）
     2. **请求参数表**：`| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |`（位置标 `Path`/`Query`/`Header`/`Body`；无参数写 `**请求参数**：无。`）
     3. **请求示例**：1 个可直接运行的 `curl` 请求（核心高频接口可附带简短 SDK Tab，使用固定加粗标签 `**HTTP API**`、`**Python SDK**`、`**TypeScript SDK**`、`**Go SDK**`，省略重复的客户端初始化样板）
     4. **返回示例与字段说明**（必填：给出与实现一致的最小合法 JSON 响应包 + 关键返回字段说明与常见错误码；文件下载、SSE、WebDAV 等非 JSON 接口说明状态码、响应头和响应体格式），末尾附一行含真实关键形参的 `**SDK**` 对应方法签名（如 `client.add_resource(path, target=..., wait=...)`）。
   - 对于返回后台任务的操作，默认示例优先使用“提交任务 → 按 `task_id` 轮询至 `completed` 并处理 `failed`/`cancelled`”，不主动依赖 `wait=true` 或全局 `wait_processed()`。
   - 语言专属 quick reference 和完整 walkthrough 放在对应 `sdk/*/README`，不堆入 API 参考页。

2. **CLI 参考（`reference/cli/`）**
   - 按可执行入口组织（`ov.md`、`openviking-server.md`、`cli-config.md`），包含命令签名、选项表与典型用法。

3. **配置参考（`reference/config/`）**
   - 按配置文件/服务组织（`server.md`、`client.md`、`gateway.md`），按配置段给出字段表（类型、默认值、生效方式）和最小合法 JSON。
   - 完整机器 Schema 位于 `docs/images/schemas/{ov,ovcli,gateway}.conf.schema.json`，由 Pydantic 模型自动导出。修改服务端、客户端或网关配置模型后，运行 `python3 docs/scripts/export-config-schemas.py` 同步更新（并用 `--check` 校验无漂移）。

---

## 内容编写与维护规则

- **同一内容只写一处**：新增功能默认只补 1 篇功能页和对应 Reference；不要跨页复述同一规则，其他页一句话带过加链接即可。
- **篇幅硬上限（`check:docs` 自动校验）**：
  - `getting-started/`、`concepts/`、`superagent/`：目标 ≤ **180 行**，硬上限 **220 行**。
  - `features/`、`agents/`、`operate/`：目标 ≤ **200 行**，上限 **250 行**（超线说明混入了多主题、字段全表或历史升级流水账，须精简、拆页或下沉到 `reference/`）。
  - `reference/`（API / CLI / Config 查表）：不卡总行数，只守固定接口模板、禁止夹带长篇教程。
  - 禁止低粒度建页（单个开关/参数/Tab 并入父文档），正文不足 60 行的短页默认评估合并。
- **表达与去 AI 味纪律**：
  - 多用图表与表格呈现架构、流程、隔离边界和选项对比，避免大段纯文字（`agents/` 生态栏目除外）。
  - 单段正文不超过 **3 行**（中文约 150 字），多条件、多参数或多错误码直接用结论先行的短列表或表格。
  - 禁止讲故事开场、空洞总结、排比口号、未对外暴露的内部开关/实现细枝末节，以及超过 2 个大版本的历史升级流水账（旧变更归档至 GitHub Releases）。
- **不进 `docs/<en|zh>/` 的内容**：一次性验证/测试报告、第三方云厂商控制台购买充值教程（外链官方，只留 OV 侧接入参数）、内部设计草稿。
- **文案与事实要求**：
  - 先写读者任务、前置条件、可运行示例和预期结果，再解释实现细节。
  - 用具体动作和对象代替空泛表述；不写无依据的性能、费用或安全承诺；区分已提交与已完成、可选与必需、当前实现与后续计划。
  - 可复制配置使用合法 JSON；含注释或占位符的示例明确标成 `jsonc` 或 `text`，不在 `json` 代码块里混入注释。
  - 外部工具和服务外链官方文档，只写当前任务所需的最小配置。
- **中英文对齐**：在同一 PR 中同步更新 `docs/en/` 与 `docs/zh/`，保持路径、结构和事实一致；中文按中文语序、英文按英文习惯自然表达，不逐词硬译。
- **旧链接跳转**：移动、合并或下线已有页面时，在 `docs/redirects.json` 中登记旧路径到新路径的映射（无语言前缀，构建时自动为 `en`/`zh` 生成静态跳转页）；修改标题时注意同步检查相关锚点。

---

## 提交前本地检查

在 `docs/` 目录下依次运行：

```bash
npm run test:theme
npm run check:docs
npm run check:api
DOCS_BASE=/ npm run docs:build
DOCS_BASE=/ python3 scripts/check-built-anchors.py
```

自动检查覆盖目录结构、命名、Frontmatter、中英文对称、链接与锚点、合法 JSON 及 HTTP/TS SDK 契约，但不能替代事实核验与翻译 Review。
