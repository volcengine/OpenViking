# 自定义处理 Prompt

OpenViking 的 Prompt 体系包含两类模板以及对应的加载配置：

1. **普通 Prompt 模板**（`openviking/prompts/templates/<category>/*.yaml`）：通过 Jinja2 渲染并发送给模型的指令，覆盖视觉理解、文档解析、语义摘要、检索意图规划、工作记忆压缩与 Skill 提取。
2. **Memory Schema 模板**（`openviking/system_assets/memory/memory_templates/builtin/*.yaml`）：用 YAML 定义各类记忆的字段、文件名/正文/向量化/概览模板、存储目录与合并策略。

> **选型规则**：想改变模型“怎么总结、规划或提取” → 优先修改**普通 Prompt 模板**；想改变“记忆长什么样、存在哪里、如何合并” → 优先修改或扩展 **Memory Schema**。

## 配置与自定义流程

| 配置项 | 用途 |
| --- | --- |
| `prompts.templates_dir` | 在 `ov.conf` 中指定普通 Prompt 模板覆盖目录 |
| `OPENVIKING_PROMPT_TEMPLATES_DIR` | 通过环境变量指定普通 Prompt 模板覆盖目录 |
| `memory.custom_templates_dir` | 在 `ov.conf` 中指定自定义或覆盖用 Memory Schema 目录 |
| `memory.experimental_memory_switch` | 启用后加载内置 `memory/experimental_memory/*.yaml` |

### 覆盖普通 Prompt 模板

加载优先级（从高到低）：
1. 显式传入的模板目录
2. 环境变量 `OPENVIKING_PROMPT_TEMPLATES_DIR`
3. `ov.conf` 中的 `prompts.templates_dir`
4. 内置目录 `openviking/prompts/templates/`

加载时优先查找自定义目录，同相对路径未命中时按文件回退到内置模板。建议先复制目标内置文件，保持 `<category>/<name>.yaml` 相对路径不变，并保留调用方依赖的变量名：

```text
custom-prompts/
├── compression/ov_wm_v2.yaml
├── retrieval/intent_analysis.yaml
└── semantic/document_summary.yaml
```

```json
{
  "prompts": {
    "templates_dir": "/path/to/custom-prompts"
  }
}
```

```bash
export OPENVIKING_PROMPT_TEMPLATES_DIR=/path/to/custom-prompts
```

### 扩展 Memory Schema

Memory Schema 加载顺序：
1. 加载内置 `memory/` 中的 Schema。
2. 若启用 `memory.experimental_memory_switch`，加载内置 `memory/experimental_memory/`。
3. 若配置 `memory.custom_templates_dir`，加载该目录；否则尝试加载所选 Prompt 目录下的 `memory/`。

后加载的同名 `memory_type` 会替换先前定义，新名称会追加新类型。每个目录仅读取顶层 `.yaml` 与 `.yml` 文件，不递归加载子目录。加载失败会记录日志，请核对实际加载结果。

```json
{
  "memory": {
    "custom_templates_dir": "/path/to/custom-memory"
  }
}
```

### Session Skill Schema（`skill_extract/`）

`skill_extract/session_skills.yaml` 采用 Memory Schema 格式定义用户要求记住的会话技能（不同于 `memory/skills.yaml` 的技能使用统计），由 Session Skill 提取链路直接从所选 Prompt 目录下的 `skill_extract/` 加载，**没有**普通 Prompt 的逐文件内置回退。配置自定义 `prompts.templates_dir` 或 `OPENVIKING_PROMPT_TEMPLATES_DIR` 且需要 Session Skill 提取时，须同时复制内置 `skill_extract/` 目录并检查加载日志。

> **缓存与生效**：`PromptManager` 默认缓存普通模板。编辑文件后须重启使用模板的服务进程（内嵌模式可清理对应 manager 缓存并重载），并重新创建 Memory Registry。

## YAML 格式与模板变量

### 普通 Prompt YAML

```yaml
metadata:
  id: "semantic.document_summary"    # 与 <category>.<file_stem> 对应
  name: "Document Summary"
  description: "Generate summary for documentation files"
  version: "1.0.0"
  language: "en"
  category: "semantic"

variables:                           # 支持 name、type、description、default、required、max_length
  - name: "file_name"
    type: "string"
    description: "Input file name"
    required: true

template: |                          # 发送给模型的 Jinja2 正文
  ...

output_schema: {}                    # 可选：期望输出结构，供调用方约束
llm_config: {}                       # 可选：模型调用建议参数（不属于 Prompt 正文）
```

编写时保持 `metadata.id` 与类别和用途一致，确保 `template` 占位符与 `variables` 及调用方约定一致；要求结构化输出时写清字段与约束；长度敏感输入通过 `max_length` 或上游截断控制体积。

### Memory Schema YAML

部署级覆盖建议从[内置记忆 Schema](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/memory/memory_templates/builtin)出发修改。

```yaml
memory_type: "entities"
description: "使用 {{ language or '中文' }} 描述第三方实体。"
fields:
  - name: "category"
    type: "string"
    description: "实体分类"
    merge_op: "patch"                # 字段合并策略
  - name: "name"
    type: "string"
    description: "实体名称"
  - name: "content"
    type: "string"
    description: "实体详情"
directory: "viking://user/{{ user_space }}/memories/entities"
filename_template: "{{ category|lower }}/{{ name|lower }}.md"
content_template: |-
  # {{ name }}
  {{ content }}
embedding_template: |-
  {{ category }}
  {{ name }}
  {{ content }}
overview_template: |-
  # {{ directory_name }}
  {% for item in items %}
  - [{{ item.file_content.name|default(item.file_name, true) }}](./{{ item.file_name }})
  {% endfor %}
enabled: true
operation_mode: "upsert"             # 更新模式（如 upsert）
stage: "user"                        # "user"（默认，会话用户记忆提取）或 "agent"（执行派生）
peer_enabled: true                   # true（默认）：识别到 peer 时按 peer 分目录；false：保留在当前 user 空间
```

应避免让 `directory` 依赖仅在提取完成后才存在的业务字段（例如查找需从实体目录开始时，将分类放在 `filename_template`）。文件初始化时路径仅传入 `user_space`，且会跳过文件名含占位符的 Schema。

### Memory Schema 模板变量作用域

| 位置 | 渲染时机 | 可用变量 |
| --- | --- | --- |
| `description`、`fields[].description` | 调用模型前构建提取 Schema 时 | 仅提供 `language`；未设置时可用 <code v-pre>{{ language or '中文' }}</code> 回退 |
| `directory` | 查找已有文件、初始化文件和生成写入 URI 时 | 查找与初始化依赖 `user_space`（Peer 记忆可含 Peer 路径）；写入 URI 还会传入当前业务字段 |
| `filename_template` | 生成写入 URI 时 | 当前记忆业务字段与 `user_space`；路径模板引用的字段参与确定记忆身份（如 `entities` 中的 `category`、`name`） |
| `content_template` | 写入 Markdown 正文时 | 合并后的字段、`content`、`links`、`backlinks`、`source_uri`，以及辅助函数 `uri_basename(uri)`、`link_target(uri)`；初始化时取 `fields[].init_value` 或空串 |
| `embedding_template` | 准备向量索引输入文本时 | 记忆附加字段与 `content`（由正文生成的纯文本摘要）；未设置时使用默认表示 |
| `overview_template` | 生成目录 `.overview.md` 时 | `memory_type`、`directory_name` 与 `items`（含 `file_name` 和存放字段/正文的 `file_content`） |

**提取上下文（`extract_context`）**：在记忆提取阶段（不含文件初始化），路径、正文、向量化与概览渲染器均可接收 `extract_context`。将当前记忆的 `ranges` 传给消息范围辅助函数（例如内置 `events` 使用 <code v-pre>filename_template: "{{ extract_context.get_year(ranges) }}/{{ event_name }}.md"</code>）：

| 辅助函数 | 返回值 |
| --- | --- |
| `read_message_ranges(ranges)` | 部署级模板可用的结构化来源消息选集；范围为空时不读取 |
| `get_first_message_time_from_ranges(ranges)`、`get_first_message_time_with_weekday_from_ranges(ranges)` | 首条来源消息日期（后者含星期）；缺少来源日期时可能为空 |
| `get_year(ranges)`、`get_month(ranges)`、`get_day(ranges)`、`get_timestamp_from_ranges(ranges)` | 来源消息的日期分量或紧凑时间戳（无来源时间时回退到当前时间） |
| `get_session_timestamp()`、`get_source_archive_suffix()` | 会话时间戳（可回退到当前时间）及来源归档/范围派生的稳定后缀（均未提供时为空） |
| `get_event_content(ranges, summary[, ratio_threshold])`、`get_resource_event_content(ranges, summary)` | 按来源消息或摘要生成事件正文，或生成资源添加事件文案（可返回空串） |

**账号级覆盖**：自定义账号级 `events` 正文可使用 `event_name`、`goal`、`summary`、`ranges` 与白名单只读辅助函数，并在应用前校验。完整白名单与继承规则见[账号级记忆模板](../api/08-admin.md)。

**缺变量与渲染失败处理**：
- `description` 或 `fields[].description` 使用未声明变量会在构建 Schema 时抛出 `unknown_variable`（可能中止当批提取）；报错行号相对描述首行计算。
- 生成写入 URI 时，简单占位符对应值缺失或为 null 会被拒绝。
- 向量化模板缺输入或渲染失败回退到纯文本摘要；部署级正文渲染异常回退到原正文；概览渲染失败保留原概览。通用渲染器可能保留未定义占位符，修改后需用样例数据核查生成路径与文件内容。

## 模板清单

模板文件存在于 `openviking/prompts/templates/` 并不代表请求一定会调用它，实际是否生效取决于调用路径、模型配置和功能开关。

### 生效条件

| 模板或类别 | 当前生效条件 |
| --- | --- |
| `compression.ov_wm_v2`、`compression.ov_wm_v2_update` | 会话 working memory 首次生成与增量更新（`openviking/session/session.py`） |
| `retrieval.intent_analysis` | 启用意图分析且会话有可用内容时用于查询规划；query planner 模型精确匹配 `ollama/guoxuter/ov_intent_analysis_sft:v4_q8` / `:v7_q8` 时改用 `retrieval.ov_intent_analysis_sft_v4` / `retrieval.ov_intent_analysis_sft_v7` |
| `retrieval.recall_rewrite` | 启用服务端上下文组装后的可选 recall 压缩时生效 |
| `semantic.*` | 由语义处理队列按文件类型或目录任务选择 |
| `parsing.image_summary`、`parsing.audio_summary`、`parsing.video_summary` | 媒体摘要链路；音视频还要求启用支持对应输入的 VLM |
| `memory/tools.yaml`、`memory/skills.yaml` | 内置 `enabled: false`，仅修改描述不会自动启用 |
| `memory/experimental_memory/*.yaml` | 仅在开启 `memory.experimental_memory_switch` 时加载 |
| `skill_extract/session_skills.yaml` | Session Skill 提取链路独立加载的 Schema |

### 生效中的普通 Prompt 模板

| 模板 | 生效环节与作用 | 关键输入 |
| --- | --- | --- |
| `compression.ov_wm_v2` | 首次 working memory 生成，影响 session archive 概览 | `messages` |
| `compression.ov_wm_v2_update` | 基于 `keep`/`update`/`append` 增量更新 working memory | `previous_working_memory`、`messages` |
| `parsing.image_summary` | 生成图像节点简洁摘要 | `context` |
| `parsing.audio_summary`、`parsing.video_summary` | 生成保留主题、事件与事实的媒体概览（媒体文件另行传入 VLM） | `filename`、`fallback_language` |
| `retrieval.intent_analysis` | 结合压缩摘要、近期消息与当前消息生成检索计划 | `compression_summary`、`recent_messages`、`current_message`、`context_type`、`target_abstract` |
| `retrieval.ov_intent_analysis_sft_v4`、`retrieval.ov_intent_analysis_sft_v7` | 专用 SFT query planner 协议（修改默认模板前先核对已配置的 `model`） | 模型专用协议 |
| `retrieval.recall_rewrite` | 生成带来源 URI 的查询相关要点（须通过调用方格式与来源校验） | `query`、`rendered`、`max_bullets` |
| `semantic.code_summary` | 代码文件摘要（结构、函数、类与关键逻辑） | `file_name`、`content`、`output_language` |
| `semantic.document_summary` | Markdown/Text/RST 等文档文件摘要 | `file_name`、`content`、`output_language` |
| `semantic.file_summary` | 通用单文件摘要，供目录概览上游消费 | `file_name`、`content`、`output_language` |
| `semantic.overview_generation` | 依据文件摘要与子目录 abstract 生成目录级 overview | `dir_name`、`file_summaries`、`children_abstracts`、`output_language` |
| `skill.overview_generation` | 提炼 Skill 检索摘要 | `skill_name`、`skill_description`、`skill_content` |
| `skill.privacy_extraction` | 识别用户维护的私有配置项供占位符替换与隐私配置存储 | `skill_name`、`skill_description`、`skill_content` |
| `vision.batch_filtering` | 多图文档理解批量筛选留存/忽略图片 | `document_title`、`image_count`、`images_info` |
| `vision.image_filtering` | 单图筛选是否进入后续理解流程 | `document_title`、`context` |
| `vision.image_understanding` | VLM 生成图片三层信息（`abstract`、`overview`、`detail_text`） | `instruction`、`context` |
| `vision.page_understanding` | 扫描 PDF 单页内容理解 | `instruction`、`page_num` |
| `vision.page_understanding_batch` | 扫描 PDF 多页批量理解 | `page_count`、`instruction` |
| `vision.table_understanding` | 表格图片三层结构化解析与摘要 | `instruction`、`context` |
| `vision.unified_analysis` | 含图片、表格与章节的复杂文档多模态统一分析 | `title`、`instruction`、`reason`、`content_preview`、`image_count`、`images_section`、`table_count`、`tables_section` |

### 内置 Memory Schema

| `memory_type` | 默认状态 / 阶段 | 作用 | 关键字段 |
| --- | --- | --- | --- |
| `cases` | 启用 / `user` | 记录具体任务输入、评估标准与支撑证据 | `case_name`、`task_signature`、`input`、`rubric`、`evidence` |
| `entities` | 启用 / `user` | 长期保存人物、项目、组织、系统等命名实体及属性 | `category`、`name`、`content` |
| `events` | 启用 / `user` | 带时间线的结构化事件摘要、目标与消息范围 | `event_name`、`goal`、`summary`、`ranges` |
| `experiences` | 启用 / `user` | 从任务结果提炼的可复用执行指导 | `experience_name`、`content`、`supersedes`（可选） |
| `preferences` | 启用 / `user` | 按主题组织的用户偏好记忆 | `user`、`topic`、`content` |
| `profile` | 启用 / `user` | 长期稳定的用户画像与背景属性 | `content` |
| `skills` | **默认禁用**（`enabled: false`） | Skill 执行次数、成功率、适用场景与推荐流程 | `skill_name`、`total_executions`、`success_count`、`fail_count`、`best_for`、`recommended_flow` |
| `tools` | **默认禁用**（`enabled: false`） | 工具调用统计、最佳参数与失败模式 | `tool_name`、`static_desc`、`call_count`、`success_time`、`when_to_use`、`optimal_params` |
| `trajectories` | 启用 / `agent`（仅追加） | 从多步 Agent 执行链路沉淀的可复用操作契约 | `trajectory_name`、`outcome`、`retrieval_anchor`、`content` |

### 保留但当前未接入调用链的模板

以下模板保留在 `openviking/prompts/templates/` 中供维护或扩展参考，当前服务端源码中**无有效调用入口**（修改不会改变在线行为）：

| 模板 | 设计用途 | 关键输入 |
| --- | --- | --- |
| `compression.structured_summary` | 为归档后的 session 生成结构化摘要 | `latest_archive_overview`、`messages` |
| `indexing.relevance_scoring` | 评估候选内容与查询的相关性 | `query`、`candidate` |
| `parsing.chapter_analysis` | 长文档章节划分 | `start_page`、`end_page`、`total_pages`、`content` |
| `parsing.context_generation` | 为文本节点生成语义标题、abstract 与 overview | `title`、`content`、`children_info`、`instruction`、`context_type`、`is_leaf` |
| `parsing.semantic_grouping` | 决定内容块的语义合并或拆分 | `items`、`threshold`、`mode` |
| `processing.interaction_learning` | 从交互记录中提炼可复用经验 | `interactions_summary`、`effective_resources`、`successful_skills` |
| `processing.strategy_extraction` | 从资源添加背景提炼使用策略 | `reason`、`instruction`、`abstract` |
| `processing.tool_chain_analysis` | 分析工具调用链并识别有价值的使用模式 | `tool_calls` |
| `test.skill_test_generation` | 生成 Skill 测试用例 | `skills_info` |

## 安全自定义与验证

### 改动风险分级

| 改动类型 | 风险级别 | 建议 |
| --- | --- | --- |
| 改措辞、补输出示例、强化保留/忽略规则、调语气 | 低 | 优先从这里开始；每次仅改一类模板 |
| 改输出风格、提取偏好、摘要粒度 | 中 | 使用固定测试集对比改动前后效果 |
| 改变量名、期望输出结构、Memory 字段名 | 高 | 易破坏调用方或下游解析逻辑，须同步调整 |
| 改 `directory`、`filename_template`、`merge_op` | 很高 | 直接改变存储路径、文件身份、检索范围与合并行为 |

保守顺序：先复制内置模板 → 优先调整指令措辞与示例 → 每次仅改一类便于定位影响 → 最后再动结构字段。

### 两层验证

1. **验证模板是否命中**：确认自定义目录已生效、相对路径一致、YAML 合法、变量名未偏离调用方约定，且已重启服务进程（或已清理缓存并重建 Memory Registry）。
2. **验证对外结果变化**：保持输入、模型与其他配置不变，使用独立测试资源或会话做前后对比。至少覆盖一个应保留事实、一个应忽略噪音与一个易遗漏条件，同时记录失败率、耗时和模型用量（表达更顺不代表结果更准）：
   - `vision`：重新解析图片、表格或扫描 PDF。
   - `semantic` / `parsing`：重新导入文档并核查摘要与结构。
   - `retrieval`：重跑搜索并核对 query 规划与召回来源。
   - `compression`：用新测试会话提交并查看 working memory 与归档概览（不能单独证明长期记忆提取已改变）。
   - `memory`：检查落盘文件、目录、字段结构以及对已有记忆的更新效果。

### 常见排查

| 现象 | 优先检查 |
| --- | --- |
| 修改后结果完全未变 | 服务未重启、自定义目录未生效、相对路径不匹配，或 SFT query planner 模型命中了专用模板 |
| 模型报缺少变量 | 模板占位符偏离调用方变量名，或 Schema 描述中使用了未声明变量 |
| 返回内容格式错乱 | Prompt 输出结构改动后，下游解析仍按旧结构处理 |
| 新 Memory 类型未出现 | `memory.custom_templates_dir` 未生效、YAML 放在子目录（不递归加载），或日志中 Schema 校验失败 |
| 检索结果变差 | `retrieval`、`semantic` 或 `compression` 模板修改过于激进 |

## 相关文档

- [服务端配置](../configuration/01-server.md) — `prompts` 与 `memory` 配置项
- [会话管理](../concepts/08-session.md) — 工作记忆压缩与记忆提取生命周期
- [管理接口](../api/08-admin.md) — 账号级记忆模板覆盖
