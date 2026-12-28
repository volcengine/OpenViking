---
description: 自定义 OpenViking 普通 Prompt 模板与记忆 Schema YAML，查阅生效模板键、变量契约与安全校验方法。
---

# Prompt 与记忆 Schema 自定义

OpenViking 将模型指令与记忆数据结构分为两类模板：

1. **普通 Prompt 模板**（`openviking/prompts/templates/<category>/*.yaml`）：Jinja2 指令，控制图片/文档解析、语义摘要、检索意图规划、Working Memory 压缩与召回摘要。
2. **记忆 Schema 模板**（`openviking/system_assets/memory/memory_templates/builtin/*.yaml`）：定义各类记忆的字段、文件名、正文模板、向量化文本、存储目录与合并策略。

**选型原则**：想改变“模型怎么理解、总结或筛选”，先改普通 Prompt 模板；想改变“记忆长什么样、存到哪里或如何合并”，先改或扩展记忆 Schema。

## 配置与加载顺序

| 配置项 | 作用 |
| --- | --- |
| `prompts.templates_dir` | `ov.conf` 中普通 Prompt 模板的覆盖目录 |
| `OPENVIKING_PROMPT_TEMPLATES_DIR` | 覆盖 `prompts.templates_dir` 的环境变量 |
| `memory.custom_templates_dir` | `ov.conf` 中自定义或覆盖记忆 Schema 的目录 |
| `memory.experimental_memory_switch` | 开启后加载内置 `memory/experimental_memory/*.yaml` |

### 覆盖普通 Prompt 模板

加载优先级（按相对路径命中即用，未命中时回退内置模板）：
1. 显式传入的模板目录
2. 环境变量 `OPENVIKING_PROMPT_TEMPLATES_DIR`
3. `ov.conf` 中的 `prompts.templates_dir`
4. 内置目录 `openviking/prompts/templates/`

复制内置文件并保持 `<category>/<name>.yaml` 相对路径不变，然后在 `ov.conf` 中配置：

```json
{
  "prompts": {
    "templates_dir": "/path/to/custom-prompts"
  }
}
```

> **Session Skill Schema 注意事项**：`skill_extract/session_skills.yaml` 直接从所选 Prompt 目录下的 `skill_extract/` 加载，**不做单文件内置回退**。使用自定义 `prompts.templates_dir` 或环境变量且开启 Session Skill 提取时，必须同时拷贝内置 `skill_extract/` 目录。

### 扩展或覆盖记忆 Schema

加载顺序（仅读取各目录顶层 `.yaml`/`.yml`，不递归；同名 `memory_type` 后加载覆盖先加载）：
1. 内置 `memory/` 目录
2. 内置 `memory/experimental_memory/`（开启 `memory.experimental_memory_switch` 时）
3. `memory.custom_templates_dir`（未配置时尝试读取所选 Prompt 目录下的 `memory/`）

```json
{
  "memory": {
    "custom_templates_dir": "/path/to/custom-memory"
  }
}
```

`PromptManager` 默认缓存普通模板，记忆注册表也驻留内存。修改 YAML 文件后需**重启服务**（嵌入式调用需清空缓存并重建注册表）。

## YAML 格式契约

### 普通 Prompt YAML

```yaml
metadata:
  id: "semantic.document_summary"
  name: "Document Summary"
  description: "Generate summary for documentation files"
  version: "1.0.0"
  language: "en"
  category: "semantic"

variables:
  - name: "file_name"
    type: "string"
    description: "Input file name"
    required: true
    max_length: 256

template: |
  Summarize {{ file_name }}...

output_schema: {}
llm_config: {}
```

保持 `metadata.id` 与相对路径一致，且不要改动调用方依赖的变量名；`output_schema` 与 `llm_config` 为可选项。

### 记忆 Schema YAML

覆盖前建议先参考仓库中的[内置记忆 Schema](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/memory/memory_templates/builtin)：

```yaml
memory_type: "entities"
description: "Describe third-party entities in {{ language or 'English' }}."
directory: "viking://user/{{ user_space }}/memories/entities"
filename_template: "{{ category|lower }}/{{ name }}.md"
enabled: true
operation_mode: "upsert"
stage: "user"
peer_enabled: true
fields:
  - name: "category"
    type: "string"
    description: "Entity category"
  - name: "name"
    type: "string"
    description: "Entity name"
  - name: "content"
    type: "string"
    description: "Facts"
    merge_op: "patch"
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
```

内置实体和偏好卡片按输出语言书写，沿用用户的惯用术语。新文件名保留专有名词的大小写，例如 `OpenViking.md`。URI 中的空格会转成下划线。更新时沿用原名，把变化写进正文。升级不会批量重命名已有文件。

关键字段说明：
- `stage`：默认 `user`（参与会话用户记忆抽取）；`agent` 保留给执行态产物（如 `trajectories`、`experiences`）。
- `peer_enabled`：默认 `true`（识别到 peer 时分目录存储）；设为 `false` 则始终保留在当前用户空间。
- `operation_mode`：更新模式（如 `upsert`）。

### 记忆 Schema 模板变量与 `extract_context` 辅助方法

| 位置 | 渲染时机 | 可用变量 |
| --- | --- | --- |
| `description`、`fields[].description` | 调用模型前构建抽取 Schema | 仅提供 `language`（建议加兜底 <code v-pre>{{ language or 'English' }}</code>） |
| `directory` | 查找已有文件、初始化与生成写入 URI | `user_space`（避免依赖抽取后字段以免影响查找与初始化；写入 URI 同时可访问记忆字段） |
| `filename_template` | 生成写入 URI | 当前记忆字段 + `user_space`（路径中引用的字段构成记忆身份） |
| `content_template` | 写入 Markdown 正文 | 合并后的字段、`content`、`links`、`backlinks`、`source_uri`、`uri_basename(uri)`、`link_target(uri)`（初始化时取 `fields[].init_value` 或空串） |
| `embedding_template` | 向量索引文本渲染 | 扩展字段 + `content`（纯摘要文本） |
| `overview_template` | 生成目录 `.overview.md` | `memory_type`、`directory_name`、`items`（含 `file_name` 与 `file_content`） |

抽取阶段（不含文件初始化），路径、正文、向量与概览模板还可使用 `extract_context`：
- `read_message_ranges(ranges)`：按范围读取结构化原始消息。
- `get_first_message_time_from_ranges(ranges)`、`get_first_message_time_with_weekday_from_ranges(ranges)`：首条源消息日期（可选星期，无源时间时可能为空）。
- `get_year(ranges)`、`get_month(ranges)`、`get_day(ranges)`、`get_timestamp_from_ranges(ranges)`：年/月/日字段或紧凑时间戳（缺失时回退当前时间）。
- `get_session_timestamp()`、`get_source_archive_suffix()`：会话时间戳及归档/范围稳定后缀。
- `get_event_content(ranges, summary[, ratio_threshold])` 用于组装事件正文。

错误行为：`description` / `fields[].description` 引用未声明变量会报 `unknown_variable` 并中止该批抽取；写入 URI 中缺少必要占位符变量会被拒绝；embedding 或正文渲染异常回退为纯摘要/正文；概览渲染失败保留原 `.overview.md`。账号级模板覆盖与白名单规则见[管理与 ACL API](../reference/api/admin.md)。

## 模板清单

模板位于 `openviking/prompts/templates/` 不代表每次请求都会调用，实际是否生效取决于调用链路、模型名称和功能开关。

### 当前生效的普通 Prompt 模板

| 模板 ID | 生效阶段 / 触发条件 | 关键输入变量 |
| --- | --- | --- |
| `compression.ov_wm_v2` | 首次生成 Working Memory 文档 | `messages` |
| `compression.ov_wm_v2_update` | Working Memory 增量更新（保留/更新/追加） | `previous_working_memory`、`messages` |
| `parsing.image_summary` | 图片节点语义概览 | `context` |
| `parsing.audio_summary`、`parsing.video_summary` | 音视频概览（需支持对应媒体的 VLM） | `filename`、`fallback_language`（+ 媒体文件） |
| `retrieval.intent_analysis` | 检索前意图分析与查询规划（开启意图分析且会话有内容） | `compression_summary`、`recent_messages`、`current_message`、`context_type`、`target_abstract` |
| `retrieval.ov_intent_analysis_sft_v4`、`retrieval.ov_intent_analysis_sft_v7` | 查询规划 `model` 精确匹配 `ollama/guoxuter/ov_intent_analysis_sft:v4_q8` 或 `v7_q8` 时自动选用 | 对应模型规划契约 |
| `retrieval.recall_rewrite` | 可选的服务端召回摘要压缩 | `query`、`rendered`、`max_bullets` |
| `semantic.code_summary`、`semantic.document_summary`、`semantic.file_summary` | 语义队列按文件类型生成单文件摘要 | `file_name`、`content`、`output_language` |
| `semantic.overview_generation` | 生成目录级 `.overview.md` | `dir_name`、`file_summaries`、`children_abstracts`、`output_language` |
| `skill.overview_generation` | 生成 Skill 检索摘要 | `skill_name`、`skill_description`、`skill_content` |
| `skill.privacy_extraction` | 识别 Skill 中需用户自行维护的隐私配置项 | `skill_name`、`skill_description`、`skill_content` |
| `vision.batch_filtering` | 多图批量筛选 | `document_title`、`image_count`、`images_info` |
| `vision.image_filtering` | 单图筛选 | `document_title`、`context` |
| `vision.image_understanding` | 图片三层理解（`abstract`、`overview`、`detail_text`） | `instruction`、`context` |
| `vision.page_understanding` | 单页扫描 PDF 理解 | `instruction`、`page_num` |
| `vision.page_understanding_batch` | 多页扫描 PDF 批量理解 | `page_count`、`instruction` |
| `vision.table_understanding` | 表格图片三层理解 | `instruction`、`context` |
| `vision.unified_analysis` | 含图片、表格与章节的复杂文档统一分析 | `title`、`instruction`、`reason`、`content_preview`、`image_count`、`images_section`、`table_count`、`tables_section` |

### 内置记忆 Schema

| `memory_type` | 默认状态 | 关键字段 |
| --- | --- | --- |
| `profile` | 启用 | `content` |
| `preferences` | 启用 | `user`、`topic`、`content` |
| `entities` | 启用 | `category`、`name`、`content` |
| `events` | 启用 | `event_name`、`goal`、`summary`、`ranges` |
| `cases` | 启用 | `case_name`、`task_signature`、`input`、`rubric`、`evidence` |
| `experiences` | 启用 | `experience_name`、`content`、`supersedes`（可选） |
| `trajectories` | 启用（`stage: agent`，仅追加（add-only）） | `trajectory_name`、`outcome`、`retrieval_anchor`、`content` |
| `skills` | **默认关闭**（`enabled: false`） | `skill_name`、`total_executions`、`success_count`、`fail_count`、`best_for`、`recommended_flow` |
| `tools` | **默认关闭**（`enabled: false`） | `tool_name`、`static_desc`、`call_count`、`success_time`、`when_to_use`、`optimal_params` |

此外，`skill_extract/session_skills.yaml` 采用记忆 Schema 格式但独立加载，用于用户主动保留的 Session Skill 提取（与 `memory/skills.yaml` 的使用统计相互独立）。

### 保留但当前未接入调用链的模板

以下文件保留在 `openviking/prompts/templates/` 供扩展或维护参考，当前服务端源码中无对应调用点，修改它们不会改变在线行为：
- `compression.structured_summary`（`latest_archive_overview`、`messages`）
- `indexing.relevance_scoring`（`query`、`candidate`）
- `parsing.chapter_analysis`（`start_page`、`end_page`、`total_pages`、`content`）、`parsing.context_generation`（`title`、`content`、`children_info`、`instruction`、`context_type`、`is_leaf`）、`parsing.semantic_grouping`（`items`、`threshold`、`mode`）
- `processing.interaction_learning`（`interactions_summary`、`effective_resources`、`successful_skills`）、`processing.strategy_extraction`（`reason`、`instruction`、`abstract`）、`processing.tool_chain_analysis`（`tool_calls`）
- `test.skill_test_generation`（`skills_info`）

## 安全修改与验证

| 改动类型 | 风险 | 建议 |
| --- | --- | --- |
| 调整措辞、补充示例、强化保留/忽略规则 | 低 | 优先从这里开始，每次只改一个分类 |
| 调整输出风格、摘要粒度 | 中 | 使用相同测试输入做前后对照 |
| 修改变量名、输出 JSON 结构、记忆字段名 | 高 | 极易破坏调用方或下游解析逻辑 |
| 修改 `directory`、`filename_template`、`merge_op` | 极高 | 直接改变存储路径、身份与合并语义 |

验证步骤：
1. 检查 YAML 合法性、相对路径一致、变量名未改动，并重启服务。
2. 用相同输入与模型在独立测试目录/会话上复跑受影响阶段（`vision` 重解析图片、`semantic` 重导入文档、`retrieval` 重跑检索、`compression`/`memory` 提交新会话；注意修改 `compression.ov_wm_v2` 影响 Working Memory 与归档概览，不等同于改变长期记忆提取）。
3. 样例应同时包含“应保留事实”“应忽略噪音”和“易遗漏条件”，避免以措辞顺畅替代事实准确。

| 常见现象 | 优先排查 |
| --- | --- |
| 修改后效果完全无变化 | 未重启服务、`templates_dir` 未生效、相对路径不匹配，或规划模型命中了专用 SFT 模板 |
| 报缺少变量错误 | 改动了调用方约定的变量名，或在 Schema `description` 中使用了未声明变量 |
| 解析报错或输出格式损坏 | 修改了输出格式但下游解析器仍按旧结构解析 |
| 新增记忆类型未生效 | `memory.custom_templates_dir` 未生效、文件放在了子目录（仅读顶层 YAML），或启动日志报校验失败 |

## 相关文档

- [服务端配置](../reference/config/server.md) — `prompts` 与 `memory` 配置段
- [上下文提取](../concepts/extraction.md) — 会话提交与 V3 记忆提取流程
- [管理与 ACL API](../reference/api/admin.md) — 账号级记忆模板覆盖
- [检索](retrieval.md) — 验证改动前后的语义与关键词检索表现
