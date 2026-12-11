# OpenViking 文档编写与维护规范

本文档定义 `docs/` 目录结构、文件命名、页面模板、内容准入原则和本地校验命令，供维护者、社区贡献者和 AI Agent 在新增或修改文档时对照执行。

---

## 目录分工

`docs/<en|zh>/` 下的物理目录与文档站导航一一对应，固定为 **5 个一级目录 + 1 个关于页**（`about-us.md`）。

| 目录 | 放什么 | 不放什么 |
|---|---|---|
| `getting-started/` | 从 0 跑通第一个结果的最小路径（严格 ≤ 4 篇） | 单功能完整手册、团队权限管理、生产部署细节 |
| `concepts/` | 架构、上下文模型、核心处理机制（严格 ≤ 8 篇） | 命令行操作步骤、完整字段表、Beta/外围组件说明书 |
| `guides/` | 具体场景的操作指引（`features/`、`agents/`、`gateway/`、`vikingbot.md`） | 全量配置字段枚举、全量 API 参数表、源码文件路径 |
| `operate/` | 生产部署、安全权限、存储后端、可观测性、版本升级迁移 | 云厂商控制台购买充值教程、一次性压测或验证记录 |
| `reference/` | 查表手册：`api/`（HTTP 与 SDK 入口）、`cli/`（命令速查）、`config/`（配置字段） | 长篇背景介绍、跨语言完整初始化样板代码（归各自 `sdk/*/README`） |

> `docs/images/agents/` 是借 VitePress `publicDir` 给前端 `AgentConnect` 组件与 `onboarding.md` 引导流托管 CDN 静态资源的目录，不属于文档站正文；面向人类阅读的接入文档统一放在 `docs/<en|zh>/guides/agents/`。

---

## 命名、层级与 Frontmatter

- **文件名**：全部使用 `kebab-case`（如 `viking-uri.md`），**禁止使用 `01-` 数字前缀**；展示顺序在 `docs/.vitepress/theme/docs-sections.ts` 中统一维护。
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

### Reference

1. **API 参考（`reference/api/`）**
   - 与 `reference/cli/` 彻底分离，**不在 API 页面里夹带 CLI 示例**。
   - 不在文档中手写源码文件路径与函数名入口（极易随代码重构漂移）。
   - 每个接口包含：
     1. 用途与前置条件（权限、配置、是否覆盖或删除已有数据）
     2. HTTP 方法、路径与参数表（参数、类型、必填、默认值、说明）
     3. 使用示例（使用固定加粗标签 `**HTTP API**`、`**Python SDK**`、`**TypeScript SDK**`、`**Go SDK**` 触发自动 Tab；限定词用半角括号写在加粗标签内，如 `**Python SDK (HTTP)**`；只展示真实存在的调用方式，不包装不存在的 SDK 方法）
     4. 成功响应契约（必填：JSON 接口给出与实现一致的响应包示例；文件下载、SSE、WebDAV 等非 JSON 接口说明状态码、响应头和响应体格式）与常见错误
   - 对于返回后台任务的操作，默认示例优先使用“提交任务 → 按 `task_id` 轮询至 `completed` 并处理 `failed`/`cancelled`”，不主动依赖 `wait=true` 或全局 `wait_processed()`。
   - 语言专属 quick reference 和完整 walkthrough 放在对应 `sdk/*/README`，不堆入 API 参考页。

2. **CLI 参考（`reference/cli/`）**
   - 按可执行入口组织（`ov.md`、`openviking-server.md`、`cli-config.md`），包含命令签名、选项表与典型用法。

3. **配置参考（`reference/config/`）**
   - 按配置文件/服务组织（`server.md`、`client.md`、`gateway.md`），按配置段给出字段表（类型、默认值、生效方式）和最小合法 JSON。

---

## 内容编写与维护规则

- **同一内容只写一处**：新增功能默认只补 1 篇 Guide 和对应 Reference；不要同时在 `getting-started`、`concepts`、`guides`、`api` 里各建一页。
- **禁止低粒度建页**：单个配置开关、单条索引优化、单个调优参数、单个 Studio Tab 直接并入父文档章节；正文不足 60 行的短页默认合并，非 Reference 页面超过 500 行时检查是否混入了字段全表或无关主题。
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
