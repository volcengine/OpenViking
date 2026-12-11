---
description: 将可复用的工作流打包为 Skill 供 Agent 跨会话调用，并通过 Agent Evolution 追踪经验记忆的应用轨迹与结果分布。
---

# 技能管理与 Agent 演进

**技能（Skill）**把一项重复任务的操作步骤、输出格式、约束和配套文件封装为可复用说明，使 Agent 在面对新输入时能够按一致标准执行。OpenViking 负责技能的存储、索引与检索；具体激活、工具权限约束与执行由消费该技能的 Agent 或 Harness 负责。

完整技能格式、更新选项与 MCP 自动转换规则见[技能 API](../../reference/api/skills.md)；会话提交与 Agent Evolution 接口见[会话与记忆 API](../../reference/api/sessions-and-memory.md)。

## 存储范围与支持格式

技能支持两个存储范围：

| 范围 | URI | 可见性 |
| --- | --- | --- |
| 用户私有 | `viking://~/skills/`（`viking://user/{user_id}/skills/`） | 仅当前认证身份可见 |
| Account 共享 | `viking://agent/skills/` | 当前 Account 内共享（受 ACL 控制） |

添加技能时若未指定目标 URI，按以下顺序解析目标路径：请求 `target_uri` → 用户 `add_targets.skill_uri` → 服务端 `user_config_defaults.add_targets.skill_uri` → 当前用户私有根目录。不支持省略用户 ID 的 `viking://user/skills/`，也不支持 Peer 级技能。

OpenViking 支持四种技能输入形式：
1. **`SKILL.md` 文件**：带 YAML Frontmatter 的 Markdown 说明。
2. **技能包与合集**：包含 `SKILL.md` 及辅助文件的本地目录、ZIP 压缩包或 Git/GitHub tree URL（辅助文件默认一起进入摘要与向量索引）。
3. **结构化字典**：包含 `name`、`description`、`content` 等字段的对象。
4. **MCP 工具定义**：包含 `inputSchema` 字段时自动转换为 Skill 文档（仅转为说明文档，不会连接 MCP Server 或注册可执行工具）。

## 实操：添加并复用样例技能

### 前置条件

- **OpenViking 服务与 CLI**：按[快速开始](../../getting-started/quickstart.md)完成连接。
- **VikingBot**：按 [VikingBot](../vikingbot.md) 启用并配置模型，以运行 `ov chat`。
- **目录权限**：当前账号具备 `viking://agent/skills/` 写入权限，且 CLI 与 VikingBot 连接同一服务。

### 1. 安装并查看样例技能

下载[反馈简报技能包](/quickstart/feedback-brief-v1.zip)，解压并添加到共享技能目录：

```bash
unzip feedback-brief-v1.zip
ov add-skill ./feedback-brief -p viking://agent/skills --wait
ov skills list
ov read viking://agent/skills/feedback-brief/SKILL.md
```

该技能要求 Agent 仅依据输入内容，使用输入语言生成以下三部分：

| 内容 | 要求 |
| --- | --- |
| 已知事实 | 保留输入事实与数字，标注输入编号 |
| 建议行动 | 以表格列出行动、负责人和依据；区分建议与事实，缺失负责人标为“未指定” |
| 待确认 | 列出缺失信息，缺失日期标为“尚未确定” |

### 2. 对两组独立输入复用技能

使用两个独立会话，避免第一组反馈的上下文影响第二组结果：

```bash
ov chat --session feedback-skill-a -m "请先发现并读取 viking://agent/skills/feedback-brief/SKILL.md，按技能整理以下输入，只在对话中返回结果：反馈 A：离线导出耗时 8 分钟，试点管理员建议增加进度提示；上线日期未确定。"

ov chat --session feedback-skill-b -m "请先发现并读取 viking://agent/skills/feedback-brief/SKILL.md，按技能整理以下输入，只在对话中返回结果：反馈 B：登记模板缺少问题分类字段；有 3 条重复反馈，负责人未指定。"
```

对照[简报示例与技能读取记录](/quickstart/skill-output-zh-v1.txt)核对结果：

| 检查项 | 预期结果 |
| --- | --- |
| 技能已添加 | `ov skills list` 中出现 `feedback-brief` 且 `SKILL.md` 可读 |
| Agent 读取了技能 | 工具调用输出或 Bot 日志包含对 `SKILL.md` 的读取记录 |
| 工作方法复用 | 两份简报保持一致的三部分结构、行动表和输入编号（A / B） |
| 事实准确保留 | 数字与事实与输入一致，建议有区分标注，缺失负责人/日期保持未指定/尚未确定 |

## 编写自定义 `SKILL.md`

技能目录下的 `SKILL.md` 使用 YAML Frontmatter（必填 `name`，最长 64 字符的 ASCII 字母/数字/下划线/连字符，推荐 kebab-case；以及必填 `description`）：

```markdown
---
name: feedback-brief
description: 将原始试点反馈整理为包含已知事实、建议行动与待确认事项的结构化简报
allowed-tools: Read Bash(python3 *)
tags:
  - reporting
metadata:
  author: example-team
---

# Feedback Brief

## 步骤
1. 提取带来源编号的客观事实。
2. 用行动表区分建议行动与事实。
3. 显式列出尚未确定的事项。
```

编写与消费注意点：
- `SKILL.md` Frontmatter 中必须使用连字符 **`allowed-tools`**（解析后的 API 摘要返回 `allowed_tools`）。由于摘要中的 `allowed_tools: []` 无法区分“未声明”和“显式置空”，执行前应读取完整 `SKILL.md`。
- `metadata`（例如 `metadata.vikingbot.requires`）会原样保留，但 OpenViking 不会自动安装外部依赖。
- 升级前已导入的旧技能不会自动补建辅助文件摘要；如需补全，请执行 `semantic_and_vectors` 重建索引。

## 通过 Agent Evolution 追踪经验复用

除静态技能外，会话提交还会沉淀可复用的**经验记忆（Experience）**（`viking://~/memories/experiences/...`）和任务**轨迹（Trajectory）**。

OpenViking 提供 HTTP 版 Agent Evolution 接口（参数详见[会话与记忆 API](../../reference/api/sessions-and-memory.md)），用于观察某条经验被显式读取后的应用轨迹与结果分布：

- `GET /api/v1/agent-evolution/experiences/trajectories?experience_uri=...`：分页列出当前用户空间中成功读取该经验的轨迹（支持 UTC `start_date` / `end_date` 过滤）。
- `GET /api/v1/agent-evolution/experiences/outcomes?experience_uri=...`：按 `success`、`failure`、`partial`、`unknown`、`unfinished` 五类统计结果分布。

关键边界：
- 仅当插件通过会话 `add message` 记录了一次成功的 OpenViking `read`，且该次 `session commit` 产出轨迹时才会建立关联；Hook 自动召回**不计入**显式读取。
- 读取关联只表示轨迹曾读过该经验，并不证明 Agent 一定遵循了它或结果由它导致。
- 旧版本创建且尚未重建索引的轨迹不含结果标签，不会计入结果分布统计。

## 常见问题

| 现象 | 排查方式 |
| --- | --- |
| `ov skills list` 中看不到技能 | 检查 `add-skill` 返回的连接、ACL 权限或模型报错 |
| CLI 能读取但 VikingBot 无法访问 | 确认两者连接同一服务且 VikingBot 身份对 `viking://agent/skills/` 有读权限 |
| 日志中没有读取技能的记录 | 核对提示词中的技能 URI 可读，且 VikingBot 的 OpenViking 工具已启用 |
| 输出未遵循技能格式 | 确认已读取 `SKILL.md`，指出差异并让 Agent 按说明修订 |

体验结束后，可在 Studio 中确认 `feedback-brief` 是本次添加的样例技能后再删除。

## 相关文档

- [技能 API](../../reference/api/skills.md) — `add_skill`、技能包索引与 MCP 转换
- [会话与记忆 API](../../reference/api/sessions-and-memory.md) — 会话提交、记忆与 Agent Evolution 接口
- [上下文编译](./context-compilation.md) — 让 Agent 结合技能生成可维护的知识库文件
- [记忆与会话](./memory-and-sessions.md) — 记录与提交会话以提取长期记忆
- [VikingBot](../vikingbot.md) — 配置 `ov chat` 与技能执行环境
