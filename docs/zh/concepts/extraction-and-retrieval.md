---
description: 理解 OpenViking 的文档解析与异步语义提取流水线、代码骨架提取、意图分析、全局向量检索与重排（Rerank）策略。
---

# 提取与检索

OpenViking 将原始资源转化为可检索分层上下文的过程（**提取**），与为 Agent 提示词定位相关记录的过程（**检索**）清晰解耦，两条流水线共享同一套双层存储（RAGFS + 向量索引）。

## 上下文提取流水线

资源导入依次经过解析、目标路径解析、内容落盘、异步语义生成与向量化；记忆与技能从各自入口进入，但复用相同的语义处理与向量索引机制。

<IngestionPipelineDiagram />

解析与目录语义生成是两个独立阶段。部分解析器会调用模型或外部解析服务，因此解析阶段也可能产生 LLM 调用。导入接口通常在后台处理完成前就会返回 `task_id`，执行依赖新内容的检索前应先确认任务已完成（见[系统与运维 API](../reference/api/system-and-ops.md)）。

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

**Markdown 分节策略**：`MarkdownParser` 按标题与 `max_section_chars`（默认 `2000`；旧配置 `max_section_size` 与 `section_size_flexibility` 仅做兼容保留）合并短节、拆分长节。普通文本遵守字符上限，过长表格行保持完整。需要保留单文件时可在支持的导入中传入 `parse_mode="no_split"`（见[资源与内容 API](../reference/api/resources-and-content.md)）。

### 2. 目录树定位与持久化

`TreeBuilder` 检查解析产物并确定最终目标 URI（默认根路径为 `viking://resources`；个人私有资源须显式指定 `viking://~/resources/...`）。随后导入处理器在路径锁保护下将内容写入 RAGFS、将语义处理任务加入队列，并清理临时产物。

### 3. 异步语义队列（自底向上）

`SemanticQueue` 自底向上处理目录（`叶子目录 → 父目录 → 根目录`），单目录执行六个步骤：

1. **并发生成文件摘要**：并发度受 `vlm.max_concurrent` 控制（默认 `32`；内部 `VLMProcessor` 单次上限为 `10` 张图片、`20` 个章节）。
2. **收集子目录摘要**：读取子目录 `.abstract.md` 正文（OKF frontmatter 不进入 Prompt）。
3. **生成 L0（`.abstract.md`）**：汇总选中条目生成摘要，并保留 `maintenance: manual` 的人工 L0。
4. **渲染 L1（`.overview.md`）**：程序基于 L0 与条目摘要直接渲染目录概览与导航，不再额外调用模型生成整篇概览。
5. **写入 OKF 伴随文件**：落盘正文与受保护元数据（超过 `semantic.overview_sample_limit` 默认 `32` 项时启用稳定采样）。
6. **加入向量化队列**：携带正文与白名单字段 `directory` 推送至 `EmbeddingQueue`。

父目录刷新传播遵循[上下文模型](context-model.md)中的新鲜度（Freshness）阈值规则。

### 4. 代码骨架提取

代码文件统一采用固定的骨架提取流程（长短文件一致，不按语言单独配置参数）：

1. 若该语言已有官方维护的 `tags.scm` 规则，优先使用 tags query 提取 import、类、方法与函数等符号。
2. 否则使用 `tree-sitter-language-pack.process()` 提取。
3. 仅当上述结构化方式均无可用结果时，回退到 `semantic.code_summary`。

### 三类上下文提取入口对比

| 上下文类型 | 处理链路 | 默认根 URI | 说明 |
| --- | --- | --- | --- |
| **资源（Resource）** | Parser → `TreeBuilder` → `SemanticQueue` | `viking://resources` | 支持 Watch 同步与重新导入 |
| **技能（Skill）** | 技能导入写入 → `SemanticQueue` | `viking://~/skills` | 支持安装到账号共享的 `viking://agent/skills` |
| **记忆（Memory）** | `SessionCompressorV3` → `ExtractLoop` → `MemoryUpdater` → `SemanticQueue` | `viking://~/memories` | 单一 V3 提取入口；仅当本次提取产出至少一个 `case` 时，才继续执行 `trajectory`、`experience` 及可选的会话技能（session skill）训练 |

## 检索机制

OpenViking 采用全局向量检索，可在召回前按会话做意图分析，在召回后执行一次可选的重排（Rerank）：

```text
查询 → 意图分析（可选）→ 全局向量检索 → 可选重排（Rerank）→ 排序结果
```

### `find` 与 `search` 对比

| 维度 | `find` | `search` |
| --- | --- | --- |
| 会话上下文 | 不使用 | 可选（传入 `session_id` 时使用） |
| 意图分析 | 不使用 | `retrieval.enable_intent=true` 且会话有摘要或消息时调用 LLM |
| 查询数量 | 单条直接查询 | 0–5 条规划后的 `TypedQuery` |
| 内部检索模式 | 始终为 `QUICK` | 配置可用 Rerank 时自动启用 `THINKING`，否则 `QUICK` |
| 延迟 | 较低 | 取决于意图分析、规划查询数与重排 |
| 适用场景 | 简单直查 | 依赖上下文的复杂 Agent 任务 |

在 `search` 中，`limit` 作用于**每一条规划查询**；因此多条查询合并后的总结果数可能超过 `limit`，且当前不保证跨查询去重。

### 意图分析

当 `retrieval.enable_intent=true` 且会话包含压缩摘要或消息时，`IntentAnalyzer` 调用 `query_planner` 模型（未配置时回退到 `vlm`，见[服务端配置](../reference/config/server.md)），输入三项内容：

- 会话压缩摘要
- 最近 5 条消息
- 当前用户查询

输出 0–5 条 `TypedQuery`（包含重写后的 `query`、`context_type`、`intent` 及 1–5 级 `priority`）：

| 上下文类型 | 查询风格 | 示例 |
| --- | --- | --- |
| `skill` | 动词开头 | `"创建 RFC 文档"`、`"提取 PDF 表格"` |
| `resource` | 名词短语 | `"RFC 文档模板"`、`"API 使用指南"` |
| `memory` | 用户视角描述 | `"用户的代码规范偏好"` |

闲聊或问候会产出 `0` 条查询以跳过无谓检索；复杂任务则可同时拆出技能、资源与记忆多路查询。

### 全局检索与检索模式

`HierarchicalRetriever` 对每条查询执行一次全局向量搜索，由目标目录、上下文类型、ACL 权限、元数据过滤与可选 `level` 共同限定范围。未指定 `level` 时，文本查询直接命中 L0/L1/L2 记录——系统已移除目录优先队列、逐层递归遍历、父子分数传播与多轮收敛逻辑。

| 内部模式 | 向量召回候选数 | 重排（Rerank）行为 |
| --- | --- | --- |
| `QUICK` | `limit` | 不执行 |
| `THINKING`（已配置可用 Rerank） | `2 × limit` | 对召回候选执行一次重排，返回最多 `limit` 条 |
| `THINKING`（无可用 Rerank） | `limit` | 不执行 |

补充规则：

- **与 LLM 思考参数无关**：`QUICK` / `THINKING` 是检索层内部模式，不控制大模型的推理参数或意图分析。
- **Context 模式（`search(mode="context")`）**：通过 `find()` 召回候选（默认按向量分数排序）；当服务端启用 `retrieval.apply_rerank_to_context` 时，会在按配额与 Token 上限裁剪之前，结合原始查询及会话扩展查询，对合并后的候选集统一重排一次。
- **图像查询**：跳过文本重排，召回 `limit` 条候选；未显式指定 `level` 时默认搜索 `level=2`。

### 重排（Rerank）与分数阈值

重排仅处理已完成全局检索的候选集，不会发起下一轮检索：

- **输入文本**：使用向量记录中存储的 `abstract` 字段。
- **无额外加权排序**：重排可用时直接使用重排分数；未启用、调用失败或返回无效结果时回退至向量分数。访问频次、更新时间和父目录分数均不参与最终加权。
- **阈值过滤**：在重排后生效。请求显式传入 `score_threshold` 时过滤所有分数；未传入时，`rerank.threshold` 仅过滤模型产出的重排分数，向量分数仅要求大于 `0`。

HTTP/SDK 响应结构（`MatchedContext`、`FindResult`、`query_plan`）详见[检索 API](../reference/api/retrieval.md)。

## 相关文档

- [上下文模型](context-model.md) — L0/L1/L2 目录伴随文件、OKF 格式与新鲜度（Freshness）阈值
- [会话与记忆](sessions-and-memory.md) — 会话提交与 V3 记忆提取流程
- [可靠性与恢复](reliability.md) — 队列状态、任务完成语义与崩溃恢复
- [服务端配置](../reference/config/server.md) — `vlm`、`semantic`、`query_planner` 与 `rerank` 配置项
