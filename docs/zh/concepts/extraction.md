---
description: 理解 OpenViking 覆盖资源解析、会话提交与记忆提取、技能安装、FS 写入和上下文编译的统一提取、语义队列与向量化流水线。
---

# 上下文提取

OpenViking 将所有静态上下文写入——**资源导入**、**会话提交与记忆提取**、**技能安装**、**文件系统直接写入（`fs write` / `mkdir`）**以及**上下文编译**——汇聚到同一套双层存储（RAGFS + 向量索引）和异步语义队列（`SemanticQueue → EmbeddingQueue`），产出可检索的 L0 / L1 / L2 分层上下文。

<IngestionPipelineDiagram />

## 写入与提取入口总览

不同上下文类型在进入语义队列之前拥有各自的前置入口，落盘后共享同一套目录语义刷新与向量化机制：

| 入口 | 处理链路 | 默认根 URI | 说明 |
| --- | --- | --- | --- |
| **资源导入 / Watch** | Parser → `TreeBuilder` → RAGFS → `SemanticQueue` | `viking://resources` | 个人私有资源显式指定 `viking://~/resources/...`；支持 Watch 持续同步 |
| **会话提交与记忆提取** | 两阶段归档 → `SessionCompressorV3` → `MemoryUpdater` → `SemanticQueue` | `viking://~/sessions`、`viking://~/memories` | 支持 Peer 记忆空间与 Agent Evolution 演进 |
| **技能安装** | Skill 写入（`SKILL.md` 与附件）→ `SemanticQueue` | `viking://~/skills` | 支持安装到账号共享的 `viking://agent/skills`；L0 来自元信息，L1 取 `SKILL.md` |
| **FS 直接写入 / `mkdir`** | 路径锁下写入 RAGFS → `SemanticQueue` / 伴随文件刷新 | 任意可写命名空间 | 直接更新已有 `.abstract.md` / `.overview.md` 正文仅重建对应向量，不重跑语义生成 |
| **上下文编译** | 编译任务产出衍生页面或规则 → 写入目标目录 → `SemanticQueue` | 目标资源/记忆/规则目录 | 增量编译，产物与普通上下文统一检索 |

> **实时上下文（Live Context）例外**：挂载远程 MCP 工具时只索引工具与节点描述，不落盘静态内容；完整读取 L2 时实时调用上游 MCP 工具并返回 `## Live Result`（见[实时上下文](../features/live-context.md)）。

解析与目录语义生成是两个独立阶段。部分解析器会调用模型或外部解析服务，因此解析阶段也可能产生 LLM 调用。导入与提交接口通常在后台处理完成前返回 `task_id`，执行依赖新内容的检索前应先确认任务已完成（见[系统与运维 API](../reference/api/system-and-ops.md)）。

## 资源解析与代码骨架提取

### 1. 解析器与文档分节

Parser 将原始输入转换为临时目录（本地磁盘或 AGFS）中的结构化文件树：

| 格式 | 解析器 | 扩展名 | 说明 |
| --- | --- | --- | --- |
| Markdown | `MarkdownParser` | `.md`、`.markdown` | 按标题层级与字符上限分节 |
| 纯文本 | `TextParser` | `.txt` | 已支持 |
| PDF | `PDFParser` | `.pdf` | 已支持 |
| HTML | `HTMLParser` | `.html`、`.htm` | 已支持 |
| 代码 | `CodeRepositoryParser` | `.py`、`.js`、`.go` 等 | 遵循 `.gitignore` 并忽略常见非代码目录 |
| 图片 | `ImageParser` | `.png`、`.jpg` 等 | 依赖媒体配置 |
| 视频 | `VideoParser` | `.mp4`、`.avi`、`.mov`、`.mkv`、`.webm`、`.flv`、`.wmv`、`.ts` | `.ts` 仅支持 MPEG-TS；依赖媒体配置 |
| 音频 | `AudioParser` | `.mp3`、`.wav`、`.ogg`、`.flac`、`.aac`、`.m4a`、`.opus`、`.ac3` | 依赖媒体配置 |

**Markdown 分节策略**：`MarkdownParser` 按标题与 `max_section_chars`（默认 `2000`；旧配置 `max_section_size` 与 `section_size_flexibility` 仅做兼容保留）合并短节、拆分长节。普通文本遵守字符上限，过长表格行保持完整。需要保留单文件时可在支持的导入中传入 `parse_mode="no_split"`（见[资源与内容 API](../reference/api/resources.md)）。

### 2. 目录树定位与持久化

`TreeBuilder` 检查解析产物并确定最终目标 URI（默认根路径为 `viking://resources`；个人私有资源须显式指定 `viking://~/resources/...`）。随后导入处理器在路径锁保护下将内容写入 RAGFS、将语义处理任务加入队列，并清理临时产物。

### 3. 代码骨架提取

代码文件统一采用固定的骨架提取流程（长短文件一致，不按语言单独配置参数）：

1. 若该语言已有官方维护的 `tags.scm` 规则，优先使用 tags query 提取 import、类、方法与函数等符号。
2. 否则使用 `tree-sitter-language-pack.process()` 提取。
3. 如果两种方式都未能提取可用骨架，默认使用 `semantic.code_summary` 提示词。将 `semantic.code_summary_llm_enabled` 设为 `false` 可跳过这次模型调用。

## 会话提交与记忆提取

会话（Session）遵循 **创建 → 交互 → 提交** 三个阶段（使用前必须显式创建，按 ID 获取不会隐式新建），将多轮对话归档并提炼为长期记忆。

每条消息（`msg_{UUID}`）包含 `role`（`user` 或 `assistant`）、时间戳以及一个或多个消息片段（Part）：

| Part 类型 | 承载内容 | 在记忆提取中的作用 |
| --- | --- | --- |
| `TextPart` | 文本内容 | 核心对话语料 |
| `ImagePart` | 图片 URL（含 `detail`） | 提取记忆时由已配置的 VLM 转为文本描述 |
| `ContextPart` | 上下文引用（`uri`、`context_type`、`abstract`） | 记录本轮回答实际引用了哪些上下文 |
| `ToolPart` | 工具调用入参与输出 | 为任务案例（`case`）和执行轨迹（`trajectory`）提供依据 |

### 两阶段提交与归档

会话提交（`commit`）将请求内完成的轻量归档与耗时的后台 LLM 处理拆分为两个阶段：

1. **阶段 1：归档准备（请求内同步）**
   - 在会话路径锁保护下分配归档编号（`archive_001`、`archive_002`…），按提交参数划分归档消息与保留消息（默认归档全部当前消息）。
   - 将归档切片写入 `history/archive_NNN/messages.jsonl`，向持久化队列投递后台任务并更新活跃 `messages.jsonl`。
   - 返回 `status: "accepted"` 及追踪阶段 2 的 `task_id`；无可归档消息时返回 `status: "skipped"` 且 `task_id: null`。
2. **阶段 2：摘要生成与记忆提取（后台异步）**
   - 当开启 Working Memory（默认关闭，见[记忆与会话指南](../features/memory-and-sessions.md)）时，生成结构化会话摘要并写入归档目录下的 `.abstract.md`（L0）和 `.overview.md`（L1）。
   - 执行结构化记忆提取，并将变更合并写回用户（或 Peer）记忆空间，触发语义与向量刷新。
   - 在归档目录下写入审计日志 `memory_diff.json` 和 `.done` 完成标记。

### V3 记忆提取与 Agent Evolution

<MemoryExtractionDiagram />

在阶段 2 中，`SessionCompressorV3` 根据生效的记忆策略编排基于 Schema 的记忆提取（`ExtractLoop`）与增量补丁合并（`MemoryUpdater`）：

- **命名空间路由**：提取结果写入当前用户记忆空间（`viking://~/memories/...`）；当对话涉及稳定 Peer 且记忆策略允许时，相关记忆写入 `viking://user/{user_id}/peers/{peer_id}/memories/...`。
- **内置与自定义类型**：支持 `profile`、`preferences`、`entities`、`events`、`cases`、`trajectories`、`experiences` 以及自定义模板（见[上下文模型](context-model.md)与 [Prompt 自定义](../features/prompts.md)）。
- **基于已有记忆的合并更新**：提取过程参考当前已有记忆，按需执行新增、合并修改或删除；受 Schema、写入权限与输出校验约束，并非每次提交都会产生新记忆。
- **Agent Evolution 触发条件**：在 `memory_policy.memory_types` 中包含 `experiences` 时，系统启用完整 Agent Evolution 流水线并自动激活 `cases` 与 `trajectories`（前提是生效的 `agent_evolution.enabled` 为开启）。若未包含 `experiences`，显式传入的 `cases` 和 `trajectories` 会被忽略（不报错）。仅当本次提取产出至少一个 `case` 时，后续才会生成 `trajectory`、`experience` 及可选的会话技能（session skill）。

会话目录布局、`memory_diff.json` 完整结构、Working Memory 配置与端到端实操见[记忆与会话指南](../features/memory-and-sessions.md)。

## 异步语义队列与向量化

所有落盘变更最终由 `SemanticQueue` 自底向上处理目录（`叶子目录 → 父目录 → 根目录`），单目录执行六个步骤：

1. **并发生成文件摘要**：并发度受 `vlm.max_concurrent` 控制（默认 `32`；内部 `VLMProcessor` 单次上限为 `10` 张图片、`20` 个章节）。
2. **收集子目录摘要**：读取子目录 `.abstract.md` 正文（OKF frontmatter 不进入 Prompt）。
3. **生成 L0（`.abstract.md`）**：汇总选中条目生成摘要，并保留 `maintenance: manual` 的人工 L0。
4. **渲染 L1（`.overview.md`）**：程序基于 L0 与条目摘要直接渲染目录概览与导航，不再额外调用模型生成整篇概览。
5. **写入 OKF 伴随文件**：落盘正文与受保护元数据（超过 `semantic.overview_sample_limit` 默认 `32` 项时启用稳定采样）。
6. **加入向量化队列**：携带正文与白名单字段 `directory` 推送至 `EmbeddingQueue`。

父目录刷新传播遵循[上下文模型](context-model.md)中的新鲜度（Freshness）阈值规则。

## 相关文档

- [上下文模型](context-model.md) — 五类上下文形态、L0/L1/L2 伴随文件、OKF 格式与新鲜度阈值
- [检索机制](retrieval.md) — 意图分析、全局向量检索与重排
- [可靠性与恢复](reliability.md) — 路径锁、队列状态、完成语义与崩溃恢复
- [记忆与会话指南](../features/memory-and-sessions.md) — 会话目录结构、`memory_diff.json` 审计、Working Memory 与实操流程
- [服务端配置](../reference/config/server.md) — `vlm`、`semantic` 与记忆提取相关配置
