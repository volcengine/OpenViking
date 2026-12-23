---
description: 理解 OpenViking 的五类上下文形态（资源、记忆、技能、规则、实时上下文）与 L0/L1/L2 渐进式分层加载模型。
---

# 上下文模型

OpenViking 从两个正交维度刻画 Agent 上下文：**上下文类型**（存什么知识、如何进入系统与演进）与**上下文层级**（在不同阶段加载多少信息量）。

<ContextLayersDiagram />

## 上下文类型

| 类型 | 用途 | 写入 / 来源 | 提取与读取链路 | 核心功能 |
| --- | --- | --- | --- | --- |
| **资源（Resource）** | 外部参考知识与客观资料 | 资源导入、Watch 同步、FS 写入、编译 | 解析（导入时）→ `SemanticQueue` → 向量化 | [资源导入与组织](../features/resources.md) |
| **记忆（Memory）** | 用户偏好、事实与任务经验 | 会话提交、直接写入、编译 | 两阶段归档 + V3 提取 → `SemanticQueue` → 向量化 | [记忆与会话](../features/memory-and-sessions.md) |
| **技能（Skill）** | 可复用的任务流程与配套文件 | Skill 安装（`ov skills add`）、FS 写入 | 直接写入 → `SemanticQueue`（L1=`SKILL.md`）→ 向量化 | [技能管理](../features/skills.md) |
| **规则（Rule，Beta）** | 持久、可执行的强约束 | 显式规则编译 | 编译落盘 → 向量化，按任务召回 | [规则（Beta）](../features/rules.md) |
| **实时上下文（Live Context）** | 外部系统的实时状态 | Streamable HTTP MCP 挂载 | 仅索引工具与节点描述，L2 实时调用上游工具 | [实时上下文](../features/live-context.md) |

### 资源（Resource）

资源承载外部知识——API 文档、产品手册、技术规范、论文与代码仓库，按项目或主题以目录树形式存放在共享区 `viking://resources/` 或私有区 `viking://~/resources/`，通过重新导入或 Watch 同步更新（见[资源导入与组织](../features/resources.md)）。

### 记忆（Memory）

记忆保存 Agent 在交互和任务执行中沉淀的持久化知识，存放在当前用户命名空间（`viking://~/memories/...`）或指定 Peer 命名空间（`viking://user/{user_id}/peers/{peer_id}/memories/...`），不使用独立的 `viking://agent/memories` 目录。

| 内置类型 | 默认路径 | 说明 |
| --- | --- | --- |
| **profile** | `~/memories/profile.md` | 用户基础画像信息 |
| **preferences** | `~/memories/preferences/` | 按主题组织的用户偏好 |
| **entities** | `~/memories/entities/` | 人物、项目、组织等实体知识 |
| **events** | `~/memories/events/` | 决策、里程碑等事件记录 |
| **cases** | `~/memories/cases/` | 用于训练与评估的任务案例 |
| **trajectories** | `~/memories/trajectories/` | 可复用的任务执行轨迹 |
| **experiences** | `~/memories/experiences/` | 从执行结果提炼的可复用经验 |

记忆模型的重要边界：

- **模板可扩展**：应用可通过自定义模板扩展或调整内置记忆类型（见[上下文提取](extraction.md)与 [Prompt 自定义](../features/prompts.md)）。
- **已禁用的 Schema 类型**：Schema 定义的 `memories/tools/` 与 `memories/skills/` 类型已禁用，但这不影响存放在 `viking://~/skills/` 和 `viking://agent/skills/` 下的独立 Skill。
- **静态指令 `soul.md`**：`memories/soul.md` 保存静态 Agent 指令，在创建用户工作区时以默认 Soul 模板初始化；已有用户若缺失该文件，会在初始化或下次提交用户自身记忆时自动补齐。该文件可通过文件 API 编辑，但绝不参与会话提交时的自动提取或合并；已存在的 `soul.md` 与 `identity.md` 均保持原样。

### 技能（Skill / `AgentDefinedContextType`）

技能由 `SKILL.md` 及可选脚本/附件组成，描述一类工作的步骤与约束。Agent 按需检索并读取技能后，用自身工具执行任务；执行经验单独沉淀为记忆。

- **个人默认路径**：`viking://~/skills/{skill-name}/`
- **账号共享路径**：`viking://agent/skills/{skill-name}/`（需具备写入权限）
- **子类型**：`agent/skills/` 存放工作流定义，`agent/tools/` 存放共享 MCP 工具定义。

把 `SKILL.md` 当作普通资源上传到 `viking://resources/` 并不会注册为技能，需使用 Skill API 或 `ov skills add`（见[技能管理](../features/skills.md)）。

### 规则（Rule，Beta）

规则是从制度或规范中显式编译出的强约束，包含义务、禁止项与例外。OpenViking 按当前任务召回适用规则，由 Agent 结合当前任务上下文核验并调整行动（见[规则指南](../features/rules.md)）。

### 实时上下文（Live Context）

实时上下文将远程 Streamable HTTP MCP 工具与预设参数绑定为 `viking://resources/...` 下可检索的 Markdown 节点，工具目录由 `viking://~/tools/` 或 `viking://agent/tools/` 托管。系统仅静态索引描述信息；完整读取（L2）时按需解析凭据并调用上游工具，在 `## Live Result` 下返回实时结果（见[实时上下文指南](../features/live-context.md)）。

### 统一检索范围

单次检索可同时召回资源、记忆与技能。默认检索范围覆盖当前用户空间与账号共享资源；如需同时召回共享技能，需在目标范围中显式加入 `viking://agent/skills`。

## 上下文层级（L0 / L1 / L2）

为避免把整棵文档树直接塞入提示词窗口，OpenViking 将目录内容组织为三个递进层级：

| 层级 | 名称 | 存储形式 | 默认正文上限 | 核心用途 |
| --- | --- | --- | --- | --- |
| **L0** | 摘要（Abstract） | 目录内 `.abstract.md` | 256 字符 | 向量检索与快速相关性过滤 |
| **L1** | 概览（Overview） | 目录内 `.overview.md` | 4,000 字符 | 重排（Rerank）、目录导航与 L2 选读 |
| **L2** | 详情（Detail） | 原始或解析后的文件与子目录 | 无统一上限 | 完整正文，按需加载 |

### 核心结构约束

- **目录级伴随文件（sidecar）**：L0 和 L1 描述的是**目录**而非单个普通文件。普通文件摘要（包括图片、音频、视频生成的文本摘要）会聚合到所在目录的 L0/L1 中，系统不会为每个文件生成独立的 L0/L1。
- **允许单独存在**：虽然通常成对生成，但 L0 和 L1 允许独立存在。例如 `mkdir()` 会先创建 L0（未传 `description` 时使用目录名）。读取和向量重建只处理实际存在的层级。
- **正文字符上限**：`semantic.abstract_max_chars`（默认 `256`）与 `semantic.overview_max_chars`（默认 `4000`）仅作用于生成的 Markdown 正文，不含 frontmatter 元数据。
- **L2 形态**：L2 保存源文件或解析后的正文（例如 PDF 解析为 Markdown），不保证保留原始二进制格式。

### 生成机制

`SemanticProcessor` 自底向上生成目录语义：

```text
文件摘要 / 子目录 L0 → 目录 L0 → 模板渲染目录 L1 → 父目录
```

- **资源目录**：模型依据文件摘要和子目录 L0 生成目录简介；L1 以完整简介开头并拼接导航条目，L0 取同一简介的精简版本。
- **记忆目录**：类型模板可为缺失的 L0 写入 `manual` 预设文案，L1 直接由已存记忆字段渲染，因此普通记忆写入后的目录刷新无需调用文本生成模型。
- **Skill 根目录**：L0 来自 Skill 元信息，L1 使用 `SKILL.md` 正文。

### OKF 伴随文件格式与读取视图

新生成的目录摘要与概览文件使用最小 OKF Markdown（YAML frontmatter + 可见 Markdown 正文）：

```markdown
---
directory: viking://resources/docs/auth/
source:
  kind: http
  uri: https://example.com/auth.pdf
generated_by:
  component: SemanticProcessor
  trigger: resource_ingest
freshness:
  total_entries: 3
  sampled_entries: 3
  unsampled_entries: 0
  pending_child_changes: 0
---

API 认证指南，涵盖 OAuth 2.0、JWT 令牌和 API 密钥。
```

| 元数据字段 | 含义 |
| --- | --- |
| `directory` | 该伴随文件所描述目录的规范 URI（必填） |
| `source` | 可选导入来源（通常仅记录在导入根目录） |
| `generated_by` | 生成组件与粗粒度触发原因 |
| `freshness` | 直接子项覆盖率与待刷新变化计数 |

已知字段会经过 schema 校验，未知的顶层或嵌套字段会直接丢弃（不报错）；不含 frontmatter 的旧版伴随文件仍按普通 Markdown 读取；若 YAML 损坏、缺少 `directory` 或已知字段类型错误，则会显式报错。

同一个伴随文件在不同访问入口返回不同视图：

| 访问方式 | 返回视图 |
| --- | --- |
| `abstract()` / `overview()` | 仅 Markdown 正文 |
| `find` / `search` / 重排预览 | 仅 Markdown 正文 |
| `ls output=agent` / `tree` Agent 输出 | 仅 Markdown 正文 |
| 直接 `read(".../.abstract.md")` | 原始 frontmatter + 正文 |
| 普通 `ls` | 默认隐藏伴随文件 |

生成父目录摘要时也仅使用子目录 L0 正文（`source`、`generated_by`、`freshness` 不会进入总结 Prompt）。向量化遵循 **Embedding 元数据白名单**，除正文外仅保留 `directory` 字段，确保常规向量化与管理员 `vectors_only` 重建使用完全一致的检索输入；L1 重排打分也仅基于纯 L1 正文。

### 新鲜度（Freshness）、稳定采样与传播策略

`freshness` 仅统计目录的**直接子项**（不含更深层子树）：`total_entries`、`sampled_entries`、`unsampled_entries`（`sampled + unsampled = total`）与 `pending_child_changes`（同一子项多次变化分别累计）。

- **确定性稳定采样**：直接子项超过 `semantic.overview_sample_limit`（默认 `32`）时，系统采用确定性、保序采样，相同目录树重复刷新会选中相同样本（模型生成的文字措辞仍可能变化）。
- **阈值驱动的向上传播**：资源、记忆和技能目录共用同一套自动刷新策略。子目录 L0 正文未变化时不向上传播；发生变化后，若父目录尚无基线或 `total_entries <= overview_sample_limit`，会立即刷新；更大的目录则先累计 `pending_child_changes`，直到 `pending_child_changes / total_entries >= semantic.freshness_refresh_ratio`（默认 `0.10`）时再触发刷新。手动刷新或导入仅对所请求的根目录跳过阈值，向上传播到命名空间根边界即停止；未达阈值前目录仍可正常读取（此时 `pending_child_changes > 0`），该策略不保证定时后台刷新。

### 写保护与人工 L0 保留

公共 `write` / `batch_write` 支持更新已有 `.abstract.md` 或 `.overview.md` 正文，并施加元数据保护：

- 目标伴随文件必须已存在，公共 API 不允许直接新建 `.abstract.md` 或 `.overview.md`。
- 仅更新正文时会保留原有元数据，并按规范 OKF 格式写回；提交完整 OKF 内容时，若改动受保护字段则会被拒绝；`append` 仅向正文末尾追加内容。
- 更新正文后仅重建该目录现有 L0/L1 向量，不触发语义重算以免覆盖人工修改。
- 修改已有 L0 正文时，系统会自动写入由服务端维护的 `maintenance: manual` 标记（无法通过公共接口修改或清除）；此后自动刷新与语义重建都会保留这份人工编写的 L0，同时继续更新 L1 导航。系统预置的 L0 同样受此保护；L1 则不提供人工保留机制，重新生成时会覆盖手工编辑的正文。

## 层级选用建议

| 场景 | 推荐层级 |
| --- | --- |
| 批量候选快速筛查相关性 | **L0** |
| 理解目录结构并决定打开哪些文件 | **L1** |
| 提取精确事实、代码或原文引用 | **L2** |
| 排查来源或新鲜度（`freshness`） | 直接 `read` 原始伴随文件 |

## 相关文档

- [Viking URI](viking-uri.md) — 作用域划分、个人目录别名（`~`）与目录规范
- [上下文提取](extraction.md) — 各类写入入口如何生成 L0/L1/L2 与向量索引
- [检索机制](retrieval.md) — 意图分析、全局向量检索与重排
